/* T11 · 客户端网络层（src/net/client.ts）单测：mock WebSocket，不启动真实服务。
   覆盖：发送（自动补 v/seq/at、未连上入队）、收信分发与类型过滤、断线自动指数退避重连 +
   resume(token,lastSeq)、收 snapshot 后放行队列、seq 去重、服务端 error 分发、销毁与资源清理。 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { NetClient, describeServerError, newPlayerToken } from '../src/net/client';
import type { WebSocketLike } from '../src/net/client';
import { PROTOCOL_VERSION, parseClientMessage } from '../src/core/protocol';
import type { ServerMessage, SnapshotMessage } from '../src/core/protocol';

/* ── mock WebSocket ── */

class MockSocket implements WebSocketLike {
  static instances: MockSocket[] = [];
  url: string;
  readyState = 0; // CONNECTING
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  closedByClient: { code?: number; reason?: string } | null = null;

  constructor(url: string) {
    this.url = url;
    MockSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('socket not open');
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedByClient = { code, reason };
    this.readyState = 3;
    // 浏览器会在关闭后回调 onclose；测试里由用例显式触发或 close() 直接触发
  }

  /* 测试助手 */
  serverOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  serverSend(msg: ServerMessage | Record<string, unknown> | string): void {
    const data = typeof msg === 'string' ? msg : JSON.stringify(msg);
    this.onmessage?.({ data });
  }

  serverClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map(s => JSON.parse(s) as Record<string, unknown>);
  }
}

function env(seq: number, extra: Record<string, unknown>): ServerMessage {
  return { v: PROTOCOL_VERSION, seq, at: 1000 + seq, to: 'all', ...extra } as unknown as ServerMessage;
}

function snapshot(seq: number, roomCode = 'ABC234', playerId: 0 | 1 = 0): SnapshotMessage {
  return {
    v: PROTOCOL_VERSION, seq, at: 1000 + seq, to: playerId, type: 'snapshot',
    playerId, lastSeq: 0, upToDate: false,
    state: {
      protocol: PROTOCOL_VERSION, roomCode, phase: 'playing', difficulty: 'real', gameNo: 1,
      players: [null, null], turn: 0,
      frame: { players: [{ name: 'a', score: 0, break: 0 }, { name: 'b', score: 0, break: 0 }], turn: 0, phase: 'reds', ballOn: 'red', redsLeft: 15, coloursOn: [], pendingRespot: [], handInHand: false, freeBall: false, freeBallNominee: null, respottedBlack: false, over: false, winner: null },
      balls: [], seq, shotCount: 0, lastShotSeq: 0, lastShot: null, missCount: [0, 0], pendingMiss: null,
      cuePlaced: false, spectators: 0, rematch: [false, false], winner: null, overReason: null, snapshotCount: 1,
    },
  } as SnapshotMessage;
}

function makeClient(overrides?: Partial<ConstructorParameters<typeof NetClient>[0]>): { net: NetClient; sockets: MockSocket[] } {
  const sockets: MockSocket[] = [];
  const net = new NetClient({
    url: 'ws://test.local/ws',
    socketFactory: (u) => { const s = new MockSocket(u); sockets.push(s); return s; },
    reconnect: { baseMs: 10, maxMs: 40, maxAttempts: 5 },
    now: () => 5000,
    ...(overrides || {}),
  });
  return { net, sockets };
}

