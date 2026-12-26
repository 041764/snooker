import { describe, test } from 'vitest';
import {
  AIM_FULL_DEG,
  AIM_ZERO_DEG,
  LANDING_ZERO_MM,
  findMinPotPower,
  gradeOf,
  scoreShot,
  summarizeScores,
} from '../src/core/score';
import { simulateShot } from '../src/core/physics';
import { initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';
import { newFrame } from '../src/core/rules';

function ok(cond: unknown, msg?: string): void {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

const DEG = Math.PI / 180;

/** 只留给定几颗球在台的摆位；其余全部移出台面 */
function onlyBalls(list: Array<[string, number, number]>): BallLayout[] {
  const balls = initialLayout() as BallLayout[];
  for (const b of balls) b.onTable = false;
  for (const [id, x, z] of list) {
    const b = balls.find(t => t.id === id)!;
    b.x = x; b.z = z; b.onTable = true;
  }
  return balls;
}

/** 直球局面：母球 (0, -200)，红球 (0, 400) 正对中袋 middle-p。yaw = π/2 即满球直击。 */
const STRAIGHT = (): BallLayout[] => onlyBalls([['cue', 0, -200], ['red-0', 0, 400]]);
const STRAIGHT_YAW = Math.PI / 2;

/** 斜切局面：母球 (−300, 200)、红球 (0, 500)，理想线路打 middle-p，理想切角 ≈ 50.5° */
const ANGLED = (): BallLayout[] => onlyBalls([['cue', -300, 200], ['red-0', 0, 500]]);
const ANGLED_YAW = Math.atan2(447.5 - 200, 0 - (-300));

describe('出杆评分：完美直球得高分', () => {
  test('直球进中袋：S 级、角度误差 ≈ 0、切角误差 ≈ 0、落点偏差 0、无犯规', () => {
    const s = scoreShot({ layout: STRAIGHT(), shot: { yaw: STRAIGHT_YAW, power: 0.25 } });
    ok(s.score >= 95, `完美直球应 ≥ 95 分，实际 ${s.score}`);
    eq(s.grade, 'S');
    eq(s.targetId, 'red-0');
    ok(s.ideal, '应有理想线路');
    eq(s.ideal!.pocketId, 'middle-p', '理想袋口应是对准的中袋');
    ok(Math.abs(s.aimErrorDeg!) < 1e-6, `瞄准误差应 ≈ 0，实际 ${s.aimErrorDeg}`);
    ok(Math.abs(s.cutErrorDeg!) < 1e-6, `切角误差应 ≈ 0，实际 ${s.cutErrorDeg}`);
    eq(s.thickness, 'on', '满球直击应判为厚薄正好');
    eq(s.landingDeviationMm, 0, '进袋目标球落点偏差为 0');
    eq(s.targetPotted, true);
    eq(s.foul, false);
    ok(s.minPotPower! > 0 && s.minPotPower! <= 0.25, `最小力度应 ≤ 实际力度，实际 ${s.minPotPower}`);
    ok(s.powerErrorPct! >= 0 && s.powerErrorPct! < 100, `0.25 应落在 1–2 倍最小力度内，实际 ${s.powerErrorPct}%`);
    eq(s.parts.outcome, 50, '进袋结果分满分 50');
    eq(s.parts.aim, 25, '瞄准分满分 25');
    eq(s.parts.power, 15, '力度分满分 15');
    eq(s.parts.landing, 10, '落点分满分 10');
  });

  test('同一杆给不给 result 分数一致（评分与真实出杆用同一个 simulateShot）', () => {
    const layout = STRAIGHT();
    const shot = { yaw: STRAIGHT_YAW, power: 0.3 };
    const a = scoreShot({ layout, shot });
    const b = scoreShot({ layout, shot, result: simulateShot(layout, shot) });
    eq(a.score, b.score, '分数应一致');
    eq(a.grade, b.grade);
    eq(a.aimErrorDeg, b.aimErrorDeg);
    eq(a.minPotPower, b.minPotPower);
  });
});

describe('出杆评分：打厚 / 打薄的角度误差', () => {
  test('斜切球：同一理想线路上，瞄偏一侧切角变大（判薄）、另一侧切角变小（判厚）', () => {
    // 母球 (−300, 200)、目标球 (0, 500)、理想袋口 middle-p：理想切角 ≈ 50.5°，是真正的斜切球
    const layout = ANGLED();
    const thinSide = scoreShot({ layout, shot: { yaw: ANGLED_YAW - 0.25 * DEG, power: 0.5 }, findMinPower: false });
    const thickSide = scoreShot({ layout, shot: { yaw: ANGLED_YAW + 0.25 * DEG, power: 0.5 }, findMinPower: false });

    ok(Math.abs(thinSide.aimErrorDeg! + 0.25) < 1e-6, `薄侧瞄准误差应为 −0.25°，实际 ${thinSide.aimErrorDeg}`);
    ok(Math.abs(thickSide.aimErrorDeg! - 0.25) < 1e-6, `厚侧瞄准误差应为 +0.25°，实际 ${thickSide.aimErrorDeg}`);
    ok(thinSide.ideal && thickSide.ideal, '两侧都应有理想线路');
    eq(thinSide.ideal!.pocketId, 'middle-p');
    eq(thickSide.ideal!.pocketId, 'middle-p');
    ok(thinSide.ideal!.cutDeg > 30 && thinSide.ideal!.cutDeg < 70, `理想切角应在斜切区间，实际 ${thinSide.ideal!.cutDeg}`);

    ok(thinSide.cutErrorDeg! > 0, `切角变大的一侧 cutError 应为正（薄），实际 ${thinSide.cutErrorDeg}`);
    ok(thickSide.cutErrorDeg! < 0, `切角变小的一侧 cutError 应为负（厚），实际 ${thickSide.cutErrorDeg}`);
    eq(thinSide.thickness, 'thin');
    eq(thickSide.thickness, 'thick');
    // 两侧切角变化量几乎对称（物理里的切向摩擦 throw 让两侧略有差别）
    ok(Math.abs(Math.abs(thinSide.cutErrorDeg!) - Math.abs(thickSide.cutErrorDeg!)) < 0.5, '两侧切角误差应大致对称');
    ok(thickSide.parts.aim < 25 && thickSide.parts.aim > 20, `0.25° 的瞄准分应在 (20,25)，实际 ${thickSide.parts.aim}`);
    // 偏 0.25° 的薄侧已经打不进，厚侧还能进 —— 所以分数严格更低
    eq(thinSide.targetPotted, false, '偏薄 0.25° 应打不进');
    eq(thickSide.targetPotted, true, '偏厚 0.25° 仍在袋口容差内');
    ok(thickSide.score > thinSide.score, '打不进的一侧应低分');

    const exact = scoreShot({ layout, shot: { yaw: ANGLED_YAW, power: 0.5 }, findMinPower: false });
    eq(exact.thickness, 'on', '沿理想线路应是厚薄正好');
    ok(exact.score > thickSide.score, '不偏比偏了分高');
  });

  test('直球往两侧偏：切角都只能变大（满球已是最大厚度），等同判薄，分数对称下降', () => {
    const layout = STRAIGHT();
    const a = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW + 0.25 * DEG, power: 0.3 }, findMinPower: false });
    const b = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW - 0.25 * DEG, power: 0.3 }, findMinPower: false });
    ok(a.cutErrorDeg! > 0 && b.cutErrorDeg! > 0, '直球偏两侧切角都变大');
    ok(Math.abs(a.cutErrorDeg! - b.cutErrorDeg!) < 1e-6, '两侧切角误差对称');
    eq(a.thickness, 'thin');
    eq(b.thickness, 'thin');
    eq(a.score, b.score, '分数对称');
    eq(a.parts.aim, b.parts.aim);
    ok(a.parts.aim < 25 && a.parts.aim > 20, `0.25° 的瞄准分应在 (20,25)，实际 ${a.parts.aim}`);
    ok(a.parts.aim < 25, '偏了就不该拿满瞄准分');
  });

  test('偏离越大分数越低：0 → 0.25° → 1° → 3°，瞄准分单调不增；偏 1° 打不进、落点偏差大于阈值', () => {
    const layout = STRAIGHT();
    const scores = [0, 0.25, 1, 3].map(d => scoreShot({
      layout, shot: { yaw: STRAIGHT_YAW + d * DEG, power: 0.3 }, findMinPower: false,
    }));
    for (let i = 1; i < scores.length; i++) {
      ok(scores[i].parts.aim <= scores[i - 1].parts.aim, `偏 ${[0, 0.25, 1, 3][i]}° 的瞄准分不该高于前一个`);
      ok(scores[i].score <= scores[i - 1].score, `偏 ${[0, 0.25, 1, 3][i]}° 的总分不该高于前一个`);
    }
    eq(scores[3].parts.aim, 0, '偏 3° 瞄准分归零');

    const missing = scores[2];                         // 偏 1°
    eq(missing.targetPotted, false, '偏 1° 应该打不进');
    eq(missing.foul, false, '碰到目标球且没进不犯规');
    ok(missing.landingDeviationMm! > LANDING_ZERO_MM, `未进时落点偏差应 > ${LANDING_ZERO_MM}mm，实际 ${missing.landingDeviationMm}`);
    eq(missing.parts.landing, 0, '落点偏差超出阈值掉到 0 分');
    ok(missing.score < 60, `偏 1° 打不进应低分，实际 ${missing.score}`);
    ok(missing.score < scores[1].score, '打不进应比打进的低');
  });

  test('阈值常量：满分区 ≤ 0.15°，到 3° 线性归零', () => {
    ok(AIM_FULL_DEG === 0.15);
    ok(AIM_ZERO_DEG === 3);
    const atZero = scoreShot({ layout: STRAIGHT(), shot: { yaw: STRAIGHT_YAW + 3 * DEG, power: 0.3 }, findMinPower: false });
    eq(atZero.parts.aim, 0, '偏 3° 瞄准分归零');
    const atFull = scoreShot({ layout: STRAIGHT(), shot: { yaw: STRAIGHT_YAW + 0.15 * DEG, power: 0.3 }, findMinPower: false });
    ok(Math.abs(atFull.parts.aim - 25) < 1e-6, `≤ 0.15° 瞄准分满分，实际 ${atFull.parts.aim}`);
  });
});

