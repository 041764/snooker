/* ════════════ 10 · 好友房同步协议（T10） ════════════
   浏览器与 Node 服务端共用的线上协议：消息类型（TS discriminated union）、协议版本、
   边界校验（不可信输入一律先解析再交给 reducer）、邀请链接的生成与解析。
   纯数据 + 纯函数：零 DOM、零 Node API、零隐式随机（房间码由调用方注入 rng 生成）。
   每种消息的公共信封：{ v?, seq, at }。seq 单调递增；at 由调用方传入（reducer 不读时钟）。
   服务端发出的消息另带 { v: PROTOCOL_VERSION, to: Audience } 便于路由：
     to = 'all' 广播给房间内两名玩家与观战者；0 / 1 只发给对应玩家；'spectator' 只发给观战者。 */

import type { DifficultyName, FoulHint, Shot, ShotEvent } from './physics';
import type { BallLayout, Vec2 } from './table';
import type { Frame, PlayerIndex, RuleEvent } from './rules';

/* ── 版本 ───────────────────────────────────────────────── */

export const PROTOCOL_VERSION = 1;

/* ── 通用信封与路由 ─────────────────────────────────────── */

/** 客户端消息信封：v 可省略（解析器会补上并校验版本） */
export interface ClientEnvelope {
  v?: number;
  seq: number;
  at: number;
}

/** 服务端消息信封：v 与 to 永远由服务端填好 */
export interface ServerEnvelope {
  v: number;
  seq: number;
  at: number;
  to: Audience;
}

export type Audience = 'all' | 'spectator' | PlayerIndex;

export type RoomPhase = 'lobby' | 'playing' | 'over';
export type OverReason = 'rules' | 'concede' | 'miss' | 'left';
export type FoulChoice = 'playOn' | 'replay' | 'callMiss';

export type ErrorCode =
  | 'bad_message'
  | 'bad_room_code'
  | 'bad_token'
  | 'read_only'
  | 'no_room'
  | 'room_exists'
  | 'room_full'
  | 'room_started'
  | 'wrong_phase'
  | 'not_your_turn'
  | 'not_allowed'
  | 'stale_seq'
  | 'duplicate_seq'
  | 'pending_miss'
  | 'no_pending_miss'
  | 'not_in_hand'
  | 'cue_placement_required'
  | 'cue_overlap'
  | 'not_free_ball'
  | 'bad_nomination'
  | 'invalid_shot'
  | 'token_taken'
  | 'player_left';

/* ── 出杆结果（精简版） ───────────────────────────────────
   取舍：服务端广播的是「出杆参数 + 精简结果」，不带完整 track（Float32Array，JSON 不可直传，
   一杆上百 KB）。客户端拿同摆位 + 同 shot 参数 + 同 difficulty 在本地重跑 simulateShot 即可
   重建逐帧轨迹（物理是确定性的：同输入必得同输出）；服务端也可以在后续版本按需附加压缩轨迹。
   精简结果只保留裁判/渲染/音效要用的字段，全部 JSON 可序列化。 */

export interface CompactShotResult {
  shot: Shot;
  firstContact: string | null;
  cushionContacts: string[];
  potted: string[];
  offTable: string[];
  finalPositions: Record<string, Vec2>;
  pottedAt: Record<string, number>;
  pocketOf: Record<string, string>;
  durationMs: number;
  events: ShotEvent[];
  foulHints: FoulHint[];
}

/* ── 公开房间状态（观战者 / 重连快照 / 广播，不含任何令牌） ── */

export interface PublicPlayerInfo {
  id: PlayerIndex;
  name: string;
  ready: boolean;
  connected: boolean;
  score: number;
  break: number;
}

/** 等待对手做 Miss 选择的公开信息（不含裁判重算用的出杆前快照） */
export interface PublicPendingMiss {
  offender: PlayerIndex;
  chooser: PlayerIndex;
  /** true = 对手手动判的 Miss（先 callMiss 再选） */
  manual: boolean;
  consecutive: number;
  points: number;
  reason: string | null;
  shotSeq: number;
}

