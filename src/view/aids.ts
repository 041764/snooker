/* 辅助线 / 接触点放大镜 / 走位预览的 3D 绘制（独立于场景主体，方便 T4 重写视图时原样挂回）。
   几何与显示条件全部来自 core/preview.ts 的纯函数；这里只负责把结果变成 three.js 对象：
     - 辅助线（第 1 档起）：杆指方向线（暖色）+ 实际出球方向线（绿色，含 squirt）
     - 幽灵球 + 目标球出射方向（第 2 档起）
     - 接触点放大镜（第 3 档起，瞄准线上有球才显示）：独立窄视场相机俯视接触瞬间，右下角 240px 小窗
     - 走位预览（第 4 档起）：母球 / 第一目标球用有宽度的带子，停点画环、进袋在袋口画绿环、
       其它被打动的球细带淡色。一次 simulateShot 约 5–10ms，所以签名变化后防抖 PREVIEW_DEBOUNCE_MS 才重算。 */

import * as THREE from 'three';
import { BALL_R } from '../core/table';
import type { BallLayout, Vec2 } from '../core/table';
import type { Shot } from '../core/physics';
import {
  AID_LEVELS,
  GHOST_LEVEL,
  LINE_LEVEL,
  MAGNIFIER,
  PREVIEW_DEBOUNCE_MS,
  PREVIEW_LEVEL,
  PREVIEW_MIN_MOVE_MM,
  aimGuide,
  magnifierPose,
  previewShot,
  previewSignature,
  shouldShowMagnifier,
} from '../core/preview';
import type { AimGuide, PreviewShot } from '../core/preview';
import { m } from './units';
import { makeLineTexture } from './textures';

export { AID_LEVELS };

/* ── 小工具 ─────────────────────────────────────────────── */

