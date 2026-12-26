/* ════════════ 11 · 房间状态归约（T10） ════════════
   好友房 + 观战的纯逻辑内核：浏览器与 Node 服务端共用同一个 reducer（D2）。
   零 DOM / 零 Node API / 零 Date.now / 零随机全局状态：所有时间由 ctx.at 传入，
   所有随机由 state.seed 驱动的带种子 PRNG 产生 → 同一初始状态 + 同一动作序列必得同一 RoomState。

   裁判逻辑一律复用 src/core/rules.ts 的纯函数（applyShotResult / respotPendingColours /
   updateMissCounts / applyManualMiss / isManualMissEligible / nominateFreeBall /
   replayFrameAfterMiss / concede / clampToD / spotFree），本文件不重复实现裁判规则。
   唯一入口：reduceRoom(state, action, ctx) → { state, effects }，effects 是要发出的 ServerMessage[]；
   每条消息带 to（Audience）与单调递增 seq，调用方负责按 to 路由。

   一杆的流程（服务端权威）：
     校验身份/回合/seq/手中球 → 可选申报自由球 → simulateShot → applyShotResult
     → respotPendingColours → updateMissCounts（机械 Miss / 三连判负）
     → 若犯规且符合手动 Miss 条件，挂起 pendingMiss 等对手 foulChoice（playOn / replay / callMiss）。 */

import { makeRng } from './ai';
import { simulateShot } from './physics';
import type { DifficultyName, Shot, ShotEvent, ShotResult } from './physics';
import {
  applyManualMiss,
  applyShotResult,
  clampToD,
  cloneFrame,
  concede as concedeFrame,
  isManualMissEligible,
  newFrame,
  nominateFreeBall,
  replayFrameAfterMiss,
  respotPendingColours,
  spotFree,
  updateMissCounts,
} from './rules';
import type { BallPosition, Frame, PlayerIndex, RuleEvent } from './rules';
import { initialLayout } from './table';
import type { BallLayout, Vec2 } from './table';
import {
  PROTOCOL_VERSION,
  buildInviteLink,
  generateRoomCode,
  isRoomCode,
  normalizeShot,
} from './protocol';
import type {
  Audience,
  ClientMessage,
  CompactShotResult,
  ErrorCode,
  LeaveMessage,
  LobbyMessage,
  OverReason,
  PublicLastShot,
  PublicPendingMiss,
  PublicPlayerInfo,
  PublicRoomState,
  RoomPhase,
  ServerMessage,
  ServerMessageBody,
  SpectateView,
  StartedMessage,
  TurnMessage,
} from './protocol';

export { buildInviteLink, generateRoomCode, isRoomCode };

/* ── 类型 ───────────────────────────────────────────────── */

export interface RoomPlayer {
  id: PlayerIndex;
  token: string;
  name: string;
  ready: boolean;
  connected: boolean;
}

/** 一杆打完后的摆位与 frame（snapshots[0] 为开局，之后每杆追加一条） */
export interface ShotSnapshot {
  balls: BallLayout[];
  frame: Frame;
}

/** 最近一杆的完整记录（供广播与手动 Miss 重算） */
export interface LastShotRecord {
  shotSeq: number;
  index: number;
  by: PlayerIndex;
  shot: Shot;
  compact: CompactShotResult;
  ruleEvents: RuleEvent[];
  respotPositions: Record<string, Vec2>;
}

/** 等待对手做 Miss / 手动 Miss 选择的状态 */
export interface PendingMissState {
  offender: PlayerIndex;
  chooser: PlayerIndex;
  /** true = 对手手动判的 Miss（先 callMiss 再选）；false = 机械 Miss */
  manual: boolean;
  /** 当前（或将达到）的连续 Miss 次数 */
  consecutive: number;
  points: number;
  reason: string | null;
  shotSeq: number;
}

/** 出杆前快照（Miss 重打回滚用）：母球已按手中球规则落位，frame 是出杆时的真实状态 */
export interface PreShotState {
  balls: BallLayout[];
  frame: Frame;
  missCounts: [number, number];
}

export interface RoomState {
  roomCode: string;
  phase: RoomPhase;
  difficulty: DifficultyName;
  /** 第几局（rematch 后 +1；用于确定性开球方） */
  gameNo: number;
  players: [RoomPlayer | null, RoomPlayer | null];
  turn: PlayerIndex;
  frame: Frame;
  balls: BallLayout[];
  /** 服务端广播消息的最新 seq（权威状态版本） */
  seq: number;
  shotCount: number;
  /** 最近一次被接受的 shot 消息的客户端 seq（展示/兼容用） */
  lastShotSeq: number;
  /** 每个座位最近一次被接受的 shot 客户端 seq（按玩家分别做重复/过期判定：
      两名玩家的连接各自从 1 递增，若共用一个房间级值必然互相撞车） */
  lastShotSeqByPlayer: [number, number];
  lastShot: LastShotRecord | null;
  missCounts: [number, number];
  pendingMiss: PendingMissState | null;
  preShot: PreShotState | null;
  snapshots: ShotSnapshot[];
  /** 手中球是否已由 placeCue / shot.placement 落位 */
  cuePlaced: boolean;
  spectators: number;
  rematch: [boolean, boolean];
  winner: PlayerIndex | null;
  overReason: OverReason | null;
  /** 房间种子：房间码、开球方、重赛开球方都由它确定性派生 */
  seed: number;
  /** 可选观战令牌；配置后 spectate 必须带上它 */
  spectateToken: string | null;
}

export interface ReduceContext {
  /** 调用方传入的时间戳（reducer 不读时钟） */
  at: number;
  /** 发送方所属受众（用于定向回包：created / joined / snapshot / state / error / pong）；省略则 'all' */
  to?: Audience;
  /** create 未指定 seed 时的默认种子 */
  seed?: number;
}

export interface ReduceResult {
  state: RoomState;
  effects: ServerMessage[];
}

/** 仅服务端可触发的内部动作（客户端不可发送；parseClientMessage 会拒绝 type='disconnect'） */
export interface DisconnectAction {
  type: 'disconnect';
  playerToken: string;
  seq?: number;
  at?: number;
}

export type RoomAction = ClientMessage | DisconnectAction;

/* ── 常量与小工具 ───────────────────────────────────────── */

const DIFFICULTIES: readonly DifficultyName[] = ['real', 'normal', 'casual'];
const COLOUR_IDS = new Set(['yellow', 'green', 'brown', 'blue', 'pink', 'black']);
const EXIT_NAMES: Record<PlayerIndex, string> = { 0: '甲', 1: '乙' };

const other = (p: PlayerIndex): PlayerIndex => (p === 0 ? 1 : 0);

function cloneBalls(balls: readonly BallLayout[]): BallLayout[] {
  return balls.map(b => ({ ...b }));
}

function asPositions(balls: readonly BallLayout[]): BallPosition[] {
  return balls.map(b => ({ id: b.id, x: b.x, z: b.z, onTable: b.onTable !== false }));
}

