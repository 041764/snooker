import { describe, test } from 'vitest';
import {
  BALL_R,
  BAULK_X,
  HALF_L,
  HALF_W,
  JAW_CORNER,
  JAW_MIDDLE,
  POCKETS,
  SPOTS,
  T,
  inD,
  initialLayout,
  redRack,
} from '../src/core/table';

/** legacy/snooker.html ?test 的断言小工具，保持中文原样消息 */
function ok(cond: boolean, msg?: string): void {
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

const LAYOUT = initialLayout();
const POCKET_KEYS = new Set(POCKETS.map(p => p.id));

describe('台面常量（迁移自 legacy/snooker.html 01 段 / ?test）', () => {
  test('球桌是官方 12ft 台：击球区 3569 × 1778', () => {
    eq(T.playLength, 3569, '台长');
    eq(T.playWidth, 1778, '台宽');
  });

  test('球径 52.5，角袋口 86，中袋口 104，袋口都大于球径', () => {
    eq(T.ballDiameter, 52.5, '球径');
    eq(T.cornerMouth, 86, '角袋口');
    eq(T.middleMouth, 104, '中袋口');
    ok(T.cornerMouth > T.ballDiameter, '角袋口必须宽于球');
    ok(T.middleMouth > T.ballDiameter, '中袋口必须宽于球');
  });

  test('六个点位都落在台面内', () => {
    for (const [name, s] of Object.entries(SPOTS)) {
      ok(Math.abs(s.x) < HALF_L && Math.abs(s.z) < HALF_W, `${name} 点位越界`);
    }
  });

  test('黄绿棕同在 baulk 线上，且黄绿到棕的距离等于 D 区半径', () => {
    for (const n of ['yellow', 'green', 'brown'] as const) near(SPOTS[n].x, BAULK_X, 1e-9, n + ' 的 x');
    const dYellow = Math.hypot(SPOTS.yellow.x - SPOTS.brown.x, SPOTS.yellow.z - SPOTS.brown.z);
    const dGreen = Math.hypot(SPOTS.green.x - SPOTS.brown.x, SPOTS.green.z - SPOTS.brown.z);
    near(dYellow, T.dRadius, 1e-9, '黄球到棕球');
    near(dGreen, T.dRadius, 1e-9, '绿球到棕球');
  });

  test('粉点在蓝点与顶库中点，黑点距顶库 324', () => {
    near(SPOTS.pink.x, HALF_L / 2, 1e-9, '粉点');
    near(SPOTS.black.x, HALF_L - T.blackFromTop, 1e-9, '黑点');
    eq(SPOTS.blue.x, 0, '蓝点应在台面中心');
  });

  test('开球摆位是 15 红 + 6 彩 + 1 白', () => {
    const count = (k: string) => LAYOUT.filter(b => b.kind === k).length;
    eq(count('red'), 15, '红球数');
    eq(count('colour'), 6, '彩球数');
    eq(count('cue'), 1, '母球数');
    eq(LAYOUT.length, 22, '球总数');
  });

  test('每颗球都完整落在台面内', () => {
    for (const b of LAYOUT) {
      ok(Math.abs(b.x) + BALL_R <= HALF_L + 1e-9, `${b.id} 越过顶/底库`);
      ok(Math.abs(b.z) + BALL_R <= HALF_W + 1e-9, `${b.id} 越过侧库`);
    }
  });

  test('摆位中任意两颗球都不重叠', () => {
    for (let i = 0; i < LAYOUT.length; i++) {
      for (let j = i + 1; j < LAYOUT.length; j++) {
        const a = LAYOUT[i], b = LAYOUT[j];
        const d = Math.hypot(a.x - b.x, a.z - b.z);
        ok(d >= T.ballDiameter - 1e-9, `${a.id} 与 ${b.id} 重叠（球心距 ${d.toFixed(2)}）`);
      }
    }
  });

  test('母球在 D 区内', () => {
    const cue = LAYOUT.find(b => b.id === 'cue');
    if (!cue) throw new Error('摆位里应有母球');
    const d = Math.hypot(cue.x - SPOTS.brown.x, cue.z - SPOTS.brown.z);
    ok(d <= T.dRadius, `母球到棕球 ${d.toFixed(2)}，超出 D 区半径 ${T.dRadius}`);
    ok(cue.x <= BAULK_X, '母球应在 baulk 线后侧');
  });

  test('红球堆在粉球与黑球之间（WPBSA 规则 2(a)(i)）', () => {
    const reds = LAYOUT.filter(b => b.kind === 'red');
    const apex = reds.reduce((a, b) => (b.x < a.x ? b : a));
    const base = reds.reduce((a, b) => (b.x > a.x ? b : a));

    // 顶点紧贴粉球、且在其顶库一侧，不压粉球点
    ok(apex.x > SPOTS.pink.x, `顶点应在粉球点的顶库一侧（粉 ${SPOTS.pink.x}，顶点 ${apex.x.toFixed(1)}）`);
    ok(Math.hypot(apex.x - SPOTS.pink.x, apex.z - SPOTS.pink.z) >= T.ballDiameter - 1e-9, '顶点压到粉球点了');
    // 整堆都在粉球与黑球之间
    ok(base.x < SPOTS.black.x, `底边应在黑球点之前（底 ${base.x.toFixed(1)}，黑 ${SPOTS.black.x}）`);
    for (const r of reds) {
      ok(r.x > SPOTS.pink.x, `${r.id} 落在了粉球的 baulk 侧`);
      ok(Math.hypot(r.x - SPOTS.black.x, r.z - SPOTS.black.z) >= T.ballDiameter - 1e-9, `${r.id} 压到黑球点`);
    }
  });

  test('六个袋口位置正确且不与红球堆重叠', () => {
    eq(POCKETS.length, 6, '袋口数');
    eq(POCKET_KEYS.size, 6, '袋口 id 应互不相同');
    eq(POCKETS.filter(p => p.corner).length, 4, '角袋数');
    eq(POCKETS.filter(p => !p.corner).length, 2, '中袋数');
    for (const p of POCKETS) {
      ok(Math.abs(p.x) === HALF_L || p.x === 0, `袋口 ${p.id} 的 x 位置不对`);
      eq(Math.abs(p.z), HALF_W, `袋口 ${p.id} 应贴库`);
      eq(p.corner, Math.abs(p.x) === HALF_L, `袋口 ${p.id} 的角/中类型不符`);
      for (const b of LAYOUT) {
        ok(Math.hypot(b.x - p.x, b.z - p.z) > p.r, `${b.id} 压在袋口 ${p.id} 上`);
      }
    }
  });

  test('袋口圆完整落在台呢范围内（否则袋口内缘会留一圈台阶）', () => {
    for (const p of POCKETS) {
      ok(Math.abs(p.x) + p.r <= HALF_L + T.clothPad, `${p.id} 的袋口超出台呢`);
      ok(Math.abs(p.z) + p.r <= HALF_W + T.clothPad, `${p.id} 的袋口超出台呢`);
      ok(p.r > (p.corner ? JAW_CORNER : JAW_MIDDLE), `${p.id} 的袋口圆小于库皮退让量`);
    }
  });

  test('redRack 恰好 15 颗且 initialLayout 的红球与之一一对应', () => {
    const rack = redRack();
    eq(rack.length, 15, '红球堆数');
    const reds = LAYOUT.filter(b => b.kind === 'red');
    eq(reds.length, rack.length, '红球数');
    rack.forEach((p, i) => {
      near(reds[i].x, p.x, 1e-12, `第 ${i} 颗红球 x`);
      near(reds[i].z, p.z, 1e-12, `第 ${i} 颗红球 z`);
    });
  });

  test('inD 只接受 baulk 线后侧、距棕球点不超过 D 区半径的球心', () => {
    ok(inD(BAULK_X, 0), 'baulk 线上的棕球点应在 D 区内');
    ok(inD(BAULK_X - T.dRadius, 0), 'D 区最左端应在 D 区内');
    ok(!inD(BAULK_X + 1, 0), 'baulk 线前侧不应在 D 区内');
    ok(!inD(BAULK_X - T.dRadius - 1, 0), '超出 D 区半径不应在 D 区内');
  });
});