describe('出杆评分：力度过大 / 过小', () => {
  test('力度落在 [最小力度, 2×最小力度] 满分；过大按比例扣，直到归零', () => {
    const layout = STRAIGHT();
    const base = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power: 0.25 } });
    const minP = base.minPotPower!;
    ok(minP > 0.05 && minP < 0.3, `最小力度应在合理范围，实际 ${minP.toFixed(3)}`);

    const atMin = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power: minP }, findMinPower: false });
    const atDouble = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power: Math.min(1, minP * 2) }, findMinPower: false, result: undefined });
    // findMinPower:false 时力度项没有基准 → 中性 7.5；要测真实比例，带上基准比较
    const withBase = (power: number) => scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power } });
    const perfect = withBase(0.25);
    const tooHard = withBase(0.8);
    ok(perfect.parts.power > tooHard.parts.power, `过大力度应扣分：完美 ${perfect.parts.power} vs 过大 ${tooHard.parts.power}`);
    ok(tooHard.parts.power < 5, `0.8 相对最小力度 ${minP.toFixed(3)} 已过大，力度分应 < 5，实际 ${tooHard.parts.power}`);
    ok(perfect.score > tooHard.score, '力度合适应比力度过大的分数高');
    ok(tooHard.targetPotted, '力大但仍进袋（与角度无关）');
    eq(tooHard.parts.outcome, 50, '进袋结果分不因力度扣');
    eq(atMin.targetPotted, true, '按最小力度打也应进袋');
    eq(atDouble.targetPotted, true);
  });

  test('力度过小：够不到目标球 → 空杆犯规低分；碰到但滚不进 → 不进低分（比进袋低）', () => {
    const layout = STRAIGHT();
    const whiff = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power: 0.05 } });
    eq(whiff.firstContact, null, '0.05 力度够不到目标球');
    eq(whiff.foul, true, '空杆是犯规');
    eq(whiff.parts.outcome, 0);
    eq(whiff.targetPotted, false);
    ok(whiff.score <= 20, `空杆低分，实际 ${whiff.score}`);
    eq(whiff.grade, 'D');

    const soft = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power: 0.1 } });
    eq(soft.firstContact, 'red-0', '0.1 力度能碰到目标球');
    eq(soft.targetPotted, false, '但滚不进中袋');
    eq(soft.foul, false, '碰到了目标球不算犯规');
    eq(soft.parts.outcome, 20, '合法触球未进得 20');
    const good = scoreShot({ layout, shot: { yaw: STRAIGHT_YAW, power: 0.25 } });
    ok(soft.score < good.score, '力度过小不应比合适力度分高');
    ok(soft.score < 70, `力度过小（未进）应低分，实际 ${soft.score}`);
  });
});