function cloneCounts(c: readonly [number, number]): [number, number] {
  return [c[0] || 0, c[1] || 0];
}

/** 确定性开球方：由 seed 与局号派生（同 seed 同局号必得同一方） */
export function breakerFor(seed: number, gameNo: number): PlayerIndex {
  const s = (seed ^ Math.imul(gameNo + 1, 0x9e3779b1)) >>> 0;
  return (makeRng(s)() < 0.5 ? 0 : 1) as PlayerIndex;
}

/** 房间内需要随机时（AI 对手等）用的确定性 PRNG：由房间种子 + 当前杆数派生，不碰全局随机 */
export function roomRng(state: Pick<RoomState, 'seed' | 'shotCount' | 'gameNo'>): () => number {
  const seed = (state.seed ^ Math.imul(state.gameNo + 1, 0x9e3779b1) ^ Math.imul(state.shotCount + 1, 0x85ebca6b)) >>> 0;
  return makeRng(seed);
}

/** 合法自由球申报：必须是彩球，且不能是当前真正的 ball on 本身（清彩阶段） */
function validNomination(frame: Frame, ballId: string | null): ballId is string {
  if (!ballId || !COLOUR_IDS.has(ballId)) return false;
  if (frame.ballOn === ballId) return false;
  return true;
}

function nameOk(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 24;
}

/** 出杆结果 → 可 JSON 往返的精简结果（cushionContacts 转数组，不带 Float32Array 的 track） */
export function compactShotResult(res: ShotResult): CompactShotResult {
  const finalPositions: Record<string, Vec2> = {};
  for (const id of Object.keys(res.finalPositions || {})) {
    finalPositions[id] = { x: res.finalPositions[id].x, z: res.finalPositions[id].z };
  }
  const pottedAt: Record<string, number> = {};
  for (const id of Object.keys(res.pottedAt || {})) pottedAt[id] = res.pottedAt[id];
  const pocketOf: Record<string, string> = {};
  for (const id of Object.keys(res.pocketOf || {})) pocketOf[id] = res.pocketOf[id];
  const events: ShotEvent[] = (res.events || []).map(e => ({ ...e }));
  return {
    shot: normalizeShot(res.shot),
    firstContact: res.firstContact ?? null,
    cushionContacts: Array.isArray(res.cushionContacts) ? res.cushionContacts.slice() : [...(res.cushionContacts || [])],
    potted: (res.potted || []).slice(),
    offTable: (res.offTable || []).slice(),
    finalPositions,
    pottedAt,
    pocketOf,
    durationMs: res.durationMs || 0,
    events,
    foulHints: (res.foulHints || []).slice(),
  };
}

/** 把物理结果落到球位上：在 finalPositions 里的球按终位放到台面，原本在台却不在终位的球离台 */
function moveBallsToFinal(balls: readonly BallLayout[], res: ShotResult): BallLayout[] {
  const wasOn = new Set(balls.filter(b => b.onTable !== false).map(b => b.id));
  return balls.map(b => {
    const fp = res.finalPositions[b.id];
    if (fp) return { ...b, x: fp.x, z: fp.z, onTable: true };
    if (wasOn.has(b.id)) return { ...b, onTable: false };
    return { ...b };
  });
}

/** 重摆待回点的彩球，返回新 frame、新球位，以及被挪动的彩球终位 */
function applyRespot(
  frame: Frame,
  ballsAfterMove: readonly BallLayout[],
): { frame: Frame; balls: BallLayout[]; respotPositions: Record<string, Vec2> } {
  const r = respotPendingColours(frame, ballsAfterMove);
  const respotPositions: Record<string, Vec2> = {};
  const balls = ballsAfterMove.map(b => {
    const o = r.balls.find(x => x.id === b.id);
    if (!o) return { ...b };
    const onTable = o.onTable !== false;
    if (o.x !== b.x || o.z !== b.z || onTable !== (b.onTable !== false)) {
      respotPositions[b.id] = { x: o.x, z: o.z };
    }
    return { ...b, x: o.x, z: o.z, onTable };
  });
  return { frame: r.frame, balls, respotPositions };
}

/* ── 初始化 ─────────────────────────────────────────────── */

export function initialRoomState(opts?: { seed?: number; difficulty?: DifficultyName }): RoomState {
  return {
    roomCode: '',
    phase: 'lobby',
    difficulty: opts && opts.difficulty ? opts.difficulty : 'real',
    gameNo: 0,
    players: [null, null],
    turn: 0,
    frame: newFrame(),
    balls: initialLayout().map(b => ({ ...b })),
    seq: 0,
    shotCount: 0,
    lastShotSeq: 0,
    lastShotSeqByPlayer: [0, 0],
    lastShot: null,
    missCounts: [0, 0],
    pendingMiss: null,
    preShot: null,
    snapshots: [],
    cuePlaced: false,
    spectators: 0,
    rematch: [false, false],
    winner: null,
    overReason: null,
    seed: opts && opts.seed != null ? opts.seed >>> 0 : 1,
    spectateToken: null,
  };
}

/* ── 公开视图（不泄露任何令牌） ─────────────────────────── */

export function publicState(state: RoomState): PublicRoomState {
  const players: [PublicPlayerInfo | null, PublicPlayerInfo | null] = [null, null];
  for (const i of [0, 1] as const) {
    const p = state.players[i];
    if (!p) continue;
    players[i] = {
      id: i,
      name: p.name,
      ready: p.ready,
      connected: p.connected,
      score: state.frame.players[i].score,
      break: state.frame.players[i].break,
    };
  }
  const pm = state.pendingMiss;
  const pendingMiss: PublicPendingMiss | null = pm ? {
    offender: pm.offender,
    chooser: pm.chooser,
    manual: pm.manual,
    consecutive: pm.consecutive,
    points: pm.points,
    reason: pm.reason,
    shotSeq: pm.shotSeq,
  } : null;
  const ls = state.lastShot;
  const lastShot: PublicLastShot | null = ls ? {
    shotSeq: ls.shotSeq,
    index: ls.index,
    by: ls.by,
    shot: normalizeShot(ls.shot),
    result: compactShotResultFromCompact(ls.compact),
  } : null;
  return {
    protocol: PROTOCOL_VERSION,
    roomCode: state.roomCode,
    phase: state.phase,
    difficulty: state.difficulty,
    gameNo: state.gameNo,
    players,
    turn: state.turn,
    frame: cloneFrame(state.frame),
    balls: cloneBalls(state.balls),
    seq: state.seq,
    shotCount: state.shotCount,
    lastShotSeq: state.lastShotSeq,
    lastShot,
    missCount: cloneCounts(state.missCounts),
    pendingMiss,
    cuePlaced: state.cuePlaced,
    spectators: state.spectators,
    rematch: [state.rematch[0], state.rematch[1]],
    winner: state.winner,
    overReason: state.overReason,
    snapshotCount: state.snapshots.length,
  };
}

