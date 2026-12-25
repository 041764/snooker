/* 06 · 场景装配 —— T4 重写：3D 球房（hall.ts）+ 球台（table.ts）+ 灯光/阴影 + 球杆 + 辅助线 + 球。
   createStage(canvas) 建好 three.js 场景与 22 颗球/球杆/辅助线/高亮环；
   其余导出函数每帧或状态变化时刷新球位、回放、球杆与相机（相机经 camera.ts 缓动）。 */

import * as THREE from 'three';
import {
  BALL_R,
  HALF_L,
  HALF_W,
  POCKETS,
  T,
  initialLayout,
} from '../core/table';
import type { BallLayout } from '../core/table';
import type { ShotResult } from '../core/physics';
import { U, m } from './units';
import {
  makeClothMaps,
  makeEnvTexture,
  makeLineTexture,
  makeMapleTexture,
} from './textures';
import { CLAMP, CAM, currentPose, firstHit, rightOf, tipOffsetMm } from './rig';
import { createCameraCtl } from './camera';
import type { CameraCtl } from './camera';
import { ROOM, buildHall } from './hall';
import { BALL_GEOM, buildTable, makeBallMaterial, viewHexFor } from './table';
import { shotDirection } from '../core/physics';

const LAMP_BASE_INTENSITY = 34;

/* ── 球杆：真实尺寸的四段式（皮头 / 先角 / 前节 / 后把），全长 1450mm ── */
export const CUE = Object.freeze({
  length: 1450,
  tipDia: 9.5,
  ferruleDia: 10,
  shaftButtDia: 18,
  buttDia: 29,
  tipLen: 10,
  ferruleLen: 12,
  shaftLen: 950,
  buttLen: 478,          // 10 + 12 + 950 + 478 = 1450
  gap: 2,                // 皮头与球面的间隙（mm）
});

