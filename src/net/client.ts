/* ════════════ T11 · 好友房 WebSocket 客户端（纯 TS，可单测） ════════════
   封装：建连 / 指数退避重连 / 断线后自动 resume(user token + lastSeq) / 发送队列 /
   seq 去重 / 按 ServerMessage 类型的事件订阅。
   不依赖 DOM 全局（WebSocket 用注入 factory；浏览器里默认用 globalThis.WebSocket）。
   与 src/core/protocol.ts 同构：客户端发的每条消息由这里补 v / seq / at，seq 单调递增，
   跨重连复用同一个计数器，保证 shot 的幂等/过期判定在服务端正确。 */

import { PROTOCOL_VERSION, parseClientMessage, serialize } from '../core/protocol';
import type { ClientMessage, ServerMessage, SnapshotMessage, ErrorMessage } from '../core/protocol';

/* ── 最小 WebSocket 接口（浏览器 WebSocket 与测试 mock 都满足） ── */

export interface WebSocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

const WS_OPEN = 1;

function defaultSocketFactory(url: string): WebSocketLike {
  const Ctor = (globalThis as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
  if (!Ctor) throw new Error('当前环境没有 WebSocket');
  return new Ctor(url);
}

/* ── 选项与事件类型 ── */

export interface ReconnectPolicy {
  /** 首次重连延迟（毫秒），之后 ×2 指数退避；默认 400 */
  baseMs?: number;
  /** 最大延迟（毫秒）；默认 8000 */
  maxMs?: number;
  /** 最多重连次数；默认 10（超过后停止并 emit close） */
  maxAttempts?: number;
}

export interface NetClientOptions {
  url: string;
  socketFactory?: WebSocketFactory;
  reconnect?: ReconnectPolicy;
  /** 取当前时间戳（毫秒），默认 Date.now */
  now?: () => number;
  /** 连接建立/断开/重连相关的日志（默认静默）；只用于调试 */
  log?: (msg: string) => void;
}

/** 业务消息事件（ServerMessage 的每一种 type） */
export type ServerMessageType = ServerMessage['type'];
export type ServerMessageOf<T extends ServerMessageType> = Extract<ServerMessage, { type: T }>;

/** 连接层事件（与业务消息分开，避免和 ServerMessage 的 'error' 混淆） */
export type TransportEvent = 'open' | 'close' | 'reconnecting' | 'resumed' | 'transport-error';
export interface TransportEventMap {
  open: { reconnected: boolean };
  close: { code: number; reason: string; willReconnect: boolean };
  reconnecting: { attempt: number; delayMs: number };
  resumed: SnapshotMessage;
  'transport-error': { message: string; cause?: unknown };
}

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'resuming' | 'reconnecting' | 'closed';

/** 可以交给 send() 的输入：v / seq / at 由客户端补，其余字段原样带上 */
export type ClientMessageInput =
  | Omit<Extract<ClientMessage, { type: 'create' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'join' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'ready' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'resume' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'spectate' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'placeCue' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'nominate' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'shot' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'foulChoice' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'concede' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'leave' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'rematchRequest' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'rematchAccept' }>, 'v' | 'seq' | 'at'>
  | Omit<Extract<ClientMessage, { type: 'ping' }>, 'v' | 'seq' | 'at'>;

type Handler<T> = (payload: T) => void;
type Unsubscribe = () => void;

/* ── 客户端 ─────────────────────────────────────────────── */

const DEDUPE_TRANSIENT = new Set<ServerMessageType>(['error', 'pong', 'snapshot', 'state']);
const DEDUPE_CAP = 512;

export class NetClient {
  readonly url: string;
  private factory: WebSocketFactory;
  private now: () => number;
  private log: (msg: string) => void;
  private policy: Required<ReconnectPolicy>;

  private ws: WebSocketLike | null = null;
  private state: ConnectionState = 'idle';
  private destroyed = false;
  private sendSeq = 0;
  private lastServerSeq = 0;
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private queue: string[] = [];
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** 断线后用于自动 resume 的身份（token + roomCode）；由 setIdentity 设置 */
  private identity: { playerToken: string; roomCode: string } | null = null;
  private resuming = false;
  private everOpened = false;

  private msgHandlers = new Map<ServerMessageType, Set<Handler<ServerMessage>>>();
  private connHandlers = new Map<TransportEvent, Set<Handler<unknown>>>();

  constructor(opts: NetClientOptions) {
    this.url = opts.url;
    this.factory = opts.socketFactory || defaultSocketFactory;
    this.now = opts.now || (() => Date.now());
    this.log = opts.log || (() => {});
    const r = opts.reconnect || {};
    this.policy = {
      baseMs: r.baseMs != null ? r.baseMs : 400,
      maxMs: r.maxMs != null ? r.maxMs : 8000,
      maxAttempts: r.maxAttempts != null ? r.maxAttempts : 10,
    };
  }

  /* ── 只读状态 ── */

  get connectionState(): ConnectionState { return this.state; }
  get isOpen(): boolean { return this.state === 'open' && this.ws?.readyState === WS_OPEN; }
  get lastSeq(): number { return this.lastServerSeq; }
  get nextSeq(): number { return this.sendSeq + 1; }
  get isDestroyed(): boolean { return this.destroyed; }
  get pendingCount(): number { return this.queue.length; }
  get reconnectAttempt(): number { return this.attempt; }

  /** 设置"断线后自动 resume"的身份（创建/加入成功后调用；离开房间时 clearIdentity） */
  setIdentity(playerToken: string, roomCode: string): void {
    this.identity = { playerToken, roomCode: String(roomCode || '').toUpperCase() };
  }

  clearIdentity(): void {
    this.identity = null;
  }

  /* ── 连接 ── */

  connect(): void {
    if (this.destroyed) return;
    if (this.ws && (this.state === 'open' || this.state === 'connecting' || this.state === 'resuming')) return;
    this.openSocket();
  }

  private openSocket(): void {
    if (this.destroyed) return;
    this.clearReconnectTimer();
    let sock: WebSocketLike;
    try {
      sock = this.factory(this.url);
    } catch (err) {
      this.emitConn('transport-error', { message: '无法建立连接', cause: err });
      this.scheduleReconnect();
      return;
    }
    this.ws = sock;
    this.state = 'connecting';
    let settled = false;

    sock.onopen = () => {
      if (this.ws !== sock) return;
      settled = true;
      const reconnected = this.everOpened;
      this.everOpened = true;
      if (this.identity && reconnected) {
        // 重连（之前已成功建过身份）：先发 resume，等 snapshot 回来再放行队列
        this.state = 'resuming';
        this.resuming = true;
        this.emitConn('open', { reconnected });
        this.sendResumeNow();
        return;
      }
      this.state = 'open';
      this.attempt = 0;
      this.flushQueue();
      this.emitConn('open', { reconnected });
    };

    sock.onmessage = (ev: { data: unknown }) => {
      if (this.ws !== sock) return;
      this.handleRaw(typeof ev.data === 'string' ? ev.data : String(ev.data));
    };

    sock.onerror = () => {
      if (this.ws !== sock) return;
      // 浏览器不暴露错误细节；真正的收尾走 onclose
      this.emitConn('transport-error', { message: 'WebSocket 连接出错' });
    };

    sock.onclose = (ev: { code?: number; reason?: string }) => {
      if (this.ws !== sock) return;
      void settled;
      this.ws = null;
      const code = typeof ev.code === 'number' ? ev.code : 1006;
      const reason = ev.reason || '';
      this.resuming = false;
      this.emitConn('close', { code, reason, willReconnect: !this.destroyed && this.willReconnectCode(code) });
      if (this.destroyed) { this.state = 'closed'; return; }
      if (!this.willReconnectCode(code)) {
        this.state = 'closed';
        return;
      }
      this.scheduleReconnect();
    };
  }

  /** 这些关闭码表示"别重连"：1000 正常关闭（主动 leave）、4001 被顶替、4002 房间过期 */
  private willReconnectCode(code: number): boolean {
    return code !== 1000 && code !== 4001 && code !== 4002;
  }

  private scheduleReconnect(): void {
    if (this.destroyed) return;
    if (this.attempt >= this.policy.maxAttempts) {
      this.state = 'closed';
      this.emitConn('close', { code: 1006, reason: 'max attempts', willReconnect: false });
      return;
    }
    this.attempt += 1;
    const delayMs = Math.min(this.policy.maxMs, this.policy.baseMs * Math.pow(2, this.attempt - 1));
    this.state = 'reconnecting';
    this.emitConn('reconnecting', { attempt: this.attempt, delayMs });
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  /** 立即主动断开（不留重连）；之后可再 connect() */
  disconnect(code = 1000, reason = 'client disconnect'): void {
    this.clearReconnectTimer();
    this.state = 'closed';
    const sock = this.ws;
    this.ws = null;
    if (sock) { try { sock.close(code, reason); } catch { /* ignore */ } }
  }

  /** 销毁：取消重连、清空队列、解绑监听。不可再用。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearReconnectTimer();
    this.state = 'closed';
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      try { sock.onopen = null; sock.onmessage = null; sock.onclose = null; sock.onerror = null; sock.close(1000, 'destroyed'); } catch { /* ignore */ }
    }
    this.queue.length = 0;
    this.msgHandlers.clear();
    this.connHandlers.clear();
    this.identity = null;
  }

  /* ── 订阅 ── */

  on<T extends ServerMessageType>(type: T, handler: Handler<ServerMessageOf<T>>): Unsubscribe {
    let set = this.msgHandlers.get(type);
    if (!set) { set = new Set(); this.msgHandlers.set(type, set); }
    const h = handler as Handler<ServerMessage>;
    set.add(h);
    return () => { set?.delete(h); };
  }

  onConn<T extends TransportEvent>(event: T, handler: Handler<TransportEventMap[T]>): Unsubscribe {
    let set = this.connHandlers.get(event);
    if (!set) { set = new Set(); this.connHandlers.set(event, set); }
    const h = handler as Handler<unknown>;
    set.add(h);
    return () => { set?.delete(h); };
  }

  /* ── 发送 ── */

  /**
   * 发送一条客户端消息（自动补 v / seq / at）。
   * 连接未就绪时入队，连上（或 resume 完成）后按序发出。
   * 返回分配到的客户端 seq（shot 消息据此与 shotResult.shotSeq 对应）。
   */
  send(msg: ClientMessageInput): number {
    if (this.destroyed) return 0;
    const seq = ++this.sendSeq;
    const full = { v: PROTOCOL_VERSION, seq, at: this.now(), ...msg } as unknown as ClientMessage;
    const text = serialize(full);
    if (this.ws && this.state === 'open' && this.ws.readyState === WS_OPEN) {
      try { this.ws.send(text); } catch { this.queue.push(text); }
    } else {
      this.queue.push(text);
    }
    return seq;
  }

  private sendResumeNow(): void {
    if (!this.identity || !this.ws || this.ws.readyState !== WS_OPEN) return;
    const seq = ++this.sendSeq;
    const msg: ClientMessage = {
      v: PROTOCOL_VERSION,
      seq,
      at: this.now(),
      type: 'resume',
      playerToken: this.identity.playerToken,
      lastSeq: this.lastServerSeq,
      ...(this.identity.roomCode ? { roomCode: this.identity.roomCode } : {}),
    };
    try { this.ws.send(serialize(msg)); } catch { /* 等 onclose 触发重连 */ }
  }

  private flushQueue(): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    const items = this.queue.splice(0, this.queue.length);
    for (const text of items) {
      try { this.ws.send(text); } catch {
        // 发送失败：放回队首，等下一次重连
        this.queue.unshift(...items.slice(items.indexOf(text)));
        return;
      }
    }
  }

  /* ── 收信 ── */

  private handleRaw(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.emitConn('transport-error', { message: '收到非 JSON 数据，已忽略' });
      return;
    }
    // 服务端消息与客户端消息共用信封；这里按 ServerMessage 读取
    const msg = parsed as ServerMessage;
    if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') {
      this.emitConn('transport-error', { message: '收到缺少 type 的消息，已忽略' });
      return;
    }
    const seq = typeof msg.seq === 'number' ? msg.seq : 0;

    // seq 去重：状态变更类消息的 seq 严格递增且唯一；error/pong/snapshot/state 可重复使用当前 seq
    if (!DEDUPE_TRANSIENT.has(msg.type)) {
      const key = `${msg.type}:${seq}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
      this.seenOrder.push(key);
      while (this.seenOrder.length > DEDUPE_CAP) {
        const old = this.seenOrder.shift();
        if (old) this.seen.delete(old);
      }
    }
    if (seq > this.lastServerSeq) this.lastServerSeq = seq;
    if (msg.type === 'snapshot') {
      const sseq = (msg as SnapshotMessage).state?.seq;
      if (typeof sseq === 'number' && sseq > this.lastServerSeq) this.lastServerSeq = sseq;
    }

    // resume 完成：按 snapshot 放行队列
    if (this.resuming) {
      if (msg.type === 'snapshot') {
        this.resuming = false;
        this.state = 'open';
        this.attempt = 0;
        this.emitConn('resumed', msg as SnapshotMessage);
        this.flushQueue();
      } else if (msg.type === 'error') {
        // resume 被拒（身份失效）：停止等待，放行队列让上层看到错误（否则断线期间入队的消息永久滞留）
        this.resuming = false;
        this.state = 'open';
        this.flushQueue();
      }
    }

    this.dispatch(msg);
  }

  private dispatch(msg: ServerMessage): void {
    const set = this.msgHandlers.get(msg.type);
    if (!set) return;
    for (const h of [...set]) {
      try { h(msg); } catch (err) {
        this.log(`消息处理器异常(${msg.type})：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private emitConn<T extends TransportEvent>(event: T, payload: TransportEventMap[T]): void {
    const set = this.connHandlers.get(event);
    if (!set) return;
    for (const h of [...set]) {
      try { (h as Handler<TransportEventMap[T]>)(payload); } catch (err) {
        this.log(`连接事件处理器异常(${event})：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/* ── 小工具 ─────────────────────────────────────────────── */

/** 生成随机玩家令牌（16 字节 base64url）。浏览器用 crypto.getRandomValues，Node/测试也有。 */
export function newPlayerToken(): string {
  const bytes = new Uint8Array(16);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c && c.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  const ALPH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += ALPH[b0 >> 2];
    out += ALPH[((b0 & 3) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += ALPH[((b1 & 15) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += ALPH[b2 & 63];
  }
  return out;
}

/** 校验一条本地构造的消息是否会被协议解析器接受（给单测/调试用） */
export function validateOutgoing(msg: unknown): boolean {
  return parseClientMessage(msg).ok;
}

/** 服务端 error 消息的可读文案（UI 直接用） */
export function describeServerError(err: Pick<ErrorMessage, 'code' | 'message'>): string {
  switch (err.code) {
    case 'bad_token': return '身份已失效，请重新加入房间';
    case 'read_only': return '观战者只读，不能操作';
    case 'not_your_turn': return '还没轮到你';
    case 'no_room': return '房间不存在或已关闭';
    case 'room_full': return '房间已满';
    case 'room_started': return '对局已经开始，无法加入';
    case 'pending_miss': return '等待 Miss 选择，请稍候';
    case 'duplicate_seq': return '重复的出杆，已忽略';
    case 'stale_seq': return '出杆已过期，请重试';
    default: return err.message || '操作失败';
  }
}