function compactShotResultFromCompact(c: CompactShotResult): CompactShotResult {
  const finalPositions: Record<string, Vec2> = {};
  for (const id of Object.keys(c.finalPositions || {})) {
    finalPositions[id] = { x: c.finalPositions[id].x, z: c.finalPositions[id].z };
  }
  return {
    shot: normalizeShot(c.shot),
    firstContact: c.firstContact ?? null,
    cushionContacts: c.cushionContacts.slice(),
    potted: c.potted.slice(),
    offTable: c.offTable.slice(),
    finalPositions,
    pottedAt: { ...c.pottedAt },
    pocketOf: { ...c.pocketOf },
    durationMs: c.durationMs,
    events: c.events.map(e => ({ ...e })),
    foulHints: c.foulHints.slice(),
  };
}

/** 观战只读视图（公开状态 + readOnly 标记） */
export function spectateView(state: RoomState): SpectateView {
  return { ...publicState(state), readOnly: true };
}

/** 按令牌找玩家（T11 用来把连接映射到座位）；找不到或观战令牌返回 null */
export function playerByToken(state: RoomState, token: string): PlayerIndex | null {
  for (const i of [0, 1] as const) {
    const p = state.players[i];
    if (p && p.token === token) return i;
  }
  return null;
}

type Identity = { kind: 'player'; id: PlayerIndex } | { kind: 'spectator' } | { kind: 'none' };

function identify(state: RoomState, token: unknown): Identity {
  if (typeof token !== 'string' || !token) return { kind: 'none' };
  const id = playerByToken(state, token);
  if (id !== null) return { kind: 'player', id };
  if (state.spectateToken && state.spectateToken === token) return { kind: 'spectator' };
  return { kind: 'none' };
}

/* ── 发送工具 ───────────────────────────────────────────── */

interface EmitResult {
  state: RoomState;
  msg: ServerMessage;
}

/** 生成一条服务端消息：bump=true 时 state.seq 递增（状态变更类消息）；否则沿用当前 seq（只读回包） */
function emit(
  state: RoomState,
  body: ServerMessageBody,
  ctx: ReduceContext,
  to: Audience,
  bump = true,
): EmitResult {
  const seq = bump ? state.seq + 1 : state.seq;
  const next = bump ? { ...state, seq } : state;
  const msg = { v: PROTOCOL_VERSION, seq, at: ctx.at, to, ...body } as ServerMessage;
  return { state: next, msg };
}

function fail(
  state: RoomState,
  ctx: ReduceContext,
  code: ErrorCode,
  message: string,
  refSeq?: number,
): ReduceResult {
  const msg: ServerMessage = {
    v: PROTOCOL_VERSION,
    seq: state.seq,
    at: ctx.at,
    to: ctx.to ?? 'all',
    type: 'error',
    code,
    message,
    ...(refSeq !== undefined ? { refSeq } : {}),
  };
  return { state, effects: [msg] };
}

function lobbyBody(state: RoomState): Omit<LobbyMessage, 'v' | 'seq' | 'at' | 'to'> {
  return {
    type: 'lobby',
    roomCode: state.roomCode,
    phase: state.phase,
    players: publicState(state).players,
  };
}

type TurnBody = Omit<TurnMessage, keyof ServerMessageEnvelope | 'type'> & {
  type: 'turn';
  replay?: boolean;
  cuePos?: Vec2;
};
type ServerMessageEnvelope = { v: number; seq: number; at: number; to: Audience };

function turnBody(state: RoomState, extra?: { replay?: boolean; cuePos?: Vec2 }): TurnBody {
  const f = state.frame;
  const body: TurnBody = {
    type: 'turn',
    player: f.turn,
    ballOn: f.ballOn,
    handInHand: f.handInHand,
    freeBall: f.freeBall,
    freeBallNominee: f.freeBallNominee ?? null,
    missCount: cloneCounts(state.missCounts),
    pendingMiss: state.pendingMiss !== null,
    cuePlaced: state.cuePlaced,
    frameOver: f.over,
  };
  if (extra && extra.replay) body.replay = true;
  if (extra && extra.cuePos) body.cuePos = { x: extra.cuePos.x, z: extra.cuePos.z };
  return body;
}

/* ── 新一局（start / rematch 共用） ─────────────────────── */

function freshGame(state: RoomState): { state: RoomState; breaker: PlayerIndex } {
  const names: [string, string] = [
    state.players[0] ? state.players[0].name : EXIT_NAMES[0],
    state.players[1] ? state.players[1].name : EXIT_NAMES[1],
  ];
  const gameNo = state.gameNo + 1;
  const breaker = breakerFor(state.seed, gameNo);
  const frame = newFrame({ a: names[0], b: names[1] });
  frame.turn = breaker;
  const balls = initialLayout().map(b => ({ ...b }));
  const next: RoomState = {
    ...state,
    phase: 'playing',
    gameNo,
    turn: breaker,
    frame,
    balls,
    shotCount: 0,
    lastShotSeq: 0,
    lastShotSeqByPlayer: [0, 0],
    lastShot: null,
    missCounts: [0, 0],
    pendingMiss: null,
    preShot: null,
    snapshots: [{ balls: cloneBalls(balls), frame: cloneFrame(frame) }],
    cuePlaced: false,
    rematch: [false, false],
    winner: null,
    overReason: null,
  };
  return { state: next, breaker };
}

/* ── 出杆结算（核心） ───────────────────────────────────── */

interface SettledShot {
  /** 出杆前（含手中球落位后）的球位 */
  layout: readonly BallLayout[];
  frameForShot: Frame;
  res: ShotResult;
  /** 出杆前 frame.turn */
  offender: PlayerIndex;
  frame: Frame;
  balls: BallLayout[];
  ruleEvents: RuleEvent[];
  respotPositions: Record<string, Vec2>;
  missCounts: [number, number];
  miss: boolean;
  missFrameOver: boolean;
}

/**
 * 一杆的纯结算：物理 → 裁判 → 回点 → Miss 计数。
 * 不碰 state；nomination 已校验并应用到 frameForShot。供 shot 与 foulChoice(callMiss) 复用。
 */
function settleShot(
  frameForShot: Frame,
  layout: readonly BallLayout[],
  shot: Shot,
  difficulty: DifficultyName,
  missCountsBefore: readonly [number, number],
): SettledShot {
  const offender = frameForShot.turn;
  const preLayout = asPositions(layout);
  const res = simulateShot(layout.map(b => ({ ...b })), shot, { difficulty });
  const judged = applyShotResult(frameForShot, res, preLayout);
  const moved = moveBallsToFinal(layout, res);
  const resp = applyRespot(judged.frame, moved);
  const missOut = updateMissCounts(frameForShot, resp.frame, res, preLayout, missCountsBefore);

  const ruleEvents: RuleEvent[] = judged.events.map(e => ({ ...e }));
  if (missOut.miss) {
    const missEv: RuleEvent = {
      type: 'miss',
      by: offender,
      player: other(offender),
      count: missOut.missCounts[offender],
      manual: false,
    };
    const at = ruleEvents.findIndex(e => e.type === 'frameOver');
    if (at >= 0) ruleEvents.splice(at, 0, missEv);
    else ruleEvents.push(missEv);
  }
  if (missOut.frameOver && !ruleEvents.some(e => e.type === 'frameOver')) {
    ruleEvents.push({ type: 'frameOver', winner: other(offender) });
  }

  return {
    layout,
    frameForShot,
    res,
    offender,
    frame: missOut.frame,
    balls: resp.balls,
    ruleEvents,
    respotPositions: resp.respotPositions,
    missCounts: cloneCounts(missOut.missCounts),
    miss: missOut.miss,
    missFrameOver: missOut.frameOver,
  };
}

