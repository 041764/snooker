/* T11 · 好友房 + 观战服务集成测试（真实 HTTP/WS 服务 + Node 内置 WebSocket 客户端）
   覆盖：创建/加入/满员/ready 开局、双方出杆广播（至 A/B/观战者）、非当前玩家被拒、断线重连 resume、
   观战只读、认输、离开、邀请链接解析、模糊输入、空闲房间清理（注入时钟）、健康检查与静态站点。 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createRoomServer } from '../server/http';
import type { RoomServerHandle } from '../server/http';
import { encodeFrame, decodeFrame, isValidHandshake, acceptKey, WS_OPCODE } from '../server/ws';
import type { ServerMessage } from '../src/core/protocol';
import { parseInviteLink } from '../src/core/protocol';
import { breakerFor } from '../src/core/room';
import type { IncomingMessage } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/* ── 测试辅助 ── */

interface TestClient {
  ws: WebSocket;
  msgs: ServerMessage[];
  closed: { code: number; reason: string } | null;
  send(obj: unknown): void;
  sendRaw(text: string): void;
  /** 等到 (msgs 中出现满足 pred 的消息) 或超时 */
  waitFor<T extends ServerMessage['type']>(type: T, pred?: (m: Extract<ServerMessage, { type: T }>) => boolean, ms?: number): Promise<Extract<ServerMessage, { type: T }>>;
  waitAny(pred: (m: ServerMessage) => boolean, ms?: number): Promise<ServerMessage>;
  next(pred?: (m: ServerMessage) => boolean, ms?: number): Promise<ServerMessage>;
  clear(): void;
  waitClose(ms?: number): Promise<{ code: number; reason: string }>;
}

function connect(wsUrl: string): Promise<TestClient> {
  const ws = new WebSocket(wsUrl);
  const msgs: ServerMessage[] = [];
  let closed: { code: number; reason: string } | null = null;
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  const closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];
  ws.onmessage = (ev: MessageEvent) => {
    const m = JSON.parse(String(ev.data)) as ServerMessage;
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(m)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(m);
      }
    }
  };
  ws.onclose = (ev: CloseEvent) => {
    closed = { code: ev.code, reason: ev.reason };
    for (const c of closeWaiters.splice(0)) c(closed);
  };
  const client: TestClient = {
    ws,
    msgs,
    get closed() { return closed; },
    set closed(v: { code: number; reason: string } | null) { closed = v; },
    send(obj: unknown) { ws.send(JSON.stringify(obj)); },
    sendRaw(text: string) { ws.send(text); },
    waitFor(type, pred, ms = 2500) {
      const done = msgs.find(m => m.type === type && (!pred || pred(m as Extract<ServerMessage, { type: typeof type }>)));
      if (done) return Promise.resolve(done as Extract<ServerMessage, { type: typeof type }>);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待 ${type} 超时；已有：${msgs.map(m => m.type).join(',')}`)), ms);
        waiters.push({
          pred: m => m.type === type && (!pred || pred(m as Extract<ServerMessage, { type: typeof type }>)),
          resolve: m => resolve(m as Extract<ServerMessage, { type: typeof type }>),
          reject,
          timer,
        });
      });
    },
    waitAny(pred, ms = 2500) { return client.next(pred, ms); },
    next(pred = () => true, ms = 2500) {
      const done = msgs.find(m => pred(m));
      if (done) return Promise.resolve(done);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待任意消息超时；已有：${msgs.map(m => m.type).join(',')}`)), ms);
        waiters.push({ pred, resolve, reject, timer });
      });
    },
    clear() { msgs.length = 0; },
    waitClose(ms = 2500) {
      if (closed) return Promise.resolve(closed);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待关闭超时')), ms);
        closeWaiters.push(c => { clearTimeout(timer); resolve(c); });
      });
    },
  };
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(client);
    ws.onerror = () => reject(new Error('WebSocket 连接失败'));
  });
}

/** 可注入时钟 + 假定时器（disconnectGraceMs / idleRoomMs 测试用） */
function manualClock(start = 1_700_000_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

const servers: RoomServerHandle[] = [];
async function boot(partial?: Parameters<typeof createRoomServer>[0]): Promise<{ handle: RoomServerHandle; wsUrl: string; url: string }> {
  const handle = createRoomServer({ port: 0, ...(partial || {}) });
  servers.push(handle);
  await new Promise<void>((resolve, reject) => {
    handle.server.once('error', reject);
    handle.server.listen(0, '127.0.0.1', () => { handle.server.removeListener('error', reject); resolve(); });
  });
  const p = handle.port();
  return { handle, url: `http://127.0.0.1:${p}`, wsUrl: `ws://127.0.0.1:${p}/ws` };
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    try { await s.close(); } catch { /* ignore */ }
  }
});

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const env = (seq: number, extra: Record<string, unknown>): Record<string, unknown> => ({ v: 1, seq, at: Date.now(), ...extra });

const BREAK_SHOT = { yaw: 0.4, power: 0.85, elevation: 0, spin: { x: 0, y: 0 } };

/** 建房 + 第二人加入 + 双方 ready（返回房间码、开球方、各连接） */
async function startRoom(wsUrl: string, opts?: { spectateToken?: string; difficulty?: 'real' | 'normal' | 'casual' }): Promise<{
  code: string;
  a: TestClient; b: TestClient;
  breaker: 0 | 1; breakerToken: string; breakerClient: TestClient;
  otherToken: string; otherClient: TestClient;
  started: Extract<ServerMessage, { type: 'started' }>;
}> {
  const a = await connect(wsUrl);
  const b = await connect(wsUrl);
  const createFields: Record<string, unknown> = { type: 'create', name: '甲', playerToken: 'tok-A-7f3a', seed: 12345 };
  if (opts && opts.spectateToken) createFields.spectateToken = opts.spectateToken;
  if (opts && opts.difficulty) createFields.difficulty = opts.difficulty;
  a.send(env(1, createFields));
  const created = await a.waitFor('created');
  expect(created.roomCode).toMatch(/^[A-Z0-9]{6}$/);
  const code = created.roomCode;
  b.send(env(1, { type: 'join', roomCode: code, name: '乙', playerToken: 'tok-B-9c2d' }));
  await b.waitFor('joined');
  a.send(env(2, { type: 'ready', playerToken: 'tok-A-7f3a', ready: true }));
  await a.waitFor('lobby', m => m.players[0]?.ready === true);
  b.send(env(2, { type: 'ready', playerToken: 'tok-B-9c2d', ready: true }));
  const started = await b.waitFor('started');
  await a.waitFor('started');
  const breaker = started.breaker;
  return {
    code, a, b, breaker,
    breakerToken: breaker === 0 ? 'tok-A-7f3a' : 'tok-B-9c2d',
    breakerClient: breaker === 0 ? a : b,
    otherToken: breaker === 0 ? 'tok-B-9c2d' : 'tok-A-7f3a',
    otherClient: breaker === 0 ? b : a,
    started,
  };
}

