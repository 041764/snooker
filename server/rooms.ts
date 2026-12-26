/* ════════════ T11 · 好友房 + 观战服务（房间管理与消息分发） ════════════
   服务端权威：客户端只发"出杆参数"和房间动作；房间状态与一杆的结果全部由
   src/core/room.ts 的 reduceRoom（simulateShot + applyShotResult + 裁判 + Miss）算出，
   再把 effects 按 Audience 路由给房间内的连接。

   设计要点：
   · 房间存内存（Map<roomCode, RoomEntry>），重启即清；空闲 30 分钟释放（时钟可注入）。
   · 每连接一条绑定：玩家（token → 座位 0/1）或观战者。观战者永远收不到任何令牌，
     操作一律经 reducer 按观战令牌（或空令牌）判 read_only。
   · 断线保留席位 graceMs（默认 75s）：期间可 resume 恢复；超时按 reducer 的
     disconnect 动作标记离线（不自动判负，房间里对手能看到"离线"）。玩家主动 leave 才判负。
   · 每条出站消息带单调 seq（reducer 的 state.seq）；pong / 只读 state / snapshot 沿用
     当前 seq 且各自带类型，客户端按 type+seq 去重。
   · 安全/健壮：单连接消息 ≤ 64KB、令牌桶限流（默认 40 条 / 秒，突发 60）、未知消息回 error、
     不信任客户端任何 token（一律用绑定身份覆盖或按 reducer 的校验拒绝）。 */

import { randomBytes } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  buildInviteLink,
  isRoomCode,
  parseClientMessage,
  serialize,
} from '../src/core/protocol.ts';
import type {
  Audience,
  ClientMessage,
  ErrorCode,
  PublicPlayerInfo,
  ServerMessage,
  SnapshotMessage,
} from '../src/core/protocol.ts';
import {
  initialRoomState,
  playerByToken,
  publicState,
  reduceRoom,
} from '../src/core/room.ts';
import type { ReduceContext, RoomAction, RoomState } from '../src/core/room.ts';
import { WS_MAX_MESSAGE_BYTES } from './ws.ts';

/* ── 配置（测试可注入时钟/缩短超时） ─────────────────────── */

export interface ServerConfig {
  /** 空闲房间回收阈值（毫秒）：房间内无连接且无活动超过该值即释放，默认 30 分钟 */
  idleRoomMs: number;
  /** 玩家断线后席位保留时长（毫秒）：期间可 resume；超时发 disconnect，默认 75 秒 */
  disconnectGraceMs: number;
  /** 单条入站文本消息上限（字节） */
  maxMessageBytes: number;
  /** 令牌桶：每秒补充的指令数 */
  ratePerSec: number;
  /** 令牌桶：突发上限 */
  rateBurst: number;
  /** 时钟（毫秒时间戳），默认 Date.now */
  now: () => number;
  /** 随机源（房间码、令牌），默认 crypto.randomBytes；测试可注入确定性种子 */
  randomBytes?: (n: number) => Buffer;
}

const DEFAULT_CONFIG: Omit<ServerConfig, 'now'> = {
  idleRoomMs: 30 * 60 * 1000,
  disconnectGraceMs: 75 * 1000,
  maxMessageBytes: 64 * 1024,
  ratePerSec: 40,
  rateBurst: 60,
};

export function defaultServerConfig(partial?: Partial<ServerConfig>): ServerConfig {
  return { ...DEFAULT_CONFIG, now: Date.now, ...(partial || {}) };
}

/* ── 连接抽象（WS 与单测 fake 共用） ─────────────────────── */

export interface ConnLike {
  send(text: string): boolean;
  close(code?: number, reason?: string): void;
  boundRoomCode: string | null;
  boundRole: 'player' | 'spectator' | null;
  boundPlayerId: 0 | 1 | null;
  boundToken: string | null;
  lastSeenAt: number;
}

interface ConnState {
  conn: ConnLike;
  tokens: number;
  lastRefillAt: number;
  /** 越限提示节流：上次发送限流 error 的时间 */
  lastRateLimitWarnAt: number;
  dropped: number;
}

/* ── 房间条目 ───────────────────────────────────────────── */