export interface PublicLastShot {
  shotSeq: number;
  index: number;
  by: PlayerIndex;
  shot: Shot;
  result: CompactShotResult;
}

export interface PublicRoomState {
  protocol: number;
  roomCode: string;
  phase: RoomPhase;
  difficulty: DifficultyName;
  gameNo: number;
  players: [PublicPlayerInfo | null, PublicPlayerInfo | null];
  turn: PlayerIndex;
  frame: Frame;
  balls: BallLayout[];
  seq: number;
  shotCount: number;
  lastShotSeq: number;
  lastShot: PublicLastShot | null;
  missCount: [number, number];
  pendingMiss: PublicPendingMiss | null;
  cuePlaced: boolean;
  spectators: number;
  rematch: [boolean, boolean];
  winner: PlayerIndex | null;
  overReason: OverReason | null;
  snapshotCount: number;
}

/** 观战只读视图：公开状态 + readOnly 标记 */
export interface SpectateView extends PublicRoomState {
  readOnly: true;
}

/* ── 客户端 → 服务端 消息 ───────────────────────────────── */

export interface CreateMessage extends ClientEnvelope {
  type: 'create';
  name: string;
  playerToken: string;
  /** 6 位房间码；省略时由 reducer 用种子 rng 生成 */
  roomCode?: string;
  /** 随机种子（开球方 / 房间码的确定性来源）；省略时取 ReduceContext.seed */
  seed?: number;
  difficulty?: DifficultyName;
  /** 观战令牌；配置后观战需带上它，玩家操作消息若带它则被拒为 read_only */
  spectateToken?: string;
}

export interface JoinMessage extends ClientEnvelope {
  type: 'join';
  roomCode: string;
  name: string;
  playerToken: string;
}

export interface ReadyMessage extends ClientEnvelope {
  type: 'ready';
  playerToken: string;
  ready: boolean;
}

export interface ResumeMessage extends ClientEnvelope {
  type: 'resume';
  playerToken: string;
  /** 客户端最后已知的房间广播 seq；服务端据此回 snapshot（upToDate 标记是否已追平） */
  lastSeq: number;
  /** 可选：要恢复的房间码（客户端身份里存了）；带它时只在指定房间恢复，避免同令牌跨房间歧义 */
  roomCode?: string;
}

export interface SpectateMessage extends ClientEnvelope {
  type: 'spectate';
  roomCode: string;
  spectateToken?: string;
}

export interface PlaceCueMessage extends ClientEnvelope {
  type: 'placeCue';
  playerToken: string;
  x: number;
  z: number;
}

export interface NominateMessage extends ClientEnvelope {
  type: 'nominate';
  playerToken: string;
  /** 自由球申报的彩球 id（'yellow'…'black'）；null = 取消申报 */
  ballId: string | null;
}

export interface ShotMessage extends ClientEnvelope {
  type: 'shot';
  playerToken: string;
  shot: Shot;
  /** 手中球 / 开局落位（AI 的 chooseShot 会带 placement）；坐标自动夹回 D 区，重叠则拒绝 */
  placement?: Vec2;
  /** 可选：本杆的自由球申报（AI 的 chooseShot 会带 nomination） */
  nomination?: string | null;
}

export interface FoulChoiceMessage extends ClientEnvelope {
  type: 'foulChoice';
  playerToken: string;
  /** playOn = 就在这儿打；replay = 让对手从原位重打；
      callMiss = 手动判 Miss（没有挂起询问时、当前出杆方对刚发生的符合条件犯规使用） */
  choice: FoulChoice;
}

export interface ConcedeMessage extends ClientEnvelope {
  type: 'concede';
  playerToken: string;
}

export interface LeaveMessage extends ClientEnvelope {
  type: 'leave';
  playerToken: string;
}

export interface RematchRequestMessage extends ClientEnvelope {
  type: 'rematchRequest';
  playerToken: string;
}

