/* T8 · 训练球形面板：列出所有球形 + 新手教程入口 + 手动摆球入口。
   每张卡片带一个 2D 预览缩略图（复用 view/map2d 的 fitTransform / 球色）。
   会话动作（切球形 / 开教程 / 开编辑器）通过回调注入，本模块只管 DOM。 */

import { DRILLS, DRILL_CATEGORY_LABEL, TUTORIAL_DRILL } from '../core/drills';
import type { DrillDef } from '../core/drills';
import { fitTransform, ballColour } from '../view/map2d';
import type { Ctx2DLike, MapTransform } from '../view/map2d';
import { BALL_R, HALF_L, HALF_W, POCKETS } from '../core/table';
import type { BallLayout } from '../core/table';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

const THUMB_W = 168, THUMB_H = 96;

/** 在缩略 canvas 上画台呢 + 在台球（只画球，不画辅助线） */
export function drawDrillThumb(canvas: HTMLCanvasElement, balls: readonly BallLayout[]): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(THUMB_W * dpr);
  canvas.height = Math.round(THUMB_H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const c = ctx as unknown as Ctx2DLike;
  const tf: MapTransform = fitTransform(THUMB_W, THUMB_H, 5);
  c.fillStyle = '#0b1218';
  c.fillRect(0, 0, THUMB_W, THUMB_H);
  // 木框 + 台呢
  const fx0 = tf.sx(-HALF_L - 60), fx1 = tf.sx(HALF_L + 60);
  const fy0 = tf.sy(-HALF_W - 60), fy1 = tf.sy(HALF_W + 60);
  c.fillStyle = '#4d2c15';
  c.fillRect(fx0, fy0, fx1 - fx0, fy1 - fy0);
  const bx0 = tf.sx(-HALF_L), bx1 = tf.sx(HALF_L), by0 = tf.sy(-HALF_W), by1 = tf.sy(HALF_W);
  c.fillStyle = '#0a5a3d';
  c.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
  // 袋口
  c.fillStyle = '#05070a';
  for (const p of POCKETS) {
    c.beginPath();
    c.arc(tf.sx(p.x), tf.sy(p.z), Math.max(1.5, p.r * tf.scale), 0, Math.PI * 2);
    c.fill();
  }
  // 球（母球最后画）
  const on = balls.filter(b => b.onTable !== false);
  const ordered = [...on.filter(b => b.id !== 'cue'), ...on.filter(b => b.id === 'cue')];
  const r = Math.max(1.6, BALL_R * tf.scale);
  for (const b of ordered) {
    c.beginPath();
    c.arc(tf.sx(b.x), tf.sy(b.z), r, 0, Math.PI * 2);
    c.fillStyle = ballColour(b);
    c.fill();
    c.strokeStyle = b.id === 'cue' ? '#8b8574' : 'rgba(0,0,0,0.55)';
    c.lineWidth = 0.8;
    c.stroke();
  }
}

export interface DrillPanelHooks {
  /** 选中某个球形（应用并重置分数） */
  onPickDrill(d: DrillDef): void;
  /** 进入新手教程 */
  onTutorial(): void;
  /** 打开手动摆球编辑器 */
  onEdit(): void;
  /** 面板开关变化（input.ts 用来知道弹层是否占用键盘） */
  onToggle?(on: boolean): void;
}

export interface DrillPanelHandle {
  visible: boolean;
  open(): void;
  close(): void;
  toggle(): boolean;
  /** 当前球形 id（高亮用） */
  setCurrent(drillId: string | null): void;
}

/** 初始化球形面板。需要在 index.html 里有 #drillpanel / #dp-list 等节点。 */
export function createDrillPanel(hooks: DrillPanelHooks): DrillPanelHandle {
  const wrap = byId('drillpanel');
  const list = byId('dp-list');
  let visible = false;
  let currentId: string | null = null;

  const items: DrillDef[] = [...DRILLS, TUTORIAL_DRILL];

  const build = (): void => {
    if (!list) return;
    list.innerHTML = '';
    for (const d of items) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'dpcard' + (d.id === 'tutorial' ? ' dpspecial' : '');
      card.dataset.drill = d.id;
      card.title = d.description;
      const thumb = document.createElement('canvas');
      thumb.className = 'dpthumb';
      thumb.width = THUMB_W;
      thumb.height = THUMB_H;
      const built = d.build();
      drawDrillThumb(thumb, built.balls);
      const body = document.createElement('span');
      body.className = 'dpbody';
      const onTable = built.balls.filter(b => b.onTable !== false && b.kind === 'red').length;
      const cat = d.id === 'tutorial' ? '教学' : DRILL_CATEGORY_LABEL[d.category];
      body.innerHTML = `<span class="dpname">${d.label}</span>`
        + `<span class="dpmeta">${cat} · ${onTable} 红</span>`
        + `<span class="dpdesc">${d.description}</span>`;
      card.append(thumb, body);
      card.addEventListener('click', e => {
        e.preventDefault();
        if (d.id === 'tutorial') {
          close();
          hooks.onTutorial();
        } else {
          hooks.onPickDrill(d);
          close();
        }
      });
      list.appendChild(card);
    }
    markCurrent();
  };

  const markCurrent = (): void => {
    if (!list) return;
    for (const el of Array.from(list.querySelectorAll<HTMLButtonElement>('.dpcard'))) {
      el.classList.toggle('on', el.dataset.drill === currentId);
    }
  };

  const open = (): void => {
    visible = true;
    wrap?.classList.add('show');
    markCurrent();
    hooks.onToggle?.(true);
  };
  const close = (): void => {
    visible = false;
    wrap?.classList.remove('show');
    hooks.onToggle?.(false);
  };
  const toggle = (): boolean => {
    if (visible) close();
    else open();
    return visible;
  };

  build();
  byId('dp-close')?.addEventListener('click', e => { e.preventDefault(); close(); });
  wrap?.addEventListener('pointerdown', e => { if (e.target === wrap) close(); });
  byId('dp-tutorial')?.addEventListener('click', e => { e.preventDefault(); close(); hooks.onTutorial(); });
  byId('dp-edit')?.addEventListener('click', e => { e.preventDefault(); close(); hooks.onEdit(); });

  return {
    get visible() { return visible; },
    open, close, toggle,
    setCurrent(id: string | null): void { currentId = id; markCurrent(); },
  };
}