/* ── 各动作的归约 ───────────────────────────────────────── */

function handleCreate(state: RoomState, msg: Extract<ClientMessage, { type: 'create' }>, ctx: ReduceContext): ReduceResult {
  if (state.roomCode) return fail(state, ctx, 'room_exists', '房间已存在，不能再 create');
  if (!nameOk(msg.name)) return fail(state, ctx, 'bad_message', 'name 非法', msg.seq);
  if (typeof msg.playerToken !== 'string' || !msg.playerToken || msg.playerToken.length > 128) {
    return fail(state, ctx, 'bad_token', 'playerToken 非法', msg.seq);
  }
  if (msg.spectateToken !== undefined && msg.spectateToken === msg.playerToken) {
    return fail(state, ctx, 'token_taken', 'playerToken 与 spectateToken 不能相同', msg.seq);
  }
  const difficulty: DifficultyName = msg.difficulty && DIFFICULTIES.includes(msg.difficulty) ? msg.difficulty : state.difficulty;
  const seed = msg.seed != null ? msg.seed >>> 0 : (ctx.seed != null ? ctx.seed >>> 0 : state.seed);
  const code = msg.roomCode != null ? msg.roomCode.toUpperCase() : generateRoomCode(makeRng((seed ^ 0x5bd1e995) >>> 0));
  if (!isRoomCode(code)) return fail(state, ctx, 'bad_room_code', 'roomCode 必须是 6 位字母数字', msg.seq);
  const name = msg.name.trim();
  const p0: RoomPlayer = { id: 0, token: msg.playerToken, name, ready: false, connected: true };
  const frame = newFrame({ a: name, b: EXIT_NAMES[1] });
  let s: RoomState = {
    ...state,
    roomCode: code,
    phase: 'lobby',
    difficulty,
    gameNo: 0,
    players: [p0, null],
    turn: 0,
    frame,
    balls: initialLayout().map(b => ({ ...b })),
    seq: state.seq,
    shotCount: 0,
    lastShotSeq: 0,
    lastShotSeqByPlayer: [0, 0],
    lastShot: null,
    missCounts: [0, 0],
    pendingMiss: null,
    preShot: null,
    snapshots: [],
    cuePlaced: false,
    spectators: 0,
    rematch: [false, false],
    winner: null,
    overReason: null,
    seed,
    spectateToken: msg.spectateToken ?? null,
  };
  const effects: ServerMessage[] = [];
  const to = ctx.to ?? 'all';
  const e1 = emit(s, {
    type: 'created',
    roomCode: code,
    playerId: 0,
    difficulty,
    player: publicState(s).players[0] as PublicPlayerInfo,
  }, ctx, to);
  s = e1.state;
  effects.push(e1.msg);
  const e2 = emit(s, lobbyBody(s), ctx, 'all');
  s = e2.state;
  effects.push(e2.msg);
  return { state: s, effects };
}

function handleJoin(state: RoomState, msg: Extract<ClientMessage, { type: 'join' }>, ctx: ReduceContext): ReduceResult {
  if (!state.roomCode || state.roomCode !== msg.roomCode) return fail(state, ctx, 'no_room', '房间不存在', msg.seq);
  if (!nameOk(msg.name)) return fail(state, ctx, 'bad_message', 'name 非法', msg.seq);
  if (state.phase !== 'lobby') return fail(state, ctx, 'room_started', '对局已开始，不能再加入', msg.seq);
  if (identify(state, msg.playerToken).kind !== 'none') {
    return fail(state, ctx, 'token_taken', '该令牌已在房间中', msg.seq);
  }
  if (state.spectateToken && msg.playerToken === state.spectateToken) {
    return fail(state, ctx, 'token_taken', '观战令牌不能当玩家令牌', msg.seq);
  }
  const slot: PlayerIndex = state.players[0] ? 1 : 0;
  if (state.players[slot]) return fail(state, ctx, 'room_full', '房间已满', msg.seq);

  const name = msg.name.trim();
  const player: RoomPlayer = { id: slot, token: msg.playerToken, name, ready: false, connected: true };
  const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
  players[slot] = player;
  const frame = cloneFrame(state.frame);
  frame.players[slot].name = name;
  let s: RoomState = { ...state, players, frame };
  const effects: ServerMessage[] = [];
  const e1 = emit(s, {
    type: 'joined',
    roomCode: s.roomCode,
    playerId: slot,
    players: publicState(s).players,
  }, ctx, ctx.to ?? 'all');
  s = e1.state;
  effects.push(e1.msg);
  const e2 = emit(s, lobbyBody(s), ctx, 'all');
  s = e2.state;
  effects.push(e2.msg);
  return { state: s, effects };
}

function handleReady(state: RoomState, msg: Extract<ClientMessage, { type: 'ready' }>, ctx: ReduceContext): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq);
  if (state.phase !== 'lobby') return fail(state, ctx, 'wrong_phase', '只有大厅阶段可以 ready', msg.seq);
  const id = who.id;
  const cur = state.players[id] as RoomPlayer;
  const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
  players[id] = { ...cur, ready: msg.ready, connected: true };
  let s: RoomState = { ...state, players };
  const effects: ServerMessage[] = [];
  const e1 = emit(s, lobbyBody(s), ctx, 'all');
  s = e1.state;
  effects.push(e1.msg);

  const both = !!(s.players[0] && s.players[1] && s.players[0].ready && s.players[1].ready);
  if (both) {
    const fresh = freshGame(s);
    s = fresh.state;
    const started: Omit<StartedMessage, keyof ServerMessageEnvelope> = {
      type: 'started',
      roomCode: s.roomCode,
      gameNo: s.gameNo,
      breaker: fresh.breaker,
      difficulty: s.difficulty,
      frame: cloneFrame(s.frame),
      balls: cloneBalls(s.balls),
    };
    const e2 = emit(s, started, ctx, 'all');
    s = e2.state;
    effects.push(e2.msg);
  }
  return { state: s, effects };
}

function authFail(state: RoomState, ctx: ReduceContext, who: Identity, refSeq?: number, action = '该操作'): ReduceResult {
  if (who.kind === 'spectator') return fail(state, ctx, 'read_only', `观战者只读，不能${action}`, refSeq);
  return fail(state, ctx, 'bad_token', '玩家令牌无效', refSeq);
}

