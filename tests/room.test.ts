import { describe, test } from 'vitest';
import {
  PROTOCOL_VERSION,
  buildInviteLink,
  generateRoomCode,
  isClientMessage,
  isRoomCode,
  normalizeShot,
  parseClientMessage,
  parseInviteLink,
  serialize,
} from '../src/core/protocol';
import type {
  ClientMessage,
  ErrorMessage,
  FoulPromptMessage,
  ServerMessage,
  SnapshotMessage,
  StateMessage,
  TurnMessage,
} from '../src/core/protocol';
import {
  breakerFor,
  compactShotResult,
  initialRoomState,
  messagesFor,
  playerByToken,
  publicState,
  reduceRoom,
  roomRng,
  spectateView,
  spectatorMessages,
} from '../src/core/room';
import type { DisconnectAction, RoomAction, RoomState } from '../src/core/room';
import { chooseShot, makeRng } from '../src/core/ai';
import { simulateShot } from '../src/core/physics';
import type { Shot } from '../src/core/physics';
import {
  applyShotResult,
  newFrame,
  updateMissCounts,
} from '../src/core/rules';
import type { Frame } from '../src/core/rules';
import { BAULK_X, T, initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';

/* ── 断言小工具（与 tests/rules.test.ts 一致） ── */

function ok(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

/* ── 测试夹具 ── */

const TA = 'tok-A-7f3a';
const TB = 'tok-B-9c2d';
const TS = 'tok-spectator-55ee';
const ROOM = 'ABC234';
const T0 = 1_700_000_000_000;

/** 客户端消息构造：默认补 seq / at / v，便于测试聚焦字段 */
function client<T extends ClientMessage['type']>(
  type: T,
  fields: Record<string, unknown>,
  seq: number,
  at = T0 + seq,
): ClientMessage {
  return { v: PROTOCOL_VERSION, type, seq, at, ...fields } as unknown as ClientMessage;
}

let seqClock = 0;
function nextSeq(): number {
  seqClock += 1;
  return seqClock;
}

/** 建一个已两人 ready、已开局（playing）的房间；返回 state 与开球方令牌 */
function startedRoom(opts: { seed?: number; difficulty?: 'real' | 'normal' | 'casual'; spectateToken?: string } = {}): {
  state: RoomState;
  breakerToken: string;
  otherToken: string;
  breaker: 0 | 1;
} {
  let s = initialRoomState({ seed: opts.seed ?? 7 });
  const createFields: Record<string, unknown> = { name: '甲', playerToken: TA, roomCode: ROOM };
  if (opts.spectateToken) createFields.spectateToken = opts.spectateToken;
  if (opts.difficulty) createFields.difficulty = opts.difficulty;
  s = reduceRoom(s, client('create', createFields, nextSeq()), { at: T0, to: 'all' }).state;
  s = reduceRoom(s, client('join', { roomCode: ROOM, name: '乙', playerToken: TB }, nextSeq()), { at: T0, to: 'all' }).state;
  s = reduceRoom(s, client('ready', { playerToken: TA, ready: true }, nextSeq()), { at: T0, to: 'all' }).state;
  const res = reduceRoom(s, client('ready', { playerToken: TB, ready: true }, nextSeq()), { at: T0, to: 'all' });
  s = res.state;
  ok(s.phase === 'playing', '应已开局');
  const breaker = s.turn;
  return {
    state: s,
    breaker,
    breakerToken: breaker === 0 ? TA : TB,
    otherToken: breaker === 0 ? TB : TA,
  };
}

/** 自定义摆位：母球 + 一颗红球 + 六彩（都不在 D 区/不重叠），用于构造确定性局面 */
function sceneLayout(cue: { x: number; z: number }): BallLayout[] {
  return initialLayout().map(b => (b.id === 'cue' ? { ...b, x: cue.x, z: cue.z, onTable: true } : { ...b }));
}

/** 清彩阶段场景：无红球、指定 ballOn、原点位彩球 */
function clearingFrame(ballOn: Frame['ballOn'], coloursOn: Frame['coloursOn']): Frame {
  const f = newFrame({ a: '甲', b: '乙', redsLeft: 0 });
  f.phase = 'colours';
  f.ballOn = ballOn;
  f.coloursOn = coloursOn.slice();
  return f;
}

/** 把案例房间直接改成「指定 frame + 摆位 + 轮到谁」的 playing 状态（模拟服务端恢复/测试场景） */
function forceScene(state: RoomState, frame: Frame, balls: BallLayout[], turn: 0 | 1, extra: Partial<RoomState> = {}): RoomState {
  frame.turn = turn;
  return {
    ...state,
    phase: 'playing',
    turn,
    frame,
    balls,
    shotCount: 0,
    lastShotSeq: 0,
    lastShot: null,
    missCounts: [0, 0],
    pendingMiss: null,
    preShot: null,
    snapshots: [{ balls: balls.map(b => ({ ...b })), frame: { ...frame } }],
    cuePlaced: false,
    winner: null,
    overReason: null,
    ...extra,
  };
}

const typeOf = (msgs: readonly ServerMessage[]): string[] => msgs.map(m => m.type);
const firstOf = <T extends ServerMessage['type']>(msgs: readonly ServerMessage[], type: T): Extract<ServerMessage, { type: T }> => {
  const m = msgs.find(x => x.type === type);
  if (!m) throw new Error(`没有 ${type} 消息，实际：${typeOf(msgs).join(',')}`);
  return m as Extract<ServerMessage, { type: T }>;
};
const errorOf = (msgs: readonly ServerMessage[]): ErrorMessage | null =>
  (msgs.find(m => m.type === 'error') as ErrorMessage | undefined) || null;

/** 开球：母球在初始摆位 (-1247.5, 0)（D 区内），yaw 0.4 实打红球堆（firstContact=red-12，合法、不犯规） */
const BREAK_SHOT: Shot = {
  yaw: 0.4,
  power: 0.85,
  elevation: 0,
  spin: { x: 0, y: 0 },
};
const breakFields = (token: string): Record<string, unknown> => ({
  playerToken: token,
  shot: BREAK_SHOT,
});


/* ════════════════ 1. 协议：常量 / 邀请链接 / 运行时校验 ════════════════ */

describe('协议：版本、房间码、邀请链接与运行时校验', () => {
  test('PROTOCOL_VERSION 为 1；6 位房间码可校验；generateRoomCode 同 rng 同码且是 6 位', () => {
    eq(PROTOCOL_VERSION, 1, '协议版本');
    ok(isRoomCode('ABC234'), '6 位字母数字合法');
    ok(!isRoomCode('ABC23'), '5 位不合法');
    ok(!isRoomCode('ABC2345'), '7 位不合法');
    ok(!isRoomCode('abc234'), '小写不合法（解析时统一转大写）');
    ok(!isRoomCode(123456), '非字符串不合法');
    const a = generateRoomCode(makeRng(42));
    const b = generateRoomCode(makeRng(42));
    eq(a, b, '同种子同房间码');
    eq(a.length, 6, '长度 6');
    ok(isRoomCode(a), '生成的码满足格式');
  });

  test('邀请链接：对局 / 观战链接可生成并解析回房间码与类型', () => {
    const roomLink = buildInviteLink(ROOM);
    eq(roomLink, `./?room=${ROOM}`, '默认对局链接');
    const parsedRoom = parseInviteLink(roomLink);
    ok(parsedRoom, '对局链接可解析');
    eq(parsedRoom.roomCode, ROOM, '房间码');
    eq(parsedRoom.spectate, false, '对局链接不是观战');

    const specLink = buildInviteLink(ROOM, { spectate: true, token: 'watcher-token', base: 'https://snk.example/play' });
    ok(specLink.includes('?spectate=' + ROOM), '观战链接带 spectate');
    const parsedSpec = parseInviteLink(specLink);
    ok(parsedSpec, '观战链接可解析');
    eq(parsedSpec.roomCode, ROOM, '房间码');
    eq(parsedSpec.spectate, true, '观战类型');
    eq(parsedSpec.token, 'watcher-token', '观战令牌');

    eq(parseInviteLink(ROOM)?.roomCode, ROOM, '裸房间码也能解析');
    eq(parseInviteLink(`https://host/x#/room/${ROOM}`)?.roomCode, ROOM, 'hash 路由');
    eq(parseInviteLink('not a link') , null, '乱码返回 null');
    eq(parseInviteLink('./?room=SHORT'), null, '码长不对返回 null');
  });

  test('parseClientMessage 拒绝不可信输入，接受合法消息并保留白名单字段', () => {
    ok(!parseClientMessage('{bad json').ok, '坏 JSON 被拒');
    ok(!parseClientMessage(null).ok, 'null 被拒');
    ok(!parseClientMessage([]).ok, '数组被拒');
    ok(!parseClientMessage({ type: 'hack', seq: 1, at: 1 }).ok, '未知 type 被拒');
    ok(!parseClientMessage({ type: 'shot', seq: -1, at: 1, playerToken: TA, shot: {} }).ok, '负 seq 被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1.5, at: 1, playerToken: TA, shot: {} }).ok, '小数 seq 被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1, at: 1, v: 99, playerToken: TA, shot: {} }).ok, '版本不对被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1, at: 1, playerToken: TA, shot: { power: 2 } }).ok, 'power 越界被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1, at: 1, playerToken: TA, shot: { power: 0.5, yaw: 'x' } }).ok, '非数字 yaw 被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1, at: 1, playerToken: TA, shot: { power: 0.5, elevation: 90 } }).ok, 'elevation 越界被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1, at: 1, playerToken: TA, shot: { power: 0.5, spin: { x: 3 } } }).ok, 'spin 越界被拒');
    ok(!parseClientMessage({ type: 'join', seq: 1, at: 1, roomCode: 'bad', name: 'x', playerToken: TA }).ok, '非法房间码被拒');
    ok(!parseClientMessage({ type: 'join', seq: 1, at: 1, roomCode: ROOM, name: '', playerToken: TA }).ok, '空名字被拒');
    ok(!parseClientMessage({ type: 'foulChoice', seq: 1, at: 1, playerToken: TA, choice: 'nope' }).ok, '未知 choice 被拒');
    ok(!parseClientMessage({ type: 'shot', seq: 1, at: 1, playerToken: TA, shot: { power: 0.5 }, placement: { x: 'a', z: 1 } }).ok, '坏 placement 被拒');
    ok(!isClientMessage({ type: 'disconnect', seq: 1, at: 1, playerToken: TA }), '内部 disconnect 不是客户端消息');

    const good = parseClientMessage(JSON.stringify({ type: 'shot', seq: 9, at: 123, playerToken: TA, shot: { yaw: 0.1, power: 0.5 }, evil: 'drop me' }));
    ok(good.ok, '合法 shot 通过');
    if (!good.ok) return;
    eq(good.message.type, 'shot', '类型保留');
    eq(good.message.v, PROTOCOL_VERSION, 'v 补全');
    ok(!('evil' in good.message), '白名单之外的字段被丢弃');
    const shotMsg = good.message as Extract<ClientMessage, { type: 'shot' }>;
    eq(shotMsg.shot.elevation, 0, 'elevation 缺省补 0');
    eq(shotMsg.shot.spin?.x, 0, 'spin 缺省补 0');
    ok(isClientMessage(good.message), 'isClientMessage 类型守卫一致');

    // 其余类型逐一通过解析器
    ok(parseClientMessage({ type: 'create', seq: 1, at: 1, name: 'n', playerToken: TA, roomCode: 'abc234' }).ok, 'create 通过');
    ok(parseClientMessage({ type: 'ready', seq: 2, at: 1, playerToken: TA, ready: true }).ok, 'ready 通过');
    ok(parseClientMessage({ type: 'resume', seq: 3, at: 1, playerToken: TA, lastSeq: 2 }).ok, 'resume 通过');
    const resumeRoom = parseClientMessage({ type: 'resume', seq: 3, at: 1, playerToken: TA, lastSeq: 2, roomCode: 'abc234' });
    ok(resumeRoom.ok && resumeRoom.message.type === 'resume' && resumeRoom.message.roomCode === 'ABC234', 'resume 可带 roomCode（转大写）');
    ok(!parseClientMessage({ type: 'resume', seq: 3, at: 1, playerToken: TA, lastSeq: 2, roomCode: 'bad' }).ok, 'resume 带非法 roomCode 被拒');
    ok(parseClientMessage({ type: 'spectate', seq: 4, at: 1, roomCode: ROOM }).ok, 'spectate 通过');
    ok(parseClientMessage({ type: 'nominate', seq: 5, at: 1, playerToken: TA, ballId: 'blue' }).ok, 'nominate 通过');
    ok(parseClientMessage({ type: 'nominate', seq: 6, at: 1, playerToken: TA, ballId: null }).ok, 'nominate(null) 通过');
    ok(parseClientMessage({ type: 'placeCue', seq: 7, at: 1, playerToken: TA, x: 1, z: 2 }).ok, 'placeCue 通过');
    ok(parseClientMessage({ type: 'ping', seq: 8, at: 1 }).ok, 'ping 无 token 也通过');
    const createParsed = parseClientMessage({ type: 'create', seq: 1, at: 1, name: 'n', playerToken: TA, roomCode: 'abc234' });
    ok(createParsed.ok && createParsed.message.type === 'create' && createParsed.message.roomCode === 'ABC234', 'roomCode 解析时转大写');
  });

  test('serialize 往返一致；normalizeShot 补全缺省字段', () => {
    const msg = client('shot', { playerToken: TA, shot: { yaw: 0.3, power: 0.4 } }, 11);
    const back = JSON.parse(serialize(msg));
    eq(back.type, 'shot', '往返后 type 一致');
    eq(back.seq, 11, '往返后 seq 一致');
    eq(back.shot.power, 0.4, '往返后 shot 一致');
    const n = normalizeShot({ yaw: 1, power: 0.2 });
    eq(n.elevation, 0, 'elevation 补 0');
    eq(n.spin.x, 0, 'spin.x 补 0');
    eq(n.spin.y, 0, 'spin.y 补 0');
    eq(normalizeShot(null).power, 0, 'null 也给出全 0');
  });
});