export interface RematchAcceptMessage extends ClientEnvelope {
  type: 'rematchAccept';
  playerToken: string;
}

/** 心跳占位（T11 决定超时策略）；pong 只回给发送方 */
export interface PingMessage extends ClientEnvelope {
  type: 'ping';
  playerToken?: string;
}

export type ClientMessage =
  | CreateMessage
  | JoinMessage
  | ReadyMessage
  | ResumeMessage
  | SpectateMessage
  | PlaceCueMessage
  | NominateMessage
  | ShotMessage
  | FoulChoiceMessage
  | ConcedeMessage
  | LeaveMessage
  | RematchRequestMessage
  | RematchAcceptMessage
  | PingMessage;

/* ── 服务端 → 客户端 消息 ───────────────────────────────── */

export type ServerBase = ServerEnvelope;

export interface CreatedMessage extends ServerBase {
  type: 'created';
  roomCode: string;
  playerId: PlayerIndex;
  difficulty: DifficultyName;
  player: PublicPlayerInfo;
}

export interface JoinedMessage extends ServerBase {
  type: 'joined';
  roomCode: string;
  playerId: PlayerIndex;
  players: [PublicPlayerInfo | null, PublicPlayerInfo | null];
}

export interface LobbyMessage extends ServerBase {
  type: 'lobby';
  roomCode: string;
  phase: RoomPhase;
  players: [PublicPlayerInfo | null, PublicPlayerInfo | null];
}

export interface StartedMessage extends ServerBase {
  type: 'started';
  roomCode: string;
  gameNo: number;
  breaker: PlayerIndex;
  difficulty: DifficultyName;
  frame: Frame;
  balls: BallLayout[];
}

export interface ShotResultMessage extends ServerBase {
  type: 'shotResult';
  /** 出杆消息的客户端 seq（本杆序号） */
  shotSeq: number;
  /** 全局第几杆（从 1 起，含重打） */
  index: number;
  by: PlayerIndex;
  shot: Shot;
  firstContact: string | null;
  cushionContacts: string[];
  potted: string[];
  offTable: string[];
  finalPositions: Record<string, Vec2>;
  pottedAt: Record<string, number>;
  pocketOf: Record<string, string>;
  durationMs: number;
  events: ShotEvent[];
  foulHints: FoulHint[];
  /** 裁判事件（罚分、回点、换手、Miss、黑球决胜…） */
  ruleEvents: RuleEvent[];
  /** 回点/摆回后移动的彩球位置（finalPositions 不含它们） */
  respotPositions: Record<string, Vec2>;
  /** 本杆结算后的 frame（Miss 选择前：playOn 状态，罚分已记） */
  frame: Frame;
  /** 本杆后全部球的摆位（含回点、已离台球 onTable=false） */
  balls: BallPositionWire[];
  pendingMiss: boolean;
  nomination: string | null;
  placement: Vec2 | null;
  difficulty: DifficultyName;
}

/** 广播用球位（与 BallPosition 同形，单独命名强调已过 JSON） */
export interface BallPositionWire {
  id: string;
  x: number;
  z: number;
  onTable: boolean;
}

export interface TurnMessage extends ServerBase {
  type: 'turn';
  player: PlayerIndex;
  ballOn: string | null;
  handInHand: boolean;
  freeBall: boolean;
  freeBallNominee: string | null;
  missCount: [number, number];
  pendingMiss: boolean;
  cuePlaced: boolean;
  frameOver: boolean;
  /** true = 对手选择重打，台面恢复到出杆前（罚分保留） */
  replay?: boolean;
  /** 手中球刚被放到的 D 区坐标（placeCue 后附带，供观战者/对手同步） */
  cuePos?: Vec2;
}

export interface FoulPromptMessage extends ServerBase {
  type: 'foulPrompt';
  offender: PlayerIndex;
  chooser: PlayerIndex;
  manual: boolean;
  consecutive: number;
  points: number;
  reason: string | null;
  shotSeq: number;
}