beforeEach(() => {
  MockSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/* ════════════════ 1. 发送 ════════════════ */

describe('发送：自动补信封、未连上入队、连上后按序发出', () => {
  test('connect → open → send 分配递增 seq 并补 v/at，发出的 JSON 能通过协议解析', () => {
    const { net, sockets } = makeClient();
    const opens: Array<{ reconnected: boolean }> = [];
    net.onConn('open', e => opens.push(e));
    net.connect();
    expect(sockets).toHaveLength(1);
    const s = sockets[0];
    s.serverOpen();
    expect(net.isOpen).toBe(true);
    expect(opens).toEqual([{ reconnected: false }]);

    const seq1 = net.send({ type: 'create', name: '甲', playerToken: 'tok-A' });
    const seq2 = net.send({ type: 'ping' });
    expect(seq1).toBe(1);
    expect(seq2).toBe(2);
    expect(s.sent).toHaveLength(2);
    const m1 = s.parsedSent()[0];
    expect(m1.v).toBe(PROTOCOL_VERSION);
    expect(m1.seq).toBe(1);
    expect(m1.at).toBe(5000);
    expect(m1.type).toBe('create');
    // 发出的每条都符合协议校验器
    for (const m of s.parsedSent()) expect(parseClientMessage(m).ok).toBe(true);
    net.destroy();
  });

  test('连接未就绪时发送会入队；open 后按原顺序一次性发出且 seq 不变', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    // 还没 open 时发送
    const seq1 = net.send({ type: 'join', roomCode: 'ABC234', name: '乙', playerToken: 'tok-B' });
    const seq2 = net.send({ type: 'ready', playerToken: 'tok-B', ready: true });
    expect(s.sent).toHaveLength(0);
    expect(net.pendingCount).toBe(2);
    expect(seq1).toBe(1);
    expect(seq2).toBe(2);

    s.serverOpen();
    expect(net.pendingCount).toBe(0);
    const out = s.parsedSent();
    expect(out.map(m => m.type)).toEqual(['join', 'ready']);
    expect(out.map(m => m.seq)).toEqual([1, 2]);
    net.destroy();
  });

  test('destroy 后 send 不分配 seq 也不发；disconnect 不触发重连', () => {
    const { net, sockets } = makeClient();
    net.connect();
    sockets[0].serverOpen();
    net.disconnect();
    expect(net.connectionState).toBe('closed');
    expect(sockets[0].closedByClient?.code).toBe(1000);
    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(1); // 没有新连接

    net.destroy();
    expect(net.isDestroyed).toBe(true);
    expect(net.send({ type: 'ping' })).toBe(0);
    expect(sockets[0].sent).toHaveLength(0);
  });
});

/* ════════════════ 2. 收信分发 ════════════════ */

describe('收信：按 type 分发、未知/坏 JSON 忽略并报 transport-error、取消订阅', () => {
  test('on(type) 只收到对应类型；多订阅者都收到；unsubscribe 后不再收到', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    s.serverOpen();
    const shots: number[] = [];
    const turns: number[] = [];
    const errors: string[] = [];
    const offShot = net.on('shotResult', m => shots.push(m.seq));
    net.on('shotResult', m => shots.push(m.seq * 10));
    net.on('turn', m => turns.push(m.player));
    net.on('error', m => errors.push(m.code));

    s.serverSend(env(1, { type: 'shotResult', shotSeq: 5, index: 1, by: 0, shot: {}, firstContact: null, cushionContacts: [], potted: [], offTable: [], finalPositions: {}, pottedAt: {}, pocketOf: {}, durationMs: 1, events: [], foulHints: [], ruleEvents: [], respotPositions: {}, frame: {}, balls: [], pendingMiss: false, nomination: null, placement: null, difficulty: 'real' }));
    s.serverSend(env(2, { type: 'turn', player: 1, ballOn: 'red', handInHand: false, freeBall: false, freeBallNominee: null, missCount: [0, 0], pendingMiss: false, cuePlaced: false, frameOver: false }));
    s.serverSend(env(3, { type: 'error', code: 'not_your_turn', message: '还没轮到你' }));
    expect(shots).toEqual([1, 10]);
    expect(turns).toEqual([1]);
    expect(errors).toEqual(['not_your_turn']);
    expect(net.lastSeq).toBe(3);

    offShot();
    s.serverSend(env(4, { type: 'shotResult', shotSeq: 6 }));
    expect(shots).toEqual([1, 10, 40]); // 只剩第二个订阅者
    net.destroy();
  });

  test('坏 JSON / 缺 type 的消息不崩溃、不分发，只报 transport-error', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    s.serverOpen();
    const term: string[] = [];
    const anyMsg: string[] = [];
    net.on('turn', () => anyMsg.push('turn'));
    net.onConn('transport-error', e => term.push(e.message));

    s.serverSend('not json {{');
    s.serverSend('{"noType":1}');
    s.serverSend('123');
    expect(term.length).toBeGreaterThanOrEqual(2);
    expect(anyMsg).toEqual([]);
    // 之后正常消息仍能收到
    s.serverSend(env(7, { type: 'turn', player: 0 }));
    expect(anyMsg).toEqual(['turn']);
    net.destroy();
  });
});

/* ════════════════ 3. 断线重连 + 自动 resume ════════════════ */