/* ════════════════ 2. 开局：create / join / ready ════════════════ */

describe('开局：房间码、加入、ready 与确定性开球方', () => {
  test('create 生成 6 位房间码，回 created + lobby；同种子同码', () => {
    const s0 = initialRoomState();
    const r = reduceRoom(s0, client('create', { name: '甲', playerToken: TA, seed: 2024 }, 1), { at: T0, to: 'all' });
    eq(r.state.roomCode.length, 6, '房间码 6 位');
    ok(isRoomCode(r.state.roomCode), '房间码合法');
    eq(r.state.phase, 'lobby', '进入大厅');
    eq(r.state.players[0]?.name, '甲', '房主入座 0');
    eq(r.state.seed, 2024, '种子记在 state');
    const created = firstOf(r.effects, 'created');
    eq(created.playerId, 0, '房主是 0 号');
    eq(created.roomCode, r.state.roomCode, 'created 带房间码');
    ok(r.effects.some(m => m.type === 'lobby'), '广播 lobby');

    const r2 = reduceRoom(initialRoomState(), client('create', { name: '甲', playerToken: TA, seed: 2024 }, 1), { at: T0, to: 'all' });
    eq(r2.state.roomCode, r.state.roomCode, '同种子同房间码（确定性）');
    eq(r2.state.seed, r.state.seed, '同种子同 state.seed');

    // 已存在房间不能再 create
    const again = reduceRoom(r.state, client('create', { name: '丙', playerToken: 'tok-C', seed: 1 }, 2), { at: T0, to: 'all' });
    eq(errorOf(again.effects)?.code, 'room_exists', '重复 create 被拒');
    eq(again.state, r.state, '被拒不改 state（引用相同）');
  });

  test('join：大厅可加入；满员 / 已开始 / 房间码不对 / 重复令牌 都被拒', () => {
    let s = reduceRoom(initialRoomState(), client('create', { name: '甲', playerToken: TA, roomCode: ROOM, seed: 3 }, 1), { at: T0, to: 'all' }).state;
    ok(s.roomCode === ROOM, '显式房间码生效');

    const wrongRoom = reduceRoom(s, client('join', { roomCode: 'ZZZ999', name: '乙', playerToken: TB }, 2), { at: T0, to: 'all' });
    eq(errorOf(wrongRoom.effects)?.code, 'no_room', '房间码不对被拒');

    const dupTok = reduceRoom(s, client('join', { roomCode: ROOM, name: '乙', playerToken: TA }, 2), { at: T0, to: 'all' });
    eq(errorOf(dupTok.effects)?.code, 'token_taken', '重复令牌被拒');

    const joined = reduceRoom(s, client('join', { roomCode: ROOM, name: '乙', playerToken: TB }, 2), { at: T0, to: 'all' });
    s = joined.state;
    eq(s.players[1]?.name, '乙', '乙入座 1');
    eq(firstOf(joined.effects, 'joined').playerId, 1, 'joined 带座位号');
    ok(typeOf(joined.effects).includes('lobby'), '广播 lobby');

    const full = reduceRoom(s, client('join', { roomCode: ROOM, name: '丙', playerToken: 'tok-C' }, 3), { at: T0, to: 'all' });
    eq(errorOf(full.effects)?.code, 'room_full', '满员被拒');
    eq(full.state, s, '满员不改 state');

    // 双方 ready 开局后，第三个人不能 join
    s = reduceRoom(s, client('ready', { playerToken: TA, ready: true }, 4), { at: T0, to: 'all' }).state;
    s = reduceRoom(s, client('ready', { playerToken: TB, ready: true }, 5), { at: T0, to: 'all' }).state;
    eq(s.phase, 'playing', '已开局');
    const late = reduceRoom(s, client('join', { roomCode: ROOM, name: '丙', playerToken: 'tok-C' }, 6), { at: T0, to: 'all' });
    eq(errorOf(late.effects)?.code, 'room_started', '开局后不能加入');
    eq(late.state, s, '被拒不改 state');
  });

  test('ready：只有双方都 ready 才开 started；单人 ready 只广播 lobby；开球方确定', () => {
    let s = reduceRoom(initialRoomState(), client('create', { name: '甲', playerToken: TA, roomCode: ROOM, seed: 5 }, 1), { at: T0, to: 'all' }).state;
    s = reduceRoom(s, client('join', { roomCode: ROOM, name: '乙', playerToken: TB }, 2), { at: T0, to: 'all' }).state;

    const one = reduceRoom(s, client('ready', { playerToken: TA, ready: true }, 3), { at: T0, to: 'all' });
    eq(typeOf(one.effects).includes('started'), false, '只有一方 ready 不开局');
    eq(one.state.phase, 'lobby', '仍在大厅');
    eq(one.state.players[0]?.ready, true, '甲已 ready');

    // 没 ready 直接发出杆类消息 → 被拒
    const shotEarly = reduceRoom(one.state, client('shot', { playerToken: TA, shot: BREAK_SHOT }, 4), { at: T0, to: 'all' });
    eq(errorOf(shotEarly.effects)?.code, 'wrong_phase', '大厅阶段不能出杆');

    const two = reduceRoom(one.state, client('ready', { playerToken: TB, ready: true }, 4), { at: T0, to: 'all' });
    const started = firstOf(two.effects, 'started');
    eq(two.state.phase, 'playing', '双方 ready 开局');
    eq(started.breaker, two.state.turn, 'started.breaker 与 turn 一致');
    eq(two.state.frame.turn, started.breaker, 'frame.turn = 开球方');
    eq(two.state.frame.players[0].name, '甲', '开局 frame 带名字');
    eq(two.state.frame.players[1].name, '乙', '开局 frame 带名字');
    eq(two.state.snapshots.length, 1, '开局快照 1 条');

    // 开球方随机但确定：同 seed 同局号同结果；换 seed 能取到两边
    const seen = new Set<number>();
    for (let seed = 1; seed <= 24; seed++) {
      seen.add(breakerFor(seed, 1));
      eq(breakerFor(seed, 1), breakerFor(seed, 1), '同 seed 同局号结果稳定');
    }
    eq(seen.size, 2, '24 个种子里两边都出现过');
    // 通过 reducer 两次（同 seed）开球方一致
    const ra = startedRoom({ seed: 77 });
    const rb = startedRoom({ seed: 77 });
    eq(ra.breaker, rb.breaker, '同 seed 开球方一致');
    eq(ra.breaker, breakerFor(77, 1), '与 breakerFor 一致');
    // 观战/换 seed 不同也能覆盖：不同 seed 里至少有一半不...
    eq(breakerFor(77, 1) === 0 ? 1 : 0, 1 - (breakerFor(77, 1) as number), '入住方为另一侧');
  });

  test('reducer 保持纯：调用方传入的 at 被用作消息时间戳，不读系统时钟', () => {
    const s0 = initialRoomState();
    const r = reduceRoom(s0, client('create', { name: '甲', playerToken: TA, roomCode: ROOM }, 1), { at: 123456789, to: 'all' });
    for (const m of r.effects) eq(m.at, 123456789, '消息 at = ctx.at');
    ok(r.effects.every(m => m.v === PROTOCOL_VERSION), '消息带协议版本');
    // seq 严格递增
    for (let i = 1; i < r.effects.length; i++) {
      ok(r.effects[i].seq > r.effects[i - 1].seq, '广播 seq 严格递增');
    }
    eq(r.state.seq, r.effects[r.effects.length - 1].seq, 'state.seq 等于最后广播 seq');
  });
});

/* ════════════════ 3. 出杆同步 ════════════════ */

