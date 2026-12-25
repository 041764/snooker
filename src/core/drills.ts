/* 训练球形库 + 手动摆球纯操作 + 新手教程状态机 —— 零 DOM / 零 WebGL / 零全局状态。
   · 球形库：0 号「自由练习」+ 保留 legacy 的 5 个固定球型 + 两个 DeepSnooker 风格球形（粉球 T 阵 / 六红贴库）；
     每个球形由标准摆位（initialLayout）改出，build() 返回一份全新的纯数据，不碰任何全局对象。
   · 手动摆球：不可变的增 / 删 / 移 / 夹取，以及应用前的 validateLayout 校验。
   · 新手教程：数据驱动的分步引导 + 纯函数状态机（由 ui/tutorial.ts 驱动界面）。 */

import {
  BALL_R,
  COLOURS,
  HALF_L,
  HALF_W,
  POCKETS,
  T,
  initialLayout,
} from './table';
import type { BallLayout, ColourName, Vec2 } from './table';
import { COLOUR_ORDER, ballKind, newFrame } from './rules';
import type { Frame } from './rules';

const EPS = 1e-6;

/* ════════════ 球形库 ════════════ */

export type DrillCategory = 'accuracy' | 'break' | 'free';

export const DRILL_CATEGORY_LABEL: Readonly<Record<DrillCategory, string>> = Object.freeze({
  accuracy: '准度',
  break: '连续得分',
  free: '自由',
});

export interface DrillBuild {
  /** 完整 22 颗球的摆位（不在台上的红球 onTable=false） */
  balls: BallLayout[];
  /** 要覆盖到 newFrame() 上的字段（省略 = 标准开局） */
  frame?: Partial<Frame>;
}

export interface DrillDef {
  id: string;
  label: string;
  description: string;
  category: DrillCategory;
  build(): DrillBuild;
}

/** 把 build() 的局部 frame 合进一份全新的标准 frame */
export function frameFromBuild(b: DrillBuild): Frame {
  return { ...newFrame(), ...(b.frame || {}) };
}

const redIndexOf = (id: string): number => {
  const m = /^red-(\d+)$/.exec(id);
  return m ? Number(m[1]) : -1;
};

/** 把 id 序号 ≥ from 的红球藏到台外（legacy 的 hideAllReds + 只亮前 n 颗） */
function hideRedsFrom(balls: BallLayout[], from: number): void {
  for (const b of balls) {
    if (b.kind === 'red' && redIndexOf(b.id) >= from) b.onTable = false;
  }
}

function place(balls: BallLayout[], id: string, x: number, z: number): void {
  const b = balls.find(t => t.id === id);
  if (!b) return;
  b.x = x;
  b.z = z;
  b.onTable = true;
}

const CUE_HOME = { x: -1247.5, z: 0 };

/** 粉球 T 阵：8 颗红球在粉球与黑球之间摆成 T 字（横杠 5 颗 + 竖干 3 颗指向粉球） */
const PINK_T_REDS: readonly Vec2[] = [
  { x: 1150, z: -120 }, { x: 1150, z: -60 }, { x: 1150, z: 0 }, { x: 1150, z: 60 }, { x: 1150, z: 120 },
  { x: 1090, z: 0 }, { x: 1030, z: 0 }, { x: 970, z: 0 },
];

/** 六红贴库：6 颗红球等距贴在同一条长库边上 */
const RAIL_REDS: readonly Vec2[] = [
  { x: -675, z: HALF_W - BALL_R }, { x: -525, z: HALF_W - BALL_R }, { x: -375, z: HALF_W - BALL_R },
  { x: 375, z: HALF_W - BALL_R }, { x: 525, z: HALF_W - BALL_R }, { x: 675, z: HALF_W - BALL_R },
];

/** 新手教程用的「简单 3 球」 */
const TUTORIAL_REDS: readonly Vec2[] = [
  { x: 300, z: 250 }, { x: 900, z: 500 }, { x: 1300, z: -400 },
];

