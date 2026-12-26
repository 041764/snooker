/* T8 · 手动摆球编辑器：2D 俯视图上点选 / 拖动 / 添加 / 删除，应用前校验。
   纯操作（moveBall / addBall / removeBall / clampBallToTable / validateLayout / withHiddenReds）
   都在 core/drills.ts；这里只做 canvas 2D 交互与 DOM。 */

import {
  EDITOR_BALL_KINDS,
  addBall,
  clampBallToTable,
  frameForLayout,
  moveBall,
  removeBall,
  validateLayout,
  withHiddenReds,
} from '../core/drills';
import type { EditorBallKind } from '../core/drills';
import { KIND_LABEL } from '../core/rules';
import { BALL_R, COLOURS, HALF_L, HALF_W, T } from '../core/table';
import type { BallLayout } from '../core/table';
import { fitTransform, renderMap2D } from '../view/map2d';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

const clone = (bs: readonly BallLayout[]): BallLayout[] => bs.map(b => ({ ...b }));

const KIND_HEX: Record<EditorBallKind, string> = {
  cue: '#f6f3e7', red: '#b00024',
  yellow: '#f2c218', green: '#0f7a44', brown: '#6e4523', blue: '#17479e', pink: '#e887a8', black: '#0b0b0e',
};

export interface EditorHooks {
  /** 打开时取当前在台球位（只读快照） */
  snapshot(): readonly BallLayout[];
  /** 点「应用摆位」：校验通过时调用方把摆位设为练习起始摆位；返回是否成功及原因 */
  onApply(balls: readonly BallLayout[]): { ok: boolean; issues: string[] };
  /** 打开 / 关闭（关闭原因：applied 应用成功 / cancel 取消） */
  onClose(reason: 'applied' | 'cancel'): void;
  toast?(msg: string): void;
}

export interface EditorHandle {
  visible: boolean;
  open(): void;
  close(reason: 'applied' | 'cancel'): void;
  /** 键盘（input.ts 在编辑器打开时调用）：返回 true 表示已处理 */
  key(e: KeyboardEvent): boolean;
  /** 每帧调用（仅可见时重绘） */
  draw(): void;
}