describe('出杆评分：未进球与犯规低分', () => {
  test('空杆 / 母球落袋 / 先碰非目标球都是犯规，无结果分且技术分打折', () => {
    const frame = newFrame();                         // 红球阶段，目标 = 红球

    // ① 朝空处打：空杆
    const miss = scoreShot({
      layout: onlyBalls([['cue', 0, -200], ['red-0', 0, 400]]),
      shot: { yaw: 50 * DEG, power: 0.4 }, frame,
    });
    eq(miss.foul, true);
    ok(miss.foulReason && miss.foulReason.includes('空杆'), `应判空杆，实际 ${miss.foulReason}`);
    eq(miss.parts.outcome, 0);
    ok(miss.score <= 20, `空杆应低分，实际 ${miss.score}`);

    // ② 黄球挡在母球与红球之间：先碰非目标球（红球阶段目标是红）
    const wrong = scoreShot({
      layout: onlyBalls([['cue', 0, -200], ['red-0', 0, 400], ['yellow', 0, 100]]),
      shot: { yaw: STRAIGHT_YAW, power: 0.3 }, frame,
    });
    eq(wrong.firstContact, 'yellow', '先碰到黄球');
    eq(wrong.foul, true, '先碰非目标球要犯规');
    ok(wrong.foulReason && wrong.foulReason.includes('黄球'), `犯规原因应提到黄球，实际 ${wrong.foulReason}`);
    eq(wrong.parts.outcome, 0);
    ok(wrong.foulPoints >= 4, '罚分至少 4');
    ok(wrong.score < 30, `犯规应低分，实际 ${wrong.score}`);

    // ③ 母球自己落袋
    const inOff = scoreShot({
      layout: onlyBalls([['cue', 0, 400], ['red-0', 700, 700]]),
      shot: { yaw: Math.PI / 2, power: 0.4 }, frame,
    });
    eq(inOff.foul, true, '母球落袋犯规');
    eq(inOff.foulReason, '母球落袋');
    eq(inOff.parts.outcome, 0);
    ok(inOff.score <= 20, `母球落袋低分，实际 ${inOff.score}`);

    // ④ 不给 frame：保守近似也能识别先碰非目标球（显式指定目标红球）
    const approx = scoreShot({
      layout: onlyBalls([['cue', 0, -200], ['red-0', 0, 400], ['yellow', 0, 100]]),
      shot: { yaw: STRAIGHT_YAW, power: 0.3 }, targetId: 'red-0',
    });
    eq(approx.foul, true, '无 frame 时按 targetId 近似也应判犯规');
    ok(approx.score < 30);
  });

  test('理想线路：中袋被挡时改选可行的袋口；贴球 → 没有理想线路，瞄准/力度给中性分', () => {
    // 红球与中袋之间压着另一颗红球 → 中袋不可行，只能选其它可行袋口
    const blocked = onlyBalls([['cue', -300, 300], ['red-0', 0, 500], ['red-1', 0, 700]]);
    const yaw = Math.atan2(447.5 - 300, 0 + 300);
    const s = scoreShot({ layout: blocked, shot: { yaw, power: 0.5 }, findMinPower: false });
    ok(s.ideal, '中袋被挡时仍应找得到别的可行袋口');
    ok(s.ideal!.pocketId !== 'middle-p', `中袋被挡，理想袋口不该还是中袋，实际 ${s.ideal!.pocketId}`);
    // 没有挡球时理想袋口就是中袋
    const free = onlyBalls([['cue', -300, 300], ['red-0', 0, 500]]);
    const f = scoreShot({ layout: free, shot: { yaw, power: 0.5 }, findMinPower: false });
    eq(f.ideal!.pocketId, 'middle-p', '无遮挡时理想袋口应是中袋');
    ok(s.ideal!.targetToPocketMm > f.ideal!.targetToPocketMm, '改选的袋口比中袋远');

    // 母球紧贴红球：任何袋口的幽灵球位置都不可达 → ideal = null
    const touching = onlyBalls([['cue', 0, 400 - 52.5], ['red-0', 0, 400]]);
    const t = scoreShot({ layout: touching, shot: { yaw: STRAIGHT_YAW, power: 0.35 }, findMinPower: false });
    eq(t.ideal, null, '母球贴球时没有可行的理想线路');
    eq(t.aimErrorDeg, null);
    eq(t.powerErrorPct, null);
    eq(t.parts.aim, 12.5, '无理想线路时瞄准给中性分');
    eq(t.parts.power, 7.5, '无最小力度基准时力度给中性分');
  });
});

