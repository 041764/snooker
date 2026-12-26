import { describe, test } from 'vitest';
import { POCKETS, T, initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';
import { shotDirection } from '../src/core/physics';
import { newFrame } from '../src/core/rules';
import {
  AID_LEVELS,
  GHOST_DEPART_MM,
  GHOST_LEVEL,
  LINE_LEVEL,
  MAGNIFIER_LEVEL,
  PREVIEW_DEBOUNCE_MS,
  PREVIEW_LEVEL,
  PREVIEW_MIN_MOVE_MM,
  aidLabelFor,
  aimGuide,
  firstHit,
  firstHitDistance,
  magnifierPose,
  nextAidLevel,
  pathLength,
  previewShot,
  previewSignature,
  shouldShowMagnifier,
  trackPath,
} from '../src/core/preview';

function ok(cond: unknown, msg?: string): void {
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

/** 极简摆位：只留 cue 与 red-0，其余球全部移出台面 */
function twoBall(cueX: number, cueZ: number, redX: number, redZ: number): BallLayout[] {
  const balls = initialLayout() as BallLayout[];
  for (const b of balls) b.onTable = false;
  const cue = balls.find(b => b.id === 'cue')!;
  cue.x = cueX; cue.z = cueZ; cue.onTable = true;
  const red = balls.find(b => b.id === 'red-0')!;
  red.x = redX; red.z = redZ; red.onTable = true;
  return balls;
}

/** 把一颗球摆到「母球 → 袋口」的直线上，母球瞄准袋口就是直球 */
function straightPotLayout(pocketId: string, redAt: number): { balls: BallLayout[]; yaw: number; pocket: typeof POCKETS[number] } {
  const balls = twoBall(0, -300, 0, 0);
  const pocket = POCKETS.find(p => p.id === pocketId)!;
  const cue = balls.find(b => b.id === 'cue')!;
  const red = balls.find(b => b.id === 'red-0')!;
  red.x = cue.x + redAt * (pocket.x - cue.x);
  red.z = cue.z + redAt * (pocket.z - cue.z);
  const yaw = Math.atan2(pocket.z - cue.z, pocket.x - cue.x);
  return { balls, yaw, pocket };
}

describe('辅助线：打到哪（迁移自 legacy「辅助线打到哪：第一个撞到的球或库边」）', () => {
  const dir = { x: 1, z: 0 };
  const { HALF_L, HALF_W, BALL_R } = { HALF_L: T.playLength / 2, HALF_W: T.playWidth / 2, BALL_R: T.ballDiameter / 2 };
  const wallAhead = HALF_L - BALL_R + 600;

  test('正前方一颗球：球心距减一个球径；空台：到库边', () => {
    const hit = firstHit({ x: -600, z: 0 }, dir, [
      { id: 'cue', kind: 'cue', value: 0, x: -600, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: 0, z: 0 },
    ]);
    near(hit.dist, 600 - T.ballDiameter, 1e-9, '正前方一颗球');
    eq(hit.ballId, 'red-0');
    eq(hit.kind, 'ball');
    near(firstHitDistance({ x: 0, z: 0 }, dir, [{ id: 'cue', kind: 'cue', value: 0, x: 0, z: 0 }]), HALF_L - BALL_R, 1e-9, '空台到库边');
  });

  test('错开 200mm / 刚好擦不到 0.1mm 不挡线；擦边 0.1mm 算挡住；已落袋的球不挡', () => {
    const cue = { x: -600, z: 0 };
    near(firstHitDistance(cue, dir, [
      { id: 'cue', kind: 'cue', value: 0, x: -600, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: 0, z: 200 },
    ]), wallAhead, 1e-9, '错开 200mm');

    near(firstHitDistance(cue, dir, [
      { id: 'cue', kind: 'cue', value: 0, x: -600, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: 0, z: T.ballDiameter + 0.1 },
    ]), wallAhead, 1e-9, '刚好擦不到');

    const graze = firstHit(cue, dir, [
      { id: 'cue', kind: 'cue', value: 0, x: -600, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: 0, z: T.ballDiameter - 0.1 },
    ]);
    ok(graze.dist < 600, '擦边 0.1mm 应该算挡住');
    eq(graze.ballId, 'red-0');

    const gone = firstHit(cue, dir, [
      { id: 'cue', kind: 'cue', value: 0, x: -600, z: 0 },
      { id: 'red-0', kind: 'red', value: 1, x: 0, z: 0, onTable: false },
    ]);
    eq(gone.ballId, null, '已落袋的球不该挡住线');
    eq(gone.kind, 'cushion');
    near(gone.dist, wallAhead, 1e-9);
  });

  test('竖直方向打库边与母球自己不算挡球', () => {
    const cue = { x: 0, z: 0 };
    const h = firstHit(cue, { x: 0, z: 1 }, [{ id: 'cue', kind: 'cue', value: 0, x: 0, z: 0 }]);
    near(h.dist, HALF_W - BALL_R, 1e-9, '朝 +z 库边');
    eq(h.ballId, null);
    eq(h.kind, 'cushion');
  });
});

describe('瞄准辅助：出球线 + 幽灵球 + 目标球出射方向', () => {
  test('正前方一颗球：幽灵球落在球心距减一个球径处，出射方向沿两球心连线', () => {
    const balls = twoBall(-600, 0, 0, 0);
    const g = aimGuide({ x: -600, z: 0 }, 0, balls);
    eq(g.shot.ballId, 'red-0');
    eq(g.targetId, 'red-0');
    near(g.shot.dist, 600 - T.ballDiameter, 1e-9, '出球线到接触点');
    ok(g.ghost, '有幽灵球');
    near(g.ghost!.x, 0 - T.ballDiameter, 1e-9, '幽灵球 x');
    near(g.ghost!.z, 0, 1e-9, '幽灵球 z');
    // 出射方向 = 幽灵球 → 目标球球心（正 +x）
    ok(g.depart, '有出射示意');
    near(g.depart!.dir.x, 1, 1e-9);
    near(g.depart!.dir.z, 0, 1e-9);
    near(g.depart!.length, GHOST_DEPART_MM, 1e-12);
    near(g.depart!.to.x, GHOST_DEPART_MM, 1e-9);
    near(g.aimEnd.x, -600 + 600 - T.ballDiameter, 1e-9, '出球线终点 = 幽灵球心');
  });

  test('半颗球（垂直偏移半颗球径）：出射方向偏 30°', () => {
    const balls = twoBall(-600, 0, 0, T.ballDiameter / 2);
    const g = aimGuide({ x: -600, z: 0 }, 0, balls);
    eq(g.targetId, 'red-0');
    const ang = Math.atan2(g.depart!.dir.z, g.depart!.dir.x);
    // 两球心连线相对 +x 的夹角：sin = (D/2)/D = 0.5 → 30°
    near(ang, Math.PI / 6, 1e-6, '目标球出射方向应偏 30°');
  });

  test('线上没有球：没有幽灵球 / 出射方向，瞄准线直到库边', () => {
    const balls = twoBall(-600, 0, 0, 300);
    const g = aimGuide({ x: -600, z: 0 }, 0, balls);
    eq(g.shot.ballId, null);
    eq(g.ghost, null);
    eq(g.depart, null);
    near(g.shot.dist, T.playLength / 2 - T.ballDiameter / 2 + 600, 1e-9, '到 +x 库边');
  });

  test('加塞让实际出球线（shot）偏离杆指方向（aim），与物理 shotDirection 同源', () => {
    const balls = twoBall(-600, 0, 0, 0);
    const g = aimGuide({ x: -600, z: 0 }, 0, balls, { spin: { x: 0.8, y: 0 } });
    // 杆指方向就是 yaw
    near(g.aimDir.x, 1, 1e-12);
    near(g.aimDir.z, 0, 1e-12);
    // 实际出球方向必须与物理层的 shotDirection 一致
    const phys = shotDirection({ yaw: 0, spin: { x: 0.8, y: 0 } });
    near(g.shotDir.x, phys.x, 1e-12, 'shotDir.x 与物理一致');
    near(g.shotDir.z, phys.z, 1e-12, 'shotDir.z 与物理一致');
    ok(Math.abs(Math.atan2(g.shotDir.z, g.shotDir.x)) > 0.01, '侧塞应让出球线可见地偏转');
  });
});

describe('接触点放大镜：只在第 3 档且瞄准线上有球时才显示', () => {
  test('档位门槛：第 2 档不显示，第 3、4 档且有球才显示', () => {
    ok(MAGNIFIER_LEVEL === 3, '放大镜从第 3 档开始');
    eq(shouldShowMagnifier(0, { ballId: 'red-0' }), false);
    eq(shouldShowMagnifier(1, { ballId: 'red-0' }), false);
    eq(shouldShowMagnifier(2, { ballId: 'red-0' }), false, '第 2 档不该出现放大镜');
    eq(shouldShowMagnifier(3, { ballId: 'red-0' }), true, '第 3 档且线上有球时应出现');
    eq(shouldShowMagnifier(4, { ballId: 'red-0' }), true, '第 4 档包含放大镜');
  });

  test('瞄准线上没有球（先碰库边）不显示', () => {
    eq(shouldShowMagnifier(3, { ballId: null }), false, '线上没有球不该显示空窗');
    eq(shouldShowMagnifier(4, null), false);
    eq(shouldShowMagnifier(3, undefined), false);
  });

  test('取景：对准幽灵球与目标球球心中点，从正上方俯视，画面上方 = 出球方向', () => {
    const balls = twoBall(-600, 0, 0, 0);
    const g = aimGuide({ x: -600, z: 0 }, 0, balls);
    const pose = magnifierPose(g);
    ok(pose, '有可看的接触点');
    near(pose!.center.x, (-600 + 600 - T.ballDiameter + 0) / 2, 1e-9, '中心 x = 两球心连线中点');
    near(pose!.center.z, 0, 1e-9);
    near(pose!.height, 400, 1e-9, '俯视高度');
    ok(pose!.height > 0, '从正上方俯视');
    near(pose!.up.x, 1, 1e-12, '画面上方 = 实际出球方向');
    eq(magnifierPose({ ghost: null, targetPos: null, shotDir: { x: 1, z: 0 } }), null, '没有接触点就没有取景');
  });
});

describe('走位预览：用真实物理算出母球与目标球轨迹', () => {
  test('确定性：同一输入两次结果逐位一致；不同输入产出不同结果', () => {
    const { balls, yaw } = straightPotLayout('middle-p', 0.5);
    const a = previewShot(balls, { yaw, power: 0.35 });
    const b = previewShot(balls, { yaw, power: 0.35 });
    eq(a.cue!.points.length, b.cue!.points.length, '同输入轨迹点数相同');
    for (let i = 0; i < a.cue!.points.length; i++) {
      eq(a.cue!.points[i].x, b.cue!.points[i].x, '同输入轨迹 x 一致');
      eq(a.cue!.points[i].z, b.cue!.points[i].z, '同输入轨迹 z 一致');
    }
    eq(a.result.firstContact, b.result.firstContact);

    const stronger = previewShot(balls, { yaw, power: 0.7 });
    ok(stronger.cueStop, '大力后母球有停点');
    ok(a.cueStop, '小力后母球有停点');
    ok(Math.hypot(stronger.cueStop!.x - a.cueStop!.x, stronger.cueStop!.z - a.cueStop!.z) > 1,
      '力度不同母球停点应不同');
    const otherYaw = previewShot(balls, { yaw: yaw + 0.4, power: 0.35 });
    ok(Math.hypot(otherYaw.cueStop!.x - a.cueStop!.x, otherYaw.cueStop!.z - a.cueStop!.z) > 1,
      '瞄准方向不同母球停点应不同');
  });

  test('预览与真实出杆同一个 simulateShot：首碰、轨迹起点、终点、停点一致', () => {
    const { balls, yaw } = straightPotLayout('middle-p', 0.5);
    const shot = { yaw, power: 0.35 };
    const pv = previewShot(balls, shot);
    eq(pv.result.firstContact, 'red-0', '预览用的是真实物理，第一接触应是那颗红球');
    eq(pv.target!.id, 'red-0');
    ok(pv.cue && pv.target, '母球与目标球轨迹都有');

    // 轨迹从母球当前位置出发
    const cuePos = balls.find(b => b.id === 'cue')!;
    near(pv.cue!.points[0].x, cuePos.x, 1e-9, '母球轨迹起点 x');
    near(pv.cue!.points[0].z, cuePos.z, 1e-9, '母球轨迹起点 z');
    // 终点 = 物理停点
    ok(pv.cueStop, '母球应停在台上');
    const last = pv.cue!.points[pv.cue!.points.length - 1];
    near(last.x, pv.cueStop!.x, 1e-6, '轨迹终点 = 物理停点 x');
    near(last.z, pv.cueStop!.z, 1e-6, '轨迹终点 = 物理停点 z');
    eq(pv.cue!.end!.x, pv.cueStop!.x);
    // 采样是降频点列而不是每帧原始数据（带子是给渲染用的）
    const rawFrames = pv.result.track.data.length / (pv.result.track.ids.length * 2);
    ok(pv.cue!.points.length < rawFrames, '采样点应少于原始帧数');
    ok(pv.cue!.points.length >= 2, '母球轨迹至少两个点');
    ok(pv.cue!.lengthMm > 0, '母球路径总长 > 0');
    // 目标球轨迹也从初始位置出发
    const redPos = balls.find(b => b.id === 'red-0')!;
    near(pv.target!.points[0].x, redPos.x, 1e-9, '目标球轨迹起点');
  });

  test('没碰到任何球时不画目标球轨迹（最小力度朝 baulk 打）', () => {
    const { balls, yaw } = straightPotLayout('middle-p', 0.5);
    const pv = previewShot(balls, { yaw: yaw + Math.PI, power: 0.02 });
    eq(pv.result.firstContact, null, '最小力度朝 baulk 打不应碰到任何球');
    eq(pv.target, null, '没碰到球就没有目标球轨迹');
    eq(pv.targetPotted, false);
  });

  test('目标球轨迹在进袋时截断在袋口，不给台面停点', () => {
    const { balls, yaw } = straightPotLayout('middle-p', 0.5);
    const pv = previewShot(balls, { yaw, power: 0.35 });
    ok(pv.targetPotted, '直球应把红球送进中袋');
    ok(pv.target!.potted, '目标球轨迹标 potted');
    eq(pv.target!.end, null, '进袋的球没有台面停点');
    eq(pv.target!.pocket!.id, 'middle-p', '进袋袋口');
    const last = pv.target!.points[pv.target!.points.length - 1];
    ok(last.z > T.playWidth / 2 - 5, `目标球轨迹应走到袋口（实际 z=${last.z.toFixed(1)}）`);
  });
});

describe('走位预览：其它被打动的球也画出来，进袋时绿环落在袋口', () => {
  test('单球直送角袋：只有母球与目标球两条轨迹，绿环在袋口中心', () => {
    const { balls, yaw, pocket } = straightPotLayout('corner-pp', 0.8);
    const pv = previewShot(balls, { yaw, power: 0.25 });
    eq(pv.result.firstContact, 'red-0', '应先碰到红球');
    ok(pv.result.potted.includes('red-0'), '直球应把红球送进角袋');
    ok(pv.targetPotted, 'targetPotted 标记');
    eq(pv.others.length, 0, '只动了两颗球时不该有多余的带子');
    eq(pv.potted.length, 1, '只进一颗球');
    eq(pv.potted[0].id, 'red-0');
    eq(pv.potted[0].pocketId, pocket.id);
    near(pv.potted[0].x, pocket.x, 1e-9, '绿环落点 x = 袋口中心');
    near(pv.potted[0].z, pocket.z, 1e-9, '绿环落点 z = 袋口中心');
  });

  test('开球：十几颗球被打动，其它球轨迹按路径总长筛出且不超过阈值下限', () => {
    const balls = initialLayout() as BallLayout[];
    const yaw = 0;
    const pv = previewShot(balls, { yaw, power: 0.9 });
    ok(pv.result.firstContact, '开球应碰到球堆');
    const many = pv.others.length;
    ok(many >= 5, `开球应该画出多条带子，实际 ${many} 条`);
    const onTable = balls.filter(b => b.onTable !== false).length;
    ok(many <= onTable - 2, '带子数不应超过「除母球与第一目标球外的在台球数」');
    for (const o of pv.others) {
      ok(o.role === 'other', 'role 应为 other');
      ok(o.id !== 'cue' && o.id !== pv.result.firstContact, 'others 不含母球与第一目标球');
      ok(o.lengthMm >= PREVIEW_MIN_MOVE_MM, `其它球路径总长应 ≥ ${PREVIEW_MIN_MOVE_MM}mm，${o.id}=${o.lengthMm.toFixed(1)}`);
      ok(o.points.length >= 2, '每条轨迹至少两点');
      ok(Math.abs(o.lengthMm - pathLength(o.points)) < 1e-9, 'lengthMm 应等于点列总长');
      ok(o.end, '停在台面上的球应有停点');
      const lastPt = o.points[o.points.length - 1];
      near(lastPt.x, o.end!.x, 1e-6, '其它球轨迹终点 = 停点');
    }
    // 按路径总长从大到小排：最长的在最前
    for (let i = 1; i < pv.others.length; i++) {
      ok(pv.others[i - 1].lengthMm >= pv.others[i].lengthMm, 'others 应按路径总长降序');
    }
    // 把阈值调高，画出来的球只会变少
    const narrow = previewShot(balls, { yaw, power: 0.9 }, { minMoveMm: 400 });
    ok(narrow.others.length <= many, '阈值提高不应变多');
    for (const o of narrow.others) ok(o.lengthMm >= 400);
  });

  test('进袋时袋口坐标与 POCKETS 一致；母球落袋进 potted', () => {
    // 母球正对中袋直推（没有目标球挡）：母球自己进袋
    const balls = twoBall(0, 400, 700, 700);
    const pv = previewShot(balls, { yaw: Math.PI / 2, power: 0.25 });
    eq(pv.result.firstContact, null, '不碰球');
    ok(pv.result.potted.includes('cue'), '母球应落中袋');
    eq(pv.cueStop, null, '母球进袋就没有停点');
    ok(pv.cue!.potted, '母球轨迹标 potted');
    const mid = POCKETS.find(p => p.id === 'middle-p')!;
    const pm = pv.potted.find(p => p.id === 'cue');
    ok(pm, '母球应出现在 potted 列表');
    near(pm!.x, mid.x, 1e-9, '母球进袋袋口 x');
    near(pm!.z, mid.z, 1e-9, '母球进袋袋口 z');
  });
});

describe('辅助线档位与预览签名（纯函数部分）', () => {
  test('档位循环：无 → 出球线 → +幽灵球 → +放大镜 → +走位预览 → 无；越界安全；文案随档', () => {
    eq(AID_LEVELS, 5, '共五档');
    let level = 0;
    eq(aidLabelFor(level), '关闭');
    level = nextAidLevel(level); eq(level, 1, '第一档是出球线'); eq(aidLabelFor(level), '出球线');
    level = nextAidLevel(level); eq(level, 2, '第二档加幽灵球'); eq(aidLabelFor(level), '出球线 + 幽灵球');
    level = nextAidLevel(level); eq(level, 3, '第三档加接触点放大镜'); eq(aidLabelFor(level), '出球线 + 幽灵球 + 接触点放大镜');
    level = nextAidLevel(level); eq(level, 4, '第四档加走位预览'); eq(aidLabelFor(level), '以上全部 + 走位预览');
    level = nextAidLevel(level); eq(level, 0, '第五下关掉'); eq(aidLabelFor(level), '关闭');
    eq(nextAidLevel(-1), 0, '负数回绕到 0');
    eq(nextAidLevel(99), 0, '越界回绕到 0');
    eq(aidLabelFor(99), '关闭', '未知档位文案回落');
    eq(LINE_LEVEL, 1, '出球线从第 1 档开始');
    eq(GHOST_LEVEL, 2, '幽灵球从第 2 档开始');
  });

  test('档位常量：放大镜第 3 档、走位预览第 4 档、防抖 ≥ 150ms', () => {
    eq(MAGNIFIER_LEVEL, 3, '第 3 档起加放大镜');
    eq(PREVIEW_LEVEL, 4, '第 4 档起加走位预览');
    ok(PREVIEW_DEBOUNCE_MS >= 150 && PREVIEW_DEBOUNCE_MS <= 200, `防抖应在 150–200ms，实际 ${PREVIEW_DEBOUNCE_MS}`);
  });

  test('预览签名：瞄准/力度/塞/抬杆/母球位置/台面任一变化都换签名，相同输入稳定', () => {
    const balls = twoBall(-600, 0, 0, 0);
    const cue = { x: -600, z: 0 };
    const base = previewSignature({ yaw: 0, power: 0.4, elevation: 0, spin: { x: 0, y: 0 } }, cue, balls);
    const again = previewSignature({ yaw: 0, power: 0.4, elevation: 0, spin: { x: 0, y: 0 } }, cue, balls);
    eq(again, base, '同输入签名应稳定');
    ok(previewSignature({ yaw: 0.01, power: 0.4 }, cue, balls) !== base, '改瞄准 → 签名变');
    ok(previewSignature({ yaw: 0, power: 0.5 }, cue, balls) !== base, '改力度 → 签名变');
    ok(previewSignature({ yaw: 0, power: 0.4, spin: { x: 0.3, y: 0 } }, cue, balls) !== base, '改塞 → 签名变');
    ok(previewSignature({ yaw: 0, power: 0.4, elevation: 10 }, cue, balls) !== base, '改抬杆 → 签名变');
    ok(previewSignature({ yaw: 0, power: 0.4 }, { x: -601, z: 0 }, balls) !== base, '母球挪动 → 签名变');
    const moved = balls.map(b => ({ ...b }));
    moved.find(b => b.id === 'red-0')!.x = 5;
    ok(previewSignature({ yaw: 0, power: 0.4 }, cue, moved) !== base, '台面摆位变 → 签名变');
  });

  test('trackPath / pathLength：找不到球返回 null；单个点返回 null；总长等于折线长度', () => {
    const { balls, yaw } = straightPotLayout('middle-p', 0.5);
    const pv = previewShot(balls, { yaw, power: 0.35 });
    eq(trackPath(pv.result, 'no-such-ball'), null);
    const pts = trackPath(pv.result, 'cue')!;
    ok(pts && pts.length >= 2);
    near(pathLength(pts), pv.cue!.lengthMm, 1e-3);   // 轨迹存于 Float32Array，允许小量浮点误差
    eq(pathLength([{ x: 0, z: 0 }]), 0);
    eq(pathLength(null), 0);
    // 所有进袋都应在袋口坐标上有记录
    for (const p of pv.potted) {
      const pk = POCKETS.find(x => x.id === p.pocketId);
      ok(pk, '袋口 id 应在 POCKETS 里');
      near(p.x, pk!.x, 1e-9);
      near(p.z, pk!.z, 1e-9);
    }
    // 未给 frame 也不影响 previewShot
    void newFrame;
  });
});