function handleResume(state: RoomState, msg: Extract<ClientMessage, { type: 'resume' }>, ctx: ReduceContext): ReduceResult {
  if (!state.roomCode) return fail(state, ctx, 'no_room', '房间不存在', msg.seq);
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') {
    return fail(state, ctx, 'bad_token', '玩家令牌无效，无法恢复', msg.seq);
  }
  const id = who.id;
  const cur = state.players[id] as RoomPlayer;
  // 恢复连接：客户端重新连上后 sendSeq 可能从头计数（刷新页面 → 新 NetClient），
  // 因此把这个座位的客户端 seq 下限归零，避免后续出杆被误判 stale_seq。
  let s: RoomState = {
    ...state,
    lastShotSeqByPlayer: [
      id === 0 ? 0 : state.lastShotSeqByPlayer[0],
      id === 1 ? 0 : state.lastShotSeqByPlayer[1],
    ],
  };
  const effects: ServerMessage[] = [];
  if (!cur.connected) {
    const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
    players[id] = { ...cur, connected: true };
    s = { ...s, players };
    const e = emit(s, { type: 'presence', playerId: id, connected: true }, ctx, 'all');
    s = e.state;
    effects.push(e.msg);
  }
  const upToDate = msg.lastSeq === s.seq;
  const e2 = emit(s, {
    type: 'snapshot',
    playerId: id,
    lastSeq: msg.lastSeq,
    upToDate,
    state: publicState(s),
  }, ctx, ctx.to ?? id, false);
  effects.push(e2.msg);
  return { state: s, effects };
}

function handleSpectate(state: RoomState, msg: Extract<ClientMessage, { type: 'spectate' }>, ctx: ReduceContext): ReduceResult {
  if (!state.roomCode || state.roomCode !== msg.roomCode) return fail(state, ctx, 'no_room', '房间不存在', msg.seq);
  if (state.spectateToken) {
    // 房间配了观战令牌：必须匹配（玩家令牌也不算观战）
    if (msg.spectateToken !== state.spectateToken) return fail(state, ctx, 'bad_token', '观战令牌无效', msg.seq);
  } else if (msg.spectateToken !== undefined) {
    // 没配观战令牌时，带了不认识的令牌就拒绝，避免把玩家令牌误当观战凭证
    return fail(state, ctx, 'bad_token', '该房间观战不需要令牌', msg.seq);
  }
  const s: RoomState = { ...state, spectators: state.spectators + 1 };
  const e = emit(s, { type: 'state', state: publicState(s), readOnly: true }, ctx, ctx.to ?? 'spectator', false);
  return { state: s, effects: [e.msg] };
}

function handleDisconnect(state: RoomState, msg: DisconnectAction, ctx: ReduceContext): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return fail(state, ctx, 'bad_token', '玩家令牌无效');
  const id = who.id;
  const cur = state.players[id] as RoomPlayer;
  if (!cur.connected) return { state, effects: [] };
  const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
  players[id] = { ...cur, connected: false };
  let s: RoomState = { ...state, players };
  const e = emit(s, { type: 'presence', playerId: id, connected: false }, ctx, 'all');
  s = e.state;
  return { state: s, effects: [e.msg] };
}

function handleLeave(state: RoomState, msg: LeaveMessage | Extract<ClientMessage, { type: 'leave' }>, ctx: ReduceContext): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '离开');
  const id = who.id;
  const cur = state.players[id] as RoomPlayer;
  const effects: ServerMessage[] = [];
  let s = state;
  const push = (body: ServerMessageBody, to: Audience): void => {
    const e = emit(s, body, ctx, to);
    s = e.state;
    effects.push(e.msg);
  };

  if (state.phase === 'lobby') {
    const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
    players[id] = null;
    s = { ...s, players };
    push({ type: 'left', playerId: id, name: cur.name, forfeited: false, winner: null }, ctx.to ?? 'all');
    if (s.roomCode) push(lobbyBody(s), 'all');
    return { state: s, effects };
  }

  if (state.phase === 'playing') {
    const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
    players[id] = { ...cur, connected: false };
    const frame = cloneFrame(state.frame);
    const winner = other(id);
    frame.over = true;
    frame.phase = 'over';
    frame.winner = winner;
    s = {
      ...s,
      players,
      frame,
      phase: 'over',
      winner,
      overReason: 'left',
      pendingMiss: null,
      preShot: null,
      rematch: [false, false],
    };
    push({ type: 'left', playerId: id, name: cur.name, forfeited: true, winner }, ctx.to ?? 'all');
    push({
      type: 'frameOver',
      winner,
      reason: 'left',
      scores: [frame.players[0].score, frame.players[1].score],
    }, 'all');
    return { state: s, effects };
  }

  // 已结束：只标记离线
  const players: [RoomPlayer | null, RoomPlayer | null] = [state.players[0], state.players[1]];
  players[id] = { ...cur, connected: false };
  s = { ...s, players };
  push({ type: 'left', playerId: id, name: cur.name, forfeited: false, winner: null }, ctx.to ?? 'all');
  return { state: s, effects };
}

function handlePlaceCue(
  state: RoomState,
  msg: Extract<ClientMessage, { type: 'placeCue' }>,
  ctx: ReduceContext,
): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '放置母球');
  const id = who.id;
  if (state.phase !== 'playing' || state.frame.over) return fail(state, ctx, 'wrong_phase', '当前不在对局中', msg.seq);
  if (state.pendingMiss) return fail(state, ctx, 'pending_miss', '等待 Miss 选择，暂不能操作', msg.seq);
  if (state.frame.turn !== id) return fail(state, ctx, 'not_your_turn', '还没轮到你', msg.seq);
  if (!state.frame.handInHand) return fail(state, ctx, 'not_in_hand', '当前不是手中球', msg.seq);
  if (state.cuePlaced) return fail(state, ctx, 'not_allowed', '母球已经放好', msg.seq);

  const p = clampToD(msg.x, msg.z);
  if (!spotFree(p.x, p.z, asPositions(state.balls), 'cue')) {
    return fail(state, ctx, 'cue_overlap', '该位置与其他球重叠', msg.seq);
  }
  const balls = state.balls.map(b => (b.id === 'cue'
    ? { ...b, x: p.x, z: p.z, onTable: true }
    : { ...b }));
  // 落位意味着选择「就在这儿打」：之前那一杆的犯规手动 Miss 窗口随之关闭
  let s: RoomState = { ...state, balls, cuePlaced: true, preShot: null };
  const e = emit(s, turnBody(s, { cuePos: p }), ctx, 'all');
  s = e.state;
  return { state: s, effects: [e.msg] };
}