describe('出杆评分：确定性与工具函数', () => {
  test('同一输入调用两次，分数、等级、全部指标逐项相同；不改动传入的 layout', () => {
    const layout = STRAIGHT();
    const snapshot = layout.map(b => ({ ...b }));
    const shot = { yaw: STRAIGHT_YAW + 0.3 * DEG, power: 0.4, spin: { x: 0.2, y: -0.3 } };
    const a = scoreShot({ layout, shot });
    const b = scoreShot({ layout, shot });
    eq(a.score, b.score, '分数一致');
    eq(a.grade, b.grade, '等级一致');
    eq(a.aimErrorDeg, b.aimErrorDeg, '瞄准误差一致');
    eq(a.cutErrorDeg, b.cutErrorDeg, '切角误差一致');
    eq(a.landingDeviationMm, b.landingDeviationMm, '落点偏差一致');
    eq(a.minPotPower, b.minPotPower, '最小力度一致');
    eq(a.powerErrorPct, b.powerErrorPct, '力度误差一致');
    eq(a.parts.aim, b.parts.aim);
    eq(a.parts.power, b.parts.power);
    eq(a.parts.landing, b.parts.landing);
    for (let i = 0; i < layout.length; i++) {
      eq(layout[i].x, snapshot[i].x, 'layout 不应被修改');
      eq(layout[i].z, snapshot[i].z);
      eq(layout[i].onTable, snapshot[i].onTable);
    }
  });

  test('findMinPotPower：结果正好是能进袋的最小力度（再小一点就进不了），与直给方向一致', () => {
    const layout = STRAIGHT();
    const ideal = { dir: { x: 0, z: 1 }, pocketId: 'middle-p' };
    const p = findMinPotPower(layout, ideal, 'red-0');
    ok(p != null && p > 0 && p <= 1, `应找到最小力度，实际 ${p}`);
    const pot = (pw: number) => simulateShot(layout, { yaw: STRAIGHT_YAW, power: pw, elevation: 0, spin: { x: 0, y: 0 } })
      .pocketOf['red-0'] === 'middle-p';
    ok(pot(p!), '最小力度本身应能进袋');
    ok(!pot(p! - 0.01), `最小力度减 0.01 应进不了（实测 p=${p}）`);
  });

  test('等级门槛与练习评分汇总', () => {
    eq(gradeOf(100), 'S');
    eq(gradeOf(90), 'S');
    eq(gradeOf(89.9), 'A');
    eq(gradeOf(80), 'A');
    eq(gradeOf(70), 'B');
    eq(gradeOf(65), 'B');
    eq(gradeOf(50), 'C');
    eq(gradeOf(45), 'C');
    eq(gradeOf(44.9), 'D');
    eq(gradeOf(0), 'D');

    const sum = summarizeScores([{ score: 90 }, { score: 70 }, { score: 50 }]);
    eq(sum.count, 3);
    eq(sum.mean, 70);
    eq(sum.best, 90);
    eq(summarizeScores([]).count, 0);
    eq(summarizeScores([]).mean, 0);
    eq(summarizeScores([]).best, 0);
  });
});
