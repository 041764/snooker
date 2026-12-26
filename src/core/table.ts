/* ════════════════ 01 · 台面常量（毫米 / 秒） ════════════════
   官方 12ft 斯诺克台的实测数据。整个项目里唯一允许出现尺寸的地方：
   物理、规则、渲染都从这里取数，渲染层统一乘 1/1000 转成米。
   迁移自 legacy/snooker.html 的 01 段，数值与旧版逐位一致。 */

export interface Vec2 {
  x: number;
  z: number;
}

/** 摆位里的一颗球（物理入口 layout 的元素） */
export interface BallLayout {
  id: string;
  kind: string;
  value: number;
  hex?: number;
  x: number;
  z: number;
  onTable?: boolean;
}

export const T = Object.freeze({
  playLength: 3569,        // 击球区长（库边到库边）
  playWidth: 1778,         // 击球区宽
  ballDiameter: 52.5,
  cornerMouth: 86,         // 角袋口有效开口
  middleMouth: 104,        // 中袋口有效开口
  baulkFromBaulk: 737,     // baulk 线距 baulk 库
  dRadius: 292,            // D 区半径
  blackFromTop: 324,       // 黑球点距顶库
  cushionDepth: 50,        // 库皮从鼻尖到背面的进深
  noseHeight: 36,          // 库鼻高度
  railWidth: 105,          // 木框宽度
  railHeight: 44,
  bedThickness: 25,
  clothPad: 100,           // 台呢向库后延伸的量（让袋口圆完整落在台呢内）
  apronDrop: 95,
  legHeight: 700,
});

export const BALL_R = T.ballDiameter / 2;
export const HALF_L = T.playLength / 2;          // 1784.5
export const HALF_W = T.playWidth / 2;           // 889
export const BAULK_X = -HALF_L + T.baulkFromBaulk; // -1047.5

/** 袋口圆半径：必须大于库皮退让量，否则木框会盖住袋口开口 */
export const HOLE_CORNER_R = 72;
export const HOLE_MIDDLE_R = 54;   // 袋口半宽 52；取 54 刚好盖住两颗牙的端点，不留台阶

/** 两条库皮在袋口处的退让量（袋口漏斗由此形成） */
export const JAW_CORNER = T.cornerMouth / Math.SQRT2; // 60.81
export const JAW_MIDDLE = T.middleMouth / 2;          // 52

export type ColourName = 'yellow' | 'green' | 'brown' | 'blue' | 'pink' | 'black';

/* 坐标约定：x 沿台长（+x 是黑球端），z 沿台宽（+z 是站 baulk 端面对黑球时的右手边），y 向上 */
export const SPOTS: Readonly<Record<ColourName, Vec2>> = Object.freeze({
  yellow: { x: BAULK_X, z:  T.dRadius },
  green:  { x: BAULK_X, z: -T.dRadius },
  brown:  { x: BAULK_X, z: 0 },
  blue:   { x: 0,       z: 0 },
  pink:   { x: HALF_L / 2, z: 0 },            // 蓝点与顶库中点
  black:  { x: HALF_L - T.blackFromTop, z: 0 },
});

export interface Colour {
  id: ColourName;
  value: number;
  hex: number;
}

export const COLOURS: readonly Colour[] = Object.freeze([
  { id: 'yellow', value: 2, hex: 0xf2c218 },
  { id: 'green',  value: 3, hex: 0x0f7a44 },
  { id: 'brown',  value: 4, hex: 0x6e4523 },
  { id: 'blue',   value: 5, hex: 0x17479e },
  { id: 'pink',   value: 6, hex: 0xe887a8 },
  { id: 'black',  value: 7, hex: 0x0b0b0e },
]);

/* ── 袋口的进球判定线 ──
   球心必须**穿过两颗牙之间的袋口线**才算进，而不是“进入某个圆”。
   旧版拿洞口圆的半径当进球半径，结果贴库滚过的球球心离中袋中心只有 26mm，
   直接被吃掉；而牙口永远轮不到碰撞，所以“晍袋而出”根本不可能发生。
   现在：中袋袋口线宽 104mm、角袋 86mm，扣掉球径后球心只有 ±25.75 / ±16.75 的余量。
   贴库球的球心在库线内侧 26.25mm，永远过不了袋口线 —— 滚过中袋不掉，
   这正是真实斯诺克的经典现象。x / z / r 只用于渲染。 */