function buildCue(): any {
  const group = new THREE.Group();
  group.matrixAutoUpdate = false;      // 位置/朝向每帧由 poseCue 直接写

  const maple = makeMapleTexture();
  const segment = (
    rStart: number, rEnd: number, len: number, y0: number, color: number, roughness: number, clearcoat: number,
    map: any = null,
  ): any => {
    const geo = new THREE.CylinderGeometry(m(rEnd), m(rStart), m(len), 28, 1, false);
    geo.translate(0, m(y0 + len / 2), 0);
    const mat = new THREE.MeshPhysicalMaterial({
      color, roughness, metalness: 0,
      clearcoat, clearcoatRoughness: 0.16, envMapIntensity: 0.9,
      map,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true;
    return mesh;
  };

  const C = CUE;
  group.add(segment(C.tipDia / 2, C.tipDia / 2, C.tipLen, 0, 0x1e4d8f, 0.86, 0.08));
  group.add(segment(C.ferruleDia / 2, C.ferruleDia / 2, C.ferruleLen, C.tipLen, 0xf4ecd8, 0.28, 0.9));
  group.add(segment(
    C.tipDia / 2, C.shaftButtDia / 2, C.shaftLen,
    C.tipLen + C.ferruleLen, 0xf0dcb6, 0.32, 0.85, maple,
  ));
  group.add(segment(
    C.shaftButtDia / 2, C.buttDia / 2, C.buttLen,
    C.tipLen + C.ferruleLen + C.shaftLen, 0x4a2418, 0.3, 0.9, maple,
  ));
  // 后把末端的乌木握把 + 一圈象牙色接箍（第一眼就能认出是斯诺克杆）
  group.add(segment(
    C.buttDia / 2 + 0.1, C.buttDia / 2 + 0.1, 150,
    C.length - 170, 0x14100e, 0.34, 0.8,
  ));
  group.add(segment(
    C.buttDia / 2 + 0.2, C.buttDia / 2 + 0.2, 14,
    C.length - 188, 0xe9dfc4, 0.3, 0.85,
  ));
  return group;
}

/* ── 辅助线：带描边的管状线，亮芯 + 深色边，在亮/暗台呢上都读得出 ── */
function makeLineMesh(rMm: number, color: number, tex: any): any {
  const geo = new THREE.CylinderGeometry(m(rMm), m(rMm), 1, 8, 1, true);
  const mat = new THREE.MeshBasicMaterial({
    color, map: tex, transparent: true, opacity: 1, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  return mesh;
}

function buildAimLines(): any {
  const tex = makeLineTexture();
  const axis = makeLineMesh(2.3, 0xfff0c0, tex);
  const shot = makeLineMesh(2.3, 0x55f0b4, tex);
  const depart = makeLineMesh(2.3, 0xffd24a, tex);
  // 幽灵球：母球撞上目标球时的球心位置，画一圈（外加一层柔光底环）
  const ghost = new THREE.Mesh(
    new THREE.TorusGeometry(m(BALL_R), m(2.0), 10, 48),
    new THREE.MeshBasicMaterial({ color: 0xffdc7a, transparent: true, opacity: 0.95, depthWrite: false }),
  );
  ghost.rotation.x = -Math.PI / 2;
  ghost.visible = false;
  ghost.frustumCulled = false;
  ghost.renderOrder = 7;
  const ghostHalo = new THREE.Mesh(
    new THREE.TorusGeometry(m(BALL_R + 4.5), m(3.6), 8, 48),
    new THREE.MeshBasicMaterial({ color: 0x1a1206, transparent: true, opacity: 0.55, depthWrite: false }),
  );
  ghostHalo.rotation.x = -Math.PI / 2;
  ghostHalo.visible = false;
  ghostHalo.frustumCulled = false;
  ghostHalo.renderOrder = 6;
  return { axis, shot, ghost, ghostHalo, depart };
}

export interface Stage {
  scene: any;
  camera: any;
  renderer: any;
  canvas: HTMLCanvasElement;
  ballMeshes: Map<string, any>;
  cueGroup: any;
  aimLines: any;
  targetRings: Map<string, any>;
  ringLegalMat: any;
  ringSelMat: any;
  camCtl: CameraCtl;
  lampSpots: any[];
  lampFade: { shade: any; glow: any; cone: any; brass: any };
}

/** 建场景。WebGL 初始化失败时由 WebGLRenderer 抛错，调用方负责兜底提示。 */
export function createStage(canvas: HTMLCanvasElement): Stage {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const camera = new THREE.PerspectiveCamera(CAM.fov, window.innerWidth / window.innerHeight, CAM.near, 60);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0a0b0d);
  scene.fog = new THREE.FogExp2(0x0b0c0e, 0.016);

  /* ── 环境反射：暖色球房 + 两盏罩灯；给球面两枚清晰高光 ── */
  const envTex = makeEnvTexture();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromEquirectangular(envTex);
  scene.environment = envRT.texture;
  envTex.dispose();
  pmrem.dispose();

  /* ── 球房与球台 ── */
  const hall = buildHall();
  scene.add(hall.group);

  const table = buildTable();
  scene.add(table.group);

  /* ── 22 颗球 ── */
  const layout = initialLayout();
  const ballGeo = BALL_GEOM();
  const ballMeshes = new Map<string, any>();
  for (const b of layout) {
    const hex = viewHexFor(b);
    const mat = makeBallMaterial(hex, b.id === 'black');
    const mesh = new THREE.Mesh(ballGeo, mat);
    mesh.position.set(m(b.x), m(BALL_R) + 0.0002, m(b.z));
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    ballMeshes.set(b.id, mesh);
  }

  /* ── 球杆（默认隐藏，出杆前才显形） ── */
  const cueGroup = buildCue();
  cueGroup.visible = false;
  scene.add(cueGroup);

  /* ── 辅助线 ── */
  const aimLines = buildAimLines();
  scene.add(aimLines.axis, aimLines.shot, aimLines.depart, aimLines.ghostHalo, aimLines.ghost);

  /* ── 目标球高亮环：合法球描一圈细环，Tab 选中的那圈更亮 ── */
  const ringGeo = new THREE.TorusGeometry(m(BALL_R + 7), m(1.4), 6, 40);
  const ringLegalMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.36, depthWrite: false });
  const ringSelMat = new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.96, depthWrite: false });
  const targetRings = new Map<string, any>();
  for (const b of layout) {
    const ring = new THREE.Mesh(ringGeo, ringLegalMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(m(b.x), m(1.2), m(b.z));
    ring.visible = false;
    ring.frustumCulled = false;
    ring.renderOrder = 5;
    scene.add(ring);
    targetRings.set(b.id, ring);
  }

  /* ── 主灯：两盏吊灯聚光（投影）+ 球房自带的半球光/补光/壁灯 ── */
  const lampSpots: any[] = [];
  for (const side of [-1, 1]) {
    const spot = new THREE.SpotLight(0xfff0d2, LAMP_BASE_INTENSITY, 0, 0.98, 0.8, 2);
    spot.position.set(side * ROOM.lampX, ROOM.lampShadeBottom - 0.06, 0);   // ROOM 已是米
    spot.castShadow = true;
    spot.shadow.mapSize.set(2048, 2048);
    spot.shadow.camera.near = 0.3;
    spot.shadow.camera.far = 4.4;
    spot.shadow.bias = -0.0006;
    spot.shadow.normalBias = 0.008;
    spot.shadow.radius = 3.5;
    const target = new THREE.Object3D();
    target.position.set(side * ROOM.lampX, 0, 0);
    scene.add(target, spot);
    spot.target = target;
    lampSpots.push(spot);
  }

  const camCtl = createCameraCtl(camera);

  return {
    scene, camera, renderer, canvas,
    ballMeshes, cueGroup, aimLines, targetRings, ringLegalMat, ringSelMat,
    camCtl, lampSpots, lampFade: hall.fade,
  };
}