function buildWithReds(reds: readonly Vec2[], cue: Vec2, extra?: () => void): DrillBuild {
  const balls = initialLayout();
  hideRedsFrom(balls, reds.length);
  reds.forEach((p, i) => place(balls, 'red-' + i, p.x, p.z));
  place(balls, 'cue', cue.x, cue.z);
  if (extra) extra();
  return { balls, frame: { redsLeft: reds.length } };
}

export const DRILLS: readonly DrillDef[] = Object.freeze([
  {
    id: 'free', label: '自由练习', category: 'free',
    description: '标准 15 红开局，不设目标，随便打。',
    build() { return { balls: initialLayout() }; },
  },
  {
    id: 'break', label: '开球', category: 'break',
    description: '标准 15 红三角摆位，练第一杆开球。',
    build() { return { balls: initialLayout() }; },
  },
  {
    id: 'long', label: '长台进攻', category: 'accuracy',
    description: '三颗红球散在顶库一侧，母球远在 baulk 端，练长台准度。',
    build() {
      const balls = initialLayout();
      hideRedsFrom(balls, 3);
      place(balls, 'red-0', 1620, 740);
      place(balls, 'red-1', 1620, -740);
      place(balls, 'red-2', 1250, 520);
      place(balls, 'cue', -1247.5, 0);
      return { balls, frame: { redsLeft: 3 } };
    },
  },
  {
    id: 'frozen', label: '贴库球', category: 'accuracy',
    description: '两颗红球分别贴住上下长库，练贴库球的瞄准与发力。',
    build() {
      const balls = initialLayout();
      hideRedsFrom(balls, 2);
      place(balls, 'red-0', 800, HALF_W - BALL_R);
      place(balls, 'red-1', -300, -(HALF_W - BALL_R));
      place(balls, 'cue', -400, 300);
      return { balls, frame: { redsLeft: 2 } };
    },
  },
  {
    id: 'snooker', label: '解斯诺克', category: 'accuracy',
    description: '母球藏在黑球后面，面前是六颗红球，练解障碍与安全球。',
    build() {
      const balls = initialLayout();
      hideRedsFrom(balls, 6);
      for (let i = 0; i < 6; i++) place(balls, 'red-' + i, 700 + (i % 3) * 55, (i - 2.5) * 55);
      place(balls, 'cue', 1700, 0);
      return { balls, frame: { redsLeft: 6 } };
    },
  },
  {
    id: 'clear', label: '清彩', category: 'break',
    description: '红球清空，六颗彩球都在点位上，从黄球开始一杆清台。',
    build() {
      const balls = initialLayout();
      hideRedsFrom(balls, 0);
      place(balls, 'cue', CUE_HOME.x, CUE_HOME.z);
      return {
        balls,
        frame: {
          redsLeft: 0, phase: 'colours', ballOn: 'yellow',
          coloursOn: COLOUR_ORDER.slice(),
        },
      };
    },
  },
  {
    id: 'pink-t', label: '粉球 T 阵', category: 'break',
    description: '八颗红球在粉球后方摆成 T 字，练围绕粉球的连续进攻与走位。',
    build() {
      return buildWithReds(PINK_T_REDS, { x: 500, z: -400 });
    },
  },
  {
    id: 'six-rail', label: '六红贴库', category: 'accuracy',
    description: '六颗红球等距贴在顶库边上，练一颗颗把贴库红球打进并留位。',
    build() {
      return buildWithReds(RAIL_REDS, { x: -800, z: 350 });
    },
  }
]);

export function drillById(id: string): DrillDef | null {
  return DRILLS.find(d => d.id === id) || null;
}

/** 新手教程专用的「简单 3 球」（不进入球形面板的列表，单独作为入口） */
export const TUTORIAL_DRILL_ID = 'tutorial';
export const TUTORIAL_DRILL: DrillDef = Object.freeze({
  id: TUTORIAL_DRILL_ID, label: '新手教程', category: 'accuracy' as DrillCategory,
  description: '三颗红球 + 简单摆位，跟着步骤走一遍选球、瞄准、加塞、力度、出杆。',
  build() {
    return buildWithReds(TUTORIAL_REDS, { x: -900, z: 0 });
  },
});

/* ════════════ 校验与几何边界 ════════════ */