export interface Mouth {
  x: number;
  z: number;
  out: Vec2;
  tangent: Vec2;
  halfWidth: number;
}

export function mouthOf(p: { x: number; z: number; corner: boolean }): Mouth {
  const sx = Math.sign(p.x);
  const sz = Math.sign(p.z);
  if (p.corner) {
    const k = Math.SQRT1_2;                       // 角袋的袋口线是斜的
    return {
      x: p.x - sx * JAW_CORNER / 2,
      z: p.z - sz * JAW_CORNER / 2,
      out: { x: sx * k, z: sz * k },
      tangent: { x: -sz * k, z: sx * k },
      halfWidth: T.cornerMouth / 2 - BALL_R,
    };
  }
  return {
    x: p.x,
    z: p.z,
    out: { x: 0, z: sz },
    tangent: { x: 1, z: 0 },
    halfWidth: T.middleMouth / 2 - BALL_R,
  };
}

export interface Pocket {
  id: string;
  x: number;
  z: number;
  r: number;
  corner: boolean;
  mouth: Mouth;
}

export const POCKETS: readonly Pocket[] = Object.freeze([
  { id: 'corner-pp', x:  HALF_L, z:  HALF_W, r: HOLE_CORNER_R, corner: true },
  { id: 'corner-pn', x:  HALF_L, z: -HALF_W, r: HOLE_CORNER_R, corner: true },
  { id: 'corner-np', x: -HALF_L, z:  HALF_W, r: HOLE_CORNER_R, corner: true },
  { id: 'corner-nn', x: -HALF_L, z: -HALF_W, r: HOLE_CORNER_R, corner: true },
  { id: 'middle-p',  x: 0,       z:  HALF_W, r: HOLE_MIDDLE_R, corner: false },
  { id: 'middle-n',  x: 0,       z: -HALF_W, r: HOLE_MIDDLE_R, corner: false },
].map(p => ({ ...p, mouth: mouthOf(p) })));

export interface CushionSegment {
  a: Vec2;
  b: Vec2;
  n: Vec2;
}

/** 六段库皮：[a → b] 是鼻尖线，n 是向台外的法线 */
export const CUSHION_SEGMENTS: readonly CushionSegment[] = Object.freeze([
  { a: { x:  JAW_MIDDLE, z:  HALF_W }, b: { x:  HALF_L - JAW_CORNER, z:  HALF_W }, n: { x: 0, z: 1 } },
  { a: { x: -HALF_L + JAW_CORNER, z:  HALF_W }, b: { x: -JAW_MIDDLE, z:  HALF_W }, n: { x: 0, z: 1 } },
  { a: { x:  JAW_MIDDLE, z: -HALF_W }, b: { x:  HALF_L - JAW_CORNER, z: -HALF_W }, n: { x: 0, z: -1 } },
  { a: { x: -HALF_L + JAW_CORNER, z: -HALF_W }, b: { x: -JAW_MIDDLE, z: -HALF_W }, n: { x: 0, z: -1 } },
  { a: { x:  HALF_L, z: -HALF_W + JAW_CORNER }, b: { x:  HALF_L, z:  HALF_W - JAW_CORNER }, n: { x: 1, z: 0 } },
  { a: { x: -HALF_L, z: -HALF_W + JAW_CORNER }, b: { x: -HALF_L, z:  HALF_W - JAW_CORNER }, n: { x: -1, z: 0 } },
]);

