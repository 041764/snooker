/* 出杆评分卡（DOM）与 2D 全台俯视图的显示控制（DOM + 每帧重绘）。
   纯逻辑在 core/score.ts 与 scorecard-pure.ts；这里只碰 DOM 与 canvas 2D。 */

import { drawMap2D, renderMap2D, DEFAULT_MAP_CAPTION } from '../view/map2d';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

/* ── 出杆评分卡 ─────────────────────────────────────────── */

let hideTimer = 0;
let cardVisible = false;

export interface ScoreCardView {
  grade: string;
  gradeClass: string;
  score: number;
  lines: { key: string; label: string; value: string; tone: string }[];
  history: string;       // 练习模式历史摘要；空串不显示
}

/** 显示一杆的评分卡（4.5 秒后自动淡出；点 × 或按 C 以外任意键立即关，见 ui/input 的 dismiss） */
export function showShotScore(v: ScoreCardView): void {
  const card = byId('shotscore');
  if (!card) return;
  clearTimeout(hideTimer);
  const gradeEl = byId('ss-grade');
  const scoreEl = byId('ss-score');
  const rows = byId('ss-rows');
  const hist = byId('ss-hist');
  if (gradeEl) { gradeEl.textContent = v.grade; gradeEl.className = `grade ${v.gradeClass}`; }
  if (scoreEl) scoreEl.textContent = v.score.toFixed(1);
  if (rows) {
    rows.innerHTML = v.lines.map(l => (
      `<div class="ssrow ${l.tone}"><span class="k">${l.label}</span><span class="v">${l.value}</span></div>`
    )).join('');
  }
  if (hist) {
    hist.textContent = v.history;
    hist.style.display = v.history ? '' : 'none';
  }
  card.classList.add('show');
  cardVisible = true;
  hideTimer = window.setTimeout(() => hideShotScore(), 4500);
}

export function hideShotScore(): void {
  clearTimeout(hideTimer);
  const card = byId('shotscore');
  if (card) card.classList.remove('show');
  cardVisible = false;
}

export const shotScoreShown = (): boolean => cardVisible;

/* ── 2D 全台俯视图 ─────────────────────────────────────── */

export interface Map2DHandle {
  visible: boolean;
  /** 进入 2D（或尺寸变化）时调用：同步 canvas 尺寸 */
  resize(): void;
  setVisible(on: boolean): void;
  toggle(): boolean;
}

/** 初始化 2D 地图容器：#map2d 里放一个 canvas；#mapbtn 是切换按钮（定位在左下 HUD 上方，避开右下放大镜） */
export function createMap2DHost(toggle: () => void): Map2DHandle {
  const wrap = byId('map2d');
  const canvas = byId<HTMLCanvasElement>('mapcanvas');
  const btn = byId('mapbtn');

  const host: Map2DHandle = {
    visible: false,
    resize(): void {
      if (!wrap || !canvas) return;
      // 以 canvas 自己的 CSS 尺寸为准（wrap 是整屏覆盖层，量它会得到视口尺寸）
      const r = canvas.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pw = Math.round(r.width * dpr), ph = Math.round(r.height * dpr);
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
    },
    setVisible(on: boolean): void {
      host.visible = on;
      wrap?.classList.toggle('show', on);
      btn?.classList.toggle('on', on);
      document.body.classList.toggle('map2d-on', on);
      if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) host.resize();
    },
    toggle(): boolean {
      host.setVisible(!host.visible);
      return host.visible;
    },
  };

  // 按钮点击 = 切换（与 T 键调同一个 toggle 回调）
  if (btn) btn.addEventListener('click', e => { e.preventDefault(); toggle(); });
  return host;
}

export interface Map2DHost {
  visible: boolean;
  resize(): void;
}

export interface MapFrame {
  balls: readonly import('../core/table').BallLayout[];
  guide: import('../core/preview').AimGuide | null;
  preview: import('../core/preview').PreviewShot | null;
  legalIds: ReadonlySet<string> | null;
  selectedId: string | null;
  yaw: number | null;
  placingCue: boolean;
}

/** 每帧调用（仅在 host.visible 时真正画）：重画 2D 全台图。 */
export function drawMapFrame(host: Map2DHost, f: MapFrame): void {
  if (!host.visible) return;
  const canvas = byId<HTMLCanvasElement>('mapcanvas');
  if (!canvas) return;
  const r = canvas.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return;
  renderMap2D(canvas, {
    balls: f.balls,
    guide: f.guide,
    preview: f.preview,
    legalIds: f.legalIds,
    selectedId: f.selectedId,
    yaw: f.yaw,
    placingCue: f.placingCue,
    width: r.width,
    height: r.height,
    caption: DEFAULT_MAP_CAPTION,
  });
}

/** 测试用：直接画到给定 ctx（不经 canvas 元素） */
export function drawMapTo(ctx: Parameters<typeof drawMap2D>[0], f: MapFrame, width: number, height: number): void {
  drawMap2D(ctx, {
    balls: f.balls,
    guide: f.guide,
    preview: f.preview,
    legalIds: f.legalIds,
    selectedId: f.selectedId,
    yaw: f.yaw,
    placingCue: f.placingCue,
    width,
    height,
    caption: DEFAULT_MAP_CAPTION,
  });
}