/** 袋口禁区：球心到袋口中心的距离小于 袋口半径 + 球半径 就算落进袋口区域 */
export function pocketClearance(x: number, z: number): number {
  let min = Infinity;
  for (const p of POCKETS) {
    const need = p.r + BALL_R;
    min = Math.min(min, Math.hypot(x - p.x, z - p.z) - need);
  }
  return min;
}

export function pocketBlocked(x: number, z: number): boolean {
  return pocketClearance(x, z) < -EPS;
}

/** 把球心夹进「距库鼻 ≥ 半径，且不在袋口区域」的合法范围。纯函数。 */
export function clampBallToTable(x: number, z: number): Vec2 {
  let px = Number.isFinite(x) ? x : 0;
  let pz = Number.isFinite(z) ? z : 0;
  const limX = HALF_L - BALL_R, limZ = HALF_W - BALL_R;
  for (let iter = 0; iter < 4; iter++) {
    px = Math.min(limX, Math.max(-limX, px));
    pz = Math.min(limZ, Math.max(-limZ, pz));
    let hit = false;
    for (const p of POCKETS) {
      const need = p.r + BALL_R;
      let dx = px - p.x, dz = pz - p.z;
      const d = Math.hypot(dx, dz);
      if (d >= need - EPS) continue;
      hit = true;
      if (d < EPS) {
        dx = -p.x; dz = -p.z;
        const n = Math.hypot(dx, dz) || 1;
        dx /= n; dz /= n;
      } else {
        dx /= d; dz /= d;
      }
      px = p.x + dx * need;
      pz = p.z + dz * need;
    }
    if (!hit) break;
  }
  return {
    x: Math.min(limX, Math.max(-limX, px)),
    z: Math.min(limZ, Math.max(-limZ, pz)),
  };
}

/** 球 id 是否合法，且 kind 与 id 对得上 */
function validBallId(b: BallLayout): boolean {
  const id = b.id;
  if (typeof id !== 'string' || !id) return false;
  if (id === 'cue') return b.kind === 'cue';
  if (/^red-(0|[1-9]\d*)$/.test(id)) return b.kind === 'red';
  if ((COLOUR_ORDER as readonly string[]).includes(id)) return b.kind === 'colour' || b.kind === id;
  return false;
}

export interface LayoutValidation {
  ok: boolean;
  issues: string[];
}

/** 手动摆球「应用」前的校验：id 合法唯一、在台内、不在袋口、互不重叠、数量上限、红球计数与 frame 一致。 */
export function validateLayout(balls: readonly BallLayout[], frame?: Partial<Frame> | null): LayoutValidation {
  const issues: string[] = [];
  const seen = new Set<string>();
  const onTable: BallLayout[] = [];
  let cueCount = 0, redCount = 0, redsOnTable = 0, coloursOnTable = 0;

  for (const b of balls) {
    if (!b || typeof b !== 'object') { issues.push('摆位里有无效的球'); continue; }
    if (!validBallId(b)) issues.push(`非法球 id：${String(b.id)}`);
    if (seen.has(b.id)) issues.push(`球 id 重复：${b.id}`);
    seen.add(b.id);
    const k = ballKind(b.id);
    if (k === 'cue') cueCount++;
    if (k === 'red') redCount++;
    if (b.onTable === false) continue;
    onTable.push(b);
    if (k === 'red') redsOnTable++;
    else if (k && k !== 'cue') coloursOnTable++;
  }

  if (cueCount === 0) issues.push('缺少母球');
  if (cueCount > 1) issues.push('母球只能有一颗');
  if (redCount > 15) issues.push(`红球最多 15 颗（当前 ${redCount} 颗）`);
  if (onTable.length === 0) issues.push('台面上至少需要一颗球');
  else if (redsOnTable === 0 && coloursOnTable === 0) issues.push('至少需要一颗目标球（红球或彩球）');

  for (const b of onTable) {
    if (!Number.isFinite(b.x) || !Number.isFinite(b.z)) {
      issues.push(`${b.id}：坐标无效`);
      continue;
    }
    if (Math.abs(b.x) + BALL_R > HALF_L + EPS || Math.abs(b.z) + BALL_R > HALF_W + EPS) {
      issues.push(`${b.id}：越出台面`);
    } else if (pocketBlocked(b.x, b.z)) {
      issues.push(`${b.id}：落在袋口区域`);
    }
  }

  for (let i = 0; i < onTable.length; i++) {
    for (let j = i + 1; j < onTable.length; j++) {
      const a = onTable[i], c = onTable[j];
      if (!Number.isFinite(a.x) || !Number.isFinite(a.z) || !Number.isFinite(c.x) || !Number.isFinite(c.z)) continue;
      if (Math.hypot(a.x - c.x, a.z - c.z) < T.ballDiameter - EPS) {
        issues.push(`${a.id} 与 ${c.id} 重叠`);
      }
    }
  }

  if (frame) {
    const phase = frame.phase;
    if (phase === 'reds' || phase === undefined) {
      if (typeof frame.redsLeft === 'number' && frame.redsLeft !== redsOnTable) {
        issues.push(`红球计数不一致：台面 ${redsOnTable} 颗，frame.redsLeft = ${frame.redsLeft}`);
      }
      if (typeof frame.redsLeft === 'number' && (frame.redsLeft < 0 || frame.redsLeft > 15)) {
        issues.push(`红球计数越界：${frame.redsLeft}`);
      }
    } else if (phase === 'colours' && redsOnTable !== 0) {
      issues.push('清彩阶段的台面上不应有红球');
    }
  }

  return { ok: issues.length === 0, issues };
}