const flatTorus = (radiusMm: number, tubeMm: number, color: number, opacity: number): any => {
  const mesh = new THREE.Mesh(
    new THREE.TorusGeometry(m(radiusMm), m(tubeMm), 6, 40),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.visible = false;
  mesh.frustumCulled = false;
  return mesh;
};

let lineTex: any = null;
/** 带描边的管状线：用径向渐变贴图做「亮芯 + 深色边」，在亮/暗台呢上都读得出 */
const lineMesh = (color: number): any => {
  if (!lineTex) lineTex = makeLineTexture();
  const geo = new THREE.CylinderGeometry(m(2.3), m(2.3), 1, 8, 1, true);
  // 圆柱 UV：u 绕圆周，v 沿长度；翻转使贴图亮芯在圆周中央
  const uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setX(i, 1 - uv.getX(i));
  uv.needsUpdate = true;
  const mat = new THREE.MeshBasicMaterial({
    color, map: lineTex, transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  return mesh;
};

const _lineUp = new THREE.Vector3(0, 1, 0);
const _lineDir = new THREE.Vector3();
/** 把一根单位高（高 1、半径 1.1mm）的圆柱从 from 摆到 to（毫米） */
function placeLine(mesh: any, from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): void {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const len = Math.hypot(dx, dy, dz) || 1;
  _lineDir.set(dx / len, dy / len, dz / len);
  mesh.quaternion.setFromUnitVectors(_lineUp, _lineDir);
  mesh.position.set((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
  mesh.scale.set(1, len, 1);
}

/** 沿路径铺一条有宽度的带子（WebGL 的 Line 只有 1px，在暗台呢上看不清） */
export function ribbonGeometry(pts: readonly Vec2[] | null | undefined, halfWMm: number, yMm: number): any {
  if (!pts || pts.length < 2) return null;
  const n = pts.length;
  const pos = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    let dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    const nx = -dz * halfWMm, nz = dx * halfWMm;
    pos[i * 6] = m(pts[i].x + nx); pos[i * 6 + 1] = m(yMm); pos[i * 6 + 2] = m(pts[i].z + nz);
    pos[i * 6 + 3] = m(pts[i].x - nx); pos[i * 6 + 4] = m(yMm); pos[i * 6 + 5] = m(pts[i].z - nz);
  }
  const idx: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1;
    idx.push(a, b, c, b, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

/* ── 辅助线组（第 1–2 档）──────────────────────────────── */

export interface AimLineGroup {
  axis: any;          // 杆指方向线（暖色）
  shot: any;          // 实际出球方向线（绿色，含 squirt）
  ghost: any;         // 幽灵球圈
  depart: any;        // 目标球出射方向示意线
}

export function buildAimLines(): AimLineGroup {
  const ghost = flatTorus(BALL_R, 1.4, 0xffd166, 0.85);
  return {
    axis: lineMesh(0xffe2a8),
    shot: lineMesh(0x4be0a8),
    ghost,
    depart: lineMesh(0xffd166),
  };
}

/**
 * 每帧刷新辅助线。level 0 全隐；≥1 两条出球线；≥2 幽灵球 + 目标球出射方向。
 * guide 为 null（没在瞄准 / 母球不在台）时整组隐藏。
 */
export function updateAimLinesInto(group: AimLineGroup, guide: AimGuide | null, cue: Vec2 | null, level: number): void {
  const show = !!guide && !!cue && level >= LINE_LEVEL;
  group.axis.visible = show;
  group.shot.visible = show;
  if (!show || !guide || !cue) {
    group.ghost.visible = false;
    group.depart.visible = false;
    return;
  }

  // 两条线起点都在母球中心，高度错开 0.3mm 避开 z-fighting
  const ya = m(BALL_R + 0.9);
  const ys = m(BALL_R + 0.6);
  const ax = m(cue.x), az = m(cue.z);
  const aimDx = guide.aim.dist / Math.max(1, Math.hypot(guide.aimDir.x, guide.aimDir.z));
  const shotDx = guide.shot.dist / Math.max(1, Math.hypot(guide.shotDir.x, guide.shotDir.z));

  placeLine(group.axis,
    { x: ax + m(guide.aimDir.x * BALL_R), y: ya, z: az + m(guide.aimDir.z * BALL_R) },
    { x: ax + m(guide.aimDir.x * aimDx), y: ya, z: az + m(guide.aimDir.z * aimDx) });
  placeLine(group.shot,
    { x: ax + m(guide.shotDir.x * BALL_R), y: ys, z: az + m(guide.shotDir.z * BALL_R) },
    { x: ax + m(guide.shotDir.x * shotDx), y: ys, z: az + m(guide.shotDir.z * shotDx) });

  const showGhost = level >= GHOST_LEVEL && !!guide.ghost && !!guide.targetPos && !!guide.depart;
  if (showGhost) {
    const g = guide.ghost!;
    const p = guide.targetPos!;
    const d = guide.depart!;
    group.ghost.position.set(m(g.x), m(BALL_R + 0.4), m(g.z));
    group.ghost.visible = true;
    placeLine(group.depart,
      { x: m(p.x), y: m(BALL_R + 0.4), z: m(p.z) },
      { x: m(d.to.x), y: m(BALL_R + 0.4), z: m(d.to.z) });
    group.depart.visible = true;
  } else {
    group.ghost.visible = false;
    group.depart.visible = false;
  }
}

/* ── 接触点放大镜（第 3 档）────────────────────────────── */

/**
 * 放大镜：一台独立窄视场相机 + 右下角取景框（#magframe）。
 * 只在第 3/4 档且瞄准线上有球时显示；从正上方俯视「母球撞上目标球」那一刻，
 * 画面上方 = 实际出球方向，与看台面方向一致。渲染在 renderStage 之后单独跑一次（见 renderMagnifier）。
 */
export class MagnifierOverlay {
  readonly cam: any;
  visible = false;
  private frameEl: HTMLElement | null;

  constructor(frameEl?: HTMLElement | null) {
    this.cam = new THREE.PerspectiveCamera(MAGNIFIER.fov, 1, 0.02, 4);
    this.frameEl = frameEl !== undefined ? frameEl : (typeof document !== 'undefined' ? document.getElementById('magframe') : null);
  }

  /** 每帧调用：按档位与辅助线几何决定显隐与取景 */
  update(level: number, guide: AimGuide | null): void {
    const on = !!guide && shouldShowMagnifier(level, guide.shot) && guide.ghost != null;
    const pose = on && guide ? magnifierPose(guide) : null;
    this.visible = !!pose;
    this.frameEl?.classList.toggle('show', this.visible);
    if (!pose) return;
    this.cam.position.set(m(pose.center.x), m(pose.height), m(pose.center.z));
    // three 的相机 up 是 (x, 世界 up, z)：俯视时把 up 指向画面「上方」= 出球方向
    this.cam.up.set(pose.up.x, 0, pose.up.z);
    this.cam.lookAt(m(pose.center.x), m(BALL_R), m(pose.center.z));
  }

  /** 把放大镜画面画到右下角小窗（three 的 viewport 原点在左下） */
  render(renderer: any, scene: any): void {
    if (!this.visible) return;
    const vw = renderer.domElement?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 0);
    const vh = renderer.domElement?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0);
    if (!vw || !vh) return;
    const w = MAGNIFIER.size, h = MAGNIFIER.size, mg = MAGNIFIER.margin;
    const x = vw - w - mg;
    const y = mg;
    renderer.setScissorTest(true);
    renderer.setViewport(x, y, w, h);
    renderer.setScissor(x, y, w, h);
    renderer.render(scene, this.cam);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, vw, vh);
  }
}

/* ── 走位预览（第 4 档）────────────────────────────────── */

export class PreviewOverlay {
  /** 最近一次算出的预览结果（2D 图与调试可读） */
  res: PreviewShot | null = null;
  readonly cueMesh: any;
  readonly objMesh: any;
  readonly endRing: any;
  readonly potMark: any;
  readonly others: any[] = [];
  private sig = '';
  private lastChange = 0;
  private dirty = false;
  private readonly delayMs: number;

  constructor(scene: any, maxOthers: number, delayMs: number = PREVIEW_DEBOUNCE_MS) {
    this.delayMs = delayMs;
    const mk = (color: number, opacity: number): any => {
      const mesh = new THREE.Mesh(
        new THREE.BufferGeometry(),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false }),
      );
      mesh.visible = false;
      mesh.frustumCulled = false;
      scene.add(mesh);
      return mesh;
    };
    this.cueMesh = mk(0x7fd4ff, 0.5);
    this.objMesh = mk(0xffd166, 0.5);
    this.endRing = flatTorus(BALL_R, 1.6, 0x7fd4ff, 0.9);
    this.potMark = flatTorus(BALL_R, 1.6, 0x6bff9a, 0.95);
    scene.add(this.endRing, this.potMark);
    for (let i = 0; i < maxOthers; i++) this.others.push(mk(0x9fb4c4, 0.28));
  }

  /** 隐藏全部预览几何（关掉第 4 档 / 出杆中 / 母球不在台） */
  hide(): void {
    this.cueMesh.visible = false;
    this.objMesh.visible = false;
    this.endRing.visible = false;
    this.potMark.visible = false;
    for (const m of this.others) m.visible = false;
    this.sig = '';
    this.dirty = false;
  }

  /**
   * 每帧调用（now = performance.now()）。level < 4 / 不在瞄准态 / 母球不在台 → 隐藏。
   * 签名（瞄准·力度·塞·抬杆·母球位置·台面摆位）变化后先记 lastChange，等 delayMs 无人再变才重算；
   * 重算直接调 previewShot（真实物理 simulateShot），与真正出杆同一函数。
   */
  update(
    level: number,
    now: number,
    cue: Vec2 | null,
    balls: readonly BallLayout[],
    shot: Shot,
  ): boolean {
    const on = level >= PREVIEW_LEVEL && !!cue && cue !== null;
    if (!on || !cue) { this.hide(); return false; }

    const sig = previewSignature(shot, cue, balls);
    if (sig !== this.sig) {
      this.sig = sig;
      this.lastChange = now;
      this.dirty = true;
    }
    if (!this.dirty || now - this.lastChange < this.delayMs) return false;
    this.dirty = false;

    let pv: PreviewShot;
    try {
      pv = previewShot(balls, shot, { minMoveMm: PREVIEW_MIN_MOVE_MM });
    } catch {
      this.hide();
      return false;
    }
    this.res = pv;
    this.paint(pv);
    return true;
  }

  /** 立即重算并重画（测试与首帧用；跳过防抖） */
  forceUpdate(level: number, now: number, cue: Vec2 | null, balls: readonly BallLayout[], shot: Shot): boolean {
    this.sig = '';
    this.dirty = true;
    this.lastChange = now - this.delayMs - 1;
    return this.update(level, now, cue, balls, shot);
  }

  private paint(pv: PreviewShot): void {
    const y = BALL_R + 1.4;
    const apply = (mesh: any, pts: readonly Vec2[] | null | undefined, halfW: number): void => {
      const g = ribbonGeometry(pts, halfW, y);
      mesh.geometry.dispose();
      if (!g) { mesh.geometry = new THREE.BufferGeometry(); mesh.visible = false; return; }
      mesh.geometry = g;
      mesh.visible = true;
    };

    apply(this.cueMesh, pv.cue?.points ?? null, 2.2);
    apply(this.objMesh, pv.target?.points ?? null, 2.2);

    // 母球最终停在哪
    this.endRing.visible = !!pv.cueStop;
    if (pv.cueStop) this.endRing.position.set(m(pv.cueStop.x), m(1.6), m(pv.cueStop.z));

    // 目标球进袋：在**袋口**画一个绿环
    const targetPot = pv.targetPotted ? pv.potted.find(p => p.id === pv.target?.id) : undefined;
    this.potMark.visible = !!targetPot;
    if (targetPot) this.potMark.position.set(m(targetPot.x), m(2.2), m(targetPot.z));

    // 其它被打动的球（开球时十几条），动得少的不要
    let k = 0;
    for (const tr of pv.others) {
      const mesh = this.others[k];
      if (!mesh) break;
      apply(mesh, tr.points, 1.3);
      k++;
    }
    for (; k < this.others.length; k++) this.others[k].visible = false;
  }

  /** 调试/测试读：当前画了几条「其它球」带子、各角色是否可见 */
  snapshot(): {
    visible: boolean;
    cueVisible: boolean;
    objVisible: boolean;
    endRingVisible: boolean;
    potMarkVisible: boolean;
    potMark: { x: number; z: number } | null;
    othersVisible: number;
  } {
    return {
      visible: this.cueMesh.visible || this.objMesh.visible || this.others.some((m: any) => m.visible),
      cueVisible: this.cueMesh.visible,
      objVisible: this.objMesh.visible,
      endRingVisible: this.endRing.visible,
      potMarkVisible: this.potMark.visible,
      potMark: this.potMark.visible ? { x: this.potMark.position.x * 1000, z: this.potMark.position.z * 1000 } : null,
      othersVisible: this.others.filter((m: any) => m.visible).length,
    };
  }
}

/* ── 统一入口（renderStage 之后调用 renderMagnifier）──────── */

export interface AidScene {
  aimLines: AimLineGroup;
  magnifier: MagnifierOverlay;
  preview: PreviewOverlay;
}

/**
 * 每帧刷新全部辅助：辅助线 + 放大镜 + 走位预览。
 * 输入全部显式传入（不读 store / aim 全局），让 T4 的相机与视图重写只需保住这一个调用。
 */
export function updateAids(
  aids: AidScene,
  o: {
    level: number;
    aiming: boolean;
    now: number;
    cue: BallLayout | null;
    balls: readonly BallLayout[];
    shot: Shot;
    yaw: number;
    spin: { x: number; y: number };
    elevation: number;
  },
): void {
  const cue = o.aiming && o.cue && o.cue.onTable !== false ? o.cue : null;
  const guide: AimGuide | null = cue
    ? aimGuide(cue, o.yaw, o.balls, { spin: o.spin, elevation: o.elevation })
    : null;
  updateAimLinesInto(aids.aimLines, guide, cue, o.level);
  aids.magnifier.update(o.level, guide);
  if (o.aiming && cue && (o.shot.power ?? 0) > 0) {
    aids.preview.update(o.level, o.now, cue, o.balls, o.shot);
  } else {
    aids.preview.hide();
  }
}

