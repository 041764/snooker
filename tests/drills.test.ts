import { describe, test } from 'vitest';
import {
  DRILLS,
  DRILL_CATEGORY_LABEL,
  TUTORIAL_DRILL,
  TUTORIAL_STEPS,
  addBall,
  clampBallToTable,
  drillById,
  evaluateTutorial,
  finishTutorial,
  frameForLayout,
  frameFromBuild,
  manualNext,
  moveBall,
  nextRedId,
  pocketBlocked,
  removeBall,
  restartTutorial,
  skipTutorial,
  startTutorial,
  tutorialStep,
  tutorialStepIndex,
  validateLayout,
  withHiddenReds,
} from '../src/core/drills';
import type { TutorialSnapshot } from '../src/core/drills';
import { BALL_R, HALF_L, HALF_W, T, initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';
import { DRILLS as SESSION_DRILLS, applyDrill } from '../src/ui/session-pure';

const onTableOf = (balls: readonly BallLayout[]): BallLayout[] => balls.filter(b => b.onTable !== false);

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

/* ── 测试夹具 ── */

function emptyBalls(): BallLayout[] {
  return [];
}

/** 从标准摆位取某一颗球的字段（kind/value/hex）+ 指定位置 */
function ballAt(id: string, x: number, z: number): BallLayout {
  const base = initialLayout().find(b => b.id === id);
  return { ...(base || { id, kind: id, value: 0, hex: 0x888888 }), id, x, z, onTable: true };
}

/* ════════════ 球形库 ════════════ */

describe('球形库：legacy 五个固定球型的迁移', () => {
  test('legacy 5 个球型都能摆出来、无重叠、红球数与台面一致', () => {
    // 开球 15 / 长台 3 / 贴库 2 / 解斯诺克 6 / 清彩 0
    const legacyIds = ['break', 'long', 'frozen', 'snooker', 'clear'];
    const redsExpected = [15, 3, 2, 6, 0];
    legacyIds.forEach((id, i) => {
      const d = drillById(id);
      assert(d, `缺少 legacy 球形 ${id}`);
      const built = d!.build();
      const { balls } = built;
      const frame = frameFromBuild(built);
      const on = onTableOf(balls);
      const reds = on.filter(b => b.kind === 'red');
      assert(reds.length === redsExpected[i], `${id}：红球数期望 ${redsExpected[i]}，实际 ${reds.length}`);
      assert(frame.redsLeft === reds.length, `${id}：frame.redsLeft 与台面红球数不一致`);
      if (id === 'clear') {
        assert(frame.phase === 'colours' && frame.ballOn === 'yellow', '清彩 frame 不对');
        assert(reds.length === 0, '清彩不应有红球');
      }
      const cue = balls.find(b => b.id === 'cue');
      assert(cue && cue.onTable !== false, `${id}：母球必须在台上`);

      // 无重叠
      for (let a = 0; a < on.length; a++) {
        for (let b = a + 1; b < on.length; b++) {
          const p = on[a], q = on[b];
          assert(
            Math.hypot(p.x - q.x, p.z - q.z) >= T.ballDiameter - 1e-6,
            `${id}：${p.id} 与 ${q.id} 重叠（间距 ${Math.hypot(p.x - q.x, p.z - q.z)}）`,
          );
        }
      }
      // 在台内
      for (const b of on) {
        assert(
          Math.abs(b.x) + BALL_R <= HALF_L + 1e-6 && Math.abs(b.z) + BALL_R <= HALF_W + 1e-6,
          `${id}：${b.id} 越出台面（${b.x}, ${b.z}）`,
        );
      }
      // 校验函数也通过
      const v = validateLayout(balls, frame);
      assert(v.ok, `${id}：validateLayout 未通过：${v.issues.join('；')}`);
    });
  });

  test('legacy 5 个球型内容与旧版一致', () => {
    // 贴库球：red-0 贴顶库、red-1 贴底库
    const frozen = drillById('frozen')!.build().balls;
    const r0 = frozen.find(b => b.id === 'red-0')!;
    const r1 = frozen.find(b => b.id === 'red-1')!;
    assert(Math.abs(r0.z - (HALF_W - BALL_R)) < 1e-6, 'red-0 应贴顶库');
    assert(Math.abs(r1.z + (HALF_W - BALL_R)) < 1e-6, 'red-1 应贴底库');
    // 清彩：六颗彩球 + 母球都在台上，红球全不在
    const clear = drillById('clear')!.build().balls;
    for (const c of ['yellow', 'green', 'brown', 'blue', 'pink', 'black']) {
      const b = clear.find(x => x.id === c);
      assert(b && b.onTable !== false, `清彩缺少 ${c}`);
    }
    assert(onTableOf(clear).every(b => b.kind !== 'red'), '清彩不应有在台红球');
    // 长台：三颗红球
    const long = drillById('long')!.build().balls;
    assert(long.filter(b => b.kind === 'red' && b.onTable !== false).length === 3, '长台应为 3 红');
    // 解斯诺克：6 红，母球在 1700,0
    const sn = drillById('snooker')!.build().balls;
    assert(sn.filter(b => b.kind === 'red' && b.onTable !== false).length === 6, '解斯诺克应为 6 红');
  });

  test('session-pure 的 DRILLS 与 core 是同一份数据，0 号是自由练习，applyDrill 按 id 找回 legacy 球型', () => {
    assert(SESSION_DRILLS === DRILLS, 'session-pure 应直接导出 core 的 DRILLS');
    assert(DRILLS[0].id === 'free' && DRILLS[0].category === 'free', '0 号应为自由练习');
    const balls = initialLayout();
    const fi = DRILLS.findIndex(d => d.id === 'frozen');
    const f = applyDrill(balls, fi);
    assert(f.redsLeft === 2, '贴库球 redsLeft 应为 2');
    const ci = DRILLS.findIndex(d => d.id === 'clear');
    const f4 = applyDrill(balls, ci);
    assert(f4.phase === 'colours' && f4.ballOn === 'yellow', '清彩 frame 应为清彩阶段黄球');
  });
});

describe('球形库：数量、分类、校验', () => {
  test('球形库 ≥ 6 个 + 自由练习，id 唯一、字段齐全、类别合法', () => {
    assert(DRILLS.length >= 7, `球形库应至少 7 个（≥6 + 自由练习），实际 ${DRILLS.length}`);
    const ids = new Set<string>();
    for (const d of DRILLS) {
      assert(!!d.id && !!d.label && !!d.description, `${d.id}：缺少 id/label/description`);
      assert(!ids.has(d.id), `球型 id 重复：${d.id}`);
      ids.add(d.id);
      assert(['accuracy', 'break', 'free'].includes(d.category), `${d.id}：类别非法 ${d.category}`);
      assert(!!DRILL_CATEGORY_LABEL[d.category], `${d.id}：类别无标签`);
    }
    const free = drillById('free');
    assert(free && free.category === 'free', '应有自由练习（id=free，category=free）');
    assert(free!.label === '自由练习', '自由练习应排在合适位置、叫「自由练习」');
    // 至少两个非 legacy 的 DeepSnooker 风格球形
    const legacy = new Set(['break', 'long', 'frozen', 'snooker', 'clear']);
    const extra = DRILLS.filter(d => !legacy.has(d.id) && d.category !== 'free');
    assert(extra.length >= 2, `应至少新增 2 个球形，实际 ${extra.length}`);
    assert(drillById('pink-t') && drillById('six-rail'), '应包含 粉球 T 阵 与 六红贴库');
  });

  test('每个球形校验通过：在台内、不在袋口、无重叠、id 合法、红球计数与台面一致', () => {
    for (const d of DRILLS) {
      const built = d.build();
      const { balls } = built;
      const frame = frameFromBuild(built);
      const on = onTableOf(balls);
      const reds = on.filter(b => b.kind === 'red').length;
      assert(frame.redsLeft === reds, `${d.id}：redsLeft ${frame.redsLeft} ≠ 台面红球 ${reds}`);
      const v = validateLayout(balls, frame);
      assert(v.ok, `${d.id}：validateLayout 未通过：${v.issues.join('；')}`);
      // 不在袋口禁区
      for (const b of on) {
        assert(!pocketBlocked(b.x, b.z), `${d.id}：${b.id} 落在袋口区域`);
      }
      // 母球在台
      const cue = balls.find(b => b.id === 'cue');
      assert(cue && cue.onTable !== false, `${d.id}：缺少母球`);
    }
  });

  test('build() 返回纯数据：两次构建互不影响，也不改标准摆位', () => {
    const a = drillById('long')!.build();
    const b = drillById('long')!.build();
    a.balls[0].x = 12345;
    assert(b.balls[0].x !== 12345, '两次 build 不应共享球对象');
    assert(initialLayout()[0].x !== 12345, 'initialLayout 不应被 build 修改');
    // build 出来的 frame 不与任何全局 frame 共享
    const fa = frameFromBuild(drillById('clear')!.build());
    fa.players[0].score = 99;
    const fb = frameFromBuild(drillById('clear')!.build());
    assert(fb.players[0].score === 0, '两次 build 的 frame 应互相独立');
  });

  test('粉球 T 阵与六红贴库的具体摆位', () => {
    const pt = drillById('pink-t')!.build();
    const pr = onTableOf(pt.balls).filter(b => b.kind === 'red');
    assert(pr.length === 8, '粉球 T 阵应为 8 红');
    assert(frameFromBuild(pt).redsLeft === 8, '粉球 T 阵 redsLeft 应为 8');
    // 六红贴库：6 红都在顶库线上
    const sr = drillById('six-rail')!.build();
    const srReds = onTableOf(sr.balls).filter(b => b.kind === 'red');
    assert(srReds.length === 6, '六红贴库应为 6 红');
    assert(frameFromBuild(sr).redsLeft === 6, '六红贴库 redsLeft 应为 6');
    for (const b of srReds) assert(Math.abs(b.z - (HALF_W - BALL_R)) < 1e-6, `${b.id} 应贴顶库`);
  });

  test('新手教程摆位（简单 3 球）校验通过', () => {
    const built = TUTORIAL_DRILL.build();
    const { balls } = built;
    const frame = frameFromBuild(built);
    assert(frame.redsLeft === 3, '教程摆位应为 3 红');
    const v = validateLayout(balls, frame);
    assert(v.ok, `教程摆位校验未通过：${v.issues.join('；')}`);
  });
});

/* ════════════ validateLayout 边界 ════════════ */

describe('validateLayout：边界', () => {
  test('标准摆位与空 layout 的判定', () => {
    const v = validateLayout(initialLayout(), { redsLeft: 15 });
    assert(v.ok, `标准摆位应通过：${v.issues.join('；')}`);
    const empty = validateLayout([], { redsLeft: 0 });
    assert(!empty.ok, '空 layout 不应通过');
    assert(empty.issues.length >= 1, '空 layout 应给出问题说明');
  });

  test('重叠：两颗在台球心距 < 球径 → 不通过', () => {
    const balls = [ballAt('cue', 0, 0), ballAt('red-0', 10, 0)];
    const v = validateLayout(balls);
    assert(!v.ok, '重叠应判不通过');
    assert(v.issues.some(s => s.includes('重叠')), `应说明重叠：${v.issues.join('；')}`);
    // 正好球径 = 相切，允许
    const touch = [ballAt('cue', 0, 0), ballAt('red-0', T.ballDiameter, 0)];
    assert(validateLayout(touch).ok, '相切（球心距 = 球径）应通过');
    // 已落袋的球不参与重叠判定（与台上的球心重叠也不报）
    const off = [ballAt('cue', 0, 0), ballAt('red-1', 300, 0), { ...ballAt('red-0', 0, 0), onTable: false }];
    assert(validateLayout(off).ok, '不在台的球不应参与重叠判定');
  });

  test('出台：球心距库鼻 < 半径 → 不通过', () => {
    const halfBulge = [ballAt('cue', 0, 0), ballAt('red-0', HALF_L - BALL_R + 1, 0)];
    assert(!validateLayout(halfBulge).ok, '球心超出库鼻 1mm 应不通过');
    const zOver = [ballAt('cue', 0, 0), ballAt('red-0', 0, -(HALF_W - BALL_R + 1))];
    assert(!validateLayout(zOver).ok, 'z 方向出台应不通过');
    const okEdge = [ballAt('cue', 0, 0), ballAt('red-0', HALF_L - BALL_R, 400)];
    assert(validateLayout(okEdge).ok, '贴库但球心在库鼻内 1 个半径应通过');
    const nan = [ballAt('cue', NaN, 0)];
    assert(!validateLayout(nan).ok, '坐标 NaN 应不通过');
  });

  test('袋口区域：球心落进袋口禁区 → 不通过', () => {
    const inCorner = [ballAt('cue', 0, 0), ballAt('red-0', HALF_L - BALL_R, HALF_W - BALL_R)];
    const v = validateLayout(inCorner);
    assert(!v.ok, '角袋口的球应不通过');
    // 中袋口正下方
    const inMiddle = [ballAt('cue', 0, 0), ballAt('red-0', 0, HALF_W - BALL_R)];
    assert(!validateLayout(inMiddle).ok, '贴中袋口的球应不通过');
    // 贴库但离袋口很远 → 允许
    const railOk = [ballAt('cue', 0, 0), ballAt('red-0', HALF_L - BALL_R, 0)];
    assert(validateLayout(railOk).ok, '贴顶库中段应通过');
  });

  test('非法 id 与重复 id', () => {
    const bad: BallLayout[] = [ballAt('cue', -500, 0), { ...ballAt('red-0', 0, 0), id: 'purple-9', kind: 'red' }];
    const v = validateLayout(bad);
    assert(!v.ok && v.issues.some(s => s.includes('非法')), `非法 id 应不通过：${v.issues.join('；')}`);
    // id 与 kind 对不上（red-x 但 kind=cue）
    const mismatch: BallLayout[] = [ballAt('cue', -500, 0), { id: 'red-x', kind: 'cue', value: 0, x: 0, z: 0 }];
    assert(!validateLayout(mismatch).ok, 'id 与 kind 不一致应不通过');
    // 重复 id
    const dup = [ballAt('cue', -500, 0), ballAt('red-0', 0, 0), { ...ballAt('red-0', 200, 0) }];
    const dv = validateLayout(dup);
    assert(!dv.ok && dv.issues.some(s => s.includes('重复')), `重复 id 应不通过：${dv.issues.join('；')}`);
    // 合法彩球 id（kind 可为 'colour' 或具体颜色名）
    const c1 = [ballAt('cue', -500, 0), { id: 'blue', kind: 'colour', value: 5, hex: 0x17479e, x: 0, z: 0 }];
    const c2 = [ballAt('cue', -500, 0), { id: 'blue', kind: 'blue', value: 5, hex: 0x17479e, x: 0, z: 0 }];
    assert(validateLayout(c1).ok && validateLayout(c2).ok, '彩球 id 两种 kind 写法都应通过');
    // 非法红球序号（red-01 / red-）
    for (const id of ['red-01', 'red-', 'red', 'red--1', 'red-1.5']) {
      const b: BallLayout[] = [ballAt('cue', -500, 0), { id, kind: 'red', value: 1, x: 0, z: 0 }];
      assert(!validateLayout(b).ok, `${id} 应判非法`);
    }
  });

  test('红球上限 15、母球必须一颗、彩球可重复出现', () => {
    const many: BallLayout[] = [ballAt('cue', -1500, 0)];
    // 16 颗红球：两排摆开不重叠
    for (let i = 0; i < 16; i++) {
      many.push(ballAt('red-' + i, -600 + (i % 8) * 70, Math.floor(i / 8) * 70 - 35));
    }
    const v = validateLayout(many);
    assert(!v.ok && v.issues.some(s => s.includes('15')), `16 红应不通过：${v.issues.join('；')}`);
    // 15 颗红球（去掉一颗排布上放得下）→ 红球数量本身不报错
    const fifteen = [ballAt('cue', -1500, 0)];
    for (let i = 0; i < 15; i++) fifteen.push(ballAt('red-' + i, -600 + (i % 8) * 70, Math.floor(i / 8) * 70 - 35));
    const fv = validateLayout(fifteen);
    assert(!fv.issues.some(s => s.includes('15')), `15 红不应因数量报错：${fv.issues.join('；')}`);

    // 缺母球
    const noCue = validateLayout([ballAt('red-0', 0, 0)]);
    assert(!noCue.ok && noCue.issues.some(s => s.includes('母球')), '缺母球应不通过');
    // 两颗母球
    const twoCues = validateLayout([ballAt('cue', -500, 0), { ...ballAt('cue', 500, 0) }]);
    assert(!twoCues.ok, '两颗母球应不通过：id 重复 + 只能一颗');

    // 彩球可重复出现（两颗不同位置的 blue 需不同 id 才能表达；同 id 视为重复）
    const oneBlue = [ballAt('cue', -500, 0), ballAt('blue', 0, 0)];
    assert(validateLayout(oneBlue).ok, '单颗蓝球应通过');
    // 只有母球、没有目标球 → 不通过
    const cueOnly = validateLayout([ballAt('cue', -500, 0)]);
    assert(!cueOnly.ok && cueOnly.issues.some(s => s.includes('目标球')), '只有母球应提示缺目标球');
  });

  test('frame 一致性：红球计数不符 / 清彩阶段不应有红球', () => {
    const balls = [...initialLayout().filter(b => b.kind !== 'red' && b.id !== 'cue'), ballAt('cue', -1200, 0), ballAt('red-0', 0, 200), ballAt('red-1', 80, 200)];
    assert(validateLayout(balls, { redsLeft: 2 }).ok, '2 红 + redsLeft=2 应通过');
    const bad = validateLayout(balls, { redsLeft: 5 });
    assert(!bad.ok && bad.issues.some(s => s.includes('红球计数')), `redsLeft 不符应不通过：${bad.issues.join('；')}`);
    const badClear = validateLayout(balls, { phase: 'colours', redsLeft: 0 });
    assert(!badClear.ok && badClear.issues.some(s => s.includes('清彩')), '清彩阶段有红球应不通过');
    // frame 省略时不做计数校验
    assert(validateLayout(balls).ok, '不传 frame 时不校验计数');
  });
});

/* ════════════ 手动摆球：不可变操作 ════════════ */

describe('手动摆球：clampBallToTable', () => {
  test('越界被夹回「库鼻内 1 个半径」且不落进袋口', () => {
    // 投到角袋外侧：先夹到台内，再被角袋禁区推开（仍在台内、离库鼻 ≥ 半径）
    const a = clampBallToTable(99999, 99999);
    assert(a.x <= HALF_L - BALL_R + 1e-6 && a.z <= HALF_W - BALL_R + 1e-6, '应夹在台内');
    assert(!pocketBlocked(a.x, a.z), '角袋处应被推出禁区');
    // 投到长库中段外侧（避开中袋）：z 夹到库鼻内 1 个半径，x 保持原值
    const mid = clampBallToTable(800, 99999);
    assert(Math.abs(mid.z - (HALF_W - BALL_R)) < 1e-6 && mid.x === 800, '长库中段应正好夹到库鼻内 1 个半径');
    assert(!pocketBlocked(mid.x, mid.z), '长库中段不在袋口');
    // 投到中袋正外侧：被中袋禁区推到 袋口半径 + 球半径 之外
    const midPocket = clampBallToTable(0, 99999);
    assert(midPocket.x === 0 && !pocketBlocked(midPocket.x, midPocket.z), '中袋处应被推出禁区');
    assert(midPocket.z <= HALF_W - BALL_R + 1e-6, '中袋推出后仍在台内');
    const corner = clampBallToTable(99999, 0);
    assert(Math.abs(corner.x - (HALF_L - BALL_R)) < 1e-6 && corner.z === 0, '顶库中段同样夹到库鼻内 1 个半径');
    // 负方向的非袋口区域：夹到负侧库鼻内 1 个半径
    const b = clampBallToTable(-800, -99999);
    assert(b.x === -800 && Math.abs(b.z + (HALF_W - BALL_R)) < 1e-6, '负方向也应夹回');
    const c = clampBallToTable(NaN, Infinity);
    assert(Number.isFinite(c.x) && Number.isFinite(c.z), '非有限输入应给有限坐标');
  });

  test('袋口附近被推开到袋口禁区之外，且仍在台内不越界', () => {
    // 角袋口中心：被推到禁区外
    const nearCorner = clampBallToTable(HALF_L - BALL_R, HALF_W - BALL_R);
    assert(!pocketBlocked(nearCorner.x, nearCorner.z), '角袋口应被推出禁区');
    assert(Math.abs(nearCorner.x) + BALL_R <= HALF_L + 1e-6, '推出后 x 不越界');
    assert(Math.abs(nearCorner.z) + BALL_R <= HALF_W + 1e-6, '推出后 z 不越界');
    // 中袋正下方
    const nearMid = clampBallToTable(0, HALF_W - BALL_R + 5);
    assert(!pocketBlocked(nearMid.x, nearMid.z), '中袋口应被推出禁区');
    assert(Math.abs(nearMid.z) + BALL_R <= HALF_W + 1e-6, '中袋推出后 z 不越界');
    // 四个角袋 + 两个中袋：从袋口中心直接投点都要被推开
    for (const p of [[HALF_L, HALF_W], [HALF_L, -HALF_W], [-HALF_L, HALF_W], [-HALF_L, -HALF_W], [0, HALF_W], [0, -HALF_W]]) {
      const q = clampBallToTable(p[0], p[1]);
      assert(!pocketBlocked(q.x, q.z), `袋口 (${p[0]},${p[1]}) 投点应被推出禁区`);
      assert(Math.abs(q.x) + BALL_R <= HALF_L + 1e-6 && Math.abs(q.z) + BALL_R <= HALF_W + 1e-6, '推开后不能越界');
    }
  });

  test('合法位置原样返回', () => {
    const p = clampBallToTable(100, -200);
    assert(p.x === 100 && p.z === -200, '合法位置应保持不变');
  });
});

describe('手动摆球：moveBall / addBall / removeBall', () => {
  test('moveBall：移到空位成功、且不修改入参', () => {
    const balls = [ballAt('cue', -500, 0), ballAt('red-0', 0, 0)];
    const snapshot = JSON.stringify(balls);
    const next = moveBall(balls, 'red-0', 300, 200);
    assert(next, '移到空位应成功');
    const moved = next!.find(b => b.id === 'red-0')!;
    assert(moved.x === 300 && moved.z === 200, '球应在新位置');
    assert(JSON.stringify(balls) === snapshot, '不得修改入参');
    assert(next !== balls, '应返回新数组');
    assert(next![0] !== balls[0], '应返回新球对象（不可变）');
  });

  test('moveBall：与别的球重叠返回 null；越界自动夹回；找不到球返回 null', () => {
    const balls = [ballAt('cue', -500, 0), ballAt('red-0', 0, 0)];
    assert(moveBall(balls, 'red-0', -500 + 10, 0) === null, '移到母球位置上应拒绝');
    const edge = moveBall(balls, 'red-0', 99999, 0);
    assert(edge, '越界应夹回后排位');
    const e = edge!.find(b => b.id === 'red-0')!;
    assert(Math.abs(e.x - (HALF_L - BALL_R)) < 1e-6, '越界应夹到库鼻内');
    assert(moveBall(balls, 'nope', 0, 0) === null, '不存在的球应返回 null');
    // 移到袋口：夹出禁区后再判重叠（空台面时成功且不落袋口）
    const corner = moveBall([ballAt('cue', -500, 0), ballAt('red-0', 0, 0)], 'red-0', HALF_L, HALF_W);
    assert(corner, '移向袋口应被推出后落位');
    const c = corner!.find(b => b.id === 'red-0')!;
    assert(!pocketBlocked(c.x, c.z), '落位后不应在袋口禁区');
  });

  test('addBall：红球自动分配下一个 red-N，最多 15 颗', () => {
    let balls = emptyBalls();
    balls = addBall(balls, 'red', 0, 0)!;
    assert(balls.length === 1 && balls[0].id === 'red-0', '第一颗红球应为 red-0');
    balls = addBall(balls, 'red', 80, 0)!;
    assert(balls[1].id === 'red-1', '第二颗红球应为 red-1');
    // 删掉 red-0 后再加：复用最小空号
    balls = removeBall(balls, 'red-0');
    balls = addBall(balls, 'red', 0, 0)!;
    assert(balls.some(b => b.id === 'red-0'), '应复用空出来的 red-0');
    assert(nextRedId([ballAt('red-0', 0, 0), ballAt('red-2', 80, 0)]) === 'red-1', 'nextRedId 应取最小空号');
    // 填到 15 颗
    let full: BallLayout[] = [];
    for (let i = 0; i < 15; i++) full = addBall(full, 'red', -1400 + i * 70, -600)!;
    assert(full.length === 15, '应能加到 15 颗');
    assert(addBall(full, 'red', 0, 0) === null, '第 16 颗红球应被拒绝');
  });

  test('addBall：母球只能一颗；彩球每种一颗；重叠与越界拒绝', () => {
    let balls = addBall([], 'cue', -900, 0)!;
    assert(balls.length === 1 && balls[0].id === 'cue', '应能加母球');
    assert(addBall(balls, 'cue', 500, 0) === null, '第二颗母球应被拒绝');
    balls = addBall(balls, 'pink', 0, 0)!;
    assert(balls.some(b => b.id === 'pink' && b.kind === 'colour' && b.value === 6), '应能加粉球（精彩球）');
    assert(addBall(balls, 'pink', 500, 0) === null, '第二颗粉球应被拒绝');
    assert(addBall(balls, 'red', 10, 0) === null, '与粉球重叠应被拒绝');
    // 越界添加：夹回后落位
    const edge = addBall(balls, 'blue', 99999, 99999);
    assert(edge, '越界添加应夹回后排位');
    const blue = edge!.find(b => b.id === 'blue')!;
    assert(Math.abs(blue.x) + BALL_R <= HALF_L + 1e-6 && Math.abs(blue.z) + BALL_R <= HALF_W + 1e-6, '夹回后在台内');
    assert(!pocketBlocked(blue.x, blue.z), '夹回后不在袋口');
    // 非法 kind
    assert(addBall(balls, 'purple' as never, 0, 0) === null, '非法颜色应被拒绝');
    // 不修改入参
    const before = JSON.stringify(balls);
    addBall(balls, 'black', 300, 300);
    assert(JSON.stringify(balls) === before, 'addBall 不得修改入参');
  });

  test('removeBall：不能删母球；删其他球返回新数组', () => {
    const balls = [ballAt('cue', -500, 0), ballAt('red-0', 0, 0), ballAt('blue', 300, 0)];
    const keep = removeBall(balls, 'cue');
    assert(keep.length === balls.length && keep.some(b => b.id === 'cue'), '母球不能删除');
    assert(keep !== balls && keep[0] !== balls[0], '仍应返回新数组/新对象');
    const next = removeBall(balls, 'red-0');
    assert(next.length === 2 && !next.some(b => b.id === 'red-0'), '应删掉 red-0');
    assert(balls.length === 3, '不得修改入参');
    const none = removeBall(balls, 'nope');
    assert(none.length === 3, '删不存在的球应原样返回');
  });

  test('withHiddenReds：补满 15 颗红球占位（onTable=false），不破坏在台球；frameForLayout 给出一致 frame', () => {
    const balls = [ballAt('cue', -900, 0), ballAt('red-0', 0, 0), ballAt('red-1', 80, 0), ballAt('blue', -300, 200)];
    const full = withHiddenReds(balls);
    assert(full.filter(b => b.kind === 'red').length === 15, '应补满 15 个红球 id');
    assert(full.filter(b => b.kind === 'red' && b.onTable !== false).length === 2, '在台红球仍为 2');
    assert(full.find(b => b.id === 'blue')!.onTable !== false, '彩球保持 onTable');
    const ids = new Set(full.map(b => b.id));
    assert(ids.size === full.length, '补完后 id 不应重复');
    assert(validateLayout(full, frameForLayout(full)).ok, '补完后应能通过校验');

    const frameReds = frameForLayout(full);
    assert(frameReds.redsLeft === 2 && frameReds.phase === 'reds' && frameReds.ballOn === 'red', '有红球 → 红球阶段');

    const clear = withHiddenReds([ballAt('cue', -900, 0), ballAt('green', -1047.5, -292), ballAt('black', 1460, 0)]);
    const f = frameForLayout(clear);
    assert(f.redsLeft === 0 && f.phase === 'colours', '无红球 → 清彩阶段');
    assert(f.ballOn === 'green', '最低分在台彩球应为 ball on（绿球 > 黄/棕不在台）');
    assert(f.coloursOn.join(',') === 'green,black', 'coloursOn 只含在台彩球');
  });
});

/* ════════════ 新手教程 ════════════ */

const emptySnap = (): TutorialSnapshot => ({
  selectedTarget: null,
  thicknessAdjusted: false,
  contactOffset: null,
  spin: { x: 0, y: 0 },
  powerPreset: 0.35,
  powerAdjusted: false,
  shots: 0,
  scored: false,
  aidLevel: 2,
  undoUsed: false,
});

function runStep(progress: ReturnType<typeof startTutorial>, patch: Partial<TutorialSnapshot>): ReturnType<typeof startTutorial> {
  const out = evaluateTutorial(progress, { ...emptySnap(), ...patch });
  return out.progress;
}

describe('新手教程：步骤数据与状态机', () => {
  test('步骤 ≥ 6，顺序链完整：覆盖 选球 / 瞄准 / 加塞 / 力度 / 出杆 / 走位预览 / 撤销', () => {
    assert(TUTORIAL_STEPS.length >= 6, `步骤应 ≥ 6，实际 ${TUTORIAL_STEPS.length}`);
    const ids = TUTORIAL_STEPS.map(s => s.id);
    assert(new Set(ids).size === ids.length, '步骤 id 应唯一');
    for (const need of ['select', 'aim', 'spin', 'power', 'shoot', 'preview', 'undo']) {
      assert(ids.includes(need), `缺少步骤 ${need}`);
    }
    // 每步字段齐全
    for (const s of TUTORIAL_STEPS) {
      assert(!!s.id && !!s.title && !!s.text && !!s.hint, `${s.id}：字段不全`);
      assert(typeof s.check === 'function', `${s.id}：缺少 check`);
    }
    // next 链从第一步一路走到 null，且不重复
    const seen = new Set<string>();
    let cur: string | null = TUTORIAL_STEPS[0].id;
    while (cur) {
      assert(!seen.has(cur), `next 链出现环：${cur}`);
      seen.add(cur);
      const s = tutorialStep(cur);
      assert(s, `next 指向不存在的步骤：${cur}`);
      cur = s!.next;
    }
    assert(seen.size === TUTORIAL_STEPS.length, '所有步骤都应在主链上');
    assert(tutorialStepIndex(TUTORIAL_STEPS[0].id) === 0, '第一步下标应为 0');
    assert(tutorialStepIndex('nope') === -1, '不存在的步骤下标应为 -1');
    assert(tutorialStep(null) === null, 'null 步骤应返回 null');
  });

  test('startTutorial → 依次完成每一步自动前进 → 全部完成后 completed', () => {
    let p = startTutorial();
    assert(p.stepId === 'select' && !p.completed && !p.skipped, '应从第一步开始');

    // 未满足条件不前进
    let out = evaluateTutorial(p, emptySnap());
    assert(!out.advanced && out.progress.stepId === 'select', '没按 Tab 不应前进');

    // 1 选球
    p = runStep(p, { selectedTarget: 'red-0' });
    assert(p.stepId === 'aim', `选球后应到 aim，实际 ${p.stepId}`);

    // 2 瞄准/厚薄：必须有选中目标 + 调过厚薄
    p = runStep(p, { selectedTarget: null, thicknessAdjusted: true });
    assert(p.stepId === 'aim', '没选中目标时调厚薄不应完成瞄准步');
    p = runStep(p, { selectedTarget: 'red-0', thicknessAdjusted: false });
    assert(p.stepId === 'aim', '只选球不调厚薄不应前进');
    p = runStep(p, { selectedTarget: 'red-0', thicknessAdjusted: true });
    assert(p.stepId === 'spin', `调厚薄后应到 spin，实际 ${p.stepId}`);

    // 3 加塞：阈值 0.15
    p = runStep(p, { spin: { x: 0.05, y: 0.05 } });
    assert(p.stepId === 'spin', '击球点太靠近中心不应前进');
    p = runStep(p, { spin: { x: 0.3, y: 0 } });
    assert(p.stepId === 'power', `移动击球点后应到 power，实际 ${p.stepId}`);

    // 4 力度
    p = runStep(p, { powerAdjusted: false });
    assert(p.stepId === 'power', '没调力度不应前进');
    p = runStep(p, { powerAdjusted: true });
    assert(p.stepId === 'shoot', `调力度后应到 shoot，实际 ${p.stepId}`);

    // 5 出杆：必须出过杆且已经结算出评分
    p = runStep(p, { shots: 1, scored: false });
    assert(p.stepId === 'shoot', '球还在滚（未结算评分）不应前进');
    p = runStep(p, { shots: 0, scored: true });
    assert(p.stepId === 'shoot', '没出杆不应前进');
    p = runStep(p, { shots: 1, scored: true });
    assert(p.stepId === 'preview', `出杆结算后应到 preview，实际 ${p.stepId}`);

    // 6 走位预览：辅助线档位 ≥ 4
    p = runStep(p, { aidLevel: 3 });
    assert(p.stepId === 'preview', '第 3 档不应完成');
    p = runStep(p, { aidLevel: 4 });
    assert(p.stepId === 'undo', `第 4 档后应到 undo，实际 ${p.stepId}`);

    // 7 撤销
    p = runStep(p, { undoUsed: false });
    assert(p.stepId === 'undo', '没撤销不应前进');
    p = runStep(p, { undoUsed: true });
    assert(p.stepId === 'done', `撤销后应到 done，实际 ${p.stepId}`);

    // done 步骤不会自动完成
    const done = evaluateTutorial(p, emptySnap());
    assert(!done.advanced && done.progress.stepId === 'done', 'done 步骤应等用户点「完成」');
    const finished = finishTutorial(p);
    assert(finished.stepId === null && finished.completed && !finished.skipped, 'finishTutorial 应结束并标记完成');
  });

  test('evaluateTutorial 不修改入参；结束时保持终态', () => {
    const start = startTutorial();
    const copy = JSON.stringify(start);
    evaluateTutorial(start, { ...emptySnap(), selectedTarget: 'red-0' });
    assert(JSON.stringify(start) === copy, 'evaluateTutorial 不得修改入参 progress');

    const finished = finishTutorial(start);
    const again = evaluateTutorial(finished, { ...emptySnap(), selectedTarget: 'red-0' });
    assert(!again.advanced && again.progress === finished, '已结束的进度不应再前进');
  });

  test('手动下一步：沿 next 走完到最后一步，再点一次 = 完成', () => {
    let p = startTutorial();
    const visited: string[] = [];
    for (let i = 0; i < TUTORIAL_STEPS.length + 2; i++) {
      if (!p.stepId) break;
      visited.push(p.stepId);
      p = manualNext(p);
    }
    assert(visited.join(',') === TUTORIAL_STEPS.map(s => s.id).join(','), '手动下一步应依次经过每一步');
    assert(p.stepId === null && p.completed && !p.skipped, '最后一步再点下一步应完成教程');
  });

  test('跳过与重来', () => {
    let p = runStep(startTutorial(), { selectedTarget: 'red-0' });
    assert(p.stepId === 'aim', '先走到第二步');
    const skipped = skipTutorial(p);
    assert(skipped.stepId === null && skipped.skipped && skipped.completed, '跳过应结束并标记 skipped');
    assert(skipped !== p, 'skipTutorial 应返回新对象');
    const restarted = restartTutorial();
    assert(restarted.stepId === TUTORIAL_STEPS[0].id && !restarted.completed && !restarted.skipped, '重来应回到第一步');
    // 在最后一步手动 finish = 完成而非跳过
    let last = startTutorial();
    while (tutorialStep(last.stepId)?.next) last = manualNext(last);
    const done = finishTutorial(last);
    assert(done.stepId === null && done.completed && !done.skipped, 'finishTutorial 在 done 步骤应标记完成');
  });
});