describe('断线重连：指数退避、自动 resume(token,lastSeq)、snapshot 后放行队列', () => {
  test('意外断线 → 退避重连 → open 后自动发 resume → 收到 snapshot 后状态回 open 并补发期间发送的消息', () => {
    const { net, sockets } = makeClient();
    const conns: string[] = [];
    const reconnects: Array<{ attempt: number; delayMs: number }> = [];
    const resumed: SnapshotMessage[] = [];
    net.onConn('open', e => conns.push(`open:${e.reconnected}`));
    net.onConn('reconnecting', e => reconnects.push(e));
    net.onConn('resumed', snap => resumed.push(snap));

    net.connect();
    const s1 = sockets[0];
    s1.serverOpen();
    net.setIdentity('tok-A', 'abc234');
    net.send({ type: 'ping' });
    // 收到几条服务端消息，lastSeq 前进
    s1.serverSend(env(10, { type: 'turn', player: 0 }));
    s1.serverSend(env(11, { type: 'turn', player: 1 }));
    expect(net.lastSeq).toBe(11);
    expect(net.connectionState).toBe('open');

    // 服务端意外断开（1006）
    s1.serverClose(1006, 'network');
    expect(net.connectionState).toBe('reconnecting');
    expect(reconnects).toEqual([{ attempt: 1, delayMs: 10 }]);

    // 重连期间发消息 → 入队
    const seqQueued = net.send({ type: 'shot', playerToken: 'tok-A', shot: { yaw: 0, power: 0.5 } });
    expect(net.pendingCount).toBe(1);

    // 10ms 后重连
    vi.advanceTimersByTime(10);
    expect(sockets).toHaveLength(2);
    const s2 = sockets[1];
    s2.serverOpen();
    // 进入 resuming：第一条发出的是自动 resume（带 token 与 lastSeq），队列还未放行
    expect(net.connectionState).toBe('resuming');
    const first = s2.parsedSent()[0];
    expect(first.type).toBe('resume');
    expect(first.playerToken).toBe('tok-A');
    expect(first.lastSeq).toBe(11);
    // 已分配过 seq 的消息保留原 seq；resume 占用下一个 seq
    expect(first.seq).toBeGreaterThan(seqQueued);
    expect(s2.sent).toHaveLength(1);

    // snapshot 回来 → resumed 事件、状态回 open、队列里的 shot 被补发
    s2.serverSend(snapshot(12, 'ABC234', 0));
    expect(net.connectionState).toBe('open');
    expect(resumed).toHaveLength(1);
    expect(resumed[0].state.roomCode).toBe('ABC234');
    expect(net.pendingCount).toBe(0);
    const sent2 = s2.parsedSent();
    expect(sent2.map(m => m.type)).toEqual(['resume', 'shot']);
    expect(sent2[1].seq).toBe(seqQueued);
    expect(net.lastSeq).toBe(12);
    expect(conns).toEqual(['open:false', 'open:true']);
    net.destroy();
  });

  test('退避指数增长（10 → 20 → 40 封顶）；达到 maxAttempts 后停止并 emit close(willReconnect=false)', () => {
    const { net, sockets } = makeClient();
    const delays: number[] = [];
    const closes: Array<{ code: number; willReconnect: boolean }> = [];
    net.onConn('reconnecting', e => delays.push(e.delayMs));
    net.onConn('close', e => closes.push({ code: e.code, willReconnect: e.willReconnect }));
    net.connect();
    sockets[0].serverOpen();

    sockets[0].serverClose(1006);
    // attempt1: 10ms
    expect(delays).toEqual([10]);
    vi.advanceTimersByTime(10);
    expect(sockets).toHaveLength(2);
    sockets[1].serverClose(1006);
    // attempt2: 20ms
    expect(delays).toEqual([10, 20]);
    vi.advanceTimersByTime(20);
    expect(sockets).toHaveLength(3);
    sockets[2].serverClose(1006);
    // attempt3: 40ms（maxMs=40）
    expect(delays).toEqual([10, 20, 40]);
    vi.advanceTimersByTime(40);
    expect(sockets).toHaveLength(4);
    sockets[3].serverClose(1006);
    // attempt4: 40ms 封顶
    expect(delays).toEqual([10, 20, 40, 40]);
    vi.advanceTimersByTime(40);
    expect(sockets).toHaveLength(5);
    sockets[4].serverClose(1006);
    // attempt5: 40（最后一次）
    vi.advanceTimersByTime(40);
    expect(sockets).toHaveLength(6);
    sockets[5].serverClose(1006);
    // 达到 maxAttempts=5 → 不再重连
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(6);
    expect(closes.some(c => c.willReconnect === false)).toBe(true);
    expect(net.connectionState).toBe('closed');
    net.destroy();
  });

  test('关闭码 1000 / 4001（被顶替）/ 4002（房间过期）不触发重连', () => {
    for (const code of [1000, 4001, 4002]) {
      const { net, sockets } = makeClient();
      net.connect();
      sockets[0].serverOpen();
      sockets[0].serverClose(code, 'bye');
      expect(net.connectionState).toBe('closed');
      vi.advanceTimersByTime(5000);
      expect(sockets).toHaveLength(1);
      net.destroy();
    }
  });

  test('重连成功一次后 attempt 归零；没有身份时不发 resume（直接 open）', () => {
    const { net, sockets } = makeClient();
    net.connect();
    sockets[0].serverOpen();
    // 未 setIdentity：断线重连直接 open，不发 resume
    sockets[0].serverClose(1006);
    vi.advanceTimersByTime(10);
    sockets[1].serverOpen();
    expect(net.connectionState).toBe('open');
    expect(sockets[1].sent).toHaveLength(0);
    // 有身份且重连成功 → attempt 归零
    net.setIdentity('tok-X', 'ROOM01');
    sockets[1].serverClose(1006);
    vi.advanceTimersByTime(10);
    sockets[2].serverOpen();
    sockets[2].serverSend(snapshot(1));
    expect(net.reconnectAttempt).toBe(0);
    // 再次断线从 baseMs 开始
    const delays: number[] = [];
    net.onConn('reconnecting', e => delays.push(e.delayMs));
    sockets[2].serverClose(1006);
    expect(delays).toEqual([10]);
    net.destroy();
  });
});