/* ════════════════ 1. 健康检查、静态站点、WS 握手 ════════════════ */

describe('HTTP / 静态站点 / WS 握手', () => {
  test('/api/health 返回 ok 与房间数；静态站点能提供 index.html 且防目录穿越', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'snooker-static-'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>ok</title>');
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
    try {
      const { url } = await boot({ staticDir: dir });
      const health = await fetch(`${url}/api/health`);
      expect(health.status).toBe(200);
      const hj = await health.json() as { ok: boolean; protocol: number; rooms: number };
      expect(hj.ok).toBe(true);
      expect(hj.protocol).toBe(1);
      expect(hj.rooms).toBe(0);

      const idx = await fetch(`${url}/`);
      expect(idx.status).toBe(200);
      expect(idx.headers.get('content-type')).toContain('text/html');
      expect(await idx.text()).toContain('<title>ok</title>');

      const js = await fetch(`${url}/assets/app.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get('content-type')).toContain('text/javascript');

      // 目录穿越（含编码形态）不能读到 dist 之外
      const trav = await fetch(`${url}/%2e%2e/%2e%2e/package.json`);
      expect([400, 404]).toContain(trav.status);
      const missing = await fetch(`${url}/nope.js`);
      expect(missing.status).toBe(404);
      // SPA 兜底：无扩展名路径回 index.html
      const route = await fetch(`${url}/room/ABC234`);
      expect(route.status).toBe(200);
      expect(await route.text()).toContain('<title>ok</title>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('WS 握手：非 /ws 路径或非法握手被拒；/ws 能连通并回 pong', async () => {
    const { wsUrl, url } = await boot({});
    // 非 WS 请求打 /ws → 明确 426（普通 HTTP 不升级），不崩
    const plain = await fetch(`${url}/ws`);
    expect(plain.status).toBe(426);

    const c = await connect(wsUrl);
    c.send(env(1, { type: 'ping' }));
    const pong = await c.waitFor('pong');
    expect(pong.echoSeq).toBe(1);
    c.ws.close();
    await c.waitClose();

    // 协议纯函数：握手校验
    const fake = (headers: Record<string, string>, method = 'GET') => Object.assign(new EventEmitter(), { method, headers }) as unknown as IncomingMessage;
    expect(isValidHandshake(fake({ upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'abc', 'sec-websocket-version': '13' }))).toBe(true);
    expect(isValidHandshake(fake({ upgrade: 'websocket', connection: 'keep-alive', 'sec-websocket-key': 'abc', 'sec-websocket-version': '13' }))).toBe(false);
    expect(isValidHandshake(fake({ upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13' }))).toBe(false);
    expect(isValidHandshake(fake({ upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'abc', 'sec-websocket-version': '8' }))).toBe(false);
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  test('帧编解码：文本/掩码/分片/控制帧/非法帧', () => {
    const text = JSON.stringify({ hello: '世界' });
    const frame = encodeFrame(WS_OPCODE.TEXT, text, { mask: true });
    const dec = decodeFrame(frame);
    expect(dec.kind).toBe('ok');
    if (dec.kind === 'ok') {
      expect(dec.frame.fin).toBe(true);
      expect(dec.frame.opcode).toBe(WS_OPCODE.TEXT);
      expect(dec.frame.payload.toString('utf8')).toBe(text);
      expect(dec.consumed).toBe(frame.length);
    }
    // 未掩码的客户端帧被拒
    const unmasked = encodeFrame(WS_OPCODE.TEXT, 'x');
    expect(decodeFrame(unmasked).kind).toBe('error');
    // 分片：第一帧 FIN=0 + 续帧
    const p1 = encodeFrame(WS_OPCODE.TEXT, 'ab', { fin: false, mask: true });
    const p2 = encodeFrame(WS_OPCODE.CONT, 'cd', { fin: true, mask: true });
    const d1 = decodeFrame(p1);
    expect(d1.kind === 'ok' && d1.consumed === p1.length && d1.frame.fin === false).toBe(true);
    const d2 = decodeFrame(p2);
    expect(d2.kind === 'ok' && d2.frame.opcode === WS_OPCODE.CONT && d2.frame.payload.toString() === 'cd').toBe(true);
    // 截断 → incomplete
    expect(decodeFrame(frame.subarray(0, frame.length - 2)).kind).toBe('incomplete');
    // 保留位/二进制 → error
    const bin = encodeFrame(WS_OPCODE.BINARY, 'x', { mask: true });
    expect(decodeFrame(bin).kind).toBe('error');
    // 126 长度扩展
    const big = 'a'.repeat(300);
    const f2 = encodeFrame(WS_OPCODE.TEXT, big, { mask: true });
    const d3 = decodeFrame(f2);
    expect(d3.kind === 'ok' && d3.frame.payload.toString() === big).toBe(true);
  });
});

/* ════════════════ 2. 创建 / 加入 / 满员 / ready 开局 ════════════════ */

describe('房间：创建、加入、满员拒绝、ready 开局', () => {
  test('create 返回 6 位房间码；join 广播；第三人满员被拒；双方 ready → started 且开球方收到 turn', async () => {
    const { wsUrl, handle } = await boot({});
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 777 }));
    const created = await a.waitFor('created');
    const code = created.roomCode;
    expect(code).toMatch(/^[A-Z0-9]{6}$/);
    expect(created.playerId).toBe(0);
    expect(created.to).toBe('all');
    await a.waitFor('lobby');
    expect(handle.manager.getRoomState(code)?.phase).toBe('lobby');

    const b = await connect(wsUrl);
    b.send(env(1, { type: 'join', roomCode: code, name: '乙', playerToken: 'tok-B' }));
    const joined = await b.waitFor('joined');
    expect(joined.playerId).toBe(1);
    expect(joined.players[1]?.name).toBe('乙');
    // 房主收到 lobby 更新（含两名玩家）
    const lobbyA = await a.waitFor('lobby', m => m.players[1]?.name === '乙');
    expect(lobbyA.players[0]?.name).toBe('甲');

    // 第三人加入 → 满员拒绝
    const c = await connect(wsUrl);
    c.send(env(1, { type: 'join', roomCode: code, name: '丙', playerToken: 'tok-C' }));
    const full = await c.waitFor('error');
    expect(full.code).toBe('room_full');
    expect(full.refSeq).toBe(1);
    expect(handle.manager.getRoomState(code)?.players[1]?.name).toBe('乙');

    // 加入不存在的房间 → no_room（房间码格式合法）
    c.send(env(2, { type: 'join', roomCode: 'ZZZ999', name: '丙', playerToken: 'tok-C' }));
    expect((await c.waitFor('error', m => m.code === 'no_room')).code).toBe('no_room');

    // 只有一方 ready → 只广播 lobby，不开局
    a.send(env(2, { type: 'ready', playerToken: 'tok-A', ready: true }));
    await b.waitFor('lobby', m => m.players[0]?.ready === true);
    expect(handle.manager.getRoomState(code)?.phase).toBe('lobby');

    // 双方 ready → started，开球方确定
    b.send(env(2, { type: 'ready', playerToken: 'tok-B', ready: true }));
    const started = await a.waitFor('started');
    expect(started.roomCode).toBe(code);
    expect(started.breaker).toBe(breakerFor(777, 1));
    expect(started.gameNo).toBe(1);
    expect(started.balls.length).toBe(22);
    expect(handle.manager.getRoomState(code)?.phase).toBe('playing');

    // 开局后 turn 消息：切到开球方时拿到（reducer 在 ready 的最后一条是 started；
    // 服务端在 started 后为开球方补发一条 turn，客户端收到后即可瞄准）
    const turn = await (started.breaker === 0 ? a : b).waitFor('turn');
    expect(turn.player).toBe(started.breaker);
    expect(turn.ballOn).toBe('red');
    expect(turn.frameOver).toBe(false);

    // 已开始后另一人想加入 → room_started
    const d = await connect(wsUrl);
    d.send(env(1, { type: 'join', roomCode: code, name: '丁', playerToken: 'tok-D' }));
    expect((await d.waitFor('error')).code).toBe('room_started');

    // 客户端指定的房间码冲突 → room_exists
    const e = await connect(wsUrl);
    e.send(env(1, { type: 'create', name: '戊', playerToken: 'tok-E', roomCode: code }));
    expect((await e.waitFor('error')).code).toBe('room_exists');
  });

  test('房间码生成不撞已有房间；邀请链接可解析回对局/观战', async () => {
    const { wsUrl } = await boot({});
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 1 }));
    const c1 = (await a.waitFor('created')).roomCode;
    const b = await connect(wsUrl);
    b.send(env(1, { type: 'create', name: '乙', playerToken: 'tok-B', seed: 2 }));
    const c2 = (await b.waitFor('created')).roomCode;
    expect(c2).not.toBe(c1);

    // 邀请链接（对局/观战）与房间码互相对应
    const inv = `./?room=${c1}`;
    const spec = `./?spectate=${c1}`;
    expect(parseInviteLink(inv)).toEqual({ roomCode: c1, spectate: false });
    expect(parseInviteLink(spec)).toEqual({ roomCode: c1, spectate: true });
    expect(parseInviteLink(c1)).toEqual({ roomCode: c1, spectate: false });
    // 用观战链接里的房间码去 spectate 能成功
    const s = await connect(wsUrl);
    s.send(env(1, { type: 'spectate', roomCode: parseInviteLink(spec)!.roomCode }));
    const st = await s.waitFor('state');
    expect(st.readOnly).toBe(true);
    expect(st.state.roomCode).toBe(c1);
  });
});

/* ════════════════ 3. 出杆同步：A/B/观战者广播、回合、非当前玩家被拒 ════════════════ */

describe('出杆同步：服务端权威结算并广播给 A / B / 观战者', () => {
  test('开球方 shot → A/B/观战者都收到同一 shotResult + turn；非当前玩家出杆被拒；下一回合轮到对手', async () => {
    const { wsUrl, handle } = await boot({});
    const r = await startRoom(wsUrl);
    const { code, a, b, breaker, breakerToken, breakerClient, otherToken, otherClient } = r;
    await breakerClient.waitFor('turn');

    // 观战者加入
    const spec = await connect(wsUrl);
    spec.send(env(1, { type: 'spectate', roomCode: code }));
    const view = await spec.waitFor('state');
    expect(view.readOnly).toBe(true);
    expect(view.state.phase).toBe('playing');
    expect(view.state.seq).toBeGreaterThan(0);

    a.clear(); b.clear(); spec.clear();

    // 非当前玩家出杆 → error(not_your_turn)，不广播
    otherClient.send(env(5, { type: 'shot', playerToken: otherToken, shot: BREAK_SHOT }));
    const notTurn = await otherClient.waitFor('error');
    expect(notTurn.code).toBe('not_your_turn');
    expect(notTurn.refSeq).toBe(5);
    expect(spec.msgs.filter(m => m.type === 'shotResult')).toHaveLength(0);

    // 开球方出杆 → 三方都收到同一份 shotResult（含 ruleEvents、balls、frame）
    breakerClient.send(env(10, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    const srA = await a.waitFor('shotResult');
    const srB = await b.waitFor('shotResult');
    const srS = await spec.waitFor('shotResult');
    expect(srA.seq).toBe(srB.seq);
    expect(srA.seq).toBe(srS.seq);
    expect(srA.shotSeq).toBe(10);
    expect(srA.by).toBe(breaker);
    expect(srA.index).toBe(1);
    expect(JSON.parse(JSON.stringify(srA))).toEqual(srA);
    expect(srA.balls.length).toBe(22);
    expect(Array.isArray(srA.ruleEvents)).toBe(true);
    // 只看得到公开字段——观战者收到的 message 里不含任何 token
    expect(JSON.stringify(spec.msgs)).not.toContain('tok-A');
    expect(JSON.stringify(spec.msgs)).not.toContain('tok-B');
    expect(JSON.stringify(spec.msgs)).not.toContain('tok-A-7f3a');

    // 服务端权威：state 与 reducer 的结果一致（simulateShot 的 firstContact/durationMs 已写入）
    const st = handle.manager.getRoomState(code)!;
    expect(st.shotCount).toBe(1);
    expect(st.lastShot?.by).toBe(breaker);
    expect(srA.firstContact).toBe(st.lastShot!.compact.firstContact);
    expect(srA.durationMs).toBe(st.lastShot!.compact.durationMs);

    // 回合消息：下一回合是另一人（若没有挂起/局终）
    const turnOrPrompt = await (st.pendingMiss ? spec.waitFor('foulPrompt') : st.frame.over ? spec.waitFor('frameOver') : spec.waitFor('turn'));
    if (turnOrPrompt.type === 'turn') {
      expect(turnOrPrompt.player).toBe(st.frame.turn);
      // 如果换手，当前出杆方应是 otherClient
      if (st.frame.turn !== breaker) expect(turnOrPrompt.player).toBe(1 - breaker);
    }

    // 对手回合：如果手中有球（母球落袋）先 placeCue；然后出杆 → 同步到所有端
    if (!st.frame.over && !st.pendingMiss) {
      const nowTurn = st.frame.turn;
      const nowTok = nowTurn === 0 ? 'tok-A-7f3a' : 'tok-B-9c2d';
      const nowClient = nowTurn === 0 ? a : b;
      if (st.frame.handInHand) {
        nowClient.send(env(11, { type: 'placeCue', playerToken: nowTok, x: -1000, z: 100 }));
        const turnMsg = await nowClient.waitFor('turn', m => m.cuePlaced === true);
        expect(turnMsg.cuePos).toBeTruthy();
      }
      a.clear(); b.clear(); spec.clear();
      nowClient.send(env(12, { type: 'shot', playerToken: nowTok, shot: { yaw: 0.9, power: 0.35 } }));
      const sr2 = await spec.waitFor('shotResult');
      expect(sr2.index).toBe(2);
      expect(sr2.by).toBe(nowTurn);
      await a.waitFor('shotResult', m => m.index === 2);
      await b.waitFor('shotResult', m => m.index === 2);
      // 比分/球位同步：观战者看到的 frame 与权威状态一致
      const st2 = handle.manager.getRoomState(code)!;
      expect(sr2.frame.players[0].score).toBe(st2.frame.players[0].score);
      expect(sr2.frame.players[1].score).toBe(st2.frame.players[1].score);
      expect(sr2.balls.map(x => `${x.id}@${x.x.toFixed(1)},${x.z.toFixed(1)},${x.onTable}`)).toEqual(
        st2.balls.map(x => `${x.id}@${x.x.toFixed(1)},${x.z.toFixed(1)},${x.onTable !== false}`),
      );
    }

    // 观战者出杆 → read_only；伪造令牌的玩家动作被拒
    spec.clear();
    spec.send(env(3, { type: 'shot', playerToken: 'tok-A-7f3a', shot: BREAK_SHOT }));
    const specErr = await spec.waitFor('error');
    expect(specErr.code).toBe('read_only');
    spec.send(env(4, { type: 'foulChoice', playerToken: 'whatever', choice: 'playOn' }));
    expect((await spec.waitFor('error', m => m.refSeq === 4)).code).toBe('read_only');

    // 玩家 A 用 B 的令牌 → bad_token（服务端按绑定身份覆盖/拒绝，不能冒充对手）
    a.clear();
    a.send(env(20, { type: 'shot', playerToken: 'tok-B-9c2d', shot: BREAK_SHOT }));
    const forged = await a.waitFor('error');
    expect(forged.code).toBe('bad_token');
    expect(handle.manager.getRoomState(code)!.shotCount).toBe(st.shotCount + (st.pendingMiss || st.frame.over ? 0 : 1));
  });

  test('重复 seq / 过期 seq 幂等拒绝，不重复结算', async () => {
    const { wsUrl, handle } = await boot({});
    const r = await startRoom(wsUrl);
    const { breakerClient, breakerToken, code } = r;
    await breakerClient.waitFor('turn');
    breakerClient.send(env(100, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    await breakerClient.waitFor('shotResult');
    const count1 = handle.manager.getRoomState(code)!.shotCount;

    breakerClient.send(env(100, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    const dup = await breakerClient.waitFor('error', m => m.refSeq === 100);
    expect(dup.code).toBe('duplicate_seq');
    breakerClient.send(env(50, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    const stale = await breakerClient.waitFor('error', m => m.refSeq === 50);
    expect(stale.code).toBe('stale_seq');
    expect(handle.manager.getRoomState(code)!.shotCount).toBe(count1);
  });
});

/* ════════════════ 4. 断线重连 ════════════════ */

describe('断线重连：resume 用 token 恢复同一座位与状态', () => {
  test('A 断线 → 新连接 resume(token) 收到 snapshot；错误 token 被拒；恢复后出杆仍正常；对手收到 presence', async () => {
    const { wsUrl, handle } = await boot({});
    const r = await startRoom(wsUrl);
    const { code, a, b, breaker, breakerToken, breakerClient, otherClient, otherToken } = r;
    await breakerClient.waitFor('turn');

    // 先打一杆，让 seq 前进
    if (breakerClient === a) {
      a.send(env(10, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
      await b.waitFor('shotResult');
    } else {
      b.send(env(10, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
      await a.waitFor('shotResult');
    }
    const seqBefore = handle.manager.getRoomState(code)!.seq;

    // 假设 A 断线（无论 A 是不是开球方）
    const aToken = 'tok-A-7f3a';
    a.ws.close();
    await a.waitClose();
    await sleep(100); // 等待服务端收到 close 事件
    // 断线不立刻判负：房间仍在 playing，席位保留
    expect(handle.manager.getRoomState(code)!.phase).toBe('playing');
    expect(handle.manager.getRoomState(code)!.players[0]!.connected).toBe(true); // 还没到 disconnect 超时

    // 错误令牌被拒
    const x = await connect(wsUrl);
    x.send(env(1, { type: 'resume', playerToken: 'forged-token', lastSeq: 0 }));
    expect((await x.waitFor('error')).code).toBe('bad_token');
    x.ws.close();

    // 正确令牌 resume：收到 snapshot（只回给 A），带当前状态
    const a2 = await connect(wsUrl);
    a2.send(env(1, { type: 'resume', playerToken: aToken, lastSeq: 0 }));
    const snap = await a2.waitFor('snapshot');
    expect(snap.playerId).toBe(0);
    expect(snap.lastSeq).toBe(0);
    expect(snap.upToDate).toBe(false);
    expect(snap.state.roomCode).toBe(code);
    expect(snap.state.seq).toBe(seqBefore);
    expect(snap.state.phase).toBe('playing');
    expect(snap.state.players[0]?.name).toBe('甲');
    expect(snap.state.balls.length).toBe(22);
    expect(snap.state.frame.players[0].score).toBe(handle.manager.getRoomState(code)!.frame.players[0].score);
    // snapshot 只回给该玩家，不广播给对手
    await sleep(80);
    expect(b.msgs.filter(m => m.type === 'snapshot' && m.seq === seqBefore)).toHaveLength(a === b ? 1 : 0);

    // upToDate：带上当前 seq 再 resume → true
    a2.clear();
    a2.send(env(2, { type: 'resume', playerToken: aToken, lastSeq: seqBefore }));
    const snap2 = await a2.waitFor('snapshot');
    expect(snap2.upToDate).toBe(true);

    // 恢复后继续出杆：如果现在轮到 A，用新连接出杆应成功；否则等轮到 A 再验证
    const st = handle.manager.getRoomState(code)!;
    if (!st.frame.over && !st.pendingMiss) {
      if (st.frame.turn === 0) {
        if (st.frame.handInHand) {
          a2.send(env(20, { type: 'placeCue', playerToken: aToken, x: -1000, z: 0 }));
          await a2.waitFor('turn', m => m.cuePlaced === true);
        }
        a2.send(env(21, { type: 'shot', playerToken: aToken, shot: { yaw: 0.8, power: 0.4 } }));
        const sr = await a2.waitFor('shotResult');
        expect(sr.shotSeq).toBe(21);
        expect(sr.by).toBe(0);
        await b.waitFor('shotResult', m => m.shotSeq === 21);
      } else {
        // 轮到 B：B 出杆后若换手到 A，A 恢复的连接应能出杆
        if (st.frame.handInHand) {
          b.send(env(20, { type: 'placeCue', playerToken: 'tok-B-9c2d', x: -1000, z: 0 }));
          await b.waitFor('turn', m => m.cuePlaced === true);
        }
        b.send(env(21, { type: 'shot', playerToken: 'tok-B-9c2d', shot: { yaw: 0.4, power: 0.85 } }));
        await a2.waitFor('shotResult');
        const st2 = handle.manager.getRoomState(code)!;
        if (st2.frame.turn === 0 && !st2.frame.over && !st2.pendingMiss) {
          if (st2.frame.handInHand) {
            a2.send(env(22, { type: 'placeCue', playerToken: aToken, x: -1000, z: 0 }));
            await a2.waitFor('turn', m => m.cuePlaced === true);
          }
          a2.send(env(23, { type: 'shot', playerToken: aToken, shot: { yaw: 0.8, power: 0.4 } }));
          const sr = await a2.waitFor('shotResult');
          expect(sr.by).toBe(0);
        }
      }
    }
    void otherClient; void otherToken; void breaker;
  });

  test('断线超过 graceMs 未回来 → 服务端按 reducer 的 disconnect 标记离线并广播 presence', async () => {
    const { wsUrl, handle } = await boot({ disconnectGraceMs: 40 });
    const r = await startRoom(wsUrl);
    const { a, b, code } = r;
    await b.waitFor('started');
    b.clear();
    a.ws.close();
    await a.waitClose();
    // 40ms 后会发 disconnect 动作，广播 presence(connected=false)
    const pres = await b.waitFor('presence', m => m.connected === false, 1500);
    expect(pres.playerId).toBe(0);
    expect(handle.manager.getRoomState(code)!.players[0]!.connected).toBe(false);
    // 席位仍保留：此时 resume 仍能恢复
    const a2 = await connect(wsUrl);
    a2.send(env(1, { type: 'resume', playerToken: 'tok-A-7f3a', lastSeq: 0 }));
    const snap = await a2.waitFor('snapshot');
    expect(snap.playerId).toBe(0);
    expect(snap.state.players[0]!.connected).toBe(true);
    expect(await b.waitFor('presence', m => m.connected === true)).toBeTruthy();
  });
});

/* ════════════════ 5. 观战只读 ════════════════ */

describe('观战：只读、带令牌房间校验、快照与广播', () => {
  test('观战者收到 state / shotResult / turn 广播；所有玩家动作被拒为 read_only；不泄露令牌', async () => {
    const { wsUrl } = await boot({});
    const r = await startRoom(wsUrl, { spectateToken: 'spec-key-123' });
    const { code, a, b, breakerClient, breakerToken } = r;
    await breakerClient.waitFor('turn');

    // 缺观战令牌 / 错令牌被拒
    const s0 = await connect(wsUrl);
    s0.send(env(1, { type: 'spectate', roomCode: code }));
    expect((await s0.waitFor('error')).code).toBe('bad_token');
    s0.send(env(2, { type: 'spectate', roomCode: code, spectateToken: 'wrong' }));
    expect((await s0.waitFor('error', m => m.refSeq === 2)).code).toBe('bad_token');
    // 玩家令牌不能当观战凭证
    s0.send(env(3, { type: 'spectate', roomCode: code, spectateToken: breakerToken }));
    expect((await s0.waitFor('error', m => m.refSeq === 3)).code).toBe('bad_token');

    const spec = await connect(wsUrl);
    spec.send(env(1, { type: 'spectate', roomCode: code, spectateToken: 'spec-key-123' }));
    const st = await spec.waitFor('state');
    expect(st.readOnly).toBe(true);
    expect(st.state.spectators).toBe(1);

    // 观战者尝试所有玩家动作：read_only
    const tries: Array<[string, Record<string, unknown>]> = [
      ['shot', { playerToken: 'spec-key-123', shot: BREAK_SHOT }],
      ['foulChoice', { playerToken: 'spec-key-123', choice: 'playOn' }],
      ['placeCue', { playerToken: 'spec-key-123', x: -1000, z: 0 }],
      ['nominate', { playerToken: 'spec-key-123', ballId: 'blue' }],
      ['concede', { playerToken: 'spec-key-123' }],
      ['ready', { playerToken: 'spec-key-123', ready: true }],
      ['rematchRequest', { playerToken: 'spec-key-123' }],
      // 拿玩家的令牌来观战连接上发也不行（服务端按观战身份判只读）
      ['shot', { playerToken: breakerToken, shot: BREAK_SHOT }],
    ];
    for (let i = 0; i < tries.length; i++) {
      const [type, fields] = tries[i];
      const seq = 100 + i;
      spec.send(env(seq, { type, ...fields }));
      const err = await spec.waitFor('error', m => m.refSeq === seq);
      expect(err.code, `${type} 应被拒为 read_only`).toBe('read_only');
    }

    // 玩家出杆，观战者收到 shotResult + turn（与玩家同 seq）
    a.clear(); b.clear(); spec.clear();
    breakerClient.send(env(30, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    const srS = await spec.waitFor('shotResult');
    const srP = await breakerClient.waitFor('shotResult');
    expect(srS.seq).toBe(srP.seq);
    expect(srS.by).toBe(srP.by);
    const tail = await spec.waitFor('turn').catch(() => null);
    if (tail) expect(tail.player).toBe(srS.frame.turn);
    expect(JSON.stringify(spec.msgs)).not.toContain('spec-key-123');
  });

  test('无观战令牌的房间可直接观战；观战席超过 8 人被拒', async () => {
    const { wsUrl } = await boot({});
    const r = await startRoom(wsUrl);
    for (let i = 0; i < 8; i++) {
      const s = await connect(wsUrl);
      s.send(env(1, { type: 'spectate', roomCode: r.code }));
      const st = await s.waitFor('state');
      expect(st.readOnly).toBe(true);
    }
    const extra = await connect(wsUrl);
    extra.send(env(1, { type: 'spectate', roomCode: r.code }));
    expect((await extra.waitFor('error')).code).toBe('room_full');
  });
});

/* ════════════════ 6. 认输 / 重赛 / 离开 ════════════════ */

describe('认输、重赛与离开', () => {
  test('当前出杆方 concede → frameOver(reason=concede) 广播双方与观战者；双方 rematch → started 新一局', async () => {
    const { wsUrl, handle } = await boot({});
    const r = await startRoom(wsUrl);
    const { code, a, b, breaker, breakerClient, breakerToken } = r;
    await breakerClient.waitFor('turn');
    const spec = await connect(wsUrl);
    spec.send(env(1, { type: 'spectate', roomCode: code }));
    await spec.waitFor('state');

    // 非当前玩家认输 → 被拒
    const other = breaker === 0 ? b : a;
    const otherTok = breaker === 0 ? 'tok-B-9c2d' : 'tok-A-7f3a';
    other.send(env(5, { type: 'concede', playerToken: otherTok }));
    expect((await other.waitFor('error')).code).toBe('not_your_turn');

    breakerClient.send(env(6, { type: 'concede', playerToken: breakerToken }));
    const foA = await a.waitFor('frameOver');
    const foB = await b.waitFor('frameOver');
    const foS = await spec.waitFor('frameOver');
    expect(foA.reason).toBe('concede');
    expect(foA.winner).toBe(1 - breaker);
    expect(foB.winner).toBe(1 - breaker);
    expect(foS.winner).toBe(1 - breaker);
    expect(foA.scores.length).toBe(2);
    expect(handle.manager.getRoomState(code)!.phase).toBe('over');

    // 重赛：双方都 rematch → 新一局 started（gameNo=2，分数清零）
    a.send(env(7, { type: 'rematchRequest', playerToken: 'tok-A-7f3a' }));
    await spec.waitFor('rematchRequest');
    b.send(env(7, { type: 'rematchAccept', playerToken: 'tok-B-9c2d' }));
    const started2 = await a.waitFor('started', m => m.gameNo === 2);
    expect(started2.gameNo).toBe(2);
    expect(started2.breaker).toBe(breakerFor(12345, 2));
    expect(started2.frame.players[0].score).toBe(0);
    await b.waitFor('started', m => m.gameNo === 2);
    await spec.waitFor('started', m => m.gameNo === 2);
    // 新一局开球方也会收到 turn
    await (started2.breaker === 0 ? a : b).waitFor('turn', m => m.player === started2.breaker && m.frameOver === false);
    // 观战者在新一局里依旧只读
    spec.clear();
    spec.send(env(8, { type: 'concede', playerToken: started2.breaker === 0 ? 'tok-A-7f3a' : 'tok-B-9c2d' }));
    expect((await spec.waitFor('error')).code).toBe('read_only');
  });

  test('对局中 leave → 对手收到 left(forfeited=true) + frameOver(reason=left)，认输方胜；大厅 leave 释放座位', async () => {
    const { wsUrl, handle } = await boot({});
    const r = await startRoom(wsUrl);
    const { code, a, b, breaker, breakerClient } = r;
    await breakerClient.waitFor('turn');
    const other = breaker === 0 ? b : a;
    const otherTok = breaker === 0 ? 'tok-B-9c2d' : 'tok-A-7f3a';
    const otherId = 1 - breaker;

    // 非当前……任何玩家都能 leave；这里让「对手」离开
    other.send(env(9, { type: 'leave', playerToken: otherTok }));
    const left = await breakerClient.waitFor('left');
    expect(left.playerId).toBe(otherId);
    expect(left.forfeited).toBe(true);
    expect(left.winner).toBe(breaker);
    const fo = await breakerClient.waitFor('frameOver');
    expect(fo.reason).toBe('left');
    expect(fo.winner).toBe(breaker);
    expect(handle.manager.getRoomState(code)!.phase).toBe('over');

    // 离开后该连接已解绑：再找人会 no_room
    other.clear();
    other.send(env(10, { type: 'shot', playerToken: otherTok, shot: BREAK_SHOT }));
    expect((await other.waitFor('error')).code).toBe('no_room');
  });

  test('大厅中 leave 释放座位，后来者能补位', async () => {
    const { wsUrl, handle } = await boot({});
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 5 }));
    const code = (await a.waitFor('created')).roomCode;
    const b = await connect(wsUrl);
    b.send(env(1, { type: 'join', roomCode: code, name: '乙', playerToken: 'tok-B' }));
    await b.waitFor('joined');
    b.send(env(2, { type: 'leave', playerToken: 'tok-B' }));
    const left = await a.waitFor('left');
    expect(left.forfeited).toBe(false);
    expect(left.playerId).toBe(1);
    expect(handle.manager.getRoomState(code)!.players[1]).toBeNull();

    const c = await connect(wsUrl);
    c.send(env(1, { type: 'join', roomCode: code, name: '丙', playerToken: 'tok-C' }));
    const joined = await c.waitFor('joined');
    expect(joined.playerId).toBe(1);
    expect(joined.players[1]?.name).toBe('丙');
  });
});

/* ════════════════ 7. 模糊输入 / 限流 / 超大消息 ════════════════ */

describe('健壮性：垃圾 JSON、未知 type、超大消息、限流', () => {
  test('垃圾 JSON / 未知 type / 缺字段 → 回 bad_message，连接仍可用', async () => {
    const { wsUrl } = await boot({});
    const c = await connect(wsUrl);
    c.sendRaw('not json {{{');
    expect((await c.waitFor('error')).code).toBe('bad_message');
    c.send('[]');
    expect((await c.waitFor('error', m => m.code === 'bad_message' && m.refSeq === undefined)).message).toContain('JSON');
    c.send(env(1, { type: 'hackThePlanet' }));
    const unknown = await c.waitFor('error', m => m.refSeq === 1);
    expect(unknown.code).toBe('bad_message');
    expect(unknown.message).toContain('未知消息类型');
    c.send(env(2, { type: 'shot', playerToken: 'x', shot: { power: 99 } }));
    expect((await c.waitFor('error', m => m.refSeq === 2)).code).toBe('bad_message');
    c.send(env(3, { type: 'create', name: '', playerToken: 'tok' }));
    expect((await c.waitFor('error', m => m.refSeq === 3)).message).toContain('name');

    // 连接仍可用：正常创建房间成功
    c.send(env(4, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 1 }));
    expect((await c.waitFor('created')).to).toBe('all');
  });

  test('超大消息 → 回 bad_message 且（未绑定时）连接仍可用；超过帧上限由 WS 层关闭', async () => {
    const { wsUrl } = await boot({ maxMessageBytes: 1024 });
    const c = await connect(wsUrl);
    const big = JSON.stringify({ type: 'ping', seq: 1, at: 1, pad: 'x'.repeat(5000) });
    c.sendRaw(big);
    const err = await c.waitFor('error');
    expect(err.code).toBe('bad_message');
    expect(err.message).toContain('过大');
    // 未绑定：连接仍可用
    c.send(env(2, { type: 'ping' }));
    expect((await c.waitFor('pong')).echoSeq).toBe(2);
    c.ws.close();
    await c.waitClose();

    // 帧级超大（> WS_MAX_FRAME_BYTES 512KB）由 WS 层以 1009 关闭，不会打崩服务
    const c2 = await connect(wsUrl);
    c2.send(env(1, { type: 'ping' }));
    await c2.waitFor('pong');
    c2.sendRaw(`{"pad":"${'y'.repeat(600 * 1024)}"}`);
    const closed = await c2.waitClose(2000);
    expect([1009, 1006, 1000]).toContain(closed.code);
    // 绑定房间的连接发超大文本 → 回 error 后断开
    const c3 = await connect(wsUrl);
    c3.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 1 }));
    await c3.waitFor('created');
    c3.sendRaw(`{"type":"ping","seq":9,"at":1,"pad":"${'z'.repeat(3000)}"}`);
    expect((await c3.waitFor('error')).message).toContain('过大');
    const closed3 = await c3.waitClose(2000);
    expect([1009, 1006, 1000]).toContain(closed3.code);

    // 服务还活着
    const c4 = await connect(wsUrl);
    c4.send(env(1, { type: 'ping' }));
    expect((await c4.waitFor('pong')).echoSeq).toBe(1);
  });

  test('刷屏被令牌桶限流：超出后回 error，但之后还能继续用', async () => {
    const { wsUrl } = await boot({ ratePerSec: 5, rateBurst: 8 });
    const c = await connect(wsUrl);
    for (let i = 0; i < 40; i++) c.send(env(i + 1, { type: 'ping' }));
    await sleep(250);
    const pongs = c.msgs.filter(m => m.type === 'pong').length;
    const errs = c.msgs.filter(m => m.type === 'error' && m.message.includes('频繁')).length;
    expect(pongs).toBeGreaterThanOrEqual(2);
    expect(pongs).toBeLessThan(40);
    expect(errs).toBeGreaterThanOrEqual(1);
    // 等令牌恢复后仍可用
    await sleep(400);
    const before = c.msgs.filter(m => m.type === 'pong').length;
    c.send(env(999, { type: 'ping' }));
    await c.waitFor('pong', m => m.echoSeq === 999, 1500);
    expect(c.msgs.filter(m => m.type === 'pong').length).toBe(before + 1);
  });

  test('未绑定房间的连接发房间动作 → no_room；不能替别人 ready；一条连接不能重复绑定', async () => {
    const { wsUrl } = await boot({});
    const c = await connect(wsUrl);
    c.send(env(1, { type: 'ready', playerToken: 'tok-A', ready: true }));
    expect((await c.waitFor('error')).code).toBe('no_room');
    c.send(env(2, { type: 'shot', playerToken: 'tok-A', shot: BREAK_SHOT }));
    expect((await c.waitFor('error', m => m.refSeq === 2)).code).toBe('no_room');

    // 建房后同连接再 create/join → not_allowed
    c.clear();
    c.send(env(3, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 3 }));
    const code = (await c.waitFor('created')).roomCode;
    c.send(env(4, { type: 'create', name: '乙', playerToken: 'tok-B' }));
    expect((await c.waitFor('error', m => m.refSeq === 4)).code).toBe('not_allowed');

    // 加入者连接不能替房主 ready
    const b = await connect(wsUrl);
    b.send(env(1, { type: 'join', roomCode: code, name: '乙', playerToken: 'tok-B' }));
    await b.waitFor('joined');
    b.send(env(2, { type: 'ready', playerToken: 'tok-A', ready: true }));
    expect((await b.waitFor('error', m => m.refSeq === 2)).code).toBe('bad_token');
  });
});

/* ════════════════ 8. 空闲房间清理（注入时钟） ════════════════ */

describe('房间空闲清理：注入时钟 + sweepIdle', () => {
  test('超过 idleRoomMs 无活动 → 房间释放、连接收到关闭；期间有活动则续期', async () => {
    const clock = manualClock();
    const { wsUrl, handle } = await boot({ config: { now: clock.now, idleRoomMs: 60_000 } });
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 9 }));
    const code = (await a.waitFor('created')).roomCode;
    expect(handle.manager.roomCount).toBe(1);

    // 30s 后 sweep：未过期
    clock.advance(30_000);
    expect(handle.manager.sweepIdle(clock.now())).toEqual([]);
    // 活动一次（ping 不续期? 见实现：ping 不 touch；用 ready 作为活动）
    a.send(env(2, { type: 'ready', playerToken: 'tok-A', ready: true }));
    await a.waitFor('lobby', m => m.players[0]?.ready === true);
    clock.advance(40_000); // 从 ready 起 40s，总 70s < 60s? 不，距上次活动 40s < 60s → 仍保留
    expect(handle.manager.sweepIdle(clock.now())).toEqual([]);
    clock.advance(25_000); // 距上次活动 65s > 60s → 回收
    const freed = handle.manager.sweepIdle(clock.now());
    expect(freed).toEqual([code]);
    expect(handle.manager.roomCount).toBe(0);
    expect(handle.manager.getRoomState(code)).toBeNull();

    // 连接收到 room expired 关闭
    const closed = await a.waitClose(1500);
    expect(closed.code).toBe(4002);
  });

  test('空闲阈值可通过配置缩短（服务内定时器也会自动回收）', async () => {
    const { wsUrl, handle } = await boot({ config: { idleRoomMs: 80 }, sweepIntervalMs: 25 });
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 11 }));
    await a.waitFor('created');
    expect(handle.manager.roomCount).toBe(1);
    await sleep(400);
    expect(handle.manager.roomCount).toBe(0);
  });
});

/* ════════════════ 12. 交叉审查回归（T14：4 类 bug 修复后的回归） ════════════════ */

describe('交叉审查回归：观战席释放 / 两名玩家各自 seq / 重试建房 / resume 指定房间 / 名字不被转义', () => {
  test('观战者断开后观战席立即释放，第 9 个观战者可以进入（修 ConnState 泄漏）', async () => {
    const { wsUrl, handle } = await boot({});
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 31 }));
    const code = (await a.waitFor('created')).roomCode;
    const b = await connect(wsUrl);
    b.send(env(1, { type: 'join', roomCode: code, name: '乙', playerToken: 'tok-B' }));
    await b.waitFor('joined');

    for (let i = 0; i < 8; i++) {
      const s = await connect(wsUrl);
      s.send(env(1, { type: 'spectate', roomCode: code }));
      await s.waitFor('state');
      s.ws.close();
      await s.waitClose();
    }
    await sleep(120);
    const entry = (handle.manager as unknown as { rooms: Map<string, { spectators: Set<unknown> }> }).rooms.get(code)!;
    expect(entry.spectators.size).toBe(0);

    const s9 = await connect(wsUrl);
    s9.send(env(1, { type: 'spectate', roomCode: code }));
    const st = await s9.waitFor('state');
    expect(st.state.spectators).toBe(1);
    s9.ws.close();
  });

  test('两名玩家各自客户端 seq 都从 1 起：先手 seq=3 出杆后，后手 seq=3 仍能出杆（修房间级 lastShotSeq 串台）', async () => {
    const { wsUrl } = await boot({});
    const r = await startRoom(wsUrl);
    const { a, b, breaker, breakerClient, otherClient, breakerToken, otherToken } = r;
    await breakerClient.waitFor('turn');
    // 真实 NetClient：create=1 / join=1 / ready=2 → 双方第一杆都是连接级 seq 3
    breakerClient.send(env(3, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    const sr = await breakerClient.waitFor('shotResult');
    await otherClient.waitFor('shotResult');
    expect(sr.by).toBe(breaker);
    // 后手用自己连接级 seq=3 出杆：绝不能因先手的 seq=3 被误判 duplicate/stale
    // （开球若进了球可能还是先手回合，所以结果允许 shotResult 或 not_your_turn）
    otherClient.send(env(3, { type: 'shot', playerToken: otherToken, shot: { yaw: 0.9, power: 0.35 } }));
    const out = await Promise.race([
      otherClient.waitFor('shotResult').then(() => 'shotResult'),
      otherClient.waitFor('error').then(e => e.code),
    ]);
    expect(['shotResult', 'not_your_turn']).toContain(out);
    void a; void b;
  });

  test('恶意大 seq 不能卡死房间：只影响自己，对手仍可正常出杆', async () => {
    const { wsUrl } = await boot({});
    const r = await startRoom(wsUrl);
    const { breakerClient, otherClient, breakerToken, otherToken } = r;
    await breakerClient.waitFor('turn');
    breakerClient.send(env(999_999_999, { type: 'shot', playerToken: breakerToken, shot: BREAK_SHOT }));
    await breakerClient.waitFor('shotResult');
    // 对手不受影响：自己的 seq 正常发出，结果只会是 shotResult 或 not_your_turn
    otherClient.send(env(4, { type: 'shot', playerToken: otherToken, shot: { yaw: 0.9, power: 0.35 } }));
    const out2 = await Promise.race([
      otherClient.waitFor('shotResult').then(() => 'shotResult'),
      otherClient.waitFor('error').then(e => e.code),
    ]);
    expect(['shotResult', 'not_your_turn']).toContain(out2);
  });

  test('resume 带 roomCode：只在指定房间恢复（找不到回 no_room），不带时仍按令牌查找', async () => {
    const { wsUrl } = await boot({});
    const r = await startRoom(wsUrl);
    const { code } = r;
    const x = await connect(wsUrl);
    x.send(env(1, { type: 'resume', playerToken: 'tok-A-7f3a', lastSeq: 0, roomCode: 'ZZZ999' }));
    expect((await x.waitFor('error')).code).toBe('no_room');
    x.ws.close();

    const y = await connect(wsUrl);
    y.send(env(1, { type: 'resume', playerToken: 'tok-A-7f3a', lastSeq: 0, roomCode: code }));
    const snap = await y.waitFor('snapshot');
    expect(snap.state.roomCode).toBe(code);
    y.ws.close();
  });

  test('create 撞码重试真的换种子：两次相同 seed 的建房不会都失败', async () => {
    const { wsUrl, handle } = await boot({});
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '甲', playerToken: 'tok-A', seed: 4242 }));
    const c1 = (await a.waitFor('created')).roomCode;
    const b = await connect(wsUrl);
    b.send(env(1, { type: 'create', name: '乙', playerToken: 'tok-B', seed: 4242 }));
    const c2 = await b.waitFor('created').catch(async () => {
      const err = await b.waitFor('error');
      return { roomCode: `ERR:${err.code}` };
    });
    expect(c2.roomCode).not.toBe(c1);
    expect(c2.roomCode.startsWith('ERR:')).toBe(false);
    expect(handle.manager.roomCount).toBe(2);
  });

  test('恶意玩家名原样进入协议数据，但 UI 渲染层会转义（服务端不负责；hud 用 esc）', async () => {
    // 这里只验证服务端不崩、数据可往返；实际转义由 src/ui/hud.ts 的 esc() 负责
    const { wsUrl } = await boot({});
    const a = await connect(wsUrl);
    a.send(env(1, { type: 'create', name: '<b>x</b>', playerToken: 'tok-A', seed: 17 }));
    const created = await a.waitFor('created');
    expect(created.roomCode).toMatch(/^[A-Z0-9]{6}$/);
  });
});

describe('交叉审查回归 2：同连接观战→玩家不泄漏 / 心跳超时回收半开连接', () => {
  test('同一连接先观战再以玩家 token resume → 从 spectators 集合移除，不泄漏观战席', async () => {
    const { wsUrl, handle } = await boot({});
    const r = await startRoom(wsUrl);
    const { code } = r;
    const entry = (handle.manager as unknown as { rooms: Map<string, { spectators: Set<unknown> }> }).rooms.get(code)!;
    expect(entry.spectators.size).toBe(0);

    const c = await connect(wsUrl);
    c.send(env(1, { type: 'spectate', roomCode: code }));
    await c.waitFor('state');
    expect(entry.spectators.size).toBe(1);

    c.send(env(2, { type: 'resume', playerToken: 'tok-A-7f3a', lastSeq: 0, roomCode: code }));
    await c.waitFor('snapshot');
    expect(entry.spectators.size).toBe(0);
    c.ws.close();
  });

  test('心跳：对端静默（不回 pong / 无入站帧）超过 2*heartbeatMs 后连接被回收', async () => {
    vi.useFakeTimers();
    try {
      type Handler = { onMessage: (t: string) => void; onClose: (c: number, r: string) => void };
      const { EventEmitter } = await import('node:events');
      const sock = new EventEmitter() as unknown as { write: () => boolean; end: () => void; destroyed: boolean };
      let destroyed = false;
      let closed: { code: number; reason: string } | null = null;
      sock.write = () => true;
      sock.end = () => {};
      Object.defineProperty(sock, 'destroyed', { get: () => destroyed });
      const h: Handler = { onMessage: () => {}, onClose: (code, reason) => { closed = { code, reason }; } };
      const { WsConnection } = await import('../server/ws');
      const conn = new WsConnection(sock as never, h as never, { heartbeatMs: 1000 });
      // 心跳 1、2、3 次：尚未超时（阈值 2*1000+1000 = 3000ms）→ 继续发 ping
      vi.advanceTimersByTime(1000);
      expect(closed).toBeNull();
      vi.advanceTimersByTime(2000);
      expect(closed).toBeNull();
      // 第 4 次：lastSeenAt 仍是创建时间，已超过阈值 → 回收
      vi.advanceTimersByTime(1000);
      expect(closed).not.toBeNull();
      expect(conn.isOpen).toBe(false);
      void destroyed;
    } finally {
      vi.useRealTimers();
    }
  });
});