/** 木框内侧轮廓：沿库背线走，遇到袋口就向外绕出弧线（真实球台的袋口切边） */
export function railInnerContour(): Vec2[] {
  const d = T.cushionDepth;
  const BX = HALF_L + d, BZ = HALF_W + d;
  const Rc = HOLE_CORNER_R, Rm = HOLE_MIDDLE_R;
  const kC = Math.sqrt(Rc * Rc - d * d);   // 库背线与袋口圆的切点偏移
  const kM = Math.sqrt(Rm * Rm - d * d);
  const pts: Vec2[] = [];

  // 一律顺时针绕过袋口外侧，这样轮廓始终留在木框那一侧
  const arcTo = (cx: number, cz: number, r: number, from: Vec2, to: Vec2): void => {
    let a0 = Math.atan2(from.z - cz, from.x - cx);
    let a1 = Math.atan2(to.z - cz, to.x - cx);
    while (a1 > a0) a1 -= Math.PI * 2;
    const steps = Math.max(8, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 28)));
    for (let i = pts.length ? 1 : 0; i <= steps; i++) {
      const a = a0 + (a1 - a0) * i / steps;
      pts.push({ x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r });
    }
  };
  const lineTo = (x: number, z: number): void => { pts.push({ x, z }); };

  arcTo(0, HALF_W, Rm, { x: -kM, z: BZ }, { x: kM, z: BZ });
  lineTo(HALF_L - kC, BZ);
  arcTo(HALF_L, HALF_W, Rc, { x: HALF_L - kC, z: BZ }, { x: BX, z: HALF_W - kC });
  lineTo(BX, -HALF_W + kC);
  arcTo(HALF_L, -HALF_W, Rc, { x: BX, z: -HALF_W + kC }, { x: HALF_L - kC, z: -BZ });
  lineTo(kM, -BZ);
  arcTo(0, -HALF_W, Rm, { x: kM, z: -BZ }, { x: -kM, z: -BZ });
  lineTo(-HALF_L + kC, -BZ);
  arcTo(-HALF_L, -HALF_W, Rc, { x: -HALF_L + kC, z: -BZ }, { x: -BX, z: -HALF_W + kC });
  lineTo(-BX, HALF_W - kC);
  arcTo(-HALF_L, HALF_W, Rc, { x: -BX, z: HALF_W - kC }, { x: -HALF_L + kC, z: BZ });
  lineTo(-kM, BZ);
  return pts;
}

/* ── 开球摆位 ───────────────────────────────────────────── */

export const BALL_GAP = 0.2;                              // 摆球时留的缝，避免初始重叠
export const CONTACT = T.ballDiameter + BALL_GAP;         // 相邻球心距 52.7
export const ROW_STEP = CONTACT * Math.sqrt(3) / 2;       // 三角行距 45.64
/**
 * WPBSA 规则 2(a)(i)：红球成等边三角形，**顶点在粉球点的顶库一侧**（"above the Pink Spot"），
 * 尽量靠近粉球点但不占用它；**底边与顶库平行**。
 * 所以红球堆落在粉球与黑球之间，而不是蓝球与粉球之间。
 */
export const APEX_X = SPOTS.pink.x + CONTACT;

/** 15 颗红球：顶点贴着粉球的顶库侧，向顶库方向展开，底边平行于顶库 */
export function redRack(): Vec2[] {
  const out: Vec2[] = [];
  for (let row = 0; row < 5; row++) {
    for (let j = 0; j <= row; j++) {
      out.push({ x: APEX_X + row * ROW_STEP, z: (j - row / 2) * CONTACT });
    }
  }
  return out;
}

export function initialLayout(): BallLayout[] {
  const balls: BallLayout[] = [];
  balls.push({ id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: BAULK_X - 200, z: 0 });
  redRack().forEach((p, i) => {
    balls.push({ id: 'red-' + i, kind: 'red', value: 1, hex: 0xb00024, x: p.x, z: p.z });
  });
  for (const c of COLOURS) {
    const s = SPOTS[c.id];
    balls.push({ id: c.id, kind: 'colour', value: c.value, hex: c.hex, x: s.x, z: s.z });
  }
  return balls;
}

/** 球心是否在 D 区内（含边界） */
export function inD(x: number, z: number): boolean {
  return x <= BAULK_X + 1e-9 && Math.hypot(x - BAULK_X, z) <= T.dRadius + 1e-9;
}