/** 按当前摆位生成一份新的 frame（有红球 → 红球阶段；无红球 → 从还在台上的最低分彩球开始清彩） */
export function frameForLayout(balls: readonly BallLayout[]): Frame {
  const on = balls.filter(b => b.onTable !== false);
  const reds = on.filter(b => ballKind(b.id) === 'red').length;
  if (reds > 0) return { ...newFrame(), redsLeft: reds };
  const present = new Set(on.map(b => b.id));
  const coloursOn = COLOUR_ORDER.filter(c => present.has(c));
  return {
    ...newFrame(),
    redsLeft: 0,
    phase: 'colours',
    ballOn: coloursOn[0] ?? null,
    coloursOn,
  };
}

/* ════════════ 手动摆球：不可变操作 ════════════ */

export type EditorBallKind = 'cue' | 'red' | ColourName;

export const EDITOR_BALL_KINDS: readonly EditorBallKind[] = Object.freeze([
  'cue', 'red', 'yellow', 'green', 'brown', 'blue', 'pink', 'black',
] as const);

const CUE_BALL = { id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7 } as const;
const RED_BALL = { kind: 'red', value: 1, hex: 0xb00024 } as const;

const cloneBall = (b: BallLayout): BallLayout => ({ ...b });

function overlapsAny(balls: readonly BallLayout[], x: number, z: number, ignoreId?: string): boolean {
  return balls.some(b => (
    b.onTable !== false && b.id !== ignoreId && Math.hypot(b.x - x, b.z - z) < T.ballDiameter - EPS
  ));
}

/** 移动一颗球到 (x, z)：夹回合法区域；位置重叠或找不到球时返回 null。不修改入参。 */
export function moveBall(balls: readonly BallLayout[], id: string, x: number, z: number): BallLayout[] | null {
  const idx = balls.findIndex(b => b.id === id);
  if (idx < 0) return null;
  const p = clampBallToTable(x, z);
  if (overlapsAny(balls, p.x, p.z, id)) return null;
  return balls.map((b, i) => (i === idx ? { ...cloneBall(b), x: p.x, z: p.z, onTable: true } : cloneBall(b)));
}

/** 下一个未占用的红球 id（最小的非负整数后缀） */
export function nextRedId(balls: readonly BallLayout[]): string {
  const used = new Set<number>();
  for (const b of balls) {
    if (b.kind === 'red') {
      const n = redIndexOf(b.id);
      if (n >= 0) used.add(n);
    }
  }
  let n = 0;
  while (used.has(n)) n++;
  return 'red-' + n;
}