function handleNominate(
  state: RoomState,
  msg: Extract<ClientMessage, { type: 'nominate' }>,
  ctx: ReduceContext,
): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '申报');
  const id = who.id;
  if (state.phase !== 'playing' || state.frame.over) return fail(state, ctx, 'wrong_phase', '当前不在对局中', msg.seq);
  if (state.pendingMiss) return fail(state, ctx, 'pending_miss', '等待 Miss 选择，暂不能申报', msg.seq);
  if (state.frame.turn !== id) return fail(state, ctx, 'not_your_turn', '还没轮到你', msg.seq);
  if (!state.frame.freeBall) return fail(state, ctx, 'not_free_ball', '当前不是自由球', msg.seq);
  if (msg.ballId !== null && !validNomination(state.frame, msg.ballId)) {
    return fail(state, ctx, 'bad_nomination', '自由球只能指定除当前目标球以外的彩球', msg.seq);
  }
  if (msg.ballId !== null && !state.balls.some(b => b.id === msg.ballId && b.onTable !== false)) {
    return fail(state, ctx, 'bad_nomination', '指定球不在台面上', msg.seq);
  }
  const frame = nominateFreeBall(state.frame, msg.ballId);
  // 开始准备下一杆（申报）同样关闭上一杆的手动 Miss 窗口
  let s: RoomState = { ...state, frame, preShot: null };
  const e = emit(s, turnBody(s), ctx, 'all');
  s = e.state;
  return { state: s, effects: [e.msg] };
}

function handleShot(state: RoomState, msg: Extract<ClientMessage, { type: 'shot' }>, ctx: ReduceContext): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '出杆');
  const id = who.id;
  if (state.phase !== 'playing' || state.frame.over) return fail(state, ctx, 'wrong_phase', '当前不在对局中', msg.seq);
  // 出杆序号：先查重/过期（幂等拒绝，无论回合是否已经换手），再查回合与挂起状态
  if (typeof msg.seq !== 'number' || !Number.isInteger(msg.seq) || msg.seq < 1) {
    return fail(state, ctx, 'stale_seq', '出杆 seq 必须是正整数', msg.seq);
  }
  const lastMine = state.lastShotSeqByPlayer[id] ?? 0;
  if (msg.seq === lastMine) return fail(state, ctx, 'duplicate_seq', '重复的出杆 seq，已忽略', msg.seq);
  if (msg.seq < lastMine) return fail(state, ctx, 'stale_seq', '过期的出杆 seq', msg.seq);
  if (state.frame.turn !== id) return fail(state, ctx, 'not_your_turn', '还没轮到你', msg.seq);
  if (state.pendingMiss) return fail(state, ctx, 'pending_miss', '等待 Miss 选择，暂不能出杆', msg.seq);

  // 球杆参数：解析器已校验；直接调 reducer 时再归一化一次，保证回放/广播确定一致
  const shot = normalizeShot(msg.shot);
  if (!(shot.power >= 0 && shot.power <= 1) || shot.elevation < 0 || shot.elevation > 60
    || Math.abs(shot.spin.x) > 1 || Math.abs(shot.spin.y) > 1) {
    return fail(state, ctx, 'invalid_shot', '球杆参数越界', msg.seq);
  }

  // 手中球落位（AI 用 placement 随出杆一起传；玩家先用 placeCue 落位）
  let balls = cloneBalls(state.balls);
  let cuePlaced = state.cuePlaced;
  let usedPlacement = false;
  if (state.frame.handInHand) {
    const cue = balls.find(b => b.id === 'cue');
    if (!cue) return fail(state, ctx, 'invalid_shot', '缺少母球', msg.seq);
    if (msg.placement && !state.cuePlaced) {
      const p = clampToD(msg.placement.x, msg.placement.z);
      if (!spotFree(p.x, p.z, asPositions(balls), 'cue')) {
        return fail(state, ctx, 'cue_overlap', '手中球落位与其他球重叠', msg.seq);
      }
      cue.x = p.x;
      cue.z = p.z;
      cue.onTable = true;
      cuePlaced = true;
      usedPlacement = true;
    } else if (!cuePlaced || cue.onTable === false) {
      return fail(state, ctx, 'cue_placement_required', '手中球请先在 D 区放下母球', msg.seq);
    }
  } else {
    const cue = balls.find(b => b.id === 'cue');
    if (!cue || cue.onTable === false) {
      // 异常状态兜底：母球不在台面但 frame 说不是手中球 → 按手中球处理
      return fail(state, ctx, 'cue_placement_required', '母球不在台面，请先放球', msg.seq);
    }
  }

  // 自由球申报：可随出杆携带（AI 的 nomination），也可事先用 nominate 落位
  let frameForShot = cloneFrame(state.frame);
  if (msg.nomination !== undefined && msg.nomination !== null) {
    if (!frameForShot.freeBall) return fail(state, ctx, 'not_free_ball', '当前不是自由球，不能申报', msg.seq);
    if (!validNomination(frameForShot, msg.nomination)) {
      return fail(state, ctx, 'bad_nomination', '自由球只能指定除当前目标球以外的彩球', msg.seq);
    }
    if (!balls.some(b => b.id === msg.nomination && b.onTable !== false)) {
      return fail(state, ctx, 'bad_nomination', '指定球不在台面上', msg.seq);
    }
    frameForShot = nominateFreeBall(frameForShot, msg.nomination);
  } else if (msg.nomination === null) {
    frameForShot = nominateFreeBall(frameForShot, null);
  }
  const nomineeUsed = frameForShot.freeBallNominee ?? null;

  const settled = settleShot(frameForShot, balls, shot, state.difficulty, state.missCounts);
  const { offender, frame: frameAfter, res } = settled;
  const shotIndex = state.shotCount + 1;

  // 是否挂起等对手选择：只有机械 Miss（空杆 + 出杆前有直线通路）才询问；
  // 其他未先碰 ball on 的犯规由裁判/对手决定是否手动判 Miss（callMiss）。
  const foulEv = settled.ruleEvents.find(e => e.type === 'foul');
  let pendingMiss: PendingMissState | null = null;
  let overReason: OverReason | null = null;
  if (settled.missFrameOver) {
    overReason = 'miss';
  } else if (frameAfter.over) {
    overReason = 'rules';
  } else if (settled.miss) {
    pendingMiss = {
      offender,
      chooser: other(offender),
      manual: false,
      consecutive: settled.missCounts[offender],
      points: foulEv && foulEv.type === 'foul' ? foulEv.points : 0,
      reason: foulEv && foulEv.type === 'foul' ? foulEv.reason : null,
      shotSeq: msg.seq,
    };
  }

  // 最近一杆的出杆前快照：供对手 callMiss / replay 回滚用；非犯规杆清空
  const manualEligible = !frameAfter.over && !!foulEv && isManualMissEligible(frameForShot, res, asPositions(settled.layout));
  const compact = compactShotResult(res);
  const preShot: PreShotState | null = pendingMiss || manualEligible
    ? {
      balls: cloneBalls(balls),
      frame: cloneFrame(frameForShot),
      missCounts: cloneCounts(state.missCounts),
    }
    : null;

  const isOver = frameAfter.over;
  const phase: RoomPhase = isOver ? 'over' : 'playing';
  const winner: PlayerIndex | null = isOver ? (frameAfter.winner ?? other(offender)) : null;

  let s: RoomState = {
    ...state,
    phase,
    turn: frameAfter.turn,
    frame: frameAfter,
    balls: settled.balls,
    shotCount: shotIndex,
    lastShotSeq: msg.seq,
    lastShotSeqByPlayer: [
      offender === 0 ? msg.seq : state.lastShotSeqByPlayer[0],
      offender === 1 ? msg.seq : state.lastShotSeqByPlayer[1],
    ],
    lastShot: {
      shotSeq: msg.seq,
      index: shotIndex,
      by: offender,
      shot,
      compact,
      ruleEvents: settled.ruleEvents,
      respotPositions: settled.respotPositions,
    },
    missCounts: settled.missCounts,
    pendingMiss,
    preShot,
    snapshots: [
      ...state.snapshots,
      { balls: cloneBalls(settled.balls), frame: cloneFrame(frameAfter) },
    ],
    cuePlaced: false,
    winner,
    overReason,
    rematch: [false, false],
  };

  const effects: ServerMessage[] = [];
  const push = (body: ServerMessageBody, to: Audience = 'all'): void => {
    const e = emit(s, body, ctx, to);
    s = e.state;
    effects.push(e.msg);
  };

  push({
    type: 'shotResult',
    shotSeq: msg.seq,
    index: shotIndex,
    by: offender,
    shot,
    firstContact: compact.firstContact,
    cushionContacts: compact.cushionContacts.slice(),
    potted: compact.potted.slice(),
    offTable: compact.offTable.slice(),
    finalPositions: compactShotResultFromCompact(compact).finalPositions,
    pottedAt: { ...compact.pottedAt },
    pocketOf: { ...compact.pocketOf },
    durationMs: compact.durationMs,
    events: compact.events.map(e => ({ ...e })),
    foulHints: compact.foulHints.slice(),
    ruleEvents: settled.ruleEvents.map(e => ({ ...e })),
    respotPositions: settled.respotPositions,
    frame: cloneFrame(frameAfter),
    balls: settled.balls.map(b => ({ id: b.id, x: b.x, z: b.z, onTable: b.onTable !== false })),
    pendingMiss: pendingMiss !== null,
    nomination: nomineeUsed,
    placement: usedPlacement && msg.placement ? { x: msg.placement.x, z: msg.placement.z } : null,
    difficulty: s.difficulty,
  });

  if (pendingMiss) {
    push({
      type: 'foulPrompt',
      offender: pendingMiss.offender,
      chooser: pendingMiss.chooser,
      manual: pendingMiss.manual,
      consecutive: pendingMiss.consecutive,
      points: pendingMiss.points,
      reason: pendingMiss.reason,
      shotSeq: pendingMiss.shotSeq,
    });
  } else if (isOver) {
    push({
      type: 'frameOver',
      winner: winner as PlayerIndex,
      reason: overReason ?? 'rules',
      scores: [frameAfter.players[0].score, frameAfter.players[1].score],
    });
  } else {
    push(turnBody(s));
  }
  return { state: s, effects };
}

