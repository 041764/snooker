import { describe, test } from 'vitest';
import {
  COLOUR_ORDER,
  applyManualMiss,
  applyShotResult,
  clearFreeBall,
  cloneFrame,
  isManualMissEligible,
  isMissShot,
  isOn,
  newFrame,
  nominateFreeBall,
  onValueForFoul,
  replayFrameAfterMiss,
  touchingBallOn,
  touchingBalls,
  updateMissCounts,
} from '../src/core/rules';
import type { BallOn, BallPosition, Frame } from '../src/core/rules';
import { T } from '../src/core/table';
import { simulateShot } from '../src/core/physics';
import type { BallLayout, FoulHint, Shot, ShotResult } from '../src/core/physics';

/** 断言小工具（与 tests/rules.test.ts 一致） */
function ok(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

/** 手写一个击球事件对象；没写的字段给空默认值（可模拟没有 foulHints 的旧对象） */
function shotOf(o: Partial<ShotResult> & { first?: string | null } = {}): ShotResult {
  const firstContact = o.first === undefined ? (o.firstContact ?? null) : o.first;
  const base: ShotResult = {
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
  if (o.foulHints !== undefined) base.foulHints = o.foulHints;
  return base;
}

/** 清彩阶段的起始 frame */
function clearing(ballOn: BallOn, coloursOn?: readonly string[]): Frame {
  return {
    ...newFrame(),
    redsLeft: 0,
    phase: 'colours',
    ballOn,
    coloursOn: (coloursOn ? coloursOn.slice() : COLOUR_ORDER.slice()) as Frame['coloursOn'],
  };
}

const foulOf = (events: readonly { type: string }[]): { points: number; reason: string } | null => {
  const ev = events.find(e => e.type === 'foul') as { points: number; reason: string } | undefined;
  return ev || null;
};

/* ════════════════ 1. 自由球申报 ════════════════ */

describe('T7 · 自由球申报（WPBSA Section 3 Rule 12）', () => {
  test('红球阶段指定彩球当红球打进：得 1 分、彩球摆回、红球计数不变、继续打彩球', () => {
    const f = nominateFreeBall({ ...newFrame(), freeBall: true }, 'blue');
    eq(f.freeBallNominee, 'blue', '申报记录在 frame 上');
    eq(isOn(f, 'blue'), true, '申报后蓝球是目标球');
    eq(isOn(f, 'red-0'), true, '真正的 ball on（红球）仍是目标球');
    eq(isOn(f, 'black'), false, '申报后其他彩球不是目标球');
    eq(onValueForFoul(f, 'blue'), 1, '红球阶段罚分基数仍是 1 分');

    const r = applyShotResult(f, shotOf({ first: 'blue', potted: ['blue'] }));
    eq(r.frame.players[0].score, 1, '指定蓝球当红球进袋得 1 分（不是 5 分）');
    eq(r.frame.players[0].break, 1, '单杆 1 分');
    ok(r.frame.pendingRespot.includes('blue'), '被指定的蓝球要摆回');
    ok(r.events.some(e => e.type === 'respot' && e.ballId === 'blue'), '应有蓝球重摆事件');
    eq(r.frame.redsLeft, 15, '红球没离台，计数不变');
    eq(r.frame.ballOn, 'colour', '按打进红球处理：下一杆打任意彩球');
    eq(r.frame.turn, 0, '合法进球继续');
    eq(r.frame.freeBall, false, '这一杆结束后自由球清除');
    eq(r.frame.freeBallNominee, null, '申报也一并清除');
  });

  test('红球阶段指定球与真红球同时进袋：各计 1 分，指定球摆回、红球离台计数减', () => {
    const f = nominateFreeBall({ ...newFrame(), freeBall: true }, 'pink');
    const r = applyShotResult(f, shotOf({ first: 'red-0', potted: ['red-0', 'pink'] }));
    eq(r.frame.players[0].score, 2, '红球 1 分 + 指定粉球当红球 1 分');
    eq(r.frame.redsLeft, 14, '红球离台计数减一');
    ok(r.frame.pendingRespot.includes('pink'), '指定粉球摆回');
    eq(r.frame.ballOn, 'colour', '下一杆打彩球');
    ok(!r.events.some(e => e.type === 'foul'), '先碰真 ball on 不犯规');
  });

  test('清彩阶段指定彩球：进袋按真正的 ball on 计分并摆回，原 ball on 仍保留；先碰非指定球犯规', () => {
    const f = nominateFreeBall({ ...clearing('yellow'), freeBall: true }, 'black');
    eq(f.freeBallNominee, 'black', '清彩可指定除当前 ball on 外的彩球');
    eq(isOn(f, 'black'), true, '指定黑球是目标球');
    eq(isOn(f, 'yellow'), true, '真 ball on 黄球仍是目标球');
    eq(isOn(f, 'green'), false, '未指定的绿球不是目标球');

    const r = applyShotResult(f, shotOf({ first: 'black', potted: ['black'] }));
    eq(r.frame.players[0].score, 2, '自由球按真正 ball on（黄球 2 分）计分，不是 7 分');
    ok(r.frame.pendingRespot.includes('black'), '指定的黑球摆回');
    ok(r.frame.coloursOn.includes('yellow'), '黄球仍在清彩序列里');
    eq(r.frame.ballOn, 'yellow', '原 ball on 仍是黄球');
    eq(r.frame.turn, 0, '合法进球继续');
    eq(r.frame.over, false, '本局不结束');

    // 先碰一颗未指定的球（绿球）→ 犯规
    const bad = applyShotResult(f, shotOf({ first: 'green' }));
    const foul = foulOf(bad.events);
    ok(foul, '自由球未先碰指定球或真 ball on 应判犯规');
    eq(bad.frame.turn, 1, '换手');
  });

  test('清彩阶段指定球与真 ball on 同时进袋：只计真 ball on 一次的分值，指定球摆回', () => {
    const f = nominateFreeBall({ ...clearing('yellow'), freeBall: true }, 'blue');
    const r = applyShotResult(f, shotOf({ first: 'yellow', potted: ['yellow', 'blue'] }));
    eq(r.frame.players[0].score, 2, '只计黄球 2 分');
    ok(r.frame.pendingRespot.includes('blue'), '指定蓝球摆回');
    eq(r.frame.coloursOn.includes('yellow'), false, '真 ball on 黄球离台，从序列移除');
    eq(r.frame.ballOn, 'green', '继续打下一颗绿球');
    eq(r.frame.turn, 0, '不换手');
  });

  test('未申报时维持原有行为（按先碰到的球自动申报、任何球都算目标球）', () => {
    const f: Frame = { ...newFrame(), freeBall: true };
    eq(f.freeBallNominee, null, 'newFrame 默认未申报');
    eq(isOn(f, 'black'), true, '未申报：任何球都算目标球（旧行为）');
    const r = applyShotResult(f, shotOf({ first: 'blue', potted: ['blue'] }));
    eq(r.frame.players[0].score, 1, '红球阶段打进蓝球按 1 分（旧行为）');
    ok(r.frame.pendingRespot.includes('blue'), '蓝球摆回');
    eq(r.frame.turn, 0, '继续');
  });

  test('申报接口的边界：非自由球、红球、当前 ball on 本身都不写申报；clearFreeBall 清除', () => {
    const notFree = newFrame();
    eq(nominateFreeBall(notFree, 'blue').freeBallNominee, null, '不是自由球时不能申报');
    const fb: Frame = { ...newFrame(), freeBall: true };
    eq(nominateFreeBall(fb, 'red-0').freeBallNominee, null, '不能指定红球');
    eq(nominateFreeBall(fb, 'cue').freeBallNominee, null, '不能指定母球');
    eq(nominateFreeBall(fb, 'nope').freeBallNominee, null, '认不出的球不写申报');
    const clr = nominateFreeBall({ ...clearing('yellow'), freeBall: true }, 'yellow');
    eq(clr.freeBallNominee, null, '清彩阶段不能指定当前 ball on 本身');
    const okNom = nominateFreeBall({ ...clearing('yellow'), freeBall: true }, 'black');
    eq(okNom.freeBallNominee, 'black', '合法的申报被记录');
    eq(fb.freeBallNominee, null, '不修改入参');
    const cleared = clearFreeBall(okNom);
    eq(cleared.freeBall, false, 'clearFreeBall 清自由球');
    eq(cleared.freeBallNominee, null, 'clearFreeBall 清申报');
    eq(okNom.freeBall, true, 'clearFreeBall 不修改入参');
  });

  test('申报后先碰非指定彩球犯规；被指定的球进袋（同时犯规）按指定球分值参与罚分', () => {
    const f = nominateFreeBall({ ...newFrame(), freeBall: true }, 'black');
    // 先碰粉球（未指定）→ 犯规，罚分按涉及球最高分（粉球 6）
    const wrongFirst = applyShotResult(f, shotOf({ first: 'pink' }));
    const foul1 = foulOf(wrongFirst.events);
    ok(foul1, '先碰未指定的彩球应犯规');
    eq(foul1.points, 6, '罚分按涉及球粉球 6 分');
    // 先碰指定黑球合法，但把未指定的蓝球打进 → 犯规；黑球（指定）与蓝球涉及，罚 7
    const wrongPot = applyShotResult(f, shotOf({ first: 'black', potted: ['blue'] }));
    const foul2 = foulOf(wrongPot.events);
    ok(foul2, '打进未指定的球应犯规');
    eq(foul2.points, 7, '涉及指定黑球 7 分 → 罚 7');
    eq(wrongPot.frame.players[0].score, 0, '犯规不得分');
    ok(wrongPot.frame.pendingRespot.includes('blue'), '蓝球摆回');
    eq(wrongPot.frame.freeBallNominee, null, '犯规后申报清除');
  });
});

/* ════════════════ 2. 贴球 ════════════════ */

describe('T7 · 贴球区分目标球 / 非目标球（WPBSA Section 3 Rule 8）', () => {
  const D = T.ballDiameter;

  test('touchingBalls 区分贴着的是目标球还是非目标球', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'red-0', x: -100 + D, z: 0, onTable: true },
      { id: 'pink', x: -100 - D, z: 0, onTable: true },
    ];
    const f = newFrame();
    const t = touchingBalls(layout, f);
    eq(t.on.join(','), 'red-0', '贴着的红球是目标球');
    eq(t.off.join(','), 'pink', '贴着的粉球不是目标球');
    eq(touchingBallOn(layout, f), 'red-0', 'touchingBallOn 只返回目标球');

    // 贴球方向只贴非目标球时，touchingBallOn 为空
    const offOnly: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'pink', x: -100 - D, z: 0, onTable: true },
      { id: 'red-0', x: 400, z: 0, onTable: true },
    ];
    eq(touchingBallOn(offOnly, f), null, '只贴非目标球时 touchingBallOn 为空');
    eq(touchingBalls(offOnly, f).off.join(','), 'pink', '非目标球贴球被识别');
  });

  test('贴目标球：打离不犯规（未碰别的球也算已接触）；推动它犯规', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'red-0', x: -100 + D, z: 0, onTable: true },
      { id: 'red-1', x: 400, z: 0, onTable: true },
    ];
    const f = newFrame();
    // 打离、没碰别的球 → 不算空杆、不算 Miss、不犯规
    const away = applyShotResult(f, shotOf({ first: null }), layout);
    ok(!foulOf(away.events), '贴目标球打离不犯规');
    eq(away.frame.turn, 1, '没进球正常换手');
    eq(isMissShot(f, shotOf({ first: null }), layout), false, '贴目标球打离不算 Miss');
    // 推动相贴的目标球 → 犯规
    const push = applyShotResult(f, shotOf({ first: 'red-0' }), layout);
    const foul = foulOf(push.events);
    ok(foul, '推动相贴的目标球应犯规');
    ok(foul.reason.includes('贴球'), '犯规原因应说明贴球');
    ok(push.frame.players[1].score >= 4, '至少罚 4 分');
  });

  test('贴非目标球：打走它不推动、并先碰到目标球 → 合法；只碰到目标球 → 合法', () => {
    // 母球贴着粉球（非目标球）；目标是红球
    const layout: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'pink', x: -100 - D, z: 0, onTable: true },   // 贴着的非目标球在母球后方
      { id: 'red-0', x: 400, z: 0, onTable: true },
    ];
    const f = newFrame();
    const t = touchingBalls(layout, f);
    eq(t.off.join(','), 'pink', '前提：母球贴着粉球（非目标球）');
    eq(t.on.length, 0, '前提：没有贴目标球');
    eq(isMissShot(f, shotOf({ first: null }), layout), true, '贴非目标球打空杆仍是空杆/Miss');

    // 把母球打向 +x 先碰到红球：合法
    const good = applyShotResult(f, shotOf({ first: 'red-0', potted: ['red-0'] }), layout);
    ok(!foulOf(good.events), '贴非目标球但先碰到目标球 → 不犯规');
    eq(good.frame.players[0].score, 1, '红球得 1 分');
    eq(good.frame.turn, 0, '继续');

    // 母球打走、没推动粉球、也没碰到任何球：不是贴目标球，所以算空杆犯规（罚 4）
    const miss = applyShotResult(f, shotOf({ first: null }), layout);
    const foul = foulOf(miss.events);
    ok(foul, '贴非目标球打空杆应判空杆犯规');
    ok(foul.reason.includes('空杆'), '原因是空杆');
    eq(foul.points, 4, '罚 4 分');
  });

  test('贴非目标球且推动该球 → 推杆犯规，罚分按涉及球最高分', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'pink', x: -100 - D, z: 0, onTable: true },   // 贴着的非目标球
      { id: 'red-0', x: 400, z: 0, onTable: true },
    ];
    const f = newFrame();
    const r = applyShotResult(f, shotOf({ first: 'pink' }), layout);
    const foul = foulOf(r.events);
    ok(foul, '推动相贴的非目标球应犯规');
    ok(foul.reason.includes('贴球'), '原因应说明贴球');
    eq(foul.points, 6, '涉及粉球 6 分 → 罚 6（≥4 且按最高分）');
    eq(r.frame.players[1].score, 6, '对手得 6 分');
    eq(r.frame.turn, 1, '换手');

    // 清彩阶段贴蓝球（非目标），推动它 → 罚 5；目标黄 2、涉及蓝 5 → 5
    const c = clearing('yellow');
    const layout2: BallPosition[] = [
      { id: 'cue', x: 0, z: 0, onTable: true },
      { id: 'blue', x: D, z: 0, onTable: true },
      { id: 'yellow', x: 600, z: 0, onTable: true },
    ];
    const r2 = applyShotResult(c, shotOf({ first: 'blue' }), layout2);
    eq(foulOf(r2.events)?.points, 5, '清彩贴蓝球推动 → 罚 5');
  });
});