/* ════════════════ 4. seq 去重 ════════════════ */

describe('seq 去重与 lastSeq 跟踪', () => {
  test('同一 type+seq 的状态消息只分发一次；不同 type 同 seq 都分发；error/pong/snapshot 等瞬态消息允许重复', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    s.serverOpen();
    const turns: number[] = [];
    const errs: string[] = [];
    const pongs: number[] = [];
    net.on('turn', m => turns.push(m.seq));
    net.on('error', m => errs.push(m.code));
    net.on('pong', m => pongs.push(m.echoSeq));

    const turn1 = env(5, { type: 'turn', player: 0 });
    s.serverSend(turn1);
    s.serverSend(turn1); // 重复
    s.serverSend(env(5, { type: 'lobby', roomCode: 'ABC234', phase: 'lobby', players: [null, null] })); // 同 seq 不同类型 → 分发
    expect(turns).toEqual([5]);
    const lobbies: number[] = [];
    net.on('lobby', m => lobbies.push(m.seq));
    s.serverSend(env(5, { type: 'lobby', roomCode: 'ABC234', phase: 'lobby', players: [null, null] }));
    expect(lobbies).toEqual([]); // 之前那次同 seq 已被记过
    // 同一 seq 连续两次 error 都分发（瞬态）
    s.serverSend(env(5, { type: 'error', code: 'not_your_turn', message: 'x' }));
    s.serverSend(env(5, { type: 'error', code: 'not_your_turn', message: 'x' }));
    expect(errs).toEqual(['not_your_turn', 'not_your_turn']);
    s.serverSend(env(5, { type: 'pong', echoSeq: 7 }));
    s.serverSend(env(5, { type: 'pong', echoSeq: 8 }));
    expect(pongs).toEqual([7, 8]);
    net.destroy();
  });

  test('lastSeq 单调前进：乱序到达的旧 seq 不会回退 lastSeq，且已见过的旧消息被去重', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    s.serverOpen();
    const got: number[] = [];
    net.on('turn', m => got.push(m.seq));
    s.serverSend(env(20, { type: 'turn', player: 0 }));
    s.serverSend(env(18, { type: 'turn', player: 1 }));
    expect(net.lastSeq).toBe(20);
    s.serverSend(env(20, { type: 'turn', player: 0 })); // 重复
    s.serverSend(env(21, { type: 'turn', player: 0 }));
    expect(net.lastSeq).toBe(21);
    expect(got).toEqual([20, 18, 21]);
    net.destroy();
  });

  test('snapshot 的 state.seq 计入 lastSeq（resume 后 lastSeq 至少到快照的 seq）', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    s.serverOpen();
    s.serverSend(snapshot(42));
    expect(net.lastSeq).toBe(42);
    net.destroy();
  });
});