interface RoomEntry {
  code: string;
  state: RoomState;
  /** 观战者连接（可多个；房间支持 8 个观战席上限，见 D11） */
  spectators: Set<ConnState>;
  /** 玩家断线后的回收定时器（timer 由适配层注入；Node 下为 setTimeout） */
  disconnectTimers: [unknown | null, unknown | null];
  lastActivityAt: number;
  createdAt: number;
  /** 对局中的乱序/重复保护：每个座位最近接受的最小 seq 不在这里做——交给 reducer 的 lastShotSeq */
}

/** 定时器适配器：默认用 Node 的 setTimeout；测试可注入假定时器或关掉自动回收自己拨时钟 */
export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const nodeTimers: TimerApi = {
  setTimeout(fn, ms) {
    const h = setTimeout(fn, ms);
    if (typeof (h as { unref?: () => void }).unref === 'function') (h as { unref: () => void }).unref();
    return h;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/* ── 房间总管理 ─────────────────────────────────────────── */

export interface RoomManagerOptions {
  config?: Partial<ServerConfig>;
  timers?: TimerApi;
  logger?: (level: 'info' | 'warn', msg: string) => void;
}

/** 在 RoomManagerOptions 上额外允许把 config 字段平铺传入（{ idleRoomMs, ratePerSec, ... }） */
export type RoomManagerOptionsFlat = RoomManagerOptions & Partial<ServerConfig>;

const CONFIG_KEYS: readonly (keyof ServerConfig)[] = [
  'idleRoomMs', 'disconnectGraceMs', 'maxMessageBytes', 'ratePerSec', 'rateBurst', 'now', 'randomBytes',
];

function extractFlatConfig(opts?: RoomManagerOptionsFlat): Partial<ServerConfig> | undefined {
  if (!opts) return undefined;
  const flat: Partial<ServerConfig> = {};
  let any = false;
  for (const k of CONFIG_KEYS) {
    if ((opts as Record<string, unknown>)[k] !== undefined) {
      (flat as Record<string, unknown>)[k] = (opts as Record<string, unknown>)[k];
      any = true;
    }
  }
  if (!any) return opts.config;
  return { ...(opts.config || {}), ...flat };
}

export class RoomManager {
  readonly config: ServerConfig;
  readonly timers: TimerApi;
  private log: (level: 'info' | 'warn', msg: string) => void;
  private rooms = new Map<string, RoomEntry>();
  private conns = new Map<ConnLike, ConnState>();
  /** 已绑定到某房间的连接：roomCode → Set<ConnState>（含玩家与观战者，用于广播路由） */
  private roomConns = new Map<string, Set<ConnState>>();

  constructor(opts?: RoomManagerOptionsFlat) {
    this.config = defaultServerConfig(extractFlatConfig(opts));
    this.timers = (opts && opts.timers) || nodeTimers;
    this.log = (opts && opts.logger) || (() => {});
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  getRoomState(code: string): RoomState | null {
    return this.rooms.get(String(code || '').toUpperCase())?.state ?? null;
  }

  /* ── 连接生命周期 ── */

  /** 新连接接入：注册并返回连接句柄。消息与关闭事件由适配层转进 handleText / handleClose。 */
  attach(conn: ConnLike): void {
    if (!this.conns.has(conn)) {
      this.conns.set(conn, {
        conn,
        tokens: this.config.rateBurst,
        lastRefillAt: this.config.now(),
        lastRateLimitWarnAt: 0,
        dropped: 0,
      });
    }
  }

  detach(conn: ConnLike): void {
    this.conns.delete(conn);
  }

  /* ── 入站消息 ── */

  /** 处理一条原始文本消息（可能是垃圾 JSON）。返回是否正常处理（false 表示连接已被关闭）。 */
  handleText(conn: ConnLike, text: string): boolean {
    let cs = this.conns.get(conn);
    if (!cs) { this.attach(conn); cs = this.conns.get(conn) as ConnState; }
    const now = this.config.now();

    // 1) 大小上限（防超大 JSON）：先于令牌桶检查，保证超大消息总是明确回复
    if (text.length > this.config.maxMessageBytes * 2 || Buffer.byteLength(text, 'utf8') > this.config.maxMessageBytes) {
      this.sendError(conn, 'bad_message', `消息过大（上限 ${this.config.maxMessageBytes} 字节）`);
      if (conn.boundRoomCode !== null) {
        // 已绑定房间的连接发巨量垃圾：断开；未绑定：回 error 留连接
        try { conn.close(1009, 'message too big'); } catch { /* ignore */ }
        return false;
      }
      return true;
    }
    // 2) 令牌桶限流
    if (!this.takeToken(cs, now)) {
      cs.dropped += 1;
      if (now - cs.lastRateLimitWarnAt > 500) {
        cs.lastRateLimitWarnAt = now;
        this.sendError(conn, 'bad_message', '消息过于频繁，已限流');
      }
      return true;
    }

    // 3) 协议校验（不可信输入在边界验证）
    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      let refSeq: number | undefined;
      try {
        const j = JSON.parse(text) as { seq?: unknown };
        if (j && typeof j.seq === 'number' && Number.isInteger(j.seq) && j.seq >= 0) refSeq = j.seq;
      } catch { /* ignore */ }
      this.sendError(conn, 'bad_message', parsed.error, refSeq);
      return true;
    }
    const msg = parsed.message;

    switch (msg.type) {
      case 'create': return this.handleCreate(conn, msg);
      case 'join': return this.handleJoin(conn, msg);
      case 'resume': return this.handleResume(conn, msg);
      case 'spectate': return this.handleSpectate(conn, msg);
      case 'ping': return this.handlePing(conn, msg);
      default: return this.handleRoomAction(conn, msg);
    }
  }

  private takeToken(cs: ConnState, now: number): boolean {
    const elapsed = Math.max(0, now - cs.lastRefillAt);
    cs.tokens = Math.min(this.config.rateBurst, cs.tokens + (elapsed / 1000) * this.config.ratePerSec);
    cs.lastRefillAt = now;
    if (cs.tokens < 1) return false;
    cs.tokens -= 1;
    return true;
  }

  /* ── create ── */

  private handleCreate(conn: ConnLike, msg: Extract<ClientMessage, { type: 'create' }>): boolean {
    if (conn.boundRoomCode) {
      this.sendError(conn, 'not_allowed', '该连接已绑定房间；请新开连接创建房间', msg.seq);
      return true;
    }
    const now = this.config.now();
    const rng = this.config.randomBytes || ((n: number) => randomBytes(n));
    const seed = msg.seed != null ? msg.seed >>> 0 : rng(4).readUInt32BE(0);
    // 客户端可指定 roomCode；未指定时在服务端生成并保证不撞已有房间（最多重试 16 次）
    let code: string | null = msg.roomCode ? msg.roomCode.toUpperCase() : null;
    let generated = false;
    if (code && this.rooms.has(code)) {
      this.sendError(conn, 'room_exists', `房间 ${code} 已存在`, msg.seq);
      return true;
    }
    let s = initialRoomState({ seed, difficulty: msg.difficulty });
    // 先按 reducer 生成一次（若 msg.roomCode 省略，reducer 用种子生成；撞码就换种子重试）。
    // 注意：reducer 优先取 msg.seed，所以重试必须把新种子同时写进消息与 ctx，否则 16 次生成同一个码。
    let res = reduceRoom(s, msg, { at: now, to: 'all', seed } as ReduceContext);
    if (!code) {
      let tries = 0;
      while (tries < 16) {
        const c = res.state.roomCode;
        if (c && !this.rooms.has(c)) { code = c; break; }
        const nextSeed = (seed + 0x9e3779b1 * (tries + 1)) >>> 0;
        s = initialRoomState({ seed: nextSeed, difficulty: msg.difficulty });
        const retryMsg: Extract<ClientMessage, { type: 'create' }> = { ...msg, seed: nextSeed };
        res = reduceRoom(s, retryMsg, { at: now, to: 'all', seed: nextSeed });
        tries += 1;
      }
      if (!code) {
        this.sendError(conn, 'room_exists', '房间码生成失败，请重试', msg.seq);
        return true;
      }
      generated = true;
    }
    if (!res.state.roomCode || res.state.roomCode !== code) {
      const err = res.effects.find(m => m.type === 'error');
      if (err && err.type === 'error') this.sendError(conn, err.code, err.message, msg.seq);
      else this.sendError(conn, 'bad_room_code', '房间码非法', msg.seq);
      return true;
    }
    const entry: RoomEntry = {
      code: code as string,
      state: res.state,
      spectators: new Set(),
      disconnectTimers: [null, null],
      lastActivityAt: now,
      createdAt: now,
    };
    this.rooms.set(entry.code, entry);
    this.bindPlayer(conn, entry, 0, msg.playerToken, msg.seq);
    // created 只回给创建者；lobby 按 to 路由（'all' = 此时只有创建者在线）
    for (const eff of res.effects) this.deliver(entry, eff);
    this.touch(entry);
    void generated;
    return true;
  }

  /* ── join ── */

  private handleJoin(conn: ConnLike, msg: Extract<ClientMessage, { type: 'join' }>): boolean {
    if (conn.boundRoomCode) {
      this.sendError(conn, 'not_allowed', '该连接已绑定房间', msg.seq);
      return true;
    }
    const entry = this.rooms.get(msg.roomCode);
    if (!entry) {
      this.sendError(conn, 'no_room', '房间不存在', msg.seq);
      return true;
    }
    // 用 reducer 做全部校验（满员、已开始、令牌冲突）
    const res = reduceRoom(entry.state, msg, { at: this.config.now(), to: 'all' });
    const err = res.effects.find(m => m.type === 'error');
    if (err && err.type === 'error') {
      this.sendError(conn, err.code, err.message, msg.seq);
      // 不存在的房间时太具体没必要；满员等按原有错误回
      return true;
    }
    entry.state = res.state;
    const slot = playerByToken(entry.state, msg.playerToken);
    if (slot === null) {
      this.sendError(conn, 'bad_token', '加入失败：令牌未绑定', msg.seq);
      return true;
    }
    this.bindPlayer(conn, entry, slot, msg.playerToken, msg.seq);
    // joined 只回给加入者；lobby 广播给房内所有人
    for (const eff of res.effects) {
      if (eff.type === 'joined') this.sendToConn(conn, eff);
      else this.deliver(entry, eff);
    }
    this.touch(entry);
    return true;
  }

  /* ── resume ── */

  private handleResume(conn: ConnLike, msg: Extract<ClientMessage, { type: 'resume' }>): boolean {
    const now = this.config.now();
    let entry: RoomEntry | null = null;
    if (conn.boundRoomCode) {
      // 同一连接重复 resume：只允许同一玩家
      const candidate = this.rooms.get(conn.boundRoomCode);
      if (candidate && conn.boundRole === 'player') entry = candidate;
    }
    if (!entry && msg.roomCode) {
      // 客户端指明了房间：只在这个房间恢复（避免同令牌在多房间时被静默拉进错误的房间）
      const target = this.rooms.get(msg.roomCode);
      if (!target) {
        this.sendError(conn, 'no_room', '房间不存在或已释放，无法恢复', msg.seq);
        return true;
      }
      entry = target;
    }
    if (!entry) {
      // 没带 roomCode（旧客户端）：凭 token 找房间（遍历内存房间；房间数很小）
      for (const r of this.rooms.values()) {
        if (playerByToken(r.state, msg.playerToken) !== null) { entry = r; break; }
      }
    }
    if (!entry) {
      this.sendError(conn, 'bad_token', '玩家令牌无效，无法恢复', msg.seq);
      return true;
    }
    const id = playerByToken(entry.state, msg.playerToken);
    if (id === null) {
      this.sendError(conn, 'bad_token', '玩家令牌无效，无法恢复', msg.seq);
      return true;
    }
    // 若这个座位当前被另一条活跃连接占着：顶替旧连接（同一浏览器刷新/重连），旧连接降级断开
    const prev = this.findPlayerConn(entry, id);
    if (prev && prev.conn !== conn) {
      try { prev.conn.send(serialize({ v: PROTOCOL_VERSION, seq: entry.state.seq, at: now, to: id, type: 'error', code: 'token_taken', message: '该座位已在别处恢复' })); } catch { /* ignore */ }
      this.unbindConn(prev.conn);
      // 不关闭旧连接：让它继续作为普通只读连接? 不——直接关闭，避免双写
      prev.conn.close(4001, 'replaced');
    }
    // 新连接之前可能绑过别的房间/作为观战者：先解绑
    if (conn.boundRoomCode && conn.boundRoomCode !== entry.code) this.unbindConn(conn);
    this.bindPlayer(conn, entry, id, msg.playerToken, msg.seq);

    // 取消该座位尚未触发的断线回收
    const t = entry.disconnectTimers[id];
    if (t !== null) { this.timers.clearTimeout(t); entry.disconnectTimers[id] = null; }

    const ctx: ReduceContext = { at: now, to: id };
    const res = reduceRoom(entry.state, { ...msg, playerToken: msg.playerToken }, ctx);
    entry.state = res.state;
    for (const eff of res.effects) {
      if (eff.type === 'snapshot') this.sendToConn(conn, eff);
      else this.deliver(entry, eff);
    }
    this.touch(entry);
    return true;
  }

  /* ── spectate ── */

  private handleSpectate(conn: ConnLike, msg: Extract<ClientMessage, { type: 'spectate' }>): boolean {
    if (conn.boundRoomCode) {
      this.sendError(conn, 'not_allowed', '该连接已绑定房间', msg.seq);
      return true;
    }
    const entry = this.rooms.get(msg.roomCode);
    if (!entry) {
      this.sendError(conn, 'no_room', '房间不存在', msg.seq);
      return true;
    }
    if (entry.spectators.size >= 8) {
      // D11：观战席 8 人上限
      this.sendError(conn, 'room_full', '观战席已满（最多 8 位观战者）', msg.seq);
      return true;
    }
    const res = reduceRoom(entry.state, msg, { at: this.config.now(), to: 'spectator' });
    const err = res.effects.find(m => m.type === 'error');
    if (err && err.type === 'error') {
      this.sendError(conn, err.code, err.message, msg.seq);
      return true;
    }
    entry.state = res.state;
    conn.boundRoomCode = entry.code;
    conn.boundRole = 'spectator';
    conn.boundPlayerId = null;
    conn.boundToken = msg.spectateToken && entry.state.spectateToken === msg.spectateToken ? msg.spectateToken : null;
    const cs = this.conns.get(conn);
    if (cs) entry.spectators.add(cs);
    this.roomSet(entry.code).add(cs as ConnState);
    for (const eff of res.effects) this.sendToConn(conn, eff);
    this.touch(entry);
    return true;
  }

  /* ── 已绑定房间后的动作 ── */

  private handleRoomAction(conn: ConnLike, msg: ClientMessage): boolean {
    const entry = conn.boundRoomCode ? this.rooms.get(conn.boundRoomCode) : undefined;
    if (!entry) {
      // 未绑定房间：除已经处理过的 create/join/resume/spectate/ping 外一律拒绝
      this.sendError(conn, 'no_room', '请先创建、加入、恢复或观战一个房间', msg.seq);
      return true;
    }
    const now = this.config.now();

    if (msg.type === 'ping') {
      // ping 的 pong 只回发送方；走 reducer 拿同一套信封（seq 沿用当前，不递增）
      const res = reduceRoom(entry.state, msg, { at: now, to: this.audienceOf(conn) });
      for (const eff of res.effects) this.sendToConn(conn, eff);
      return true;
    }

    if (msg.type === 'leave') {
      return this.handleLeave(conn, entry, msg);
    }

    if (msg.type === 'ready') {
      // lobby 阶段的 ready 可以带任意玩家 token（reducer 校验归属）；但连接身份必须覆盖 token，
      // 防止一条连接替对手 ready。强制用绑定身份：非玩家/观战者直接 read_only/bad_token。
      if (conn.boundRole !== 'player') {
        this.forwardRejected(conn, entry, msg, conn.boundRole === 'spectator' ? 'read_only' : 'bad_token');
        return true;
      }
      if (msg.playerToken !== conn.boundToken) {
        this.forwardRejected(conn, entry, msg, 'bad_token');
        return true;
      }
    } else if (conn.boundRole === 'spectator') {
      // 观战者任何玩家动作：一律只读拒绝（观战令牌 / 空令牌 / 玩家令牌都不能操作）
      this.sendError(conn, 'read_only', '观战者只读，不能执行该操作', msg.seq);
      return true;
    } else if (conn.boundRole === 'player') {
      // 玩家连接只能以自己的身份行动：token 不一致直接拒绝（防伪造他人 token）
      if ('playerToken' in msg && msg.playerToken !== conn.boundToken) {
        this.forwardRejected(conn, entry, msg, 'bad_token');
        return true;
      }
    } else {
      this.sendError(conn, 'no_room', '连接未绑定身份', msg.seq);
      return true;
    }

    // 正常动作交给 reducer（含 shot 的权威结算：simulateShot + applyShotResult + 裁判）
    const ctx: ReduceContext = { at: now, to: this.audienceOf(conn) };
    let res;
    try {
      res = reduceRoom(entry.state, msg, ctx);
    } catch (err) {
      this.log('warn', `reduceRoom 异常：${err instanceof Error ? err.message : String(err)}`);
      this.sendError(conn, 'bad_message', '服务端处理该消息失败', msg.seq);
      return true;
    }
    entry.state = res.state;
    this.deliverEffects(entry, res.effects);
    this.touch(entry);
    return true;
  }

  private forwardRejected(conn: ConnLike, entry: RoomEntry, msg: ClientMessage, code: ErrorCode): void {
    this.sendError(conn, code, code === 'read_only' ? '观战者只读，不能执行该操作' : '玩家令牌无效', msg.seq);
    void entry;
  }

  private handleLeave(conn: ConnLike, entry: RoomEntry, msg: Extract<ClientMessage, { type: 'leave' }>): boolean {
    const playerId = conn.boundRole === 'player' ? conn.boundPlayerId : null;
    if (playerId === null || msg.playerToken !== conn.boundToken) {
      // 观战者 leave：只解除自身绑定，不影响房间
      if (conn.boundRole === 'spectator') {
        this.leaveSpectator(conn, entry);
        this.sendToConn(conn, { v: PROTOCOL_VERSION, seq: entry.state.seq, at: this.config.now(), to: 'spectator', type: 'left', playerId: 0, name: '观战者', forfeited: false, winner: null });
        return true;
      }
      this.sendError(conn, 'bad_token', '玩家令牌无效', msg.seq);
      return true;
    }
    const t = entry.disconnectTimers[playerId];
    if (t !== null) { this.timers.clearTimeout(t); entry.disconnectTimers[playerId] = null; }
    const res = reduceRoom(entry.state, msg, { at: this.config.now(), to: 'all' });
    entry.state = res.state;
    // 先把广播投给房间内除自己外的连接，再解绑自己（自己也能收到 left 回执）
    for (const eff of res.effects) this.deliver(entry, eff, conn);
    this.unbindConn(conn);
    this.touch(entry);
    return true;
  }

  /**
   * 投递 reducer 的 effects；若包含 started（开局/重赛），在其后补发一条 turn，
   * 让开球方（以及观战者/对手）明确"现在轮到谁、该打什么球"。
   * reducer 的 started 不带 turn（T10 契约），这是服务端按 T11 验收补的最小增强：
   * 同步把 state.seq 递增 1，保证后续广播 seq 仍严格单调且与 state.seq 对齐。 */
  private deliverEffects(entry: RoomEntry, effects: readonly ServerMessage[], except?: ConnLike): void {
    let started = false;
    for (const eff of effects) {
      if (eff.type === 'started') started = true;
      this.deliver(entry, eff, except);
    }
    if (started) {
      const s = entry.state;
      const seq = s.seq + 1;
      entry.state = { ...s, seq };
      const turn: ServerMessage = {
        v: PROTOCOL_VERSION,
        seq,
        at: this.config.now(),
        to: 'all',
        type: 'turn',
        player: s.frame.turn,
        ballOn: s.frame.ballOn,
        handInHand: s.frame.handInHand,
        freeBall: s.frame.freeBall,
        freeBallNominee: s.frame.freeBallNominee ?? null,
        missCount: [s.missCounts[0] || 0, s.missCounts[1] || 0],
        pendingMiss: false,
        cuePlaced: s.cuePlaced,
        frameOver: s.frame.over,
      };
      this.deliver(entry, turn, except);
    }
  }

  private handlePing(conn: ConnLike, msg: Extract<ClientMessage, { type: 'ping' }>): boolean {
    // 未绑定房间的连接也回 pong（便于探活）
    const entry = conn.boundRoomCode ? this.rooms.get(conn.boundRoomCode) : undefined;
    const now = this.config.now();
    if (entry) {
      const res = reduceRoom(entry.state, msg, { at: now, to: this.audienceOf(conn) });
      for (const eff of res.effects) this.sendToConn(conn, eff);
    } else {
      this.sendToConn(conn, { v: PROTOCOL_VERSION, seq: 0, at: now, to: 'all', type: 'pong', echoSeq: msg.seq });
    }
    return true;
  }

  /* ── 断线 / 席位保留 ── */

  /** 连接断开时由适配层调用。返回断线后是否需要保持房间。 */
  handleClose(conn: ConnLike): void {
    const code = conn.boundRoomCode;
    if (!code) { this.conns.delete(conn); return; }
    const entry = this.rooms.get(code);
    if (!entry) { this.conns.delete(conn); return; }
    // 注意：leaveSpectator / unbindConn 都要靠 this.conns.get(conn) 拿到 ConnState 去清
    // entry.spectators 与 roomConns，所以必须在它们之后才删 conns —— 先删会让观战席永远占着。
    if (conn.boundRole === 'spectator') {
      this.leaveSpectator(conn, entry);
      this.conns.delete(conn);
      return;
    }
    if (conn.boundRole !== 'player' || conn.boundPlayerId === null) { this.conns.delete(conn); return; }
    const id = conn.boundPlayerId;
    const token = conn.boundToken;
    if (!token) { this.conns.delete(conn); return; }
    // 已被新连接顶替（bindPlayer 已把 seat 换给新 conn）→ 不是真断线
    const cur = this.findPlayerConnRaw(entry, id);
    if (cur && cur.conn !== conn) { this.unbindConn(conn); this.conns.delete(conn); return; }
    // 解绑旧连接（保留座位）
    this.unbindConn(conn);
    this.conns.delete(conn);
    // 开始席位保留计时
    if (entry.disconnectTimers[id] !== null) this.timers.clearTimeout(entry.disconnectTimers[id]);
    const act: RoomAction = { type: 'disconnect', playerToken: token };
    entry.disconnectTimers[id] = this.timers.setTimeout(() => {
      entry.disconnectTimers[id] = null;
      const curEntry = this.rooms.get(code);
      if (!curEntry) return;
      // 超时：如果该座位已经被新连接恢复，就不处理
      const live = this.findPlayerConnRaw(curEntry, id);
      if (live && live.conn.boundToken === token) return;
      const res = reduceRoom(curEntry.state, act, { at: this.config.now(), to: 'all' });
      curEntry.state = res.state;
      for (const eff of res.effects) this.deliver(curEntry, eff);
      this.touch(curEntry);
    }, this.config.disconnectGraceMs);
  }

  /* ── 时钟推进：空闲房间清理（测试可调 tick 而不是等真实定时器） ── */

  /** 扫一遍房间：无在线连接且超过 idleRoomMs 未活动 → 释放。返回被回收的房间码。 */
  sweepIdle(now = this.config.now()): string[] {
    const freed: string[] = [];
    for (const [code, entry] of this.rooms) {
      if (now - entry.lastActivityAt < this.config.idleRoomMs) continue;
      // 有空闲窗口的门槛后，即使还有连接但长期无活动，也释放（避免僵尸房间）
      for (const id of [0, 1] as const) {
        const t = entry.disconnectTimers[id];
        if (t !== null) { this.timers.clearTimeout(t); entry.disconnectTimers[id] = null; }
      }
      for (const cs of entry.spectators) {
        try { cs.conn.close(4002, 'room expired'); } catch { /* ignore */ }
      }
      for (const cs of [...(this.roomConns.get(code) || [])]) {
        try { cs.conn.close(4002, 'room expired'); } catch { /* ignore */ }
      }
      this.rooms.delete(code);
      this.roomConns.delete(code);
      freed.push(code);
    }
    return freed;
  }

  /** 危险：仅测试/关闭服务时整体释放 */
  dispose(): void {
    for (const entry of this.rooms.values()) {
      for (const id of [0, 1] as const) {
        const t = entry.disconnectTimers[id];
        if (t !== null) this.timers.clearTimeout(t);
      }
    }
    this.rooms.clear();
    this.roomConns.clear();
    this.conns.clear();
  }

  /* ── 内部：绑定与投递 ── */

  private roomSet(code: string): Set<ConnState> {
    let s = this.roomConns.get(code);
    if (!s) { s = new Set(); this.roomConns.set(code, s); }
    return s;
  }

  private bindPlayer(conn: ConnLike, entry: RoomEntry, id: 0 | 1, token: string, _seq: number): void {
    // 如果该连接之前绑着别的房间、或在本房间是观战身份：先解绑（清掉 spectators / roomConns 里的旧绑定）
    if (conn.boundRoomCode && (conn.boundRoomCode !== entry.code || conn.boundRole === 'spectator')) this.unbindConn(conn);
    conn.boundRoomCode = entry.code;
    conn.boundRole = 'player';
    conn.boundPlayerId = id;
    conn.boundToken = token;
    const cs = this.conns.get(conn);
    if (cs) this.roomSet(entry.code).add(cs);
    // 若旧连接占着这个座位：踢掉
    for (const other of this.roomSet(entry.code)) {
      if (other.conn === conn) continue;
      if (other.conn.boundRole === 'player' && other.conn.boundPlayerId === id) {
        other.conn.boundRoomCode = null;
        other.conn.boundRole = null;
        other.conn.boundPlayerId = null;
        other.conn.boundToken = null;
        this.roomSet(entry.code).delete(other);
        try { other.conn.close(4001, 'replaced'); } catch { /* ignore */ }
      }
    }
  }

  private unbindConn(conn: ConnLike): void {
    const cs = this.conns.get(conn);
    if (conn.boundRoomCode) {
      const set = this.roomConns.get(conn.boundRoomCode);
      if (set && cs) set.delete(cs);
      const entry = this.rooms.get(conn.boundRoomCode);
      if (entry && cs) entry.spectators.delete(cs);
    }
    conn.boundRoomCode = null;
    conn.boundRole = null;
    conn.boundPlayerId = null;
    conn.boundToken = null;
  }

  private leaveSpectator(conn: ConnLike, entry: RoomEntry): void {
    const cs = this.conns.get(conn);
    if (cs) entry.spectators.delete(cs);
    this.unbindConn(conn);
    // reducer 的 spectators 计数在 leave 里不处理；这里把计数对齐到当前观战连接数（不低于 0）
    if (entry.state.spectators > entry.spectators.size) {
      entry.state = { ...entry.state, spectators: entry.spectators.size };
    }
    this.touch(entry);
  }

  private findPlayerConnRaw(entry: RoomEntry, id: 0 | 1): ConnState | null {
    for (const cs of this.roomSet(entry.code)) {
      if (cs.conn.boundRole === 'player' && cs.conn.boundPlayerId === id) return cs;
    }
    return null;
  }

  private findPlayerConn(entry: RoomEntry, id: 0 | 1): ConnState | null {
    return this.findPlayerConnRaw(entry, id);
  }

  private audienceOf(conn: ConnLike): Audience {
    if (conn.boundRole === 'player' && conn.boundPlayerId !== null) return conn.boundPlayerId;
    if (conn.boundRole === 'spectator') return 'spectator';
    return 'all';
  }

  private touch(entry: RoomEntry): void {
    entry.lastActivityAt = this.config.now();
  }

  /** 按 Audience 投递给房间内连接；except 用于 leave 时排除发起者自己 */
  private deliver(entry: RoomEntry, msg: ServerMessage, except?: ConnLike): void {
    const set = this.roomSet(entry.code);
    const text = serialize(msg);
    for (const cs of set) {
      const c = cs.conn;
      if (c === except) continue;
      if (msg.to === 'all') {
        // 广播：玩家与观战者都能收（观战者只读靠消息类型本身——所有 'all' 消息都不含令牌）
        c.send(text);
      } else if (msg.to === 'spectator') {
        if (c.boundRole === 'spectator') c.send(text);
      } else {
        if (c.boundRole === 'player' && c.boundPlayerId === msg.to) c.send(text);
      }
    }
  }

  private sendToConn(conn: ConnLike, msg: ServerMessage): void {
    conn.send(serialize(msg));
  }

  private sendError(conn: ConnLike, code: ErrorCode, message: string, refSeq?: number): void {
    let entry: RoomEntry | undefined = conn.boundRoomCode ? this.rooms.get(conn.boundRoomCode) : undefined;
    if (!entry) for (const r of this.rooms.values()) { if (this.roomSet(r.code).has(this.conns.get(conn) as ConnState)) { entry = r; break; } }
    const seq = entry ? entry.state.seq : 0;
    const msg: ServerMessage = {
      v: PROTOCOL_VERSION,
      seq,
      at: this.config.now(),
      to: this.audienceOf(conn),
      type: 'error',
      code,
      message,
      ...(refSeq !== undefined ? { refSeq } : {}),
    };
    conn.send(serialize(msg));
  }
}

/* ── 给 HTTP 层用的邀请链接构造 ─────────────────────────── */

export interface RoomLinks {
  roomCode: string;
  inviteLink: string;
  spectateLink: string;
}

/** 生成邀请链接与观战链接（相对当前站点基址；观战链接不带任何令牌） */
export function roomLinks(roomCode: string, base = './'): RoomLinks {
  return {
    roomCode,
    inviteLink: buildInviteLink(roomCode, { base, spectate: false }),
    spectateLink: buildInviteLink(roomCode, { base, spectate: true }),
  };
}

export { isRoomCode, publicState, WS_MAX_MESSAGE_BYTES };
export type { PublicPlayerInfo, SnapshotMessage };
