import { describe, test } from 'vitest';
import {
  BALL_VALUE,
  COLOUR_ORDER,
  KIND_LABEL,
  MIN_FOUL,
  SPOT_PRIORITY,
  applyShotResult,
  ballKind,
  clampToD,
  cloneFrame,
  concede,
  hasDirectPath,
  inD,
  isMissShot,
  isOn,
  isSnookered,
  labelOf,
  lowestColourOn,
  newFrame,
  onLabel,
  onValueForFoul,
  pathBlocked,
  replayFrameAfterMiss,
  respotPendingColours,
  respotPosition,
  spotFree,
  touchingBallOn,
  updateMissCounts,
  valueOf,
} from '../src/core/rules';
import type { BallOn, BallPosition, Frame, NewFrameOptions } from '../src/core/rules';
import { BAULK_X, BALL_R, HALF_L, SPOTS, T } from '../src/core/table';
import type { ShotResult } from '../src/core/physics';

/** legacy/snooker.html ?test 的断言小工具，保持中文原样消息 */
function ok(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}
function near(actual: number, expected: number, eps: number, msg?: string): void {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${msg ? msg + '：' : ''}期望 ≈${expected}（±${eps}），实际 ${actual}`);
  }
}

/** 手写一个击球事件对象（SPEC 的核心接缝）；没写的字段给空默认值 */
function shotOf(o: Partial<ShotResult> & { first?: string | null } = {}): ShotResult {
  const firstContact = o.first === undefined ? (o.firstContact ?? null) : o.first;
  return {
    shot: o.shot || {},
    firstContact,
    cushionContacts: o.cushionContacts || [],
    potted: o.potted || [],
    offTable: o.offTable || [],
    finalPositions: o.finalPositions || {},
    durationMs: o.durationMs || 0,
    pottedAt: o.pottedAt || {},
    pocketOf: o.pocketOf || {},
    events: o.events || [],
    track: o.track || { frameMs: 120, ids: [], data: new Float32Array(0) },
  };
}

const afterShot = (
  frame: Frame,
  o: Partial<ShotResult> & { first?: string | null },
  layout?: readonly BallPosition[] | null,
): Frame => applyShotResult(frame, shotOf(o), layout).frame;

/** 清彩阶段的起始 frame（旧套件里的 clearing 帮手） */
function clearing(ballOn: BallOn, coloursOn?: readonly string[], opts?: NewFrameOptions): Frame {
  return {
    ...newFrame(opts),
    redsLeft: 0,
    phase: 'colours',
    ballOn,
    coloursOn: (coloursOn ? coloursOn.slice() : COLOUR_ORDER.slice()) as Frame['coloursOn'],
  };
}

/** 只留在台面上的球，用来构造占位的显式球位数组 */
function at(spots: Array<[string, { x: number; z: number }]>): BallPosition[] {
  return spots.map(([id, p]) => ({ id, x: p.x, z: p.z, onTable: true }));
}

describe('斯诺克裁判内核（迁移自 legacy/snooker.html 03 段 / ?test）', () => {
  /* ── 常量与标签 ── */

  test('分值与标签：球种、中文名、罚分下限', () => {
    eq(BALL_VALUE.red, 1, '红球 1 分');
    eq(BALL_VALUE.yellow, 2, '黄球 2 分');
    eq(BALL_VALUE.black, 7, '黑球 7 分');
    eq(MIN_FOUL, 4, '罚分下限');
    eq(COLOUR_ORDER.join(','), 'yellow,green,brown,blue,pink,black', '清彩顺序');
    eq(SPOT_PRIORITY.join(','), 'black,pink,blue,brown,green,yellow', '让位优先级');
    eq(KIND_LABEL.cue, '母球', '母球标签');
    eq(ballKind('red-12'), 'red', 'red-12 是红球');
    eq(ballKind('red'), 'red', 'red 是红球');
    eq(ballKind('pink'), 'pink', 'pink 是粉球');
    eq(ballKind('nope'), null, '认不出的 id');
    eq(ballKind(null), null, '空 id');
    eq(labelOf('black'), '黑球', 'labelOf(black)');
    eq(labelOf('red-3'), '红球', 'labelOf(red-3)');
    eq(valueOf('blue'), 5, 'valueOf(blue)');
    eq(valueOf('red-7'), 1, 'valueOf(red-7)');
    eq(valueOf('cue'), 0, '母球 0 分');
  });

  /* ── 红球阶段 / 彩球 / 犯规 / 罚分 4-5-6-7 ── */

  test('红球阶段打进红球：加 1 分，同一人继续，目标改成彩球', () => {
    const { frame, events } = applyShotResult(newFrame(), shotOf({ first: 'red-3', potted: ['red-3'] }));
    eq(frame.players[0].score, 1, '得分');
    eq(frame.players[0].break, 1, '单杆');
    eq(frame.players[1].score, 0, '对手不该得分');
    eq(frame.turn, 0, '同一人继续');
    eq(frame.ballOn, 'colour', '下一杆打任意彩球');
    eq(frame.redsLeft, 14, '剩余红球数');
    ok(events.some(e => e.type === 'pot' && e.points === 1), '应有得分事件');
  });

  test('红球后打进彩球：按球种加分，并标记为待重摆', () => {
    const f1 = afterShot(newFrame(), { first: 'red-0', potted: ['red-0'] });
    const { frame, events } = applyShotResult(f1, shotOf({ first: 'black', potted: ['black'] }));
    eq(frame.players[0].score, 1 + 7, '红 1 + 黑 7');
    eq(frame.players[0].break, 8, '单杆');
    eq(frame.turn, 0, '继续打');
    eq(frame.ballOn, 'red', '回到红球');
    ok(frame.pendingRespot.includes('black'), '黑球应标记为待重摆');
    ok(events.some(e => e.type === 'respot' && e.ballId === 'black'), '应有重摆事件');
  });

  test('一杆打进多颗红球：每颗 1 分，继续', () => {
    const { frame } = applyShotResult(newFrame(), shotOf({
      first: 'red-0', potted: ['red-0', 'red-1', 'red-2'],
    }));
    eq(frame.players[0].score, 3, '三颗红球三分');
    eq(frame.redsLeft, 12, '剩余红球');
    eq(frame.turn, 0, '继续');
    eq(frame.ballOn, 'colour', '下一杆打彩球');
  });

  test('空杆：罚 4 分、换手', () => {
    const { frame, events } = applyShotResult(newFrame(), shotOf({ first: null }));
    eq(frame.players[1].score, 4, '对手得 4 分');
    eq(frame.players[0].score, 0, '斯诺克是给对手加分，不是扣自己');
    eq(frame.turn, 1, '换手');
    eq(frame.ballOn, 'red', '新上手一方仍是红球');
    ok(events.some(e => e.type === 'foul' && e.points === 4), '应有犯规事件');
  });

  test('先碰到非目标球：按涉及球最高分罚 4/5/6/7', () => {
    const cases: Array<[string, number, string]> = [
      ['yellow', 4, '黄球 2 分，但罚分下限是 4'],
      ['brown', 4, '棕球 4 分'],
      ['blue', 5, '蓝球 5 分'],
      ['pink', 6, '粉球 6 分'],
      ['black', 7, '黑球 7 分'],
    ];
    for (const [first, expect, why] of cases) {
      const { frame } = applyShotResult(newFrame(), shotOf({ first }));
      eq(frame.players[1].score, expect, `红球阶段先碰${labelOf(first)}（${why}）`);
      eq(frame.turn, 1, `先碰${labelOf(first)}应换手`);
    }
  });

  test('母球落袋：罚分、换手、下一杆手中球', () => {
    const { frame, events } = applyShotResult(newFrame(), shotOf({ first: 'red-0', potted: ['red-0', 'cue'] }));
    eq(frame.players[1].score, 4, '罚 4 分');
    eq(frame.players[0].score, 0, '犯规那杆打进的球不计分');
    eq(frame.turn, 1, '换手');
    eq(frame.handInHand, true, '下一杆手中球');
    eq(frame.redsLeft, 14, '但红球确实离台了');
    ok(events.some(e => e.type === 'handInHand'), '应有手中球事件');
  });

  test('罚分上下限：目标球分值与 4 分取大', () => {
    // 目标黄球（2 分），先碰黑球（7 分）→ 7
    eq(applyShotResult(clearing('yellow'), shotOf({ first: 'black' })).frame.players[1].score, 7,
      '目标黄球却先碰黑球 → 7 分');

    // 目标黑球（7 分），空杆 → 7（不是 4）
    eq(applyShotResult(clearing('black', ['black']), shotOf({ first: null })).frame.players[1].score, 7,
      '目标黑球空杆 → 7 分');

    // 目标黄球（2 分），空杆 → 4（下限）
    eq(applyShotResult(clearing('yellow'), shotOf({ first: null })).frame.players[1].score, 4,
      '目标黄球空杆 → 4 分');
  });

  test('打进非目标球也算犯规（红球阶段混进红球）', () => {
    const f1 = afterShot(newFrame(), { first: 'red-0', potted: ['red-0'] });
    const { frame } = applyShotResult(f1, shotOf({ first: 'black', potted: ['black', 'red-1'] }));
    eq(frame.turn, 1, '应换手');
    eq(frame.players[0].score, 1, '犯规那杆不得分（前面那颗红的 1 分还在）');
    eq(frame.players[1].score, 7, '罚分取涉及球最高分（黑球 7）');
    ok(frame.pendingRespot.includes('black'), '彩球仍要摆回');
    eq(frame.redsLeft, 13, '混进去的红球也离台了');
  });

  test('applyShotResult 不改动传入的 frame', () => {
    const f0 = newFrame();
    const before = JSON.stringify(f0);
    applyShotResult(f0, shotOf({ first: 'red-0', potted: ['red-0', 'cue'] }));
    eq(JSON.stringify(f0), before, '原 frame 被就地修改了');
  });

  test('目标球与标签：红后任意彩、清彩具体彩球、自由球全算', () => {
    const reds = newFrame();
    eq(isOn(reds, 'red-0'), true, '红球阶段红球是目标');
    eq(isOn(reds, 'yellow'), false, '红球阶段彩球不是目标');
    const afterRed: Frame = { ...reds, ballOn: 'colour' };
    eq(isOn(afterRed, 'pink'), true, '红后任意彩是目标');
    eq(isOn(afterRed, 'red-0'), false, '红后红球不是目标');
    const c = clearing('green');
    eq(isOn(c, 'green'), true, '清彩阶段目标绿球');
    eq(isOn(c, 'yellow'), false, '清彩阶段黄球不是目标');
    eq(onLabel(reds), '红球', 'onLabel 红球');
    eq(onLabel(afterRed), '任意彩球', 'onLabel 任意彩球');
    eq(onLabel(c), '绿球', 'onLabel 绿球');
    const fb: Frame = { ...reds, freeBall: true };
    eq(isOn(fb, 'black'), true, '自由球时任何球都是目标');
    eq(lowestColourOn(clearing('pink', ['pink', 'black'])), 'pink', '清彩最低分在台球');
    eq(lowestColourOn({ ...reds, coloursOn: [] }), null, '清彩序列空了');
    eq(onValueForFoul(reds, 'black'), 1, '红球阶段罚分基数是红球 1 分');
    eq(onValueForFoul(afterRed, 'blue'), 5, '红后彩球按先碰彩球分值');
    eq(onValueForFoul(afterRed, 'red-0'), 0, '红后先碰红球没有彩球基数');
    eq(onValueForFoul(c, 'black'), 3, '清彩罚分基数是目标球分值');
  });

  /* ── 让位、清彩 ── */

  test('让位①：本点空 → 回本点', () => {
    const p = respotPosition('black', [], 'black');
    ok(p, '应能算出回点');
    near(p.x, SPOTS.black.x, 1e-9, '本点空时应回本点 x');
    near(p.z, SPOTS.black.z, 1e-9, '本点空时应回本点 z');
  });

  test('让位②：本点被占 → 让到分值最高的空点位', () => {
    // 粉球点被红球占住，黑球点空 → 粉球应该去黑球点
    const redAtPink: BallPosition[] = at([['red-0', SPOTS.pink]]);
    const p = respotPosition('pink', redAtPink, 'pink');
    ok(p, '粉球应能算出让位点');
    near(p.x, SPOTS.black.x, 1e-9, '粉球点被占应让到最高分空点（黑球点）x');
    near(p.z, SPOTS.black.z, 1e-9, '粉球点被占应让到最高分空点（黑球点）z');

    // 再把黑球点也占住、蓝球点也占住 → 优先级走到粉球点
    const occupied: BallPosition[] = [
      { id: 'red-0', x: SPOTS.blue.x, z: SPOTS.blue.z, onTable: true },
      { id: 'red-1', x: SPOTS.black.x, z: SPOTS.black.z, onTable: true },
    ];
    const p2 = respotPosition('blue', occupied, 'blue');
    ok(p2, '蓝球应能算出让位点');
    near(p2.x, SPOTS.pink.x, 1e-9, '蓝点被占、黑点也被占 → 应该去粉球点 x');
    near(p2.z, SPOTS.pink.z, 1e-9, '蓝点被占、黑点也被占 → 应该去粉球点 z');
  });

  test('让位③：所有点位都被占 → 沿本点朝顶库方向找最近空位', () => {
    // 六个点位全部堆上红球（包括黑球自己的点）
    const occupied: BallPosition[] = COLOUR_ORDER.map((c, i) => ({
      id: 'red-' + i, x: SPOTS[c].x, z: SPOTS[c].z, onTable: true,
    }));
    const p = respotPosition('black', occupied, 'black');
    ok(p, '应能算出贴库前最近空位');
    ok(p.x > SPOTS.black.x, '点位全被占时应朝顶库（+x）方向让位');
    near(p.z, SPOTS.black.z, 1e-9, '应保持在自己的横向线上');
    ok(p.x + BALL_R <= HALF_L + 1e-9, '新位置不能越出台面');
    ok(p.x - SPOTS.black.x <= T.ballDiameter + 1, '应该尽量靠近本点，不能随便飘');

    for (const b of occupied) {
      if (b.onTable === false) continue;
      ok(Math.hypot(b.x - p.x, b.z - p.z) >= T.ballDiameter - 1e-9, `${b.id} 与新位置重叠`);
    }
  });

  test('spotFree 不认离台球，可排除自己', () => {
    const balls: BallPosition[] = [
      { id: 'red-0', x: -200, z: 0, onTable: true },
      { id: 'red-1', x: 0, z: 0, onTable: false },
    ];
    eq(spotFree(-200, 0, balls), false, '在台球占着点');
    eq(spotFree(0, 0, balls), true, '离台球不算占用');
    eq(spotFree(-200, 0, balls, 'red-0'), true, '忽略自己后点位空');
    eq(spotFree(-200 + 52.5, 0, balls), true, '刚好一个球径算空');
    eq(spotFree(-200 + 52.4, 0, balls), false, '差 0.1mm 算重叠');
  });

  test('打进的彩球会被摆回台面（练习闭环的前提）', () => {
    const f: Frame = { ...newFrame(), pendingRespot: ['black'] };
    const balls: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'black', x: 0, z: 0, onTable: false },
    ];
    const out = respotPendingColours(f, balls);
    const black = out.balls.find(b => b.id === 'black');
    ok(black, '黑球应还在球位表里');
    eq(black.onTable, true, '黑球应回到台面');
    near(black.x, SPOTS.black.x, 1e-9, '应回到黑球点');
    near(black.z, SPOTS.black.z, 1e-9, '应回到黑球点 z');
    eq(out.frame.pendingRespot.length, 0, '待重摆清单应清空');
    eq(f.pendingRespot.length, 1, '原 frame 的待重摆清单不被改动');
  });

  test('清彩：最后一颗红后的彩球进入清彩，按黄→绿→棕→蓝→粉→黑判定，黑球落袋结束本局', () => {
    // 只剩最后一颗红，红后打粉球 → 进清彩，目标黄球
    const lastRed: Frame = { ...newFrame(), redsLeft: 1 };
    const afterRed = afterShot(lastRed, { first: 'red-0', potted: ['red-0'] });
    eq(afterRed.redsLeft, 0, '红球清空');
    eq(afterRed.ballOn, 'colour', '红后仍打任意彩球');
    const afterPink = afterShot(afterRed, { first: 'pink', potted: ['pink'] });
    eq(afterPink.phase, 'colours', '进入清彩阶段');
    eq(afterPink.ballOn, 'yellow', '清彩第一颗是黄球');
    eq(afterPink.coloursOn.join(','), COLOUR_ORDER.join(','), '清彩序列完整');
    ok(afterPink.pendingRespot.includes('pink'), '红后彩球摆回');

    // 依次清彩
    let f = clearing('yellow');
    let total = 0;
    const order: Array<[string, number, string]> = [
      ['yellow', 2, 'green'],
      ['green', 3, 'brown'],
      ['brown', 4, 'blue'],
      ['blue', 5, 'pink'],
      ['pink', 6, 'black'],
    ];
    for (const [ball, pts, next] of order) {
      const r = applyShotResult(f, shotOf({ first: ball, potted: [ball] }));
      f = r.frame;
      total += pts;
      eq(f.players[0].score, total, `打进${labelOf(ball)}后总分应是 ${total}`);
      eq(f.ballOn, next, `下一颗应是${labelOf(next)}`);
      eq(f.over, false, `打完${labelOf(ball)}本局还没结束`);
    }

    // 黑球落袋：本局结束，胜者出杆方，有 frameOver 事件
    const end = applyShotResult(f, shotOf({ first: 'black', potted: ['black'] }));
    eq(end.frame.over, true, '黑球落袋本局结束');
    eq(end.frame.phase, 'over', '阶段为 over');
    eq(end.frame.winner, 0, '出杆方获胜');
    eq(end.frame.players[0].score, 27, '清彩 2+3+4+5+6+7=27');
    ok(end.events.some(e => e.type === 'frameOver' && e.winner === 0), '应有局终事件');
  });

  test('单杆 147：15 组红+黑后清彩，总分正好 147', () => {
    let f = newFrame();
    for (let i = 0; i < 15; i++) {
      f = afterShot(f, { first: 'red-' + i, potted: ['red-' + i] });
      eq(f.ballOn, 'colour', `第 ${i + 1} 组红后打彩球`);
      f = afterShot(f, { first: 'black', potted: ['black'] });
      eq(f.ballOn, i < 14 ? 'red' : 'yellow', `第 ${i + 1} 组后下一目标`);
    }
    eq(f.players[0].score, 120, '15 组红+黑 120 分');
    for (const c of COLOUR_ORDER) {
      f = afterShot(f, { first: c, potted: [c] });
    }
    eq(f.players[0].score, 147, '满分 147');
    eq(f.over, true, '清彩完成本局结束');
    eq(f.winner, 0, '出杆方胜');
    eq(f.turn, 0, '始终同一人出杆');
  });

  test('清彩阶段犯规：目标彩球进袋要摆回，球 on 不变', () => {
    const f = clearing('yellow');
    const r = applyShotResult(f, shotOf({ first: 'yellow', potted: ['yellow', 'cue'] }));
    eq(r.frame.players[1].score, 4, '犯规罚 4 分');
    eq(r.frame.ballOn, 'yellow', '球 on 仍是黄球');
    eq(r.frame.coloursOn.includes('yellow'), true, '黄球仍在清彩序列里');
    ok(r.frame.pendingRespot.includes('yellow'), '打进的黄球要摆回');
  });

  /* ── 手中球、自由球、贴球 ── */

  test('手中球：只能放 D 区内，且不能直接打 D 区内的球', () => {
    // ① 夹取
    const keep = clampToD(BAULK_X - 100, 0);
    near(keep.x, BAULK_X - 100, 1e-9, 'D 区内的点应原样保留');

    const far = clampToD(-5000, 0);
    ok(inD(far.x, far.z), '越界的点应被夹回 D 区');
    near(Math.hypot(far.x - BAULK_X, far.z), T.dRadius - BALL_R, 1e-9, '应夹在 D 区边界内一个球径');

    const beyond = clampToD(BAULK_X + 300, 0);
    ok(beyond.x <= BAULK_X, '不能放到 baulk 线前方');
    ok(inD(beyond.x, beyond.z), '夹完后仍应在 D 区内');

    // ② 手中球时先碰 D 区内的球 → 犯规（即使那颗球本来是 Ball on）
    const layout: BallPosition[] = [
      { id: 'cue', x: -1300, z: 0, onTable: true },
      { id: 'yellow', x: -1100, z: 0, onTable: true },   // 在 D 区内
    ];
    ok(inD(-1100, 0), '测试前提：黄球位置确实在 D 区内');

    const f: Frame = { ...clearing('yellow'), handInHand: true };
    const bad = applyShotResult(f, shotOf({ first: 'yellow' }), layout);
    const foul = bad.events.find(e => e.type === 'foul');
    const reason = (foul && foul.type === 'foul' ? foul.reason : '') || '';
    ok(reason.includes('D 区'), `手中球直接打 D 区内的球应犯规，实际原因：${reason || '（无）'}`);
  });

  test('自由球：犯规后母球被完全遮挡才判，否则不判', () => {
    const shotWith = (finalPositions: Record<string, { x: number; z: number }>): ShotResult =>
      shotOf({ first: 'blue', finalPositions });

    // 红球目标，粉球正中挡在母球与红球之间 → 自由球
    const blocked = shotWith({
      cue: { x: -800, z: 0 },
      pink: { x: -400, z: 0 },
      'red-0': { x: 0, z: 0 },
    });
    const r1 = applyShotResult(newFrame(), blocked);
    eq(r1.frame.freeBall, true, '被完全遮挡应判自由球');
    ok(r1.events.some(e => e.type === 'freeBall'), '应有自由球事件');

    // 同一条线但红球错开 → 打得到，不判自由球
    const clear = shotWith({
      cue: { x: -800, z: 0 },
      pink: { x: -400, z: 600 },
      'red-0': { x: 0, z: 0 },
    });
    const r2 = applyShotResult(newFrame(), clear);
    eq(r2.frame.freeBall, false, '能直接打到就不该判自由球');

    // 自由球时打非目标球不算犯规，且按目标球计分
    const f: Frame = { ...newFrame(), freeBall: true };
    const r3 = applyShotResult(f, shotOf({ first: 'blue', potted: ['blue'] }));
    eq(r3.frame.players[0].score, 1, '自由球打进蓝球应按目标红球值记 1 分');
    ok(r3.frame.pendingRespot.includes('blue'), '蓝球应被摆回');
    eq(r3.frame.turn, 0, '不犯规应继续');
  });

  test('贴球：推动了相贴的目标球算犯规，往反方向打不算', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'red-0', x: -100 + T.ballDiameter, z: 0, onTable: true },
      { id: 'red-1', x: 400, z: 0, onTable: true },
    ];
    const f = newFrame();
    eq(touchingBallOn(layout, f), 'red-0', '应识别出母球贴着红球');

    const bad = applyShotResult(f, shotOf({ first: 'red-0' }), layout);
    const foulEv = bad.events.find(e => e.type === 'foul');
    const reason = (foulEv && foulEv.type === 'foul' ? foulEv.reason : '') || '';
    ok(reason.includes('贴球'), `推了贴球应犯规，实际原因：${reason || '（无）'}`);
    ok(bad.frame.players[1].score >= 4, '贴球犯规应罚分');

    const good = applyShotResult(f, shotOf({ first: 'red-1' }), layout);
    eq(good.frame.players[1].score, 0, '往反方向打别的红球不该犯规');
    ok(!good.events.some(e => e.type === 'foul'), '不该有犯规事件');

    // 关键：贴球时把母球打走，即使此后什么都没碰到，也不算空杆
    // （规则上“贴球”本身就已经接触了那颗目标球）
    const away = applyShotResult(f, shotOf({ first: null }), layout);
    const awayFoul = away.events.find(e => e.type === 'foul');
    ok(!awayFoul, `贴球打走不该判空杆，实际：${awayFoul ? awayFoul.reason : ''}`);
    eq(away.frame.turn, 1, '打走没进球 → 正常换手');
    eq(isMissShot(f, shotOf({ first: null }), layout), false, '贴球打走也不算 Miss');
  });

  /* ── 几何判定辅助（isSnookered / pathBlocked / hasDirectPath） ── */

  test('几何判定：D 区、遮挡、直接通路与母球无目标球不算被遮挡', () => {
    ok(inD(BAULK_X, 0), 'D 区含边界（baulk 线中点）');
    ok(inD(BAULK_X - 100, 0), 'baulk 线后侧在 D 区');
    ok(!inD(BAULK_X + 1, 0), 'baulk 线前方不在 D 区');
    ok(inD(BAULK_X, T.dRadius), 'D 区边界上的点算在内');

    const balls: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'pink', x: -400, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    eq(pathBlocked({ x: -800, z: 0 }, { x: 0, z: 0 }, balls, ['cue', 'red-0']), true, '粉球挡住直线');
    eq(hasDirectPath({ id: 'cue', x: -800, z: 0 }, balls, id => ballKind(id) === 'red'), false, '被挡住没有直接通路');
    eq(isSnookered(newFrame(), { id: 'cue', x: -800, z: 0 }, balls), true, '母球被完全遮挡');

    const whites: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'pink', x: -400, z: 600, onTable: true },
    ];
    eq(isSnookered(newFrame(), { id: 'cue', x: -800, z: 0 }, whites), false, '台上没有目标球时不算被遮挡');
    eq(isSnookered(newFrame(), null, balls), false, '没有母球时不判');
  });

  /* ── Miss、三连 Miss、认输 ── */

  test('Miss 判定：空杆 + 本来有通路才算，被遮挡不算', () => {
    const f = newFrame();
    const open: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    eq(isMissShot(f, shotOf({ first: null }), open), true, '本来打得到却没碰到 → Miss');
    eq(isMissShot(f, shotOf({ first: 'red-0' }), open), false, '碰到了球就不算 Miss');
    eq(isMissShot(f, shotOf({ first: null }), null), false, '没有球位数据时不判 Miss');

    const blocked: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'pink', x: -400, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    eq(isMissShot(f, shotOf({ first: null }), blocked), false, '被完全遮挡时是做成了斯诺克，不是 Miss');
  });

  test('热座：同一人连续三次 Miss → 判负', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    const noContact = shotOf({
      first: null,
      finalPositions: { cue: { x: -800, z: 200 }, 'red-0': { x: 0, z: 0 } },
    });

    let frame = newFrame();
    let counts: [number, number] = [0, 0];

    for (let i = 0; i < 2; i++) {
      const before = cloneFrame(frame);
      const after = applyShotResult(before, noContact, layout).frame;
      const missOut = updateMissCounts(before, after, noContact, layout, counts);
      counts = missOut.missCounts;
      eq(counts[0], i + 1, `第 ${i + 1} 次 Miss 应被计数`);
      ok(missOut.miss, `第 ${i + 1} 杆应判 Miss`);
      // 对手选择“让他重打”：台面/目标回到出杆前，罚分保留，仍是原来那个人
      frame = replayFrameAfterMiss(before, missOut.frame, 0);
      eq(frame.turn, 0, '重打时应该还是原来那个人');
      ok(!frame.over, `第 ${i + 1} 次 Miss 不该结束本局`);
      eq(frame.players[1].score, (i + 1) * 4, `第 ${i + 1} 次 Miss 的罚分保留`);
    }

    const before = cloneFrame(frame);
    const after = applyShotResult(before, noContact, layout).frame;
    const third = updateMissCounts(before, after, noContact, layout, counts);
    eq(third.miss, true, '第三杆仍是 Miss');
    eq(third.missCounts[0], 3, '连续三次 Miss 计数到 3');
    ok(third.frame.over, '三次连续 Miss 应该结束本局');
    eq(third.frame.winner, 1, '对手应该赢下本局');
    eq(third.frame.phase, 'over', '阶段为 over');
  });

  test('碰到球后该球员的连续 Miss 计数清零', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    const before = newFrame();
    const hit = shotOf({ first: 'red-0', potted: ['red-0'] });
    const after = applyShotResult(before, hit, layout).frame;
    const out = updateMissCounts(before, after, hit, layout, [2, 1]);
    eq(out.miss, false, '碰到了球不算 Miss');
    eq(out.missCounts[0], 0, '出杆方的连续 Miss 计数归零');
    eq(out.missCounts[1], 1, '对手的计数不受影响');
    eq(out.frameOver, false, '不会判负');
    eq(out.frame, after, '没 Miss 时 frame 原样返回');
  });

  test('认输：对手赢下本局', () => {
    const frame: Frame = { ...newFrame(), turn: 1 };
    frame.players[0].score = 30;
    const f = concede(frame);
    ok(f && f.over, '认输后本局应结束');
    eq(f.winner, 0, '对手胜');
    eq(f.phase, 'over', '阶段为 over');
    eq(f.players[0].score, 30, '认输不该扣分');
    eq(f.players[1].score, 0, '认输不该加分');
    eq(frame.over, false, '原 frame 不被改动');
    const again = cloneFrame(f);
    eq(concede(again), null, '本局已经结束时认输返回 null');
  });

  /* ── 交叉审查修掉的回归用例 ── */

  test('手中球时打进非目标球仍要判犯规，且彩球必须摆回', () => {
    // 手里有球、先碰红球（合法），却把黑球打进 → 犯规、不得分、黑球摆回
    const layout: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
      { id: 'black', x: 400, z: 0, onTable: true },
    ];
    const f: Frame = { ...newFrame(), handInHand: true };
    const r = applyShotResult(f, shotOf({ first: 'red-0', potted: ['black'] }), layout);

    const foul = r.events.find(e => e.type === 'foul');
    ok(foul, '手里有球时打进非目标球必须判犯规');
    eq(r.frame.players[0].score, 0, '犯规那杆不得分');
    eq(r.frame.players[1].score, 7, '罚分取涉及球最高分（黑球 7）');
    ok(r.frame.pendingRespot.includes('black'), '黑球必须摆回，否则会永久消失');
  });

  test('自由球打进红球时 redsLeft 必须跟着减', () => {
    const f: Frame = { ...newFrame(), freeBall: true };
    const r = applyShotResult(f, shotOf({ first: 'red-3', potted: ['red-3'] }));
    eq(r.frame.redsLeft, 14, '红球离台了，计数就得减，否则台面与计数会漂移');
    eq(r.frame.players[0].score, 1, '自由球打进红球按 1 分记');
    eq(r.frame.ballOn, 'colour', '打进红球后下一杆打彩球');
  });

  test('自由球在清彩阶段打别人的球，不把真目标球从序列里删掉', () => {
    const f: Frame = { ...clearing('yellow'), freeBall: true };
    const r = applyShotResult(f, shotOf({ first: 'black', potted: ['black'] }));
    ok(r.frame.coloursOn.includes('yellow'), '黄球还在台上，不该从清彩序列里被删');
    eq(r.frame.ballOn, 'yellow', '球 on 应保持黄球');
    ok(r.frame.pendingRespot.includes('black'), '打进的黑球应摆回');
    eq(r.frame.players[0].score, 2, '自由球打进黑球按目标黄球 2 分记');
    eq(r.frame.over, false, '本局不该结束');
    eq(r.frame.turn, 0, '合法进球继续');
  });

  test('球被击飞出台：彩球摆回、红球计数减、不再无限送自由球', () => {
    // ① 黄球出台 → 必须摆回（WPBSA 规则 7）
    const c = clearing('yellow');
    const a = applyShotResult(c, shotOf({ first: 'yellow', offTable: ['yellow'] }), null);
    ok(a.frame.pendingRespot.includes('yellow'), '出台的彩球必须摆回，否则目标球永久消失');
    eq(a.frame.ballOn, 'yellow', '摆回之后下一杆仍然是黄球');

    // ② 红球出台 → 不摆回，但计数必须减（规则 3(i)）
    const b = applyShotResult(newFrame(), shotOf({ first: 'red-0', offTable: ['red-0'] }), null);
    eq(b.frame.redsLeft, 14, '红球离台了，剩余红球数必须跟着减');
    ok(!b.frame.pendingRespot.includes('red'), '红球不摆回');

    // ③ 母球出台 → 手中球
    const cc = applyShotResult(newFrame(), shotOf({ first: 'red-0', offTable: ['cue'] }), null);
    eq(cc.frame.handInHand, true, '母球被击飞出台也是手中球');

    // ④ 台上没有任何目标球时不能判“被遮挡”（否则每杆都白送自由球）
    const noTarget: Frame = { ...c, ballOn: 'yellow' };
    const d = applyShotResult(noTarget, shotOf({
      first: 'green', finalPositions: { cue: { x: -600, z: 0 }, green: { x: 0, z: 0 } },
    }), null);
    eq(d.frame.freeBall, false, '没有目标球在台上时不该判自由球');

    // ⑤ 真被遮挡时仍然要判
    const blocked = applyShotResult(c, shotOf({
      first: 'blue',
      finalPositions: { cue: { x: -800, z: 0 }, pink: { x: -400, z: 0 }, yellow: { x: 0, z: 0 } },
    }), null);
    eq(blocked.frame.freeBall, true, '真的被完全遮挡仍应判自由球');
  });

  test('事件顺序：犯规时 foul 在最前，随后是 respot、turn、handInHand', () => {
    const r = applyShotResult(newFrame(), shotOf({
      first: 'black', potted: ['black', 'cue'],
    }));
    const types: string[] = r.events.map(e => e.type);
    eq(types[0], 'foul', '第一条是犯规');
    eq(types[types.length - 1], 'handInHand', '最后一条是手中球');
    ok(r.events.some(e => e.type === 'respot' && e.ballId === 'black'), '黑球重摆事件');
    ok(r.events.some(e => e.type === 'turn' && e.player === 1), '换手事件');
  });
});