/* ════════════════ 3. 推杆 / 连击 ════════════════ */

describe('T7 · 推杆 / 连击（物理层 hint + 裁判层消费）', () => {
  test('ShotResult.foulHints 含 doubleHit / pushStroke → 犯规、按涉及球罚分、换手', () => {
    for (const hint of ['doubleHit', 'pushStroke'] as FoulHint[]) {
      const r = applyShotResult(newFrame(), shotOf({ first: 'red-0', potted: ['red-0'], foulHints: [hint] }));
      const foul = foulOf(r.events);
      ok(foul, `${hint} 应判犯规`);
      eq(foul.points, 4, `${hint} 在红球阶段至少罚 4 分`);
      eq(r.frame.players[0].score, 0, `${hint} 那一杆不得分`);
      eq(r.frame.players[1].score, 4, `${hint} 对手得 4 分`);
      eq(r.frame.turn, 1, `${hint} 换手`);
      eq(r.frame.redsLeft, 14, '犯规那杆打进的球照样离台（红球计数减）');
    }
    // 清彩阶段：目标黄球 2 分、先碰黑球 7 分并连击 → 罚分取最高 7
    const c = clearing('yellow');
    const r = applyShotResult(c, shotOf({ first: 'black', foulHints: ['doubleHit'] }));
    eq(foulOf(r.events)?.points, 7, '清彩连击且涉及黑球 → 罚 7');
    ok((foulOf(r.events)?.reason || '').includes('连击'), '原因写明连击');
    // 只给 events 里的 kind、不给 foulHints 也能识别
    const viaEvent = applyShotResult(newFrame(), shotOf({
      first: 'red-0', events: [{ kind: 'pushStroke', t: 0.01, speed: 100 }],
    }));
    ok(foulOf(viaEvent.events), 'events 里的 pushStroke 事件也应被裁判消费');
  });

  test('没有推杆/连击字段、或旧 ShotResult 缺字段 → 不犯规（向后兼容）', () => {
    const plain = shotOf({ first: 'red-0', potted: ['red-0'] });
    ok(!('foulHints' in plain), '构造的旧对象没有 foulHints 字段');
    const r = applyShotResult(newFrame(), plain);
    ok(!foulOf(r.events), '旧 ShotResult 不应被误判推杆/连击');
    eq(r.frame.players[0].score, 1, '正常得分');
    eq(r.frame.turn, 0, '继续');

    const emptyHints = shotOf({ first: 'red-0', potted: ['red-0'], foulHints: [] });
    ok(!foulOf(applyShotResult(newFrame(), emptyHints).events), '空 foulHints 不犯规');
    const unknownHint = shotOf({ first: 'red-0', foulHints: ['somethingElse' as unknown as FoulHint] });
    ok(!foulOf(applyShotResult(newFrame(), unknownHint).events), '未知 hint 被忽略');
  });

  test('物理层：近距大力高杆首碰 → 产出 doubleHit 提示；正常距离大力不产出', () => {
    const near: BallLayout[] = [
      { id: 'cue', kind: 'cue', value: 0, x: 0, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: T.ballDiameter + 20, z: 0 },   // 行程 20mm ≈ 0.38 球径
    ];
    const hit = simulateShot(near, { yaw: 0, power: 0.9, elevation: 0, spin: { x: 0, y: 0.8 } });
    eq(hit.firstContact, 'red-0', '前提：母球首碰红球');
    ok((hit.foulHints || []).includes('doubleHit'), `近距大力高杆应产出 doubleHit，实际 ${JSON.stringify(hit.foulHints)}`);
    ok(hit.events.some(e => e.kind === 'doubleHit'), 'events 里也应有 doubleHit 事件');
    // 裁判消费：犯规
    const r = applyShotResult(newFrame(), hit);
    ok(foulOf(r.events), '裁判应判犯规');
    eq(r.frame.turn, 1, '换手');

    // 同力度高杆但距离很远（500mm）→ 不触发
    const far: BallLayout[] = [
      { id: 'cue', kind: 'cue', value: 0, x: 0, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: 500, z: 0 },
    ];
    const noHit = simulateShot(far, { yaw: 0, power: 0.9, elevation: 0, spin: { x: 0, y: 0.8 } });
    ok(!(noHit.foulHints || []).includes('doubleHit'), '远距不应触发 doubleHit');
    ok(!foulOf(applyShotResult(newFrame(), noHit).events), '远距正常击球不犯规');
  });

  test('物理层：近距满力大抬杆首碰 → 产出 pushStroke 提示；普通抬杆不产出', () => {
    const near: BallLayout[] = [
      { id: 'cue', kind: 'cue', value: 0, x: 0, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: T.ballDiameter + 15, z: 0 },
    ];
    const push = simulateShot(near, { yaw: 0, power: 0.95, elevation: 45, spin: { x: 0, y: 0 } });
    ok((push.foulHints || []).includes('pushStroke'), `近距满力大抬杆应产出 pushStroke，实际 ${JSON.stringify(push.foulHints)}`);
    ok(push.events.some(e => e.kind === 'pushStroke'), 'events 里也应有 pushStroke 事件');
    ok(foulOf(applyShotResult(newFrame(), push).events), '裁判应判犯规');

    const gentle: Shot = { yaw: 0, power: 0.95, elevation: 10, spin: { x: 0, y: 0 } };
    const noPush = simulateShot(near, gentle);
    ok(!(noPush.foulHints || []).includes('pushStroke'), '普通抬杆不应触发 pushStroke');

    // 既有物理数值与轨迹不受检测影响：同输入两次结果一致，且不改变 potted/firstContact
    const a = simulateShot(near, { yaw: 0, power: 0.5 });
    const b = simulateShot(near, { yaw: 0, power: 0.5 });
    eq(a.firstContact, b.firstContact, '确定性：首次接触一致');
    eq(JSON.stringify(a.finalPositions), JSON.stringify(b.finalPositions), '确定性：终态一致');
    ok(!(a.foulHints || []).length, '中等力度普通杆不触发提示');
  });
});