export interface FoulChoiceEchoMessage extends ServerBase {
  type: 'foulChoice';
  by: PlayerIndex;
  choice: FoulChoice;
  offender: PlayerIndex;
  manual: boolean;
  consecutive: number;
  ruleEvents: RuleEvent[];
}

export interface FrameOverMessage extends ServerBase {
  type: 'frameOver';
  winner: PlayerIndex;
  reason: OverReason;
  scores: [number, number];
}

export interface RematchRequestMessageOut extends ServerBase {
  type: 'rematchRequest';
  by: PlayerIndex;
}

export interface RematchAcceptMessageOut extends ServerBase {
  type: 'rematchAccept';
  by: PlayerIndex;
}

export interface LeftMessage extends ServerBase {
  type: 'left';
  playerId: PlayerIndex;
  name: string;
  forfeited: boolean;
  winner: PlayerIndex | null;
}

export interface PresenceMessage extends ServerBase {
  type: 'presence';
  playerId: PlayerIndex;
  connected: boolean;
}

export interface SnapshotMessage extends ServerBase {
  type: 'snapshot';
  playerId: PlayerIndex | null;
  /** 客户端在 resume 里报的最后已知 seq */
  lastSeq: number;
  upToDate: boolean;
  state: PublicRoomState;
}

export interface StateMessage extends ServerBase {
  type: 'state';
  state: PublicRoomState;
  /** true = 观战只读视图 */
  readOnly: boolean;
}

export interface ErrorMessage extends ServerBase {
  type: 'error';
  code: ErrorCode;
  message: string;
  /** 被拒消息的客户端 seq（若有） */
  refSeq?: number;
}

export interface PongMessage extends ServerBase {
  type: 'pong';
  echoSeq: number;
}

export type ServerMessage =
  | CreatedMessage
  | JoinedMessage
  | LobbyMessage
  | StartedMessage
  | ShotResultMessage
  | TurnMessage
  | FoulPromptMessage
  | FoulChoiceEchoMessage
  | FrameOverMessage
  | RematchRequestMessageOut
  | RematchAcceptMessageOut
  | LeftMessage
  | PresenceMessage
  | SnapshotMessage
  | StateMessage
  | ErrorMessage
  | PongMessage;

/** 去掉信封字段后的消息体：room.ts 的 emit 接收它并自动补 seq / at / v / to */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ServerMessageBody = DistributiveOmit<ServerMessage, keyof ServerEnvelope>;

/* ── 球杆参数归一化 ─────────────────────────────────────── */

export interface NormShot {
  yaw: number;
  power: number;
  elevation: number;
  spin: { x: number; y: number };
}

/** 把任意（已校验或调用方给的）Shot 补全为显式字段，避免 { } 与显式 0 在回放/广播时不一致 */
export function normalizeShot(shot?: Shot | null): NormShot {
  const s = shot || {};
  const spin = s.spin;
  return {
    yaw: numOr(s.yaw, 0),
    power: numOr(s.power, 0),
    elevation: numOr(s.elevation, 0),
    spin: { x: numOr(spin && spin.x, 0), y: numOr(spin && spin.y, 0) },
  };
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/* ── 房间码与邀请链接 ───────────────────────────────────── */

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混的 I / O / 0 / 1
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
export const ROOM_CODE_LENGTH = 6;

export function isRoomCode(s: unknown): s is string {
  return typeof s === 'string' && ROOM_CODE_RE.test(s);
}

/** 用调用方注入的 rng 生成 6 位房间码（纯函数；同 rng 序列必得同码） */
export function generateRoomCode(rng: () => number): string {
  let out = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    const r = rng();
    const idx = Math.min(ROOM_CODE_ALPHABET.length - 1, Math.max(0, Math.floor(r * ROOM_CODE_ALPHABET.length)));
    out += ROOM_CODE_ALPHABET[idx];
  }
  return out;
}

export interface InviteLinkOptions {
  /** 站点基址（默认 './'，即当前页面同目录） */
  base?: string;
  /** true = 观战链接（?spectate=CODE），false = 对局邀请（?room=CODE） */
  spectate?: boolean;
  /** 可选的观战令牌（?spectate=CODE&key=TOKEN） */
  token?: string;
}