/** 把台面真实球位画到网格上（毫米）。球在袋里就隐藏。 */
export function placeMeshes(stage: Stage | null | undefined, balls: readonly BallLayout[]): void {
  if (!stage) return;
  for (const b of balls) {
    const mesh = stage.ballMeshes.get(b.id);
    if (!mesh) continue;
    mesh.visible = b.onTable !== false;
    mesh.position.x = m(b.x);
    mesh.position.z = m(b.z);
  }
}

/** 回放中：按已播放毫秒数把轨迹插值画到球上。返回是否已播完。 */
export function updatePlayback(
  stage: Stage | null | undefined,
  res: ShotResult,
  tMs: number,
  clipMs: number,
): boolean {
  const n = res.track.ids.length;
  const frames = res.track.data.length / (n * 2);
  const d = res.track.data;
  const ft = tMs / res.track.frameMs;
  const f0 = CLAMP(Math.floor(ft), 0, frames - 1);
  const f1 = Math.min(frames - 1, f0 + 1);
  const k = CLAMP(ft - f0, 0, 1);

  if (stage) {
    for (let i = 0; i < n; i++) {
      const id = res.track.ids[i];
      const mesh = stage.ballMeshes.get(id);
      if (!mesh) continue;
      const o0 = (f0 * n + i) * 2, o1 = (f1 * n + i) * 2;
      mesh.position.x = m(d[o0] + (d[o1] - d[o0]) * k);
      mesh.position.z = m(d[o0 + 1] + (d[o1 + 1] - d[o0 + 1]) * k);
      const at = res.pottedAt[id];
      mesh.visible = at === undefined || tMs < at;
    }
  }
  return tMs >= (clipMs || res.durationMs);
}

/* ── 球杆摆位：杆轴平行于瞄准线、穿过母球中心，皮头与球面留 2mm；后拉时沿杆轴后退。
   加塞时整根杆平行偏移（横向 side、纵向 vertical），轴向深度取 sqrt(R²-ρ²)。 ── */
const _cueUp = new THREE.Vector3(0, 1, 0);
const _cueAxis = new THREE.Vector3();

export function poseCue(
  group: any,
  cueBall: { x: number; z: number },
  yaw: number,
  pullMm: number,
  elevationDeg: number,
  spin: { x: number; y: number },
  tipLimit: number,
): void {
  const e = (elevationDeg || 0) * Math.PI / 180;
  const d = {                                  // 杆指向：皮头 → 母球
    x: Math.cos(yaw) * Math.cos(e),
    y: -Math.sin(e),
    z: Math.sin(yaw) * Math.cos(e),
  };
  const r = rightOf(yaw);
  const s3 = { x: r.x, y: 0, z: r.z };          // 观察者右手
  const q3 = {
    x: s3.y * d.z - s3.z * d.y,
    y: s3.z * d.x - s3.x * d.z,
    z: s3.x * d.y - s3.y * d.x,
  };                                            // s × d = 杆平面内的「上」

  const off = tipOffsetMm(spin || { x: 0, y: 0 }, tipLimit);
  const rho = Math.hypot(off.side, off.vertical);
  const axial = Math.sqrt(Math.max(0, BALL_R * BALL_R - rho * rho));
  const back = axial + CUE.gap + pullMm;

  _cueAxis.set(-d.x, -d.y, -d.z).normalize();
  group.quaternion.setFromUnitVectors(_cueUp, _cueAxis);
  group.position.set(
    m(cueBall.x - d.x * back + s3.x * off.side + q3.x * off.vertical),
    m(BALL_R - d.y * back + s3.y * off.side + q3.y * off.vertical),
    m(cueBall.z - d.z * back + s3.z * off.side + q3.z * off.vertical),
  );
  group.updateMatrix();
}