describe('出杆同步：权威结算、广播、回合、幂等与一致性', () => {
  test('合法出杆 → 新 state、广播 shotResult + turn/foulPrompt/frameOver，且结果与直接 applyShotResult 一致', () => {
    const { state: s0, breakerToken, breaker } = startedRoom({ seed: 11 });
    const before = s0.frame;
    const layout = s0.balls.map(b => ({ ...b }));
    const r = reduceRoom(s0, client('shot', breakFields(breakerToken), 100), { at: T0 + 100, to: 'all' });
    ok(!errorOf(r.effects), '合法出杆不应报错');
    const sr = firstOf(r.effects, 'shotResult');
    eq(sr.by, breaker, '出杆者');
    eq(sr.shotSeq, 100, 'shotSeq 保留客户端 seq');
    eq(sr.index, 1, '第 1 杆');
    eq(r.state.lastShotSeq, 100, 'lastShotSeq 记录');
    eq(r.state.shotCount, 1, 'shotCount +1');

    // 对照直接跑物理 + 裁判（开局母球在初始摆位、不在手中球状态）
    const placed = layout;
    const res = simulateShot(placed, BREAK_SHOT, { difficulty: s0.difficulty });
    const direct = applyShotResult(before, res, placed);
    eq(sr.firstContact, res.firstContact, 'firstContact 一致');
    eq(sr.potted.join(','), res.potted.join(','), 'potted 一致');
    eq(sr.durationMs, res.durationMs, 'durationMs 一致');
    const directMiss = updateMissCounts(before, direct.frame, res, placed, [0, 0]);
    eq(r.state.frame.players[1].score, direct.frame.players[1].score, '罚分/得分与直接结算一致');
    eq(r.state.frame.turn, direct.frame.turn, '换手一致');
    eq(r.state.frame.ballOn, direct.frame.ballOn, 'ballOn 一致');
    eq(r.state.frame.redsLeft, direct.frame.redsLeft, '红球数一致');
    eq(r.state.missCounts.join(','), directMiss.missCounts.join(','), 'Miss 计数一致');

    // frame 与摆位：母球终位与物理一致；回点后 pendingRespot 清空
    eq(r.state.balls.find(b => b.id === 'cue')!.x, res.finalPositions.cue.x, '母球 x 与物理终位一致');
    eq(r.state.balls.find(b => b.id === 'cue')!.z, res.finalPositions.cue.z, '母球 z 与物理终位一致');
    eq(r.state.frame.pendingRespot.length, 0, '回点后 pendingRespot 清空');
    for (const id of direct.frame.pendingRespot) {
      const b = r.state.balls.find(x => x.id === id);
      ok(b && b.onTable !== false, `${id} 已摆回台面`);
    }
    eq(r.state.snapshots.length, 2, '开局 + 这一杆 = 2 条快照');

    // 广播尾部：要么 foulPrompt（等待选择），要么 turn 或 frameOver
    const tail = r.effects[r.effects.length - 1];
    ok(['turn', 'foulPrompt', 'frameOver'].includes(tail.type), '最后一条是回合/询问/局终');
    if (tail.type === 'turn') {
      eq((tail as TurnMessage).player, r.state.frame.turn, 'turn.player 与 frame.turn 一致');
    }
    if (tail.type === 'foulPrompt') {
      const pm = tail as FoulPromptMessage;
      eq(pm.chooser, (1 - breaker) as 0 | 1, '由对手选择');
      eq(r.state.pendingMiss?.chooser, pm.chooser, 'state.pendingMiss 同步挂起');
    }
  });

  test('非当前玩家出杆被拒，不改 state；观战者 / 错误令牌也被拒', () => {
    const { state: s0, otherToken } = startedRoom({ seed: 12 });
    const notTurn = reduceRoom(s0, client('shot', { playerToken: otherToken, shot: BREAK_SHOT }, 50), { at: T0, to: 'all' });
    eq(errorOf(notTurn.effects)?.code, 'not_your_turn', '非当前玩家被拒');
    eq(notTurn.state, s0, 'state 不变');
    eq(notTurn.effects.length, 1, '只回一条 error');
    eq(firstOf(notTurn.effects, 'error').refSeq, 50, 'error 带被拒消息的 seq');

    const badTok = reduceRoom(s0, client('shot', { playerToken: 'forged-token', shot: BREAK_SHOT }, 51), { at: T0, to: 'all' });
    eq(errorOf(badTok.effects)?.code, 'bad_token', '伪造令牌被拒');
    eq(badTok.state, s0, 'state 不变');

    // 越界参数直接调 reducer 也被拒
    const badShot = reduceRoom(s0, client('shot', { playerToken: s0.turn === 0 ? TA : TB, shot: { yaw: 0, power: 1.5 } }, 52), { at: T0, to: 'all' });
    eq(errorOf(badShot.effects)?.code, 'invalid_shot', 'power 越界被拒');
    eq(badShot.state, s0, 'state 不变');
  });

  test('重复 seq 幂等拒绝、过期 seq 被拒；合法推进后旧 seq 不能重放', () => {
    const { state: s0, breakerToken, breaker } = startedRoom({ seed: 13 });
    const r1 = reduceRoom(s0, client('shot', breakFields(breakerToken), 200), { at: T0, to: 'all' });
    const s1 = r1.state;
    ok(s1.lastShotSeq === 200, '第一杆被接受');

    // 同一 seq 重发（即使换人或同人）：duplicate_seq，state 完全不变
    const dup = reduceRoom(s1, client('shot', breakFields(breakerToken), 200), { at: T0, to: 'all' });
    eq(errorOf(dup.effects)?.code, 'duplicate_seq', '重复 seq 被拒');
    eq(dup.state, s1, '重复 seq 不改 state');
    eq(typeOf(dup.effects).join(','), 'error', '只回 error');

    // 更旧的 seq：stale_seq
    const stale = reduceRoom(s1, client('shot', breakFields(breakerToken), 150), { at: T0, to: 'all' });
    eq(errorOf(stale.effects)?.code, 'stale_seq', '过期 seq 被拒');
    eq(stale.state, s1, '过期 seq 不改 state');

    // seq 0 / 负数：stale_seq
    const zero = reduceRoom(s1, client('shot', breakFields(breakerToken), 0), { at: T0, to: 'all' });
    eq(errorOf(zero.effects)?.code, 'stale_seq', 'seq 0 被拒');

    // 同人/对手用新 seq 再打：回合已换手，非当前玩家仍被拒
    const holder = s1.frame.turn === 0 ? TA : TB;
    ok(holder === (breaker === 0 ? TB : TA), '正常换手');
    const otherAgain = reduceRoom(s1, client('shot', breakFields(breakerToken), 201), { at: T0, to: 'all' });
    eq(errorOf(otherAgain.effects)?.code, 'not_your_turn', '换手后旧玩家出杆被拒');
  });

  test('严格执行回合循环：连续两杆由不同玩家完成，广播 seq 单调递增', () => {
    let s = startedRoom({ seed: 14 }).state;
    const seqs: number[] = [];
    let lastShotBy = -1;
    for (let i = 0; i < 2; i++) {
      const tok = s.turn === 0 ? TA : TB;
      const fields = i === 0 ? breakFields(tok) : { playerToken: tok, shot: { yaw: 0.8, power: 0.4 } };
      const r = reduceRoom(s, client('shot', fields, 300 + i), { at: T0 + i, to: 'all' });
      ok(!errorOf(r.effects), `第 ${i + 1} 杆应合法：${errorOf(r.effects)?.message}`);
      const sr = firstOf(r.effects, 'shotResult');
      ok(sr.by !== lastShotBy, '两杆出杆者不同');
      lastShotBy = sr.by;
      s = r.state;
      for (const m of r.effects) seqs.push(m.seq);
      // 若在等 Miss 选择，让对手选择「就在这儿打」继续
      if (s.pendingMiss) {
        const chooserTok = s.pendingMiss.chooser === 0 ? TA : TB;
        const pc = reduceRoom(s, client('foulChoice', { playerToken: chooserTok, choice: 'playOn' }, 300 + i + 1000), { at: T0 + i, to: 'all' });
        ok(!errorOf(pc.effects), 'playOn 应合法');
        s = pc.state;
        for (const m of pc.effects) seqs.push(m.seq);
      }
    }
    for (let i = 1; i < seqs.length; i++) ok(seqs[i] > seqs[i - 1], '广播 seq 严格递增');
    eq(s.seq, seqs[seqs.length - 1], 'state.seq 等于最后广播 seq');
  });

  test('广播的 shotResult 可 JSON 往返，且不含 track / Set 等不可序列化对象', () => {
    const { state: s0, breakerToken } = startedRoom({ seed: 15 });
    const r = reduceRoom(s0, client('shot', breakFields(breakerToken), 400), { at: T0, to: 'all' });
    const sr = firstOf(r.effects, 'shotResult');
    eq('track' in sr, false, '精简结果不带 track');
    ok(Array.isArray(sr.cushionContacts), 'cushionContacts 是数组');
    ok(!(sr.cushionContacts instanceof Set), '不是 Set');
    for (const m of r.effects) {
      const text = JSON.stringify(m);
      const back = JSON.parse(text) as ServerMessage;
      eq(JSON.stringify(back), text, `${m.type} JSON 往返一致`);
      ok(Object.keys(back).every(k => (back as unknown as Record<string, unknown>)[k] !== undefined), '没有 undefined 字段');
    }
    // compactShotResult 的结果字段齐全
    const direct = simulateShot(s0.balls.map(b => ({ ...b })), BREAK_SHOT, { difficulty: s0.difficulty });
    const c = compactShotResult(direct);
    eq(c.firstContact, direct.firstContact, 'compact.firstContact');
    eq(c.potted.join(','), direct.potted.join(','), 'compact.potted');
    eq(c.durationMs, direct.durationMs, 'compact.durationMs');
    eq(JSON.stringify(JSON.parse(JSON.stringify(c))), JSON.stringify(c), 'compact 可 JSON 往返');
    // 客户端可用同参数本地重算 track（determinism）
    const local = simulateShot(s0.balls.map(b => ({ ...b })), normalizeShot(sr.shot), { difficulty: sr.difficulty });
    eq(local.track.ids.join(','), direct.track.ids.join(','), '同参数重算 track.ids 一致');
    eq(local.track.data.length, direct.track.data.length, '同参数重算 track 帧数一致');
    eq(local.firstContact, sr.firstContact, '客户端重算结果与服务端一致');
  });
});

/* ════════════════ 4. 罚分、手中球、自由球与 Miss ════════════════ */