/* ════════════════ 4. 清彩阶段完整规则 ════════════════ */

describe('T7 · 清彩阶段完整规则', () => {
  test('打进黄后继续打绿，不换手（续击）；黄球离台不再摆回', () => {
    const f = clearing('yellow');
    const r1 = applyShotResult(f, shotOf({ first: 'yellow', potted: ['yellow'] }));
    eq(r1.frame.turn, 0, '打进黄球不换手');
    eq(r1.frame.ballOn, 'green', '下一颗打绿球');
    eq(r1.frame.players[0].score, 2, '得 2 分');
    ok(!r1.frame.pendingRespot.includes('yellow'), '合法打进的黄球不再摆回');
    eq(r1.frame.coloursOn.includes('yellow'), false, '黄球从清彩序列移除');

    const r2 = applyShotResult(r1.frame, shotOf({ first: 'green', potted: ['green'] }));
    eq(r2.frame.turn, 0, '再打进绿球仍不换手');
    eq(r2.frame.ballOn, 'brown', '下一颗打棕球');
    eq(r2.frame.players[0].score, 5, '2 + 3 = 5');
    eq(r2.frame.players[0].break, 5, '单杆累计 5');
    ok(!r2.frame.pendingRespot.includes('green'), '绿球不再摆回');
  });

  test('清彩中打进非目标的绿球 → 犯规，绿球摆回，目标黄不变，罚分按最高分', () => {
    const f = clearing('yellow');
    // 先碰黄（合法）但把绿球打进 → 犯规，涉及绿球 3 分 → 罚 4（下限）
    const r = applyShotResult(f, shotOf({ first: 'yellow', potted: ['green'] }));
    const foul = foulOf(r.events);
    ok(foul, '清彩打进非目标球应犯规');
    ok(foul.reason.includes('绿球'), '原因指向绿球');
    eq(foul.points, 4, '绿球 3 分但下限 4');
    ok(r.frame.pendingRespot.includes('green'), '犯规打进的绿球必须摆回');
    eq(r.frame.coloursOn.includes('green'), true, '绿球仍在清彩序列');
    eq(r.frame.ballOn, 'yellow', '目标仍是黄球');
    eq(r.frame.turn, 1, '换手');
    eq(r.frame.players[1].score, 4, '对手得 4 分');
    eq(r.frame.players[0].score, 0, '犯规不得分');

    // 直接先碰绿球（非目标）→ 犯规；目标黄 2、涉及绿 3 → 4
    const r2 = applyShotResult(f, shotOf({ first: 'green' }));
    eq(foulOf(r2.events)?.points, 4, '先碰绿球 → 罚 4');
    // 目标粉（6）时先碰黑（7）并打进 → 罚 7，黑球摆回
    const p = clearing('pink', ['pink', 'black']);
    const r3 = applyShotResult(p, shotOf({ first: 'black', potted: ['black'] }));
    eq(foulOf(r3.events)?.points, 7, '目标粉 6、涉及黑 7 → 罚 7');
    ok(r3.frame.pendingRespot.includes('black'), '黑球摆回');
    eq(r3.frame.ballOn, 'pink', '目标仍是粉球');
  });

  test('清彩中犯规罚分 = max(4, 目标球分值, 涉及球分值)；母球落袋给手中球且目标不变', () => {
    // 目标蓝（5），空杆 → 罚 5
    eq(applyShotResult(clearing('blue'), shotOf({ first: null })).frame.players[1].score, 5, '目标蓝空杆 → 5');
    // 目标棕（4），母球落袋 → 罚 4，且手中球
    const r = applyShotResult(clearing('brown', ['brown', 'blue', 'pink', 'black']),
      shotOf({ first: 'brown', potted: ['brown', 'cue'] }));
    eq(r.frame.players[1].score, 4, '目标棕母球落袋 → 4');
    eq(r.frame.handInHand, true, '母球落袋 → 下一杆手中球');
    eq(r.frame.ballOn, 'brown', '目标仍是棕球');
    ok(r.frame.pendingRespot.includes('brown'), '犯规打进的棕球摆回');
    ok(r.events.some(e => e.type === 'handInHand'), '应有手中球事件');
    // 目标黄（2），母球落袋 + 先碰黑（7）→ 罚 7
    const r2 = applyShotResult(clearing('yellow'), shotOf({ first: 'black', potted: ['cue'] }));
    eq(r2.frame.players[1].score, 7, '目标黄但涉及黑 7 且母球落袋 → 7');
    eq(r2.frame.handInHand, true, '手中球');
  });

  test('清彩黑球落袋结束本局（已有行为保留）；平分时重摆黑球决胜', () => {
    // ① 分差不为零：黑球落袋 → 出杆方胜，局终
    const f = clearing('black', ['black']);
    f.players[0].score = 40;
    f.players[1].score = 20;
    const end = applyShotResult(f, shotOf({ first: 'black', potted: ['black'] }));
    eq(end.frame.over, true, '黑球落袋本局结束');
    eq(end.frame.phase, 'over', '阶段 over');
    eq(end.frame.winner, 0, '出杆方胜');
    eq(end.frame.players[0].score, 47, '加 7 分');
    eq(end.frame.respottedBlack, false, '分差不为零不重摆');

    // ② 平分：黑球落袋 → 重摆黑球，对手手中球，未结束
    const tie = clearing('black', ['black']);
    tie.players[0].score = 30;
    tie.players[1].score = 37;          // 甲打进黑球后 37 : 37 平分
    const respot = applyShotResult(tie, shotOf({ first: 'black', potted: ['black'] }));
    eq(respot.frame.players[0].score, 37, '甲 +7 → 37');
    eq(respot.frame.players[1].score, 37, '平分 37:37');
    eq(respot.frame.over, false, '平分不结束');
    eq(respot.frame.respottedBlack, true, '进入黑球决胜');
    eq(respot.frame.ballOn, 'black', '目标仍是黑球');
    eq(respot.frame.coloursOn.join(','), 'black', '黑球留在序列里');
    eq(respot.frame.turn, 1, '轮到对手（乙）');
    eq(respot.frame.handInHand, true, '对手手中球');
    ok(respot.frame.pendingRespot.includes('black'), '黑球重摆');
    ok(respot.events.some(e => e.type === 'respottedBlack' && e.player === 1), '应有黑球决胜事件');

    // ③ 黑球决胜：乙手中球打进黑球 → 乙胜，局终
    const win = applyShotResult(respot.frame, shotOf({ first: 'black', potted: ['black'] }));
    eq(win.frame.over, true, '决胜黑球落袋结束');
    eq(win.frame.winner, 1, '乙胜');
    eq(win.frame.players[1].score, 44, '乙 37 + 7');
  });

  test('黑球决胜中犯规 → 对手得分并直接赢下本局', () => {
    const tie = clearing('black', ['black']);
    tie.players[0].score = 37;
    tie.players[1].score = 37;
    tie.respottedBlack = true;
    tie.turn = 1;
    tie.handInHand = true;
    const foul = applyShotResult(tie, shotOf({ first: null }));
    const f = foulOf(foul.events);
    ok(f, '黑球决胜空杆应判犯规');
    eq(f.points, 7, '目标黑球 → 罚 7');
    eq(foul.frame.players[0].score, 44, '甲 37 + 7');
    eq(foul.frame.over, true, '黑球决胜犯规即结束');
    eq(foul.frame.winner, 0, '甲胜');
    eq(foul.frame.phase, 'over', '阶段 over');
  });
});