/** 添加一颗球：母球最多一颗、每种彩球最多一颗、红球总数最多 15 颗（自动分配 red-N）；不可放置返回 null。 */
export function addBall(balls: readonly BallLayout[], kind: EditorBallKind, x: number, z: number): BallLayout[] | null {
  const p = clampBallToTable(x, z);
  if (kind === 'cue') {
    if (balls.some(b => b.id === 'cue')) return null;
  } else if (kind === 'red') {
    if (balls.filter(b => b.kind === 'red').length >= 15) return null;
  } else {
    if (!(COLOUR_ORDER as readonly string[]).includes(kind)) return null;
    if (balls.some(b => b.id === kind)) return null;
  }
  if (overlapsAny(balls, p.x, p.z)) return null;

  const next = balls.map(cloneBall);
  if (kind === 'cue') {
    next.push({ ...CUE_BALL, x: p.x, z: p.z, onTable: true });
  } else if (kind === 'red') {
    next.push({ ...RED_BALL, id: nextRedId(balls), x: p.x, z: p.z, onTable: true });
  } else {
    const c = COLOURS.find(c => c.id === kind);
    if (!c) return null;
    next.push({ id: c.id, kind: 'colour', value: c.value, hex: c.hex, x: p.x, z: p.z, onTable: true });
  }
  return next;
}

/** 移除一颗球；母球不能删（返回原样的新数组）。不修改入参。 */
export function removeBall(balls: readonly BallLayout[], id: string): BallLayout[] {
  if (id === 'cue') return balls.map(cloneBall);
  return balls.filter(b => b.id !== id).map(cloneBall);
}

/** 把编辑后的在台球位补成完整 22 颗摆位：未用到的红球 id 用 onTable=false 的占位补满 15 颗。
    session 的 3D 场景保留 22 个球网格（按 id 建一次），缺了网格会留下残影。 */
export function withHiddenReds(balls: readonly BallLayout[]): BallLayout[] {
  const out = balls.map(b => ({ ...cloneBall(b), onTable: b.onTable !== false }));
  let reds = out.filter(b => b.kind === 'red').length;
  while (reds < 15) {
    out.push({ id: nextRedId(out), kind: 'red', value: 1, hex: 0xb00024, x: 0, z: 0, onTable: false });
    reds++;
  }
  return out;
}

/* ════════════ 新手教程：步骤数据 + 状态机 ════════════ */

export interface TutorialSnapshot {
  /** Tab 选中的目标球 id */
  selectedTarget: string | null;
  /** 教程期间是否用过 Q / E 调厚薄（且当时有选中目标） */
  thicknessAdjusted: boolean;
  /** 当前接触点偏移（mm，可为 null） */
  contactOffset: number | null;
  /** 当前击球点偏移 */
  spin: { x: number; y: number };
  /** 力度预设 */
  powerPreset: number;
  /** 教程期间是否按过 Z / X 调力度 */
  powerAdjusted: boolean;
  /** 教程期间出杆次数（不因撤销回退） */
  shots: number;
  /** 是否已经结算过一杆并显示过评分 */
  scored: boolean;
  /** 当前辅助线档位（0–4） */
  aidLevel: number;
  /** 教程期间是否成功撤销过 */
  undoUsed: boolean;
}

export interface TutorialStep {
  id: string;
  title: string;
  text: string;
  hint: string;
  check(snapshot: TutorialSnapshot): boolean;
  next: string | null;
}