describe('罚分与特殊规则：手中球、自由球申报、Miss 选择、三连判负', () => {
  test('母球落袋 → 犯规罚分，下一杆手中球；未 placeCue 直接出杆被拒；placeCue 后出杆通过', () => {
    const { state: base } = startedRoom({ seed: 21 });
    // 场景：母球在 (1500, 780) 朝右上角袋（1784.5, 889）轻推 → 母球落袋
    const layout = sceneLayout({ x: 1500, z: 780 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    let s = forceScene(base, frame, layout, 0);
    const potShot: Shot = { yaw: Math.atan2(889 - 780, 1784.5 - 1500), power: 0.35, elevation: 0, spin: { x: 0, y: 0 } };
    const probe = simulateShot(layout, potShot, { difficulty: 'real' });
    ok(probe.potted.includes('cue'), '夹具：这一杆应让母球落袋');
    const r = reduceRoom(s, client('shot', { playerToken: TA, shot: potShot }, 500), { at: T0, to: 'all' });
    ok(!errorOf(r.effects), `出杆应被接受：${errorOf(r.effects)?.message}`);
    s = r.state;
    // 未先碰 ball on 的犯规可能挂起手动 Miss 询问：由乙选 playOn 接手
    if (s.pendingMiss) {
      eq(s.pendingMiss.chooser, 1, '由乙选择');
      const po = reduceRoom(s, client('foulChoice', { playerToken: TB, choice: 'playOn' }, 499), { at: T0, to: 'all' });
      ok(!errorOf(po.effects), `playOn 应通过：${errorOf(po.effects)?.message}`);
      s = po.state;
    }
    eq(s.frame.handInHand, true, '母球落袋 → 下一杆手中球');
    eq(s.frame.turn, 1, '换手给乙');
    ok(s.frame.players[1].score >= 4, '乙至少得 4 分罚分');
    eq(s.cuePlaced, false, '手中球未落位');
    eq(s.balls.find(b => b.id === 'cue')?.onTable, false, '母球离台');

    // 未 placeCue 直接用新 seq 出杆 → 被拒
    const noPlace = reduceRoom(s, client('shot', { playerToken: TB, shot: { yaw: 3, power: 0.3 } }, 501), { at: T0, to: 'all' });
    eq(errorOf(noPlace.effects)?.code, 'cue_placement_required', '手中球未落位不能出杆');
    eq(noPlace.state, s, 'state 不变');

    // 乙 placeCue：越界（x=900 在 baulk 线前）被夹回 D 区
    const placed = reduceRoom(s, client('placeCue', { playerToken: TB, x: 900, z: 100 }, 502), { at: T0, to: 'all' });
    ok(!errorOf(placed.effects), `placeCue 应成功：${errorOf(placed.effects)?.message}`);
    s = placed.state;
    eq(s.cuePlaced, true, '已落位');
    const cue = s.balls.find(b => b.id === 'cue')!;
    ok(cue.onTable !== false, '母球回到台面');
    ok(cue.x <= BAULK_X + 1e-6, 'x 被夹回 baulk 线后');
    ok(Math.hypot(cue.x - BAULK_X, cue.z) <= T.dRadius + 1e-6, '在 D 区内');
    const turnMsg = firstOf(placed.effects, 'turn');
    ok(turnMsg.cuePos && Math.abs(turnMsg.cuePos.x - cue.x) < 1e-9, 'turn 广播带落位坐标');
    eq(turnMsg.cuePlaced, true, 'turn.cuePlaced=true');

    // 重复 placeCue 被拒
    const rep = reduceRoom(s, client('placeCue', { playerToken: TB, x: -1100, z: 0 }, 503), { at: T0, to: 'all' });
    eq(errorOf(rep.effects)?.code, 'not_allowed', '重复落位被拒');

    // 落位后可以出杆（母球已放好，不再需要 placement）
    const after = reduceRoom(s, client('shot', { playerToken: TB, shot: { yaw: 0.2, power: 0.5 } }, 504), { at: T0, to: 'all' });
    ok(!errorOf(after.effects), `落位后出杆应被接受：${errorOf(after.effects)?.message}`);
    eq(after.state.cuePlaced, false, '出杆后 cuePlaced 复位');
  });

  test('AI 风格：手中球随 shot.placement 一起传（自动夹回 D 区）；重叠落位被拒', () => {
    const { state: base } = startedRoom({ seed: 22 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 1 });
    const layout = sceneLayout({ x: -1000, z: 0 });
    // 先把母球拿掉，模拟手中球
    const noCue = layout.map(b => (b.id === 'cue' ? { ...b, onTable: false } : b));
    frame.turn = 0;
    frame.handInHand = true;
    let s = forceScene(base, frame, noCue, 0);

    // 指定一个与棕球（-1047.5, 0）重叠的落位 → cue_overlap
    const overlap = reduceRoom(s, client('shot', { playerToken: TA, shot: { yaw: 0, power: 0.3 }, placement: { x: -1047.5, z: 0 } }, 510), { at: T0, to: 'all' });
    eq(errorOf(overlap.effects)?.code, 'cue_overlap', '重叠落位被拒');
    eq(overlap.state, s, 'state 不变');

    // 合法落位 + 出杆一步完成：朝 +z 打（避开棕球）
    const okShot = reduceRoom(s, client('shot', { playerToken: TA, shot: { yaw: 0.35, power: 0.85 }, placement: { x: -1150, z: 100 } }, 511), { at: T0, to: 'all' });
    ok(!errorOf(okShot.effects), `placement 出杆应被接受：${errorOf(okShot.effects)?.message}`);
    const sr = firstOf(okShot.effects, 'shotResult');
    ok(sr.placement && sr.placement.x === -1150 && sr.placement.z === 100, 'shotResult 带落位坐标');
    ok(sr.balls.find(b => b.id === 'cue')?.onTable === true, '母球在台面');
    eq(okShot.state.frame.handInHand, false, '手中球只管这一杆');
    // 落位后如果被挂起手动 Miss，chooser 是乙（1）
    if (okShot.state.pendingMiss) eq(okShot.state.pendingMiss.chooser, 1, '由乙选择');
  });

  test('自由球：犯规后 freeBall，nominate 申报指定彩球；非自由球 / 非法申报被拒', () => {
    const { state: base } = startedRoom({ seed: 23 });
    // 构造：甲手中球/母球落袋后，乙获得自由球（直接用 frame 标志进入自由球场景）
    const layout = sceneLayout({ x: -1000, z: 200 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    frame.turn = 0;
    frame.freeBall = false;
    let s = forceScene(base, frame, layout, 0);
    const notFree = reduceRoom(s, client('nominate', { playerToken: TA, ballId: 'blue' }, 520), { at: T0, to: 'all' });
    eq(errorOf(notFree.effects)?.code, 'not_free_ball', '非自由球不能申报');

    // 进入自由球（轮到甲）
    const freeFrame: Frame = { ...frame, freeBall: true, freeBallNominee: null };
    s = forceScene(base, freeFrame, layout, 0);
    const nonPlayer = reduceRoom(s, client('nominate', { playerToken: TB, ballId: 'blue' }, 521), { at: T0, to: 'all' });
    eq(errorOf(nonPlayer.effects)?.code, 'not_your_turn', '非当前玩家不能申报');
    const redNom = reduceRoom(s, client('nominate', { playerToken: TA, ballId: 'red-5' }, 522), { at: T0, to: 'all' });
    eq(errorOf(redNom.effects)?.code, 'bad_nomination', '不能指定红球');
    const cueNom = reduceRoom(s, client('nominate', { playerToken: TA, ballId: 'cue' }, 523), { at: T0, to: 'all' });
    eq(errorOf(cueNom.effects)?.code, 'bad_nomination', '不能指定母球');
    const ghostNom = reduceRoom(s, client('nominate', { playerToken: TA, ballId: 'nope' }, 524), { at: T0, to: 'all' });
    eq(errorOf(ghostNom.effects)?.code, 'bad_nomination', '不认识的球不能指定');
    const offTableNom = reduceRoom(s, client('nominate', { playerToken: TA, ballId: 'red-1' }, 525), { at: T0, to: 'all' });
    // red-1 不在台面，但它也不是彩球，所以同样是 bad_nomination
    eq(errorOf(offTableNom.effects)?.code, 'bad_nomination', '不在台面的球不能指定');

    const good = reduceRoom(s, client('nominate', { playerToken: TA, ballId: 'blue' }, 526), { at: T0, to: 'all' });
    ok(!errorOf(good.effects), `合法申报应通过：${errorOf(good.effects)?.message}`);
    eq(good.state.frame.freeBallNominee, 'blue', '申报写在 frame');
    eq(good.state.frame.freeBall, true, '仍是自由球');
    const turn = firstOf(good.effects, 'turn');
    eq(turn.freeBallNominee, 'blue', 'turn 广播带申报');

    // 取消申报：null
    const clear = reduceRoom(good.state, client('nominate', { playerToken: TA, ballId: null }, 527), { at: T0, to: 'all' });
    ok(!errorOf(clear.effects), '取消申报应通过');
    eq(clear.state.frame.freeBallNominee, null, '申报被清');

    // 自由球出杆：随 shot.nomination 申报；结果与「先 nominateFreeBall 再 applyShotResult」一致
    const nomShot: Shot = { yaw: Math.atan2(0 - 200, 0 - -1000), power: 0.5, elevation: 0, spin: { x: 0, y: 0 } };
    const r = reduceRoom(s, client('shot', { playerToken: TA, shot: nomShot, nomination: 'blue' }, 528), { at: T0, to: 'all' });
    ok(!errorOf(r.effects), `自由球出杆应通过：${errorOf(r.effects)?.message}`);
    const sr = firstOf(r.effects, 'shotResult');
    eq(sr.nomination, 'blue', 'shotResult 带本杆申报');
    eq(r.state.frame.freeBall, false, '这一杆后自由球清除');
    eq(r.state.frame.freeBallNominee, null, '申报一并清除');
    // 非自由球时随杆申报被拒
    const againNom = reduceRoom(r.state, client('shot', { playerToken: r.state.turn === 0 ? TA : TB, shot: nomShot, nomination: 'blue' }, 529), { at: T0, to: 'all' });
    eq(errorOf(againNom.effects)?.code, 'not_free_ball', '不是自由球时随杆申报被拒');
  });

  test('Miss：空杆且出杆前有直线通路 → 挂起等对手选择；playOn 接手；replay 快照回滚且罚分保留', () => {
    // 场景：母球 (-1000, 250)（D 区外右侧，出杆前有直达红球的直线通路）；朝 +x 方向轻推（yaw=0）会先滑过……需要空杆但出杆前可直达红球。
    // 实测：母球 (-1000,250) 朝 yaw=0 轻推 0.05 → firstContact=null；出杆前红球与母球之间无遮挡 → 机械 Miss。
    const { state: base } = startedRoom({ seed: 24 });
    const layout = sceneLayout({ x: -1000, z: 250 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    let s = forceScene(base, frame, layout, 0);
    const missShot: Shot = { yaw: 0, power: 0.05, elevation: 0, spin: { x: 0, y: 0 } };
    const pre = simulateShot(layout, missShot, { difficulty: 'real' });
    ok(pre.firstContact === null, '夹具：这一杆应空杆');

    const r = reduceRoom(s, client('shot', { playerToken: TA, shot: missShot }, 600), { at: T0, to: 'all' });
    ok(!errorOf(r.effects), `出杆应被接受：${errorOf(r.effects)?.message}`);
    s = r.state;
    ok(s.pendingMiss, '应挂起 Miss 选择');
    eq(s.pendingMiss?.manual, false, '机械 Miss 不是手动判的');
    eq(s.pendingMiss?.chooser, 1, '由乙选择');
    eq(s.pendingMiss?.offender, 0, '甲是出杆方');
    eq(s.missCounts[0], 1, '甲连续 Miss 计数 1');
    eq(s.frame.turn, 1, '犯规后 frame.turn 在乙（playOn 由乙接手）');
    ok(s.frame.players[1].score >= 4, '罚分已记给乙');
    const prompt = firstOf(r.effects, 'foulPrompt');
    eq(prompt.manual, false, '机械 Miss 的 foulPrompt.manual=false');
    eq(prompt.chooser, 1, 'foulPrompt.chooser');

    // 挂起期间：甲/乙都不能出杆；non-chooser 不能选择
    const blocked = reduceRoom(s, client('shot', { playerToken: TB, shot: missShot }, 601), { at: T0, to: 'all' });
    eq(errorOf(blocked.effects)?.code, 'pending_miss', '挂起期间不能出杆');
    const wrongChooser = reduceRoom(s, client('foulChoice', { playerToken: TA, choice: 'playOn' }, 602), { at: T0, to: 'all' });
    eq(errorOf(wrongChooser.effects)?.code, 'not_your_turn', '非选择方不能选');

    // 乙选 playOn：接手，台面保持这一杆之后
    const playOn = reduceRoom(s, client('foulChoice', { playerToken: TB, choice: 'playOn' }, 603), { at: T0, to: 'all' });
    ok(!errorOf(playOn.effects), 'playOn 应通过');
    eq(playOn.state.pendingMiss, null, '挂起清除');
    eq(playOn.state.frame.turn, 1, '乙出杆');
    eq(playOn.state.missCounts[0], 1, 'Miss 计数保留');
    ok(typeOf(playOn.effects).includes('turn'), '广播 turn');
    const ballsAfterPlayOn = playOn.state.balls.find(b => b.id === 'cue')!.x;
    ok(ballsAfterPlayOn !== -1000, 'playOn 台面是这一杆之后的位置（母球已动）');

    // 换个房间走 replay：台面回到出杆前，罚分保留，由甲重打
    const { state: base2 } = startedRoom({ seed: 24 });
    const s2 = forceScene(base2, frame, layout, 0);
    const r2 = reduceRoom(s2, client('shot', { playerToken: TA, shot: missShot }, 609), { at: T0, to: 'all' });
    ok(r2.state.pendingMiss, '第二局同样挂起 Miss');
    const pay = r2.state.frame.players[1].score;
    const replay = reduceRoom(r2.state, client('foulChoice', { playerToken: TB, choice: 'replay' }, 610), { at: T0, to: 'all' });
    ok(!errorOf(replay.effects), `replay 应通过：${errorOf(replay.effects)?.message}`);
    eq(replay.state.pendingMiss, null, '挂起清除');
    eq(replay.state.frame.turn, 0, '甲从原位重打');
    eq(replay.state.frame.players[1].score, pay, '罚分保留');
    eq(replay.state.frame.players[0].break, 0, '单杆清零');
    eq(replay.state.frame.handInHand, false, '重打不是手中球');
    eq(replay.state.cuePlaced, false, 'cuePlaced 复位');
    const cueReplay = replay.state.balls.find(b => b.id === 'cue')!;
    eq(cueReplay.x, -1000, '母球回到出杆前 x');
    eq(cueReplay.z, 250, '母球回到出杆前 z');
    eq(replay.state.balls.find(b => b.id === 'red-0')!.x, layout.find(b => b.id === 'red-0')!.x, '红球摆位回滚');
    eq(replay.state.missCounts[0], 1, '连 Miss 计数保留');
    const turn = firstOf(replay.effects, 'turn');
    eq(turn.player, 0, 'turn 广播回甲');
    eq(turn.replay, true, 'turn.replay=true');
    // 重打后可以再出杆（seq 必须更大）
    const again = reduceRoom(replay.state, client('shot', { playerToken: TA, shot: { yaw: 1.0, power: 0.3 } }, 611), { at: T0, to: 'all' });
    ok(!errorOf(again.effects), `重打后出杆应通过：${errorOf(again.effects)?.message}`);
  });

  test('手动 Miss 不适用时：贴球推动（推杆）犯规不会挂起，也拒绝 callMiss', () => {
    const { state: base } = startedRoom({ seed: 28 });
    // 母球贴红球 red-0（目标球，相贴）并大力抬杆推杆 → 犯规但 touchingBallOn 视为已碰到目标球 → 不可判 Miss
    const layout = sceneLayout({ x: 944.95 - T.ballDiameter, z: 0 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    const s = forceScene(base, frame, layout, 0);
    const pushShot: Shot = { yaw: 0, power: 0.9, elevation: 45, spin: { x: 0, y: 0 } };
    const probe = simulateShot(layout, pushShot, { difficulty: 'real' });
    ok(probe.firstContact === 'red-0', '夹具：应碰到贴着的红球');
    const r = reduceRoom(s, client('shot', { playerToken: TA, shot: pushShot }, 840), { at: T0, to: 'all' });
    ok(!errorOf(r.effects), `推杆出杆应被接受：${errorOf(r.effects)?.message}`);
    const sr = firstOf(r.effects, 'shotResult');
    const foul = sr.ruleEvents.find(e => e.type === 'foul');
    ok(foul && foul.type === 'foul' && foul.points >= 4, '应判犯规且罚分');
    eq(r.state.pendingMiss, null, '贴球推杆不挂起 Miss 询问');
    ok(!sr.ruleEvents.some(e => e.type === 'miss'), '不判 Miss');
    eq(r.state.preShot, null, '不可手动判 Miss：不留出杆前快照');

    const call = reduceRoom(r.state, client('foulChoice', { playerToken: TB, choice: 'callMiss' }, 841), { at: T0, to: 'all' });
    eq(errorOf(call.effects)?.code, 'no_pending_miss', '不可判 Miss 时 callMiss 被拒');
    eq(call.state, r.state, 'state 不变');
  });

  test('三连 Miss 判负：三次空杆（对手都选 replay）→ 第 3 次直接 frameOver、对手胜', () => {
    const { state: base } = startedRoom({ seed: 25 });
    const layout = sceneLayout({ x: -1000, z: 250 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    let s = forceScene(base, frame, layout, 0);
    const missShot: Shot = { yaw: 0, power: 0.05, elevation: 0, spin: { x: 0, y: 0 } };

    let seq = 700;
    for (let i = 1; i <= 2; i++) {
      const r = reduceRoom(s, client('shot', { playerToken: TA, shot: missShot }, seq++), { at: T0, to: 'all' });
      ok(!errorOf(r.effects), `第 ${i} 次 Miss 出杆应被接受：${errorOf(r.effects)?.message}`);
      s = r.state;
      eq(s.missCounts[0], i, `第 ${i} 次 Miss 计数`);
      ok(s.pendingMiss, `第 ${i} 次应挂起选择`);
      eq(s.phase, 'playing', '未到三次不判负');
      const rc = reduceRoom(s, client('foulChoice', { playerToken: TB, choice: 'replay' }, seq++), { at: T0, to: 'all' });
      ok(!errorOf(rc.effects), `第 ${i} 次 replay 应通过`);
      s = rc.state;
      eq(s.frame.turn, 0, '回到甲');
    }
    const third = reduceRoom(s, client('shot', { playerToken: TA, shot: missShot }, seq++), { at: T0, to: 'all' });
    ok(!errorOf(third.effects), `第 3 次 Miss 出杆应被接受：${errorOf(third.effects)?.message}`);
    s = third.state;
    eq(s.missCounts[0], 3, '第 3 次 Miss 计数 3');
    eq(s.phase, 'over', '三连 Miss 判负');
    eq(s.frame.over, true, 'frame.over');
    eq(s.frame.winner, 1, '乙胜');
    eq(s.winner, 1, 'state.winner=乙');
    eq(s.overReason, 'miss', 'overReason=miss');
    eq(s.pendingMiss, null, '不再挂起选择');
    const fo = firstOf(third.effects, 'frameOver');
    eq(fo.winner, 1, 'frameOver.winner');
    eq(fo.reason, 'miss', 'frameOver.reason');
    // 判负后不能再出杆
    const after = reduceRoom(s, client('shot', { playerToken: TB, shot: missShot }, seq++), { at: T0, to: 'all' });
    eq(errorOf(after.effects)?.code, 'wrong_phase', '局终后不能出杆');
  });

  test('碰到球则连续 Miss 计数清零', () => {
    const { state: base } = startedRoom({ seed: 26 });
    const layout = sceneLayout({ x: -1000, z: 250 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    let s = forceScene(base, frame, layout, 0);
    const missShot: Shot = { yaw: 0, power: 0.05, elevation: 0, spin: { x: 0, y: 0 } };
    // 第一次 Miss → 乙选 playOn，乙再打空杆？不：乙直接选 replay 让甲重打
    let r = reduceRoom(s, client('shot', { playerToken: TA, shot: missShot }, 750), { at: T0, to: 'all' });
    s = r.state;
    eq(s.missCounts[0], 1, '甲 Miss 1');
    const rc = reduceRoom(s, client('foulChoice', { playerToken: TB, choice: 'replay' }, 751), { at: T0, to: 'all' });
    s = rc.state;
    eq(s.frame.turn, 0, '甲重打');
    // 甲这次朝红球方向正常打（会碰到球，可能进球或至少 firstContact 非空）
    const hitShot: Shot = { yaw: Math.atan2(0 - 250, 944.95 - -1000), power: 0.5, elevation: 0, spin: { x: 0, y: 0 } };
    const rb = reduceRoom(s, client('shot', { playerToken: TA, shot: hitShot }, 752), { at: T0, to: 'all' });
    ok(!errorOf(rb.effects), `正常击球应被接受：${errorOf(rb.effects)?.message}`);
    const sr = firstOf(rb.effects, 'shotResult');
    ok(sr.firstContact, '这一杆应碰到球');
    eq(rb.state.missCounts[0], 0, '碰到球 → 甲连 Miss 清零');
  });

  test('手动 Miss（callMiss）：犯规未先碰 ball on 且无直线通路 → 对手 callMiss 记 Miss 并选重打/接手', () => {
    const { state: base } = startedRoom({ seed: 27 });
    // 场景：母球 (-1100, 0) 与棕球 (-1047.5, 0) 相贴（球心距 52.5），且出杆前无直线通路。
    // 朝 -x 轻推：母球被「打走」并离开棕球（贴球打走不算空杆，也不是机械 Miss），但没先碰 ball on
    // → 犯规 ✓ / 机械 Miss ✗ / 可手动判 Miss ✓。
    const stuck = sceneLayout({ x: -1100, z: 0 });
    const frame = newFrame({ a: '甲', b: '乙', redsLeft: 15 });
    let s = forceScene(base, frame, stuck, 0);
    const awayShot: Shot = { yaw: Math.PI, power: 0.05, elevation: 0, spin: { x: 0, y: 0 } };
    const probe = simulateShot(stuck, awayShot, { difficulty: 'real' });
    ok(probe.firstContact === null, '夹具：这一杆应空杆');
    const rProbe = reduceRoom(s, client('shot', { playerToken: TA, shot: awayShot }, 800), { at: T0, to: 'all' });
    ok(!errorOf(rProbe.effects), `出杆应被接受：${errorOf(rProbe.effects)?.message}`);
    const sr = firstOf(rProbe.effects, 'shotResult');
    const foulEv = sr.ruleEvents.find(e => e.type === 'foul');
    ok(foulEv, '应判犯规');
    ok(!sr.ruleEvents.some(e => e.type === 'miss'), '这一杆不构成机械 Miss');
    s = rProbe.state;
    eq(s.pendingMiss, null, '非机械 Miss 不自动挂起询问');
    eq(s.phase, 'playing', '对局继续');
    eq(s.frame.turn, 1, '犯规后轮到乙');
    ok(s.preShot, '保留出杆前快照供手动 Miss 使用');
    ok(s.frame.players[1].score >= 4, '乙至少得 4 分罚分');

    // 出杆方自己不能再动（不是对手）；对手可以选 playOn / replay / callMiss
    const offenderTry = reduceRoom(s, client('foulChoice', { playerToken: TA, choice: 'callMiss' }, 801), { at: T0, to: 'all' });
    eq(errorOf(offenderTry.effects)?.code, 'not_your_turn', '只有对手能宣布 Miss');
    eq(offenderTry.state, s, '被拒不碰 state');

    // 路径 A：乙直接 callMiss → 记一次 Miss，再次挂起询问（manual=true）
    const call = reduceRoom(s, client('foulChoice', { playerToken: TB, choice: 'callMiss' }, 802), { at: T0, to: 'all' });
    ok(!errorOf(call.effects), `callMiss 应通过：${errorOf(call.effects)?.message}`);
    const afterCall = call.state;
    eq(afterCall.missCounts[0], 1, '甲连 Miss 计数 1');
    ok(afterCall.pendingMiss, 'callMiss 后挂起等乙选择');
    eq(afterCall.pendingMiss?.manual, true, 'manual=true');
    eq(afterCall.pendingMiss?.chooser, 1, '乙选择');
    eq(afterCall.pendingMiss?.offender, 0, '甲是出杆方');
    eq(afterCall.pendingMiss?.consecutive, 1, '连续第 1 次');
    const prompt = firstOf(call.effects, 'foulPrompt');
    eq(prompt.manual, true, 'foulPrompt.manual=true');
    const echo = firstOf(call.effects, 'foulChoice');
    eq(echo.choice, 'callMiss', 'foulChoice 回显 callMiss');
    eq(echo.manual, true, 'foulChoice.manual=true');
    ok(echo.ruleEvents.some(e => e.type === 'miss' && e.manual === true && e.by === 0), 'ruleEvents 带手动 miss 事件');

    // 再选 replay：回滚到出杆前，罚分保留，甲重打
    const pay = afterCall.frame.players[1].score;
    const replay = reduceRoom(afterCall, client('foulChoice', { playerToken: TB, choice: 'replay' }, 803), { at: T0, to: 'all' });
    ok(!errorOf(replay.effects), `replay 应通过：${errorOf(replay.effects)?.message}`);
    eq(replay.state.pendingMiss, null, '挂起清除');
    eq(replay.state.frame.turn, 0, '甲从原位重打');
    eq(replay.state.frame.players[1].score, pay, '罚分保留');
    eq(replay.state.frame.players[0].break, 0, '单杆清零');
    eq(replay.state.balls.find(b => b.id === 'cue')!.x, -1100, '母球回滚到出杆前');
    eq(replay.state.missCounts[0], 1, '连 Miss 计数保留');
    const replayTurn = firstOf(replay.effects, 'turn');
    eq(replayTurn.replay, true, 'turn.replay=true');

    // 路径 B：乙不 callMiss 而是直接 replay → 不记 Miss，直接回滚
    let sB = forceScene(startedRoom({ seed: 27 }).state, frame, stuck, 0);
    sB = reduceRoom(sB, client('shot', { playerToken: TA, shot: awayShot }, 810), { at: T0, to: 'all' }).state;
    const replayB = reduceRoom(sB, client('foulChoice', { playerToken: TB, choice: 'replay' }, 811), { at: T0, to: 'all' });
    ok(!errorOf(replayB.effects), '直接 replay 应通过');
    eq(replayB.state.frame.turn, 0, '甲重打');
    eq(replayB.state.missCounts[0], 0, '没判 Miss，计数不变');
    eq(replayB.state.balls.find(b => b.id === 'cue')!.x, -1100, '母球回滚');

    // 路径 C：乙选 playOn → 接手，台面保持这一杆之后
    let sC = forceScene(startedRoom({ seed: 27 }).state, frame, stuck, 0);
    sC = reduceRoom(sC, client('shot', { playerToken: TA, shot: awayShot }, 820), { at: T0, to: 'all' }).state;
    const playC = reduceRoom(sC, client('foulChoice', { playerToken: TB, choice: 'playOn' }, 821), { at: T0, to: 'all' });
    eq(playC.state.frame.turn, 1, '乙接手');
    eq(playC.state.preShot, null, '快照清空');
    ok(playC.state.balls.find(b => b.id === 'cue')!.x < -1100, '台面保持这一杆之后');
    // 之后不能再对这条犯规 callMiss / replay
    const late = reduceRoom(playC.state, client('foulChoice', { playerToken: TB, choice: 'callMiss' }, 822), { at: T0, to: 'all' });
    eq(errorOf(late.effects)?.code, 'no_pending_miss', '已接手后不能再宣布 Miss');
  });
});

/* ════════════════ 5. 黑球决胜 / 清彩 / 认输 / 重赛 / 离场 ════════════ */

describe('清彩完整、黑球重摆决胜、认输、重赛与离场', () => {
  test('清彩阶段打最后黑球 → 局终 frameOver(reason=rules)；平分会重摆黑球决胜', () => {
    const { state: base } = startedRoom({ seed: 31 });
    // 场景：只剩黑球，母球在 (1000, 300) 朝右上角袋打黑球；先验夹具确实落袋
    const dx = 1784.5 - 1460.5, dz = 889 - 0;
    const len = Math.hypot(dx, dz);
    const ux = dx / len, uz = dz / len;
    const cuePos = { x: 1460.5 - ux * 400, z: 0 - uz * 400 };
    const l2 = sceneLayout(cuePos).map(b => {
      if (b.id === 'black') return { ...b, x: 1460.5, z: 0, onTable: true };
      if (b.kind === 'colour' || b.kind === 'red') return { ...b, onTable: false };
      return b;
    });
    const shot: Shot = { yaw: Math.atan2(uz, ux), power: 0.35, elevation: 0, spin: { x: 0, y: 0 } };
    const probe = simulateShot(l2, shot, { difficulty: 'real' });
    ok(probe.potted.includes('black'), '夹具：这一杆应打进黑球');

    // ① 平局：23 : 30，打进黑球 → 23+7=30，重摆黑球决胜
    const frameTie = clearingFrame('black', ['black'] as Frame['coloursOn']);
    frameTie.players[0].score = 23;
    frameTie.players[1].score = 30;
    let s = forceScene(base, frameTie, l2, 0);
    let r = reduceRoom(s, client('shot', { playerToken: TA, shot }, 900), { at: T0, to: 'all' });
    ok(!errorOf(r.effects), `黑球出杆应被接受：${errorOf(r.effects)?.message}`);
    s = r.state;
    eq(s.frame.respottedBlack, true, '平局 → 重摆黑球决胜');
    eq(s.phase, 'playing', '重摆黑球时未结束');
    eq(s.frame.players[0].score, 30, '甲加 7 分追平');
    eq(s.frame.players[1].score, 30, '乙 30');
    ok(s.frame.handInHand, '对手手中球');
    ok(s.balls.find(b => b.id === 'black')?.onTable !== false, '黑球回到台面');
    eq(s.frame.turn, 1, '轮到乙');
    eq(s.frame.ballOn, 'black', '目标黑球');
    // 黑球摆回：黑球点被母球占着时按规则让位到最高分空点位，不能与其他球重叠
    const black = s.balls.find(b => b.id === 'black')!;
    for (const b of s.balls) {
      if (b.id === 'black' || b.onTable === false) continue;
      ok(Math.hypot(b.x - black.x, b.z - black.z) >= T.ballDiameter - 1e-6, `黑球不与 ${b.id} 重叠`);
    }
    ok(firstOf(r.effects, 'shotResult').ruleEvents.some(e => e.type === 'respottedBlack'), 'ruleEvents 带 respottedBlack');

    // ② 非平局：23 : 20，打进黑球 → 30 : 20，局终 rules
    const frameWin = clearingFrame('black', ['black'] as Frame['coloursOn']);
    frameWin.players[0].score = 23;
    frameWin.players[1].score = 20;
    const sWin = forceScene(base, frameWin, l2, 0);
    const rWin = reduceRoom(sWin, client('shot', { playerToken: TA, shot }, 910), { at: T0, to: 'all' });
    ok(!errorOf(rWin.effects), `黑球出杆应被接受：${errorOf(rWin.effects)?.message}`);
    eq(rWin.state.phase, 'over', '非平局 → 局终');
    eq(rWin.state.winner, 0, '甲胜');
    eq(rWin.state.overReason, 'rules', 'overReason=rules');
    eq(rWin.state.frame.players[0].score, 30, '甲 30');
    const fo = firstOf(rWin.effects, 'frameOver');
    eq(fo.winner, 0, 'frameOver.winner');
    eq(fo.reason, 'rules', 'frameOver.reason=rules');
  });

  test('认输：只有当前出杆方能认输，对手胜，广播 frameOver(reason=concede)；局终后不能再认输', () => {
    const { state: s0, breakerToken, otherToken, breaker } = startedRoom({ seed: 32 });
    const notTurn = reduceRoom(s0, client('concede', { playerToken: otherToken }, 910), { at: T0, to: 'all' });
    eq(errorOf(notTurn.effects)?.code, 'not_your_turn', '非当前出杆方不能认输');
    eq(notTurn.state, s0, 'state 不变');

    const r = reduceRoom(s0, client('concede', { playerToken: breakerToken }, 911), { at: T0, to: 'all' });
    ok(!errorOf(r.effects), `认输应通过：${errorOf(r.effects)?.message}`);
    eq(r.state.phase, 'over', '局终');
    eq(r.state.frame.over, true, 'frame.over');
    eq(r.state.frame.winner, (1 - breaker) as 0 | 1, '对手胜');
    eq(r.state.winner, (1 - breaker) as 0 | 1, 'state.winner');
    eq(r.state.overReason, 'concede', 'overReason');
    const fo = firstOf(r.effects, 'frameOver');
    eq(fo.winner, (1 - breaker) as 0 | 1, 'frameOver.winner');
    eq(fo.reason, 'concede', 'frameOver.reason');

    const twice = reduceRoom(r.state, client('concede', { playerToken: breakerToken }, 912), { at: T0, to: 'all' });
    eq(errorOf(twice.effects)?.code, 'wrong_phase', '已结束不能再认输');
  });

  test('重赛：双方都 rematch 才开下一局；gameNo 递增、开球方按 seed 确定性派发、分数清零', () => {
    let s = startedRoom({ seed: 33 }).state;
    const firstBreaker = s.turn;
    const before = reduceRoom(s, client('concede', { playerToken: s.turn === 0 ? TA : TB }, 920), { at: T0, to: 'all' });
    s = before.state;
    eq(s.phase, 'over', '已结束');

    // 未结束的房间不能 rematch
    const playingRoom = startedRoom({ seed: 33 });
    const early = reduceRoom(playingRoom.state, client('rematchRequest', { playerToken: TA }, 921), { at: T0, to: 'all' });
    eq(errorOf(early.effects)?.code, 'wrong_phase', '对局中不能重赛');

    const one = reduceRoom(s, client('rematchRequest', { playerToken: TA }, 922), { at: T0, to: 'all' });
    ok(!errorOf(one.effects), 'rematchRequest 应通过');
    eq(typeOf(one.effects).includes('started'), false, '单方请求不开局');
    eq(one.state.rematch[0], true, '甲已请求');
    s = one.state;

    const two = reduceRoom(s, client('rematchAccept', { playerToken: TB }, 923), { at: T0, to: 'all' });
    ok(!errorOf(two.effects), 'rematchAccept 应通过');
    const started = firstOf(two.effects, 'started');
    s = two.state;
    eq(s.phase, 'playing', '新一局开始');
    eq(s.gameNo, 2, '第 2 局');
    eq(started.gameNo, 2, 'started.gameNo=2');
    eq(started.breaker, s.turn, '新开球方');
    eq(started.breaker, breakerFor(33, 2), '开球方按 seed+局号确定性派生');
    eq(s.frame.players[0].score, 0, '分数清零');
    eq(s.frame.players[1].score, 0, '分数清零');
    eq(s.frame.redsLeft, 15, '红球复位');
    eq(s.snapshots.length, 1, '新局快照重置');
    eq(s.rematch.join(','), 'false,false', '重赛标记复位');
    eq(typeof firstBreaker, 'number', 'firstBreaker 存在');
    // 同 seed 同流程第二次：结果完全相同
    let t = startedRoom({ seed: 33 }).state;
    t = reduceRoom(t, client('concede', { playerToken: t.turn === 0 ? TA : TB }, 920), { at: T0, to: 'all' }).state;
    t = reduceRoom(t, client('rematchRequest', { playerToken: TA }, 922), { at: T0, to: 'all' }).state;
    t = reduceRoom(t, client('rematchAccept', { playerToken: TB }, 923), { at: T0, to: 'all' }).state;
    eq(t.turn, s.turn, '同 seed 重赛开球方一致');
    eq(t.gameNo, s.gameNo, 'gameNo 一致');
  });

  test('leave：大厅离开释放座位；对局中离开判负；观战计数不受影响', () => {
    let s = reduceRoom(initialRoomState(), client('create', { name: '甲', playerToken: TA, roomCode: ROOM, seed: 34 }, 930), { at: T0, to: 'all' }).state;
    s = reduceRoom(s, client('join', { roomCode: ROOM, name: '乙', playerToken: TB }, 931), { at: T0, to: 'all' }).state;
    s = reduceRoom(s, client('join', { roomCode: 'ABC234', name: 'x', playerToken: 'tok-x' }, 932), { at: T0, to: 'all' }).state;
    // 满员了先让乙离开
    const left = reduceRoom(s, client('leave', { playerToken: TB }, 933), { at: T0, to: 'all' });
    ok(!errorOf(left.effects), '大厅离开应通过');
    eq(left.state.players[1], null, '座位释放');
    eq(left.state.phase, 'lobby', '仍在大厅');
    eq(firstOf(left.effects, 'left').forfeited, false, '大厅离开不判负');
    s = left.state;
    // 新玩家可以补位
    s = reduceRoom(s, client('join', { roomCode: ROOM, name: '丙', playerToken: 'tok-C' }, 934), { at: T0, to: 'all' }).state;
    eq(s.players[1]?.name, '丙', '补位成功');

    // 对局中离开 → 判负
    const { state: p0, breakerToken } = startedRoom({ seed: 35 });
    const out = reduceRoom(p0, client('leave', { playerToken: breakerToken }, 935), { at: T0, to: 'all' });
    ok(!errorOf(out.effects), '对局中离开被接受（记判负）');
    eq(out.state.phase, 'over', '局终');
    eq(out.state.overReason, 'left', 'overReason=left');
    eq(out.state.winner, p0.turn === 0 ? 1 : 0, '留下的一方胜');
    const leftMsg = firstOf(out.effects, 'left');
    eq(leftMsg.forfeited, true, 'forfeited=true');
    eq(leftMsg.winner, out.state.winner, 'left.winner');
    const fo = firstOf(out.effects, 'frameOver');
    eq(fo.reason, 'left', 'frameOver.reason=left');
    eq(fo.winner, out.state.winner, 'frameOver.winner');
  });
});

/* ════════════════ 6. 断线 / 重连 ════════════════ */

describe('断线、重连与快照恢复', () => {
  test('disconnect 标记 connected=false（reducer 维护连接态）；resume 用 token 恢复同一玩家并返回 snapshot', () => {
    let s = startedRoom({ seed: 41 }).state;
    const tok = s.turn === 0 ? TA : TB;
    const id = s.turn;

    // 先打一杆，拿到 lastSeq
    const r1 = reduceRoom(s, client('shot', breakFields(tok), 1000), { at: T0, to: 'all' });
    s = r1.state;
    const lastSeq = s.seq;
    ok(s.players[id]?.connected === true, '初始在线');

    // 模拟服务端驱动断线超时：disconnect（内部动作）
    const disc: DisconnectAction = { type: 'disconnect', playerToken: tok };
    const rd = reduceRoom(s, disc, { at: T0 + 5000, to: 'all' });
    ok(!errorOf(rd.effects), 'disconnect 应通过');
    s = rd.state;
    eq(s.players[id]?.connected, false, '标记离线');
    const pres = firstOf(rd.effects, 'presence');
    eq(pres.connected, false, '广播 presence offline');
    eq(pres.playerId, id, 'presence.playerId');

    // 重复 disconnect 幂等（不再广播）
    const rd2 = reduceRoom(s, disc, { at: T0 + 6000, to: 'all' });
    eq(rd2.state, s, '重复 disconnect 不改 state');
    eq(rd2.effects.length, 0, '不重复广播');

    // 断线广播 presence 后 seq 前进；客户端仍持断线前的 lastSeq → upToDate=false，但拿到的仍是当前权威状态
    const rr = reduceRoom(s, client('resume', { playerToken: tok, lastSeq }, 1001), { at: T0 + 7000, to: id });
    ok(!errorOf(rr.effects), `resume 应通过：${errorOf(rr.effects)?.message}`);
    s = rr.state;
    eq(s.players[id]?.connected, true, '恢复在线');
    eq(playerByToken(s, tok), id, '恢复同一玩家座位');
    const snap = firstOf(rr.effects, 'snapshot') as SnapshotMessage;
    eq(snap.playerId, id, 'snapshot.playerId');
    eq(snap.lastSeq, lastSeq, '回显 lastSeq');
    eq(snap.upToDate, false, 'lastSeq 落后于当前 seq → upToDate=false');
    eq(snap.state.seq, s.seq, 'snapshot.state.seq 与当前一致');
    eq(snap.state.frame.players[1].score, s.frame.players[1].score, '快照带最新比分');
    eq(snap.state.balls.length, s.balls.length, '快照带球位');
    eq(snap.to, id, 'snapshot 只回给该玩家');
    const pres2 = firstOf(rr.effects, 'presence');
    eq(pres2.connected, true, '广播 presence online');

    // 已追平（lastSeq = 当前 seq）→ upToDate=true
    const rr2 = reduceRoom(s, client('resume', { playerToken: tok, lastSeq: s.seq }, 1002), { at: T0 + 8000, to: id });
    const snap2 = firstOf(rr2.effects, 'snapshot');
    eq(snap2.upToDate, true, 'lastSeq 与当前 seq 相同 → upToDate=true');
    eq(snap2.state.seq, s.seq, '仍是当前权威状态');
  });

  test('resume：错误令牌 / 观战令牌被拒；未 offline 的直接 resume 也回 snapshot', () => {
    const { state: s } = startedRoom({ seed: 42 });
    const bad = reduceRoom(s, client('resume', { playerToken: 'wrong-token', lastSeq: 0 }, 1100), { at: T0, to: 'all' });
    eq(errorOf(bad.effects)?.code, 'bad_token', '错误令牌被拒');
    eq(bad.state, s, '被拒不碰 state');

    const spec = reduceRoom(s, client('resume', { playerToken: TS, lastSeq: 0 }, 1101), { at: T0, to: 'all' });
    eq(errorOf(spec.effects)?.code, 'bad_token', '观战令牌不能 resume 成玩家');

    const direct = reduceRoom(s, client('resume', { playerToken: TA, lastSeq: s.seq }, 1102), { at: T0, to: 0 });
    const snap = firstOf(direct.effects, 'snapshot');
    eq(snap.state.seq, s.seq, '在线时 resume 也回当前 state');
    eq(snap.upToDate, true, 'upToDate');
    eq(typeOf(direct.effects).join(','), 'snapshot', '在线时只回 snapshot（不广播 presence）');
  });

  test('重连后能继续出杆：恢复的玩家用新 seq 出杆成功；同一玩家重发旧 seq 仍被拒', () => {
    let s = startedRoom({ seed: 43 }).state;
    const breakerTok = s.turn === 0 ? TA : TB;
    const r1 = reduceRoom(s, client('shot', breakFields(breakerTok), 1200), { at: T0, to: 'all' });
    s = r1.state;
    if (s.pendingMiss) {
      const chooser = s.pendingMiss.chooser === 0 ? TA : TB;
      s = reduceRoom(s, client('foulChoice', { playerToken: chooser, choice: 'playOn' }, 1201), { at: T0, to: 'all' }).state;
    }
    // 当前回合玩家断线再恢复
    const tok = s.turn === 0 ? TA : TB;
    s = reduceRoom(s, { type: 'disconnect', playerToken: tok }, { at: T0 + 1, to: 'all' }).state;
    const resumed = reduceRoom(s, client('resume', { playerToken: tok, lastSeq: s.seq }, 1202), { at: T0 + 2, to: 'all' });
    ok(!errorOf(resumed.effects), 'resume 通过');
    s = resumed.state;
    const again = reduceRoom(s, client('shot', { playerToken: tok, shot: { yaw: 0.8, power: 0.4 }, ...(s.frame.handInHand ? { placement: { x: -1000, z: 200 } } : {}) }, 1203), { at: T0 + 3, to: 'all' });
    ok(!errorOf(again.effects), `重连后出杆应通过：${errorOf(again.effects)?.message}`);
    s = again.state;
    if (s.pendingMiss) {
      const chooser = s.pendingMiss.chooser === 0 ? TA : TB;
      s = reduceRoom(s, client('foulChoice', { playerToken: chooser, choice: 'playOn' }, 1204), { at: T0 + 4, to: 'all' }).state;
    }
    if (!s.frame.over && !s.pendingMiss) {
      // 同一玩家重发刚用过的 seq 1203 → duplicate_seq；更早的 seq 1200 → stale_seq
      const dup = reduceRoom(s, client('shot', { playerToken: tok, shot: { yaw: 0.8, power: 0.4 }, ...(s.frame.handInHand ? { placement: { x: -1000, z: 200 } } : {}) }, 1203), { at: T0 + 5, to: 'all' });
      ok(['duplicate_seq', 'not_your_turn'].includes(errorOf(dup.effects)?.code || ''), '同一玩家重发 seq 被拒');
    }
  });

  test('两名玩家各自的客户端 seq 独立递增互不影响（真实两连接 sendSeq 都从 1 合计）', () => {
    let s = startedRoom({ seed: 44 }).state;
    // 模拟真实客户端：connect → create(1) / join(1) → ready(2) → 各自第一杆 seq=3
    s = { ...s, lastShotSeqByPlayer: [0, 0], lastShotSeq: 0 };
    const breaker = s.turn;
    const otherId = (1 - breaker) as 0 | 1;
    const tokOf = (id: 0 | 1) => (id === 0 ? TA : TB);
    const r1 = reduceRoom(s, client('shot', { playerToken: tokOf(breaker), shot: BREAK_SHOT }, 3), { at: T0, to: 'all' });
    ok(!errorOf(r1.effects), `甲 seq=3 应通过：${errorOf(r1.effects)?.message}`);
    s = r1.state;
    if (s.pendingMiss) {
      s = reduceRoom(s, client('foulChoice', { playerToken: tokOf(s.pendingMiss.chooser), choice: 'playOn' }, 4), { at: T0 + 1, to: 'all' }).state;
    }
    if (!s.frame.over && !s.pendingMiss && s.frame.turn === otherId) {
      const r2 = reduceRoom(s, client('shot', { playerToken: tokOf(otherId), shot: { yaw: 0.9, power: 0.35 } }, 3), { at: T0 + 2, to: 'all' });
      ok(!errorOf(r2.effects), `乙 seq=3 应通过（不能因甲的 seq=3 被误判 duplicate）：${errorOf(r2.effects)?.message}`);
    }
  });
});

/* ════════════════ 7. 观战只读 ════════════════ */

describe('观战只读：spectate / publicState 不泄露令牌 / 观战操作被拒', () => {
  test('spectate 返回只读 state；观战者的 shot / foulChoice / placeCue / nominate / concede 全被拒为 read_only', () => {
    const { state: s0 } = startedRoom({ seed: 51, spectateToken: TS });
    const before = s0.seq;
    const r = reduceRoom(s0, client('spectate', { roomCode: ROOM, spectateToken: TS }, 1300), { at: T0, to: 'spectator' });
    ok(!errorOf(r.effects), `观战应通过：${errorOf(r.effects)?.message}`);
    const st = firstOf(r.effects, 'state') as StateMessage;
    eq(st.readOnly, true, 'readOnly=true');
    eq(st.to, 'spectator', '发给观战者');
    eq(st.state.roomCode, ROOM, '带房间码');
    eq(st.seq, before, '只读回包不递增 seq');
    eq(r.state.spectators, 1, '观战计数 +1');

    const view = spectateView(r.state);
    eq(view.readOnly, true, 'spectateView.readOnly');

    // 观战者视角发各种操作：用观战令牌当 playerToken
    const cases: Array<[ClientMessage, string]> = [
      [client('shot', { playerToken: TS, shot: BREAK_SHOT }, 1301), 'shot'],
      [client('foulChoice', { playerToken: TS, choice: 'playOn' }, 1302), 'foulChoice'],
      [client('placeCue', { playerToken: TS, x: -1000, z: 0 }, 1303), 'placeCue'],
      [client('nominate', { playerToken: TS, ballId: 'blue' }, 1304), 'nominate'],
      [client('concede', { playerToken: TS }, 1305), 'concede'],
      [client('ready', { playerToken: TS, ready: true }, 1306), 'ready'],
      [client('rematchRequest', { playerToken: TS }, 1307), 'rematchRequest'],
    ];
    for (const [msg, label] of cases) {
      const res = reduceRoom(r.state, msg, { at: T0, to: 'spectator' });
      eq(errorOf(res.effects)?.code, 'read_only', `观战者 ${label} 被拒为 read_only`);
      eq(res.state, r.state, `观战者 ${label} 不改 state`);
    }
  });

  test('观战令牌校验：配了观战令牌必须带对的；房间码不对被拒', () => {
    const { state: s0 } = startedRoom({ seed: 52, spectateToken: TS });
    const missing = reduceRoom(s0, client('spectate', { roomCode: ROOM }, 1310), { at: T0, to: 'spectator' });
    eq(errorOf(missing.effects)?.code, 'bad_token', '缺观战令牌被拒');
    const wrong = reduceRoom(s0, client('spectate', { roomCode: ROOM, spectateToken: 'nope' }, 1311), { at: T0, to: 'spectator' });
    eq(errorOf(wrong.effects)?.code, 'bad_token', '错观战令牌被拒');
    // 玩家令牌不能当观战令牌
    const asPlayer = reduceRoom(s0, client('spectate', { roomCode: ROOM, spectateToken: TA }, 1312), { at: T0, to: 'spectator' });
    eq(errorOf(asPlayer.effects)?.code, 'bad_token', '玩家令牌不能观看（视作无效观战令牌）');
    const wrongRoom = reduceRoom(s0, client('spectate', { roomCode: 'ZZZ999', spectateToken: TS }, 1313), { at: T0, to: 'spectator' });
    eq(errorOf(wrongRoom.effects)?.code, 'no_room', '房间码不对被拒');
    const good = reduceRoom(s0, client('spectate', { roomCode: ROOM, spectateToken: TS }, 1314), { at: T0, to: 'spectator' });
    ok(!errorOf(good.effects), '带对令牌通过');

    // 没配观战令牌的房间：不带令牌可以看；带未知令牌被拒
    const open = startedRoom({ seed: 53 }).state;
    ok(!errorOf(reduceRoom(open, client('spectate', { roomCode: ROOM }, 1315), { at: T0, to: 'spectator' }).effects), '无令牌房间可直接观战');
    eq(errorOf(reduceRoom(open, client('spectate', { roomCode: ROOM, spectateToken: 'xyz' }, 1316), { at: T0, to: 'spectator' }).effects)?.code, 'bad_token', '无令牌房间带未知令牌被拒');
  });

  test('publicState / spectateView / 广播消息不泄露 playerToken 与 spectateToken', () => {
    const { state: s0, breakerToken } = startedRoom({ seed: 54, spectateToken: TS });
    const r = reduceRoom(s0, client('shot', breakFields(breakerToken), 1320), { at: T0, to: 'all' });
    const s = r.state;
    const pub = JSON.stringify(publicState(s));
    ok(!pub.includes(TA), 'publicState 不含甲令牌');
    ok(!pub.includes(TB), 'publicState 不含乙令牌');
    ok(!pub.includes(TS), 'publicState 不含观战令牌');
    const view = JSON.stringify(spectateView(s));
    ok(!view.includes(TA) && !view.includes(TB) && !view.includes(TS), 'spectateView 不含任何令牌');
    const effectText = JSON.stringify(r.effects);
    ok(!effectText.includes(TA) && !effectText.includes(TB) && !effectText.includes(TS), '广播消息不含任何令牌');
    const snapText = JSON.stringify(publicState(s).players);
    ok(!snapText.includes('token'), 'players 视图没有 token 字段');
  });
});

/* ════════════════ 8. 不可变性、序列化、确定性 ════════════════ */

describe('不可变性、JSON 序列化与确定性重放', () => {
  test('reducer 不修改传入的 state（深比较）', () => {
    const { state: s0, breakerToken } = startedRoom({ seed: 61 });
    const snapshot = JSON.stringify(s0);
    const deepFreeze = (o: unknown): void => {
      if (!o || typeof o !== 'object') return;
      Object.freeze(o);
      for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
    };
    deepFreeze(s0);
    // 冻结后仍能正常归约（若 reducer 就地改了入参会在此抛错）
    const r1 = reduceRoom(s0, client('shot', breakFields(breakerToken), 1400), { at: T0, to: 'all' });
    ok(!errorOf(r1.effects), `冻结 state 上出杆应通过：${errorOf(r1.effects)?.message}`);
    eq(JSON.stringify(s0), snapshot, '入参 state 序列化前后完全一致');
    ok(r1.state !== s0, '返回新 state 对象');
    ok(r1.state.balls !== s0.balls, '返回新 balls 数组');
    ok(r1.state.frame !== s0.frame, '返回新 frame 对象');

    // 被拒的动作也不改入参
    const s1 = r1.state;
    const snap1 = JSON.stringify(s1);
    reduceRoom(s1, client('shot', { playerToken: 'bad', shot: BREAK_SHOT }, 1401), { at: T0, to: 'all' });
    eq(JSON.stringify(s1), snap1, '被拒后入参不变');
  });

  test('所有 ServerMessage 可 JSON.stringify 且往返一致（含 started / shotResult / frameOver / snapshot / error）', () => {
    let s = initialRoomState();
    let lastSeq = 0;
    const check = (msgs: readonly ServerMessage[]): void => {
      for (const m of msgs) {
        const text = JSON.stringify(m);
        const back = JSON.parse(text) as ServerMessage;
        eq(back.type, m.type, `往返 type 一致`);
        eq(back.seq, m.seq, `往返 seq 一致`);
        eq(back.to, m.to, `往返 to 一致`);
        eq(JSON.stringify(back), text, `${m.type} 往返序列化逐字一致`);
        if (m.type !== 'error') ok(m.seq >= lastSeq, `非 error 消息 seq 不回退（${m.type} ${m.seq} vs ${lastSeq}）`);
        if (m.seq > 0) lastSeq = Math.max(lastSeq, m.seq);
      }
    };
    let r = reduceRoom(s, client('create', { name: '甲', playerToken: TA, roomCode: ROOM, seed: 62, spectateToken: TS }, 1), { at: T0, to: 'all' });
    check(r.effects); s = r.state;
    r = reduceRoom(s, client('join', { roomCode: ROOM, name: '乙', playerToken: TB }, 2), { at: T0, to: 'all' });
    check(r.effects); s = r.state;
    r = reduceRoom(s, client('spectate', { roomCode: ROOM, spectateToken: TS }, 3), { at: T0, to: 'spectator' });
    check(r.effects); s = r.state;
    r = reduceRoom(s, client('ready', { playerToken: TA, ready: true }, 4), { at: T0, to: 'all' });
    check(r.effects); s = r.state;
    r = reduceRoom(s, client('ready', { playerToken: TB, ready: true }, 5), { at: T0, to: 'all' });
    check(r.effects); s = r.state;
    const breakerTok = s.turn === 0 ? TA : TB;
    r = reduceRoom(s, client('shot', breakFields(breakerTok), 6), { at: T0, to: 'all' });
    check(r.effects); s = r.state;
    if (s.pendingMiss) {
      const chooserTok = s.pendingMiss.chooser === 0 ? TA : TB;
      r = reduceRoom(s, client('foulChoice', { playerToken: chooserTok, choice: 'playOn' }, 7), { at: T0, to: 'all' });
      check(r.effects); s = r.state;
    }
    r = reduceRoom(s, client('resume', { playerToken: TA, lastSeq: s.seq }, 8), { at: T0, to: 0 });
    check(r.effects); s = r.state;
    r = reduceRoom(s, client('ping', {}, 9), { at: T0, to: 'all' });
    check(r.effects); s = r.state;
    r = reduceRoom(s, client('shot', { playerToken: 'nope', shot: BREAK_SHOT }, 10), { at: T0, to: 'all' });
    check(r.effects);
    // 认输 → frameOver
    r = reduceRoom(s, client('concede', { playerToken: s.turn === 0 ? TA : TB }, 11), { at: T0, to: 'all' });
    check(r.effects);
    ok(firstOf(r.effects, 'frameOver'), '走到 frameOver 覆盖');
  });

  test('确定性：同一初始状态 + 同一动作序列两次跑 reduceRoom，结果完全一致', () => {
    const run = (): { state: RoomState; transcript: string } => {
      let s = initialRoomState();
      const log: string[] = [];
      const step = (action: RoomAction, ctxAt: number, to: 'all' | 'spectator' | 0 | 1 = 'all'): void => {
        const r = reduceRoom(s, action, { at: ctxAt, to });
        s = r.state;
        log.push(JSON.stringify(r.effects));
      };
      step(client('create', { name: '甲', playerToken: TA, seed: 99, difficulty: 'normal' }, 1), T0);
      const code = s.roomCode;
      step(client('join', { roomCode: code, name: '乙', playerToken: TB }, 2), T0 + 1);
      step(client('ready', { playerToken: TA, ready: true }, 3), T0 + 2);
      step(client('ready', { playerToken: TB, ready: true }, 4), T0 + 3);
      // 打 4 杆（含 Miss 选择），全部走确定性路径
      let seq = 10;
      for (let i = 0; i < 4 && s.phase === 'playing'; i++) {
        const tok = s.turn === 0 ? TA : TB;
        const shot: Shot = i % 2 === 0
          ? { yaw: 0.4, power: 0.85, elevation: 0, spin: { x: 0, y: 0 } }
          : { yaw: 0.6, power: 0.5, elevation: 0, spin: { x: 0.2, y: -0.3 } };
        step(client('shot', s.frame.handInHand ? { playerToken: tok, shot, placement: { x: -1000, z: 200 } } : { playerToken: tok, shot }, seq++), T0 + 10 + i);
        if (s.pendingMiss) {
          step(client('foulChoice', { playerToken: TB, choice: 'playOn' }, seq++), T0 + 10 + i);
        }
      }
      return { state: s, transcript: log.join('\n') };
    };
    const a = run();
    const b = run();
    eq(a.transcript, b.transcript, '两次运行的广播消息逐条一致');
    eq(JSON.stringify(a.state), JSON.stringify(b.state), '两次运行的最终 RoomState 逐字一致');
    eq(a.state.roomCode, b.state.roomCode, '房间码一致');
    eq(a.state.seq, b.state.seq, 'seq 一致');
    ok(a.state.shotCount >= 2, '至少走了几杆');
  });

  test('带种子 rng 与 AI 接缝：roomRng 确定、可驱动 makeRng；AI 决策输入只需 balls + frame + rng', () => {
    const s = startedRoom({ seed: 71 }).state;
    const r1 = roomRng(s);
    const r2 = roomRng(s);
    eq(r1(), r2(), '同 state 同种子 → 同随机序列');
    eq(r1(), r2(), '继续一致');
    eq(roomRng({ ...s, shotCount: s.shotCount + 1 })(), roomRng({ ...s, shotCount: s.shotCount + 1 })(), '换杆数后仍可复现（同杆数同序列）');
    eq(s.seed, 71, 'seed 在 state');
    eq(s.gameNo, 1, 'gameNo 在 state');

    // 房间场景可驱动 AI 决策：同 roomRng 种子 → chooseShot 同 shot；且 shot 经 normalizeShot 可送进 reducer
    const rngA = roomRng(s);
    const rngB = roomRng(s);
    const aiA = chooseShot({ balls: s.balls, frame: s.frame, rng: rngA }, 'amateur');
    const aiB = chooseShot({ balls: s.balls, frame: s.frame, rng: rngB }, 'amateur');
    eq(JSON.stringify(aiA), JSON.stringify(aiB), '同房间种子 → AI 决策一致（确定性）');
    ok(typeof aiA.yaw === 'number' && aiA.power! > 0, 'AI 返回了可用出杆');
    const norm = normalizeShot(aiA);
    eq(norm.spin.y, aiA.spin && aiA.spin.y != null ? aiA.spin.y : 0, 'AI shot 可归一化');
  });

  test('messagesFor / spectatorMessages 按受众过滤：定向快照不广播，广播不漏掉观战者', () => {
    const { state: s0 } = startedRoom({ seed: 72, spectateToken: TS });
    const rr = reduceRoom(s0, client('resume', { playerToken: TA, lastSeq: s0.seq }, 1500), { at: T0, to: 0 });
    eq(messagesFor(rr.effects, 0).length, 1, 'resume 的 snapshot 只发给 0 号');
    eq(messagesFor(rr.effects, 1).length, 0, '1 号收不到 0 号的快照');
    eq(spectatorMessages(rr.effects).length, 0, '观战者收不到玩家快照');

    const { state: s1, breakerToken } = startedRoom({ seed: 73, spectateToken: TS });
    const rs = reduceRoom(s1, client('shot', breakFields(breakerToken), 1501), { at: T0, to: 'all' });
    for (const m of rs.effects) eq(m.to, 'all', '广播消息 to=all');
    eq(spectatorMessages(rs.effects).length, rs.effects.length, '观战者收到全部广播');
    ok(spectatorMessages(rs.effects).some(m => m.type === 'shotResult'), '观战者能看到出杆结果');
  });
});