/* ════════════════ 5. 手动判 Miss ════════════════ */

describe('T7 · 手动判 Miss（WPBSA Section 3 Rule 14）', () => {
  test('被完全遮挡（无直线通路）时空杆：机械 Miss 为 false，但可手动判 Miss', () => {
    const blocked: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'pink', x: -400, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    const f = newFrame();
    const noContact = shotOf({ first: null });
    eq(isMissShot(f, noContact, blocked), false, '被遮挡时机械 Miss 不判');
    eq(isManualMissEligible(f, noContact, blocked), true, '但符合手动判 Miss 的条件');

    const out = applyManualMiss(f, noContact, blocked);
    eq(out.eligible, true, 'eligible');
    eq(out.miss, true, '手动判 Miss');
    ok(out.events.some(e => e.type === 'miss' && e.manual === true && e.by === 0), '应有手动 miss 事件');
    ok(foulOf(out.events), 'Miss 同时是犯规（罚分给对手）');
    eq(out.frame.players[1].score, 4, '对手得 4 分');
    eq(out.frame.turn, 1, '「自己打」：轮到对手');
    ok(out.choice, '应给出选择数据');
    eq(out.choice!.playOn.turn, 1, 'playOn 由对手接手');
    eq(out.choice!.replay.turn, 0, 'replay 由出杆方从原位重打');
    eq(out.choice!.replay.players[1].score, 4, 'replay 保留罚分');
    eq(out.frame.players[0].score, 0, '出杆方不得分');
  });

  test('手动 Miss 与机械 Miss 并存：有直线通路时两种都判 Miss；碰到目标球则不可判', () => {
    const open: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    const f = newFrame();
    const noContact = shotOf({ first: null });
    eq(isMissShot(f, noContact, open), true, '机械 Miss 仍判');
    eq(isManualMissEligible(f, noContact, open), true, '手动也可判');
    const out = applyManualMiss(f, noContact, open);
    eq(out.miss, true, '手动判 Miss');
    eq(out.frame.players[1].score, 4, '罚 4 分');

    // 碰到目标球 → 不可手动判 Miss，按正常击球返回
    const hit = shotOf({ first: 'red-0', potted: ['red-0'] });
    eq(isManualMissEligible(f, hit, open), false, '先碰到 ball on 不能判 Miss');
    const normal = applyManualMiss(f, hit, open);
    eq(normal.eligible, false, '不适用');
    eq(normal.miss, false, '不判 Miss');
    eq(normal.choice, null, '没有重打选择');
    eq(normal.frame.players[0].score, 1, '按正常进球结算');
    ok(!normal.events.some(e => e.type === 'miss'), '没有 miss 事件');

    // 先碰到非目标球（未碰 ball on）→ 可手动判 Miss（罚分按涉及球）
    const wrong = shotOf({ first: 'black' });
    eq(isManualMissEligible(f, wrong, open), true, '先碰错球也可手动判 Miss');
    const wrongOut = applyManualMiss(f, wrong, open);
    eq(wrongOut.miss, true, '判 Miss');
    eq(wrongOut.frame.players[1].score, 7, '罚分按涉及球黑球 7');
    eq(wrongOut.choice!.replay.turn, 0, 'replay 由出杆方重打');
  });

  test('手动 Miss 计数 +1，重打恢复：沿用 updateMissCounts / replayFrameAfterMiss，三连 Miss 判负', () => {
    const blocked: BallPosition[] = [
      { id: 'cue', x: -800, z: 0, onTable: true },
      { id: 'pink', x: -400, z: 0, onTable: true },
      { id: 'red-0', x: 0, z: 0, onTable: true },
    ];
    const noContact = shotOf({ first: null });
    let frame = newFrame();
    let counts: [number, number] = [0, 0];

    for (let i = 0; i < 2; i++) {
      const before = cloneFrame(frame);
      const out = applyManualMiss(before, noContact, blocked, { missCounts: counts });
      ok(out.miss, `第 ${i + 1} 次手动 Miss`);
      eq(out.missCounts![0], i + 1, `计数应为 ${i + 1}`);
      eq(out.frameOver, false, `第 ${i + 1} 次不判负`);
      counts = out.missCounts!;
      // 对手选择「让他从原位重打」：复用 replayFrameAfterMiss
      frame = replayFrameAfterMiss(before, out.frame, 0);
      eq(frame.turn, 0, '重打仍是出杆方');
      eq(frame.players[1].score, (i + 1) * 4, '罚分保留');
      eq(frame.over, false, '未判负');
    }

    // 第三次手动 Miss → 三连 Miss 判负
    const before = cloneFrame(frame);
    const third = applyManualMiss(before, noContact, blocked, { missCounts: counts });
    eq(third.miss, true, '第三次仍是 Miss');
    eq(third.missCounts![0], 3, '计数到 3');
    eq(third.frameOver, true, '三连 Miss 判负');
    eq(third.frame.over, true, '本局结束');
    eq(third.frame.winner, 1, '对手（乙）胜');
    eq(third.frame.phase, 'over', '阶段 over');
    eq(third.choice, null, '已判负无重打选择');
    const missEv = third.events.find(e => e.type === 'miss');
    ok(missEv && missEv.type === 'miss' && missEv.count === 3, 'miss 事件记录第 3 次');
    ok(third.events.some(e => e.type === 'frameOver' && e.winner === 1), '有局终事件');

    // updateMissCounts 的 manual 参数等价于手动计数
    const viaUpdate = updateMissCounts(newFrame(), applyShotResult(newFrame(), noContact, blocked).frame,
      noContact, blocked, [0, 0], true);
    eq(viaUpdate.miss, true, 'updateMissCounts(manual=true) 也计 Miss');
    eq(viaUpdate.missCounts[0], 1, '计数 +1');
  });

  test('贴目标球打走、本局已结束、空结果 → 不可手动判 Miss', () => {
    const layout: BallPosition[] = [
      { id: 'cue', x: -100, z: 0, onTable: true },
      { id: 'red-0', x: -100 + T.ballDiameter, z: 0, onTable: true },
    ];
    const f = newFrame();
    eq(isManualMissEligible(f, shotOf({ first: null }), layout), false, '贴目标球打走视为已碰到目标球');
    eq(isManualMissEligible(f, null, layout), false, '空结果不可判');
    const over = { ...newFrame(), over: true, phase: 'over' as const };
    eq(isManualMissEligible(over, shotOf({ first: null }), layout), false, '本局已结束不可判');
    const noRes = applyManualMiss(f, null, layout);
    eq(noRes.miss, false, '空结果返回 miss=false');
    eq(noRes.choice, null, '无选择数据');
  });
});