/* ════════════════ 5. 错误与工具 ════════════════ */

describe('错误处理与工具函数', () => {
  test('服务端 error 消息原样分发（带 code/message/refSeq）；describeServerError 给可读中文', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s = sockets[0];
    s.serverOpen();
    const got: Array<{ code: string; message: string; refSeq?: number }> = [];
    net.on('error', m => got.push({ code: m.code, message: m.message, refSeq: m.refSeq }));
    s.serverSend(env(9, { type: 'error', code: 'not_your_turn', message: '还没轮到你', refSeq: 33 }));
    expect(got).toEqual([{ code: 'not_your_turn', message: '还没轮到你', refSeq: 33 }]);
    expect(describeServerError({ code: 'read_only', message: 'x' })).toContain('只读');
    expect(describeServerError({ code: 'not_your_turn', message: 'x' })).toBe('还没轮到你');
    expect(describeServerError({ code: 'bad_token', message: 'x' })).toContain('身份');
    expect(describeServerError({ code: 'bad_message', message: '原始说明' })).toBe('原始说明');
    // 监听器抛错不影响其他监听器与客户端
    net.on('error', () => { throw new Error('boom'); });
    let second = 0;
    net.on('error', () => { second += 1; });
    s.serverSend(env(10, { type: 'error', code: 'no_room', message: 'x' }));
    expect(second).toBe(1);
    net.destroy();
  });

  test('resume 被拒（error 而非 snapshot）时不会卡在 resuming，且断线期间入队的消息会被放行（不永久滞留）', () => {
    const { net, sockets } = makeClient();
    net.connect();
    const s1 = sockets[0];
    s1.serverOpen();
    net.setIdentity('tok-A', 'ABC234');
    s1.serverClose(1006);
    const seqQueued = net.send({ type: 'ping' });      // 断线期间入队
    vi.advanceTimersByTime(10);
    const s2 = sockets[1];
    s2.serverOpen();
    expect(net.connectionState).toBe('resuming');
    s2.serverSend(env(0, { type: 'error', code: 'bad_token', message: '玩家令牌无效' }));
    expect(net.connectionState).toBe('open');
    // 队列已放行：入队的 ping 发出（seq 保持分配时的值）
    const sent = s2.parsedSent();
    expect(sent.some(m => m.type === 'ping' && m.seq === seqQueued)).toBe(true);
    net.destroy();
  });

  test('destroy 取消重连定时器、清空队列与订阅；newPlayerToken 生成唯一合法令牌', () => {
    const { net, sockets } = makeClient();
    net.connect();
    sockets[0].serverOpen();
    let turns = 0;
    net.on('turn', () => { turns += 1; });
    net.send({ type: 'ping' });
    sockets[0].serverClose(1006);
    expect(net.connectionState).toBe('reconnecting');
    net.send({ type: 'ping' }); // 入队
    expect(net.pendingCount).toBe(1);
    net.destroy();
    expect(net.isDestroyed).toBe(true);
    expect(net.pendingCount).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(1); // 没有新连接
    expect(turns).toBe(0);

    const toks = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const t = newPlayerToken();
      expect(t.length).toBeGreaterThanOrEqual(16);
      expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
      toks.add(t);
    }
    expect(toks.size).toBe(20);
  });

  test('socketFactory 抛错时：报 transport-error 并进入重连（不崩溃）', () => {
    let calls = 0;
    const { net } = makeClient({
      socketFactory: () => { calls += 1; throw new Error('network down'); },
    });
    const terms: string[] = [];
    const reconnects: number[] = [];
    net.onConn('transport-error', e => terms.push(e.message));
    net.onConn('reconnecting', e => reconnects.push(e.attempt));
    net.connect();
    expect(calls).toBe(1);
    expect(terms).toEqual(['无法建立连接']);
    expect(reconnects).toEqual([1]);
    vi.advanceTimersByTime(10);
    expect(calls).toBe(2);
    net.destroy();
  });
});