/** 生成邀请链接：./?room=ABC123 或 ./?spectate=ABC123（可选 &key=观战令牌） */
export function buildInviteLink(roomCode: string, opts?: InviteLinkOptions): string {
  const code = String(roomCode || '').toUpperCase();
  const rawBase = (opts && opts.base) || './';
  const base = rawBase.split('#')[0].split('?')[0] || './';
  const key = opts && opts.spectate ? 'spectate' : 'room';
  let link = `${base}?${key}=${code}`;
  if (opts && opts.spectate && opts.token) link += `&key=${encodeURIComponent(opts.token)}`;
  return link;
}

export interface ParsedInvite {
  roomCode: string;
  spectate: boolean;
  token?: string;
}

/** 从邀请链接 / 裸房间码里解析 { roomCode, spectate }；认不出返回 null。
    支持：'ABC123'、'./?room=ABC123'、'#room=ABC123'、'?spectate=ABC123&key=...'、
    'https://host/path#/room/ABC123'、'/watch/ABC123' 等常见形态。 */
export function parseInviteLink(input: string): ParsedInvite | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;
  const bare = raw.toUpperCase();
  if (isRoomCode(bare)) return { roomCode: bare, spectate: false };

  const pick = (code: string | null | undefined, spectate: boolean, token?: string | null): ParsedInvite | null => {
    if (!code) return null;
    const up = code.toUpperCase();
    if (!isRoomCode(up)) return null;
    return token ? { roomCode: up, spectate, token } : { roomCode: up, spectate };
  };

  // 1) 路径形态 /room/CODE、/spectate/CODE、/watch/CODE（含 hash 路由）
  const pathHit = /(?:^|[/#?])(room|spectate|watch)[/=]([A-Za-z0-9]{6})(?:[/?#&]|$)/.exec(raw);
  if (pathHit) {
    const kind = pathHit[1].toLowerCase();
    const hit = pick(pathHit[2], kind !== 'room');
    if (hit) {
      const key = new URLSearchParams(raw.split('?')[1] || '').get('key');
      if (key) hit.token = key;
      return hit;
    }
  }

  // 2) 标准 URL 解析：query / hash
  let url: URL | null = null;
  try {
    url = new URL(raw, 'https://room.local/');
  } catch {
    url = null;
  }
  if (url) {
    for (const key of ['spectate', 'watch', 'room']) {
      const val = url.searchParams.get(key);
      const hit = pick(val, key !== 'room', url.searchParams.get('key'));
      if (hit) return hit;
    }
    const hash = url.hash.replace(/^#/, '');
    if (hash) {
      const hq = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : hash);
      for (const key of ['spectate', 'watch', 'room']) {
        const hit = pick(hq.get(key), key !== 'room', hq.get('key'));
        if (hit) return hit;
      }
    }
  }
  return null;
}

/* ── 运行时校验（不可信输入在边界验证） ─────────────────── */

export type ParseClientMessageResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isInt = (v: unknown): v is number => isNum(v) && Number.isInteger(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

export const MAX_NAME_LEN = 24;
export const MAX_TOKEN_LEN = 128;

function readName(v: unknown): string | null {
  if (!isStr(v)) return null;
  const name = v.trim();
  if (!name || name.length > MAX_NAME_LEN) return null;
  return name;
}

function readToken(v: unknown): string | null {
  if (!isStr(v)) return null;
  if (v.length < 1 || v.length > MAX_TOKEN_LEN) return null;
  return v;
}

function readRoomCode(v: unknown): string | null {
  if (!isStr(v)) return null;
  const up = v.trim().toUpperCase();
  return isRoomCode(up) ? up : null;
}

function readShot(raw: unknown): NormShot | string {
  if (!isObj(raw)) return 'shot 必须是对象';
  const yaw: unknown = raw.yaw === undefined ? 0 : raw.yaw;
  if (!isNum(yaw)) return 'shot.yaw 必须是有限数字';
  const power: unknown = raw.power === undefined ? 0 : raw.power;
  if (!isNum(power) || power < 0 || power > 1) return 'shot.power 必须在 0–1';
  const elevation: unknown = raw.elevation === undefined ? 0 : raw.elevation;
  if (!isNum(elevation) || elevation < 0 || elevation > 60) return 'shot.elevation 必须在 0–60 度';
  let x: unknown = 0;
  let y: unknown = 0;
  if (raw.spin !== undefined) {
    if (!isObj(raw.spin)) return 'shot.spin 必须是对象';
    x = raw.spin.x === undefined ? 0 : raw.spin.x;
    y = raw.spin.y === undefined ? 0 : raw.spin.y;
  }
  if (!isNum(x) || x < -1 || x > 1) return 'shot.spin.x 必须在 -1–1';
  if (!isNum(y) || y < -1 || y > 1) return 'shot.spin.y 必须在 -1–1';
  return { yaw, power, elevation, spin: { x, y } };
}

/**
 * 解析并校验一条客户端消息（接受已经 JSON.parse 的对象或原始 JSON 字符串）。
 * 只保留白名单字段，拒绝未知 type、缺失/非法 seq、越界球杆参数等不可信输入。
 */
export function parseClientMessage(raw: unknown): ParseClientMessageResult {
  let input: unknown = raw;
  if (typeof raw === 'string') {
    try {
      input = JSON.parse(raw);
    } catch {
      return { ok: false, error: '不是合法的 JSON' };
    }
  }
  if (!isObj(input)) return { ok: false, error: '消息必须是 JSON 对象' };
  const r = input;
  const type = r.type;
  if (!isStr(type)) return { ok: false, error: '缺少消息类型 type' };

  const seq: unknown = r.seq;
  const at: unknown = r.at;
  if (!isInt(seq) || seq < 0) return { ok: false, error: 'seq 必须是非负整数' };
  if (!isNum(at) || at < 0) return { ok: false, error: 'at 必须是非负时间戳' };
  if (r.v !== undefined && r.v !== PROTOCOL_VERSION) {
    return { ok: false, error: `不支持的协议版本 ${String(r.v)}（当前 ${PROTOCOL_VERSION}）` };
  }
  const env = { v: PROTOCOL_VERSION, seq, at };

  switch (type) {
    case 'create': {
      const name = readName(r.name);
      const playerToken = readToken(r.playerToken);
      if (!name) return { ok: false, error: `name 必须是 1–${MAX_NAME_LEN} 个字符` };
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      const msg: CreateMessage = { ...env, type: 'create', name, playerToken };
      if (r.roomCode !== undefined) {
        const code = readRoomCode(r.roomCode);
        if (!code) return { ok: false, error: 'roomCode 必须是 6 位字母数字' };
        msg.roomCode = code;
      }
      if (r.seed !== undefined) {
        if (!isNum(r.seed)) return { ok: false, error: 'seed 必须是数字' };
        msg.seed = Math.trunc(r.seed) >>> 0;
      }
      if (r.difficulty !== undefined) {
        if (r.difficulty !== 'real' && r.difficulty !== 'normal' && r.difficulty !== 'casual') {
          return { ok: false, error: 'difficulty 必须是 real / normal / casual' };
        }
        msg.difficulty = r.difficulty;
      }
      if (r.spectateToken !== undefined) {
        const t = readToken(r.spectateToken);
        if (!t) return { ok: false, error: 'spectateToken 非法' };
        msg.spectateToken = t;
      }
      return { ok: true, message: msg };
    }
    case 'join': {
      const roomCode = readRoomCode(r.roomCode);
      const name = readName(r.name);
      const playerToken = readToken(r.playerToken);
      if (!roomCode) return { ok: false, error: 'roomCode 必须是 6 位字母数字' };
      if (!name) return { ok: false, error: `name 必须是 1–${MAX_NAME_LEN} 个字符` };
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      return { ok: true, message: { ...env, type: 'join', roomCode, name, playerToken } };
    }
    case 'ready': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      if (typeof r.ready !== 'boolean') return { ok: false, error: 'ready 必须是布尔值' };
      return { ok: true, message: { ...env, type: 'ready', playerToken, ready: r.ready } };
    }
    case 'resume': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      if (!isInt(r.lastSeq) || r.lastSeq < 0) return { ok: false, error: 'lastSeq 必须是非负整数' };
      const msg: ResumeMessage = { ...env, type: 'resume', playerToken, lastSeq: r.lastSeq };
      if (r.roomCode !== undefined) {
        const rc = readRoomCode(r.roomCode);
        if (!rc) return { ok: false, error: 'roomCode 必须是 6 位字母数字' };
        msg.roomCode = rc;
      }
      return { ok: true, message: msg };
    }
    case 'spectate': {
      const roomCode = readRoomCode(r.roomCode);
      if (!roomCode) return { ok: false, error: 'roomCode 必须是 6 位字母数字' };
      const msg: SpectateMessage = { ...env, type: 'spectate', roomCode };
      if (r.spectateToken !== undefined) {
        const t = readToken(r.spectateToken);
        if (!t) return { ok: false, error: 'spectateToken 非法' };
        msg.spectateToken = t;
      }
      return { ok: true, message: msg };
    }
    case 'placeCue': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      if (!isNum(r.x) || !isNum(r.z)) return { ok: false, error: 'x / z 必须是有限数字' };
      return { ok: true, message: { ...env, type: 'placeCue', playerToken, x: r.x, z: r.z } };
    }
    case 'nominate': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      if (r.ballId !== null && !isStr(r.ballId)) return { ok: false, error: 'ballId 必须是字符串或 null' };
      return { ok: true, message: { ...env, type: 'nominate', playerToken, ballId: r.ballId } };
    }
    case 'shot': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      const shot = readShot(r.shot);
      if (typeof shot === 'string') return { ok: false, error: shot };
      const msg: ShotMessage = { ...env, type: 'shot', playerToken, shot };
      if (r.placement !== undefined) {
        if (!isObj(r.placement) || !isNum(r.placement.x) || !isNum(r.placement.z)) {
          return { ok: false, error: 'placement 必须是 { x, z }' };
        }
        msg.placement = { x: r.placement.x, z: r.placement.z };
      }
      if (r.nomination !== undefined) {
        if (r.nomination !== null && !isStr(r.nomination)) return { ok: false, error: 'nomination 必须是字符串或 null' };
        msg.nomination = r.nomination;
      }
      return { ok: true, message: msg };
    }
    case 'foulChoice': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      const c = r.choice;
      if (c !== 'playOn' && c !== 'replay' && c !== 'callMiss') {
        return { ok: false, error: 'choice 必须是 playOn / replay / callMiss' };
      }
      return { ok: true, message: { ...env, type: 'foulChoice', playerToken, choice: c } };
    }
    case 'concede':
    case 'leave':
    case 'rematchRequest':
    case 'rematchAccept': {
      const playerToken = readToken(r.playerToken);
      if (!playerToken) return { ok: false, error: 'playerToken 非法' };
      return { ok: true, message: { ...env, type, playerToken } };
    }
    case 'ping': {
      const msg: PingMessage = { ...env, type: 'ping' };
      if (r.playerToken !== undefined) {
        const t = readToken(r.playerToken);
        if (!t) return { ok: false, error: 'playerToken 非法' };
        msg.playerToken = t;
      }
      return { ok: true, message: msg };
    }
    default:
      return { ok: false, error: `未知消息类型 ${String(type)}` };
  }
}

/** 类型守卫：运行时校验通过才返回 true */
export function isClientMessage(raw: unknown): raw is ClientMessage {
  return parseClientMessage(raw).ok;
}

/** 线上序列化：统一 JSON（所有消息都保证可 JSON 往返） */
export function serialize(msg: ServerMessage | ClientMessage): string {
  return JSON.stringify(msg);
}