function handleFoulChoice(
  state: RoomState,
  msg: Extract<ClientMessage, { type: 'foulChoice' }>,
  ctx: ReduceContext,
): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '选择');
  const id = who.id;
  if (state.phase !== 'playing' || state.frame.over) return fail(state, ctx, 'wrong_phase', '当前不在对局中', msg.seq);
  const pm = state.pendingMiss;
  const pre = state.preShot;
  const last = state.lastShot;
  const choice = msg.choice;

  const effects: ServerMessage[] = [];
  let s: RoomState = state;
  const push = (body: ServerMessageBody, to: Audience = 'all', bump = true): void => {
    const e = emit(s, body, ctx, to, bump);
    s = e.state;
    effects.push(e.msg);
  };

  /** 从出杆前快照回滚（罚分保留，由 offender 重打；连 Miss 计数保留） */
  const doReplay = (offender: PlayerIndex, echo: ServerMessageBody): ReduceResult => {
    const balls = cloneBalls(pre!.balls);
    const frame = replayFrameAfterMiss(pre!.frame, state.frame, offender);
    s = {
      ...state,
      balls,
      frame,
      turn: frame.turn,
      pendingMiss: null,
      preShot: null,
      cuePlaced: false,
    };
    push(echo);
    push(turnBody(s, { replay: true }));
    return { state: s, effects };
  };

  /* ── 有挂起询问：只有 chooser（对手）能选 playOn / replay ── */
  if (pm) {
    if (pm.chooser !== id) return fail(state, ctx, 'not_your_turn', '只有对手可以做出选择', msg.seq);
    if (choice === 'callMiss') return fail(state, ctx, 'not_allowed', '这一杆已经判了 Miss，只能选择重打或接手', msg.seq);
    if (!pre || !last) return fail(state, ctx, 'no_pending_miss', '缺少出杆前快照，无法处理选择', msg.seq);
    const echoBase = {
      type: 'foulChoice' as const,
      by: id,
      choice,
      offender: pm.offender,
      manual: pm.manual,
      consecutive: pm.consecutive,
      ruleEvents: [] as RuleEvent[],
    };
    if (choice === 'replay') return doReplay(pm.offender, echoBase);
    // playOn：就在这儿打（当前 frame.turn 已是 chooser）
    s = { ...state, pendingMiss: null, preShot: null };
    push(echoBase);
    push(turnBody(s));
    return { state: s, effects };
  }

  /* ── 没有挂起询问：刚发生一杆犯规，尚未先碰到 ball on → 由对手现在决定 replay / callMiss / playOn ── */
  if (!pre || !last) return fail(state, ctx, 'no_pending_miss', '当前没有待做的 Miss 选择', msg.seq);
  const offender = last.by;
  if (id !== other(offender)) return fail(state, ctx, 'not_your_turn', '只有对手可以宣布 Miss 或要求重打', msg.seq);
  if (choice === 'playOn') {
    s = { ...state, preShot: null };
    push({ type: 'foulChoice', by: id, choice, offender, manual: false, consecutive: 0, ruleEvents: [] });
    push(turnBody(s));
    return { state: s, effects };
  }
  if (choice === 'replay') {
    return doReplay(offender, {
      type: 'foulChoice', by: id, choice, offender, manual: false,
      consecutive: state.missCounts[offender] || 0, ruleEvents: [],
    });
  }

  // callMiss：按「Foul and a Miss」结算（复用 rules.applyManualMiss，含连 Miss 计数与三连判负）
  const res = simulateShot(pre.balls.map(b => ({ ...b })), normalizeShot(last.shot), { difficulty: state.difficulty });
  const out = applyManualMiss(pre.frame, res, asPositions(pre.balls), { missCounts: pre.missCounts });
  if (!out.eligible) return fail(state, ctx, 'not_allowed', '这一杆不符合手动判 Miss 的条件', msg.seq);
  const counts = out.missCounts ? cloneCounts(out.missCounts) : cloneCounts(state.missCounts);
  const consecutive = counts[offender] || 1;
  const resp = respotPendingColours(out.frame, state.balls);
  const frameM = resp.frame;
  const ruleEvents = out.events.map(e => ({ ...e }));
  const echoBase = { type: 'foulChoice' as const, by: id, choice, offender, manual: true, consecutive, ruleEvents };

  if (out.frameOver) {
    const winner = frameM.winner ?? other(offender);
    s = {
      ...state,
      frame: frameM,
      turn: frameM.turn,
      missCounts: counts,
      phase: 'over',
      winner,
      overReason: 'miss',
      pendingMiss: null,
      preShot: null,
      cuePlaced: false,
    };
    push(echoBase);
    push({
      type: 'frameOver',
      winner,
      reason: 'miss',
      scores: [frameM.players[0].score, frameM.players[1].score],
    });
    return { state: s, effects };
  }

  const foulEv = ruleEvents.find(e => e.type === 'foul');
  s = {
    ...state,
    frame: frameM,
    turn: frameM.turn,
    missCounts: counts,
    pendingMiss: {
      offender,
      chooser: id,
      manual: true,
      consecutive,
      points: foulEv && foulEv.type === 'foul' ? foulEv.points : 0,
      reason: foulEv && foulEv.type === 'foul' ? foulEv.reason : null,
      shotSeq: last.shotSeq,
    },
    preShot: pre,
    cuePlaced: false,
  };
  push(echoBase);
  push({
    type: 'foulPrompt',
    offender,
    chooser: id,
    manual: true,
    consecutive,
    points: s.pendingMiss!.points,
    reason: s.pendingMiss!.reason,
    shotSeq: last.shotSeq,
  });
  return { state: s, effects };
}