/** 每帧刷新球杆：出杆中或母球不在了就隐藏。 */
export function updateCue(
  stage: Stage,
  cueBall: { x: number; z: number; onTable?: boolean } | null,
  show: boolean,
  yaw: number,
  pullMm: number,
  elevationDeg: number,
  spin: { x: number; y: number },
  tipLimit: number,
): void {
  const on = show && !!cueBall && cueBall.onTable !== false;
  stage.cueGroup.visible = on;
  if (on && cueBall) poseCue(stage.cueGroup, cueBall, yaw, pullMm, elevationDeg, spin, tipLimit);
}

/* ── 相机：把当前机位（毫米）交给缓动控制器。离散切机位（间隔多久才算）由 camera.ts 按
   目标跳变距离 + 是否连续交互来判断；出杆冻结由调用方控制是否 tick。 ── */
export function placeCamera(stage: { camera: any; camCtl?: CameraCtl }, cue: { x: number; z: number } | null | undefined): void {
  const pose = currentPose(cue);
  if (!stage.camCtl) {
    stage.camera.position.set(m(pose.eye.x), m(pose.eye.y), m(pose.eye.z));
    stage.camera.lookAt(m(pose.target.x), m(pose.target.y), m(pose.target.z));
    return;
  }
  stage.camCtl.setGoal(pose);
}

/** 每帧推进相机缓动（出杆中 / 回放中由调用方跳过，保持冻结）。 */
export function tickCamera(stage: Stage, dtSec: number): void {
  stage.camCtl.tick(dtSec);
}

/** 出杆瞬间冻结前调用：未完成的机位过渡一步到位，避免冻结在半途。 */
export function finishCamera(stage: Stage): void {
  stage.camCtl.finish();
}

/* ── 慢镜回放的轨道相机（P 键） ── */
export const replayCam = { angle: 0.6, center: { x: 0, y: BALL_R, z: 0 } };

export function placeReplayCamera(camera: any): void {
  const dist = 2600;
  const pitch = 0.62;
  const eye = {
    x: replayCam.center.x + dist * Math.cos(pitch) * Math.cos(replayCam.angle),
    y: replayCam.center.y + dist * Math.sin(pitch),
    z: replayCam.center.z + dist * Math.cos(pitch) * Math.sin(replayCam.angle),
  };
  camera.position.set(m(eye.x), m(eye.y), m(eye.z));
  camera.lookAt(m(replayCam.center.x), m(replayCam.center.y), m(replayCam.center.z));
}

export function advanceReplayCamera(dtMs: number): void {
  replayCam.angle += dtMs * 0.00022;
}

/* ── 辅助线：从母球沿出球方向一直画到第一个碰到的球或库边 ── */
const _lineUp = new THREE.Vector3(0, 1, 0);
const _lineDir = new THREE.Vector3();