export function createEditor(hooks: EditorHooks): EditorHandle {
  const wrap = byId('editor');
  const canvas = byId<HTMLCanvasElement>('edcanvas');
  const paletteEl = byId('ed-palette');
  const msgEl = byId('ed-msg');
  const delBtn = byId<HTMLButtonElement>('ed-delete');
  const applyBtn = byId<HTMLButtonElement>('ed-apply');
  const cancelBtn = byId('ed-cancel');
  const resetBtn = byId('ed-reset');

  let visible = false;
  let working: BallLayout[] = [];
  let original: BallLayout[] = [];
  let selectedId: string | null = null;
  let palette: EditorBallKind = 'red';
  // pos：当前候选落点（null = 与别的球重叠，拒绝）；moved：真的拖动过（否则只是一次点选）
  let drag: { id: string; offX: number; offZ: number; pos: { x: number; z: number } | null; moved: boolean } | null = null;

  const setMsg = (s: string): void => {
    if (msgEl) { msgEl.textContent = s; msgEl.classList.toggle('bad', !!s && s.startsWith('✗')); }
  };

  /* ── 球盘 ── */
  const buildPalette = (): void => {
    if (!paletteEl) return;
    paletteEl.innerHTML = '';
    for (const k of EDITOR_BALL_KINDS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'edkind';
      b.dataset.kind = k;
      b.title = `选${KIND_LABEL[k]}，点台面空位添加`;
      b.innerHTML = `<i style="background:${KIND_HEX[k]}"></i>${KIND_LABEL[k]}`;
      b.addEventListener('click', e => {
        e.preventDefault();
        palette = k;
        markPalette();
        setMsg(`已选 ${KIND_LABEL[k]}：点台面空位添加`);
      });
      paletteEl.appendChild(b);
    }
    markPalette();
  };
  const markPalette = (): void => {
    if (!paletteEl) return;
    for (const el of Array.from(paletteEl.querySelectorAll<HTMLButtonElement>('.edkind'))) {
      el.classList.toggle('on', el.dataset.kind === palette);
    }
  };
  const markButtons = (): void => {
    if (delBtn) {
      const canDel = !!selectedId && selectedId !== 'cue';
      delBtn.disabled = !canDel;
      delBtn.title = selectedId === 'cue' ? '母球不能删除' : '';
    }
    if (applyBtn) applyBtn.disabled = working.length === 0;
  };

  /* ── 坐标换算：画布 CSS 像素 → 台面毫米（与 map2d 的 fitTransform 同一套边距） ── */
  const toWorld = (e: PointerEvent): { x: number; z: number } | null => {
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    const tf = fitTransform(r.width, r.height, Math.max(8, Math.min(r.width, r.height) * 0.03));
    return { x: (e.clientX - r.left - tf.cx) / tf.scale, z: (e.clientY - r.top - tf.cy) / tf.scale };
  };

  /** 找指针下面的在台球（容差：球半径换算成毫米，再放宽一点方便点中） */
  const hitBall = (x: number, z: number): BallLayout | null => {
    let best: BallLayout | null = null, bestD = Infinity;
    for (const b of working) {
      const d = Math.hypot(b.x - x, b.z - z);
      if (d <= Math.max(T.ballDiameter * 0.75, BALL_R) && d < bestD) { best = b; bestD = d; }
    }
    return best;
  };

  const doDelete = (): void => {
    if (!selectedId) { setMsg('先点选一颗球'); return; }
    if (selectedId === 'cue') { setMsg('✗ 母球不能删除'); return; }
    const label = KIND_LABEL[(selectedId.split('-')[0] === 'red' ? 'red' : selectedId) as keyof typeof KIND_LABEL] || selectedId;
    working = removeBall(working, selectedId);
    selectedId = null;
    setMsg(`已删除 ${label}`);
    markButtons();
  };

  const tryAddAt = (x: number, z: number): void => {
    const next = addBall(working, palette, x, z);
    if (!next) {
      let why = '这里放不下（和别的球重叠或超出边界）';
      if (palette === 'cue' && working.some(b => b.id === 'cue')) why = '母球只能有一颗';
      else if (palette === 'red' && working.filter(b => b.kind === 'red').length >= 15) why = '红球最多 15 颗';
      else if (palette !== 'red' && palette !== 'cue' && working.some(b => b.id === palette)) why = `${KIND_LABEL[palette]}已经在台上了`;
      setMsg('✗ ' + why);
      return;
    }
    working = next;
    // 选中最新的那颗
    const added = next[next.length - 1];
    selectedId = added ? added.id : null;
    setMsg(`已添加 ${added ? KIND_LABEL[(added.kind === 'colour' ? added.id : added.kind) as keyof typeof KIND_LABEL] || added.kind : ''}`);
    markButtons();
  };

  const apply = (): void => {
    const full = withHiddenReds(working);
    const frame = frameForLayout(full);
    const check = validateLayout(full, frame);
    if (!check.ok) {
      setMsg('✗ ' + check.issues.slice(0, 3).join('；'));
      return;
    }
    const out = hooks.onApply(full);
    if (!out.ok) { setMsg('✗ ' + (out.issues[0] || '应用失败')); return; }
    close('applied');
  };

  /* ── canvas 交互 ── */
  let captured: number | null = null;
  canvas?.addEventListener('pointerdown', e => {
    if (!visible) return;
    e.preventDefault();
    const p = toWorld(e);
    if (!p) return;
    const hit = hitBall(p.x, p.z);
    if (hit) {
      selectedId = hit.id;
      drag = { id: hit.id, offX: hit.x - p.x, offZ: hit.z - p.z, pos: { x: hit.x, z: hit.z }, moved: false };
      try { canvas.setPointerCapture(e.pointerId); captured = e.pointerId; } catch { /* ignore */ }
      setMsg(`选中 ${hit.id === 'cue' ? '母球' : KIND_LABEL[(hit.kind === 'colour' ? hit.id : hit.kind) as keyof typeof KIND_LABEL] || hit.id}：拖动到空位，或按 Delete 删除`);
      markButtons();
    } else {
      // 点空白：在空位添加球盘里选中的颜色
      selectedId = null;
      tryAddAt(p.x, p.z);
    }
  });
  canvas?.addEventListener('pointermove', e => {
    if (!visible || !drag) return;
    if (e.buttons === 0) return;             // 没按着（指针捕获丢失）不移动
    const p = toWorld(e);
    if (!p) return;
    drag.moved = true;
    const raw = { x: p.x + drag.offX, z: p.z + drag.offZ };
    const c = clampBallToTable(raw.x, raw.z);
    const blocked = working.some(b => b.id !== drag!.id && Math.hypot(b.x - c.x, b.z - c.z) < T.ballDiameter - 1e-6);
    // 超出台面 → 夹回；和别的球重叠 → 不更新预览（仍显示在原位）
    drag.pos = blocked ? null : c;
  });
  const endDrag = (e: PointerEvent): void => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (captured != null && canvas?.hasPointerCapture(captured)) canvas.releasePointerCapture(captured);
    captured = null;
    if (!d.moved) return;                    // 只是点选，没拖动
    if (!d.pos) { if (e.type === 'pointerup') setMsg('✗ 这里放不下（和别的球重叠），球留在原位'); return; }
    const moved = moveBall(working, d.id, d.pos.x, d.pos.z);
    if (moved) {
      working = moved;
      setMsg(`已移动 ${d.id === 'cue' ? '母球' : d.id}`);
    }
  };
  canvas?.addEventListener('pointerup', endDrag);
  canvas?.addEventListener('pointercancel', endDrag);

  /* ── 按钮 ── */
  delBtn?.addEventListener('click', e => { e.preventDefault(); doDelete(); });
  applyBtn?.addEventListener('click', e => { e.preventDefault(); apply(); });
  cancelBtn?.addEventListener('click', e => { e.preventDefault(); close('cancel'); });
  byId('ed-cancel-x')?.addEventListener('click', e => { e.preventDefault(); close('cancel'); });
  resetBtn?.addEventListener('click', e => {
    e.preventDefault();
    working = clone(original);
    selectedId = null;
    drag = null;
    setMsg('已复原为进入编辑器时的摆位');
    markButtons();
  });

  function open(): void {
    if (visible) return;
    original = clone(hooks.snapshot().filter(b => b.onTable !== false));
    working = clone(original);
    selectedId = null;
    drag = null;
    visible = true;
    wrap?.classList.add('show');
    setMsg('点球选中并拖动；点空白处按球盘添加；Delete 删除选中球；Enter 应用，Esc 取消');
    markButtons();
    draw();
    if (document.pointerLockElement) document.exitPointerLock?.();
  }

  function close(reason: 'applied' | 'cancel'): void {
    if (!visible) return;
    visible = false;
    drag = null;
    selectedId = null;
    wrap?.classList.remove('show');
    hooks.onClose(reason);
  }

  function draw(): void {
    if (!visible || !canvas) return;
    const r = canvas.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;

    // 拖动预览：把拖动的球临时画到候选位置（合法位置）
    const dragging = !!drag && drag.moved;
    let viewBalls: BallLayout[] = working;
    if (dragging && drag && drag.pos) {
      viewBalls = working.map(b => (b.id === drag!.id ? { ...b, x: drag!.pos!.x, z: drag!.pos!.z } : b));
    }
    const legal = selectedId ? new Set([selectedId]) : null;
    const selBalls = dragging && drag ? drag.id : selectedId;
    renderMap2D(canvas, {
      balls: viewBalls,
      legalIds: legal,
      selectedId: selBalls,
      width: r.width,
      height: r.height,
      caption: dragging
        ? (drag && drag.pos ? '拖动中 · 松手落位' : '此处放不下（重叠）')
        : '点选 / 拖动 · 空白处添加 · Delete 删除',
    });

    // 袋口禁区提示 & 选中环（drawMap2D 的环只在 legalIds 命中时画；拖动时画一条虚线连回原位）
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const tf = fitTransform(r.width, r.height, Math.max(8, Math.min(r.width, r.height) * 0.03));
    if (dragging && drag && drag.pos) {
      const orig = working.find(b => b.id === drag!.id);
      if (orig) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(127,212,255,0.8)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(tf.sx(orig.x), tf.sy(orig.z));
        ctx.lineTo(tf.sx(drag.pos.x), tf.sy(drag.pos.z));
        ctx.stroke();
        ctx.restore();
      }
    }
    // 选中球外圈加一圈亮环（未拖动时 drawMap2D 已画；补一圈更醒目）
    const sel = viewBalls.find(b => b.id === (dragging && drag ? drag.id : selectedId));
    if (sel) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(tf.sx(sel.x), tf.sy(sel.z), Math.max(6, BALL_R * tf.scale * 1.5), 0, Math.PI * 2);
      ctx.strokeStyle = '#7fd4ff';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }
    // 画布左下角的小图例：放球盘里的颜色（提示当前选中颜色）
    ctx.save();
    ctx.fillStyle = KIND_HEX[palette];
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(20, r.height - 20, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  buildPalette();

  return {
    get visible() { return visible; },
    open, close, draw,
    key(e: KeyboardEvent): boolean {
      if (!visible) return false;
      // 让浏览器里的按钮焦点 / 输入框不吞键：编辑器开着时键盘归编辑器
      if (e.key === 'Escape') { e.preventDefault(); close('cancel'); return true; }
      if (e.key === 'Enter') { e.preventDefault(); apply(); return true; }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); doDelete(); return true; }
      if (e.key === 'Tab') { e.preventDefault(); return true; }
      return false;
    },
  };
}

/** canvas 尺寸：随窗口变化由 draw() 每次量取，CSS 负责 aspect-ratio */
export const EDITOR_COLOURS = COLOURS;
export const EDITOR_TABLE = { HALF_L, HALF_W };