function handleConcede(
  state: RoomState,
  msg: Extract<ClientMessage, { type: 'concede' }>,
  ctx: ReduceContext,
): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '认输');
  const id = who.id;
  if (state.phase !== 'playing' || state.frame.over) return fail(state, ctx, 'wrong_phase', '当前不在对局中', msg.seq);
  if (state.frame.turn !== id) return fail(state, ctx, 'not_your_turn', '只有当前出杆方可以认输', msg.seq);
  const f = concedeFrame(state.frame);
  if (!f) return fail(state, ctx, 'wrong_phase', '本局已结束', msg.seq);
  const winner = f.winner ?? other(id);
  let s: RoomState = {
    ...state,
    frame: f,
    phase: 'over',
    winner,
    overReason: 'concede',
    pendingMiss: null,
    preShot: null,
    rematch: [false, false],
    snapshots: [...state.snapshots, { balls: cloneBalls(state.balls), frame: cloneFrame(f) }],
  };
  const e = emit(s, {
    type: 'frameOver',
    winner,
    reason: 'concede',
    scores: [f.players[0].score, f.players[1].score],
  }, ctx, 'all');
  s = e.state;
  return { state: s, effects: [e.msg] };
}

function handleRematch(
  state: RoomState,
  msg: Extract<ClientMessage, { type: 'rematchRequest' | 'rematchAccept' }>,
  ctx: ReduceContext,
): ReduceResult {
  const who = identify(state, msg.playerToken);
  if (who.kind !== 'player') return authFail(state, ctx, who, msg.seq, '发起重赛');
  const id = who.id;
  if (state.phase !== 'over') return fail(state, ctx, 'wrong_phase', '本局还没结束，不能重赛', msg.seq);
  if (!state.players[other(id)]) return fail(state, ctx, 'not_allowed', '对手已离开房间，无法重赛', msg.seq);
  const rematch: [boolean, boolean] = [state.rematch[0], state.rematch[1]];
  rematch[id] = true;
  let s: RoomState = { ...state, rematch };
  const effects: ServerMessage[] = [];
  const e = emit(s, { type: msg.type, by: id }, ctx, 'all');
  s = e.state;
  effects.push(e.msg);
  if (s.rematch[0] && s.rematch[1]) {
    const fresh = freshGame(s);
    s = fresh.state;
    const started: Omit<StartedMessage, keyof ServerMessageEnvelope> = {
      type: 'started',
      roomCode: s.roomCode,
      gameNo: s.gameNo,
      breaker: fresh.breaker,
      difficulty: s.difficulty,
      frame: cloneFrame(s.frame),
      balls: cloneBalls(s.balls),
    };
    const e2 = emit(s, started, ctx, 'all');
    s = e2.state;
    effects.push(e2.msg);
  }
  return { state: s, effects };
}

function handlePing(state: RoomState, msg: Extract<ClientMessage, { type: 'ping' }>, ctx: ReduceContext): ReduceResult {
  const msgOut = {
    v: PROTOCOL_VERSION,
    seq: state.seq,
    at: ctx.at,
    to: ctx.to ?? 'all',
    type: 'pong' as const,
    echoSeq: msg.seq,
  };
  return { state, effects: [msgOut] };
}

/* ── 唯一入口 ───────────────────────────────────────────── */

/**
 * 纯 reducer：输入旧 state 与一条动作，输出新 state（不可变，不修改入参）与要发出的 ServerMessage[]。
 * 被拒绝的动作返回原 state 与一条 error 消息（error.seq = 当前权威 state.seq，refSeq = 被拒消息 seq）。
 */
export function reduceRoom(state: RoomState, action: RoomAction, ctx: ReduceContext): ReduceResult {
  const c: ReduceContext = { at: ctx.at, to: ctx.to, seed: ctx.seed };
  switch (action.type) {
    case 'create': return handleCreate(state, action, c);
    case 'join': return handleJoin(state, action, c);
    case 'ready': return handleReady(state, action, c);
    case 'resume': return handleResume(state, action, c);
    case 'spectate': return handleSpectate(state, action, c);
    case 'placeCue': return handlePlaceCue(state, action, c);
    case 'nominate': return handleNominate(state, action, c);
    case 'shot': return handleShot(state, action, c);
    case 'foulChoice': return handleFoulChoice(state, action, c);
    case 'concede': return handleConcede(state, action, c);
    case 'rematchRequest':
    case 'rematchAccept': return handleRematch(state, action, c);
    case 'leave': return handleLeave(state, action, c);
    case 'ping': return handlePing(state, action, c);
    case 'disconnect': return handleDisconnect(state, action, c);
    default: {
      const unknown = action as { type?: unknown; seq?: number };
      return fail(state, c, 'bad_message', `未知动作类型 ${String(unknown.type)}`, unknown.seq);
    }
  }
}

/* ── 便捷辅助（T11 服务端 / 客户端可用） ─────────────────── */

/** 只取发给某个受众的消息（播发给 'all' 也包含在内） */
export function messagesFor(effects: readonly ServerMessage[], audience: Audience): ServerMessage[] {
  return effects.filter(m => m.to === 'all' || m.to === audience);
}

/** 旁观者视角能收到的消息（'all' 广播或 'spectator' 定向） */
export function spectatorMessages(effects: readonly ServerMessage[]): ServerMessage[] {
  return messagesFor(effects, 'spectator');
}

/** 某颗球当前是否在台面上、在哪（给 T11 校验参数或调试用） */
export function ballAt(state: RoomState, id: string): Vec2 | null {
  const b = state.balls.find(x => x.id === id);
  if (!b || b.onTable === false) return null;
  return { x: b.x, z: b.z };
}