export const TUTORIAL_STEPS: readonly TutorialStep[] = Object.freeze([
  {
    id: 'select',
    title: '选择目标球',
    text: '按 Tab 在当前合法的目标球之间切换，瞄准线会自动指向选中球的球心。',
    hint: '按 Tab 选中一颗红球',
    check: s => s.selectedTarget != null,
    next: 'aim',
  },
  {
    id: 'aim',
    title: '瞄准与厚薄',
    text: '瞄准线对准球心是「满球」。按 Q / E 每次把接触点沿球面挪 2mm，调出厚球、薄球或擦边。',
    hint: '按 Q 或 E 微调一下厚薄（左下角有读数）',
    check: s => s.selectedTarget != null && s.thicknessAdjusted,
    next: 'spin',
  },
  {
    id: 'spin',
    title: '加塞（击球点）',
    text: '拖动左下角的塞盘，或用方向键把击球点移离中心：高杆跟进、低杆回撤、左右塞改变碰库角度。',
    hint: '把击球点移出中心（拖塞盘或按方向键）',
    check: s => Math.hypot(s.spin.x, s.spin.y) >= 0.15,
    next: 'power',
  },
  {
    id: 'power',
    title: '设定力度',
    text: '按 Z / X 调整力度预设（按住 Shift 每次 10%）。力量条上的白色刻度就是预设力度。',
    hint: '按 Z 或 X 调一下力度预设',
    check: s => s.powerAdjusted,
    next: 'shoot',
  },
  {
    id: 'shoot',
    title: '出杆',
    text: '按 Enter 直接按预设力度出杆；也可以按住左键向下拖后拉，松手出杆。球停稳后会弹出这一杆的评分。',
    hint: '按 Enter 或左键后拉出杆，等结算完成',
    check: s => s.shots >= 1 && s.scored,
    next: 'preview',
  },
  {
    id: 'preview',
    title: '走位预览',
    text: '按 L 切换辅助线档位：出球线 → 幽灵球 → 接触点放大镜 → 走位预览。第 4 档会用真实物理先算一遍母球会停在哪。',
    hint: '按 L 把辅助线切到第 4 档（走位预览）',
    check: s => s.aidLevel >= 4,
    next: 'undo',
  },
  {
    id: 'undo',
    title: '撤销上一杆',
    text: '打得不满意？按 Backspace 回到上一杆之前，球位、分数和评分记录会一起退回去。',
    hint: '按 Backspace 撤销上一杆',
    check: s => s.undoUsed,
    next: 'done',
  },
  {
    id: 'done',
    title: '教程完成',
    text: '你已经走完选球、瞄准、加塞、力度、出杆、走位预览和撤销。点「完成教程」回到普通练习，再去球形面板挑一个球形开练吧。',
    hint: '点「完成教程」退出，或点「重来」再走一遍',
    check: () => false,
    next: null,
  },
]);

export interface TutorialProgress {
  /** 当前步骤 id；null = 已结束 */
  stepId: string | null;
  skipped: boolean;
  completed: boolean;
}

export function tutorialStep(stepId: string | null): TutorialStep | null {
  if (!stepId) return null;
  return TUTORIAL_STEPS.find(s => s.id === stepId) || null;
}

export function tutorialStepIndex(stepId: string | null): number {
  return TUTORIAL_STEPS.findIndex(s => s.id === stepId);
}

export function startTutorial(): TutorialProgress {
  return { stepId: TUTORIAL_STEPS[0].id, skipped: false, completed: false };
}

/** 检查当前步骤是否完成；完成就沿 next 前进（最后一步后面是 done 步骤，不自动结束）。 */
export function evaluateTutorial(
  progress: TutorialProgress,
  snapshot: TutorialSnapshot,
): { progress: TutorialProgress; advanced: boolean } {
  const step = tutorialStep(progress.stepId);
  if (!step || progress.completed) return { progress, advanced: false };
  if (!step.check(snapshot)) return { progress, advanced: false };
  const next = step.next;
  return {
    progress: { stepId: next, skipped: false, completed: next === null },
    advanced: true,
  };
}

/** 手动「下一步」：跳到 next；在最后一步上调用等于完成教程。 */
export function manualNext(progress: TutorialProgress): TutorialProgress {
  const step = tutorialStep(progress.stepId);
  if (!step) return progress;
  if (!step.next) return finishTutorial(progress);
  return { stepId: step.next, skipped: false, completed: false };
}

/** 跳过教程（不视为完成） */
export function skipTutorial(_progress?: TutorialProgress): TutorialProgress {
  return { stepId: null, skipped: true, completed: true };
}

/** 完成教程（或点「完成教程」） */
export function finishTutorial(progress: TutorialProgress): TutorialProgress {
  if (!progress.stepId) return progress;
  return { stepId: null, skipped: false, completed: true };
}

export function restartTutorial(): TutorialProgress {
  return startTutorial();
}