function placeLine(mesh: any, from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): void {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const len = Math.hypot(dx, dy, dz) || 1;
  _lineDir.set(dx / len, dy / len, dz / len);
  mesh.quaternion.setFromUnitVectors(_lineUp, _lineDir);
  mesh.position.set((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
  // 管状线沿长度拉伸；贴图 u 绕圆周（亮芯 + 深色描边），v 沿长度走
  mesh.scale.set(1, len, 1);
}

export function updateAimLines(
  stage: Stage,
  aiming: boolean,                        // 是否在瞄准态（非出杆播放、有母球）
  cueBall: { x: number; z: number } | null,
  balls: readonly BallLayout[],
  yaw: number,
  spin: { x: number; y: number },
  elevation: number,
  level: number,
): void {
  const lines = stage.aimLines;
  const show = level >= 1 && aiming && !!cueBall;
  lines.axis.visible = show;
  lines.shot.visible = show;
  if (!show || !cueBall) {
    lines.ghost.visible = false;
    lines.ghostHalo.visible = false;
    lines.depart.visible = false;
    return;
  }

  const f = { x: Math.cos(yaw), z: Math.sin(yaw) };
  const dir = shotDirection({ yaw, spin, elevation });
  const hitAim = firstHit(cueBall, f, balls);
  const hitShot = firstHit(cueBall, dir, balls);

  // 两条线起点都在母球中心，高度错开 1mm 避开 z-fighting
  const ya = m(BALL_R + 1.1);
  const ys = m(BALL_R + 0.7);
  const ax = m(cueBall.x), az = m(cueBall.z);
  const r0 = m(BALL_R);                 // 线从母球表面起画，不穿球心（俯视下更像一条台面标线）

  placeLine(lines.axis, { x: ax + m(f.x * BALL_R), y: ya, z: az + m(f.z * BALL_R) },
    { x: ax + m(f.x * Math.max(hitAim.dist, BALL_R + 1)), y: ya, z: az + m(f.z * Math.max(hitAim.dist, BALL_R + 1)) });
  // shot 线与 axis 线重合时只留亮一点的那条（避免两根管叠出双描边）
  lines.shot.visible = Math.hypot(dir.x - f.x, dir.z - f.z) > 0.004;
  if (lines.shot.visible) {
    placeLine(lines.shot, { x: ax + m(dir.x * r0), y: ys, z: az + m(dir.z * r0) },
      { x: ax + m(dir.x * Math.max(hitShot.dist, BALL_R + 1)), y: ys, z: az + m(dir.z * Math.max(hitShot.dist, BALL_R + 1)) });
  }

  // 幽灵球（等级 2）：接触时的母球位置 + 目标球出射方向
  const obj = hitShot.ballId ? balls.find(b => b.id === hitShot.ballId) : null;
  if (level >= 2 && obj) {
    const gx = cueBall.x + dir.x * hitShot.dist;
    const gz = cueBall.z + dir.z * hitShot.dist;
    lines.ghost.position.set(m(gx), m(BALL_R + 0.5), m(gz));
    lines.ghost.visible = true;
    lines.ghostHalo.position.set(m(gx), m(BALL_R + 0.49), m(gz));
    lines.ghostHalo.visible = true;

    const dx = obj.x - gx, dz = obj.z - gz;
    const len = Math.hypot(dx, dz) || 1;
    const DEP = 320;                                    // mm
    placeLine(lines.depart,
      { x: m(obj.x), y: m(BALL_R + 0.45), z: m(obj.z) },
      { x: m(obj.x + (dx / len) * DEP), y: m(BALL_R + 0.45), z: m(obj.z + (dz / len) * DEP) });
    lines.depart.visible = true;
  } else {
    lines.ghost.visible = false;
    lines.ghostHalo.visible = false;
    lines.depart.visible = false;
  }
}

/** 目标球高亮：合法球描环，Tab 选中的更亮；非法球不描。 */
export function updateTargetRings(
  stage: Stage,
  balls: readonly BallLayout[],
  legalIds: ReadonlySet<string>,
  selectedId: string | null,
): void {
  for (const [id, ring] of stage.targetRings) {
    const ball = balls.find(b => b.id === id);
    const on = !!ball && ball.onTable !== false && legalIds.has(id);
    ring.visible = on;
    if (!on || !ball) continue;
    ring.position.x = m(ball.x);
    ring.position.z = m(ball.z);
    ring.material = selectedId === id ? stage.ringSelMat : stage.ringLegalMat;
  }
}

export function resizeStage(stage: Stage, width: number, height: number): void {
  stage.camera.aspect = width / height;
  stage.camera.updateProjectionMatrix();
  stage.renderer.setSize(width, height, false);
}

export function renderStage(stage: Stage): void {
  // 高机位（全台俯视 / 用户拉高环绕）时藏起吊灯灯罩、灯口与光锥（它们在相机与台面之间）
  // 用 material.visible 只关掉这几个材质，不把 include 共享材质的网格藏错
  const camY = stage.camera.position.y;
  const t = CLAMP((camY - 1.78) / 0.22, 0, 1);
  stage.lampFade.shade.opacity = 1 - t;
  stage.lampFade.glow.opacity = 1 - t;
  stage.lampFade.cone.opacity = 0.62 * (1 - t);
  stage.lampFade.brass.opacity = 1 - t;
  stage.lampFade.shade.visible = t < 0.99;
  stage.lampFade.glow.visible = t < 0.99;
  stage.lampFade.cone.visible = t < 0.99;
  stage.lampFade.brass.visible = t < 0.99;
  // 俯视时单盏聚光灯已够亮，把两盏各降一半，台面不再过曝
  const gain = 1 - 0.5 * t;
  for (const sp of stage.lampSpots) sp.intensity = LAMP_BASE_INTENSITY * gain;
  stage.renderer.render(stage.scene, stage.camera);
}

/** 当前帧的渲染统计（draw calls / 三角面），用于性能基线记录。 */
export function frameStats(stage: Stage): { calls: number; triangles: number; geometries: number; textures: number } {
  const info = stage.renderer.info;
  return {
    calls: info.render.calls,
    triangles: info.render.triangles,
    geometries: info.memory.geometries,
    textures: info.memory.textures,
  };
}

/** 毫米 → 米 */
export const MM_TO_M = U;

/* 一些导出保留给后续 ticket 使用（光照/材质引用） */
export { HALF_L, HALF_W, POCKETS, T, makeClothMaps };
