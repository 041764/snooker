/* 06 · 场景装配 —— 迁移自 legacy/snooker.html 06 段（T3 保持 legacy 视觉水平）。
   createStage(canvas) 建好 three.js 场景与 22 颗球/球杆/辅助线/高亮环；
   其余导出函数每帧或状态变化时刷新球位、回放、球杆与相机。 */

import * as THREE from 'three';
import {
  BALL_R,
  CUSHION_SEGMENTS,
  HALF_L,
  HALF_W,
  POCKETS,
  T,
  initialLayout,
  railInnerContour,
} from '../core/table';
import type { BallLayout } from '../core/table';
import type { ShotResult } from '../core/physics';
import { U, m } from './units';
import { makeClothMaps, makeEnvTexture, makeWoodTexture } from './textures';
import { CLAMP, CAM, currentPose, firstHit, rightOf, tipOffsetMm } from './rig';
import { shotDirection } from '../core/physics';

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

  const segment = (
    rStart: number, rEnd: number, len: number, y0: number, color: number, roughness: number, clearcoat: number,
  ): any => {
    const geo = new THREE.CylinderGeometry(m(rEnd), m(rStart), m(len), 24, 1, false);
    geo.translate(0, m(y0 + len / 2), 0);
    const mat = new THREE.MeshPhysicalMaterial({
      color, roughness, metalness: 0,
      clearcoat, clearcoatRoughness: 0.16, envMapIntensity: 0.9,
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
    C.tipLen + C.ferruleLen, 0xdcbe8a, 0.34, 0.85,
  ));
  group.add(segment(
    C.shaftButtDia / 2, C.buttDia / 2, C.buttLen,
    C.tipLen + C.ferruleLen + C.shaftLen, 0x3b1d12, 0.32, 0.9,
  ));
  return group;
}

function buildAimLines(): any {
  const geo = new THREE.CylinderGeometry(m(1.1), m(1.1), 1, 8, 1, true);
  const mk = (color: number): any => {
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color }));
    mesh.visible = false;
    mesh.frustumCulled = false;
    return mesh;
  };
  // 幽灵球：母球撞上目标球时的球心位置，画一圈
  const ghost = new THREE.Mesh(
    new THREE.TorusGeometry(m(BALL_R), m(1.4), 8, 40),
    new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.85 }),
  );
  ghost.rotation.x = -Math.PI / 2;
  ghost.visible = false;
  ghost.frustumCulled = false;
  return { axis: mk(0xffe2a8), shot: mk(0x4be0a8), ghost, depart: mk(0xffd166) };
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
}

/** 建场景。WebGL 初始化失败时由 WebGLRenderer 抛错，调用方负责兜底提示。 */
export function createStage(canvas: HTMLCanvasElement): Stage {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const camera = new THREE.PerspectiveCamera(CAM.fov, window.innerWidth / window.innerHeight, CAM.near, 60);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x04060a, 0.055);

  /* ── 材质 ── */
  const cloth = makeClothMaps();
  cloth.normal.repeat.set(1 / 300, 1 / 300);
  cloth.weave.repeat.set(1 / 26, 1 / 26);

  const clothMat = new THREE.MeshStandardMaterial({
    color: 0x0a5a3d,
    map: cloth.weave,
    normalMap: cloth.normal,
    normalScale: new THREE.Vector2(0.5, 0.5),
    roughness: 0.94,
    metalness: 0,
    envMapIntensity: 0.25,
  });

  const cushionMat = new THREE.MeshStandardMaterial({
    color: 0x0a5c3f,
    map: cloth.weave,
    normalMap: cloth.normal,
    normalScale: new THREE.Vector2(0.4, 0.4),
    roughness: 0.96,
    metalness: 0,
    envMapIntensity: 0.2,
  });

  const woodTex = makeWoodTexture();
  woodTex.repeat.set(2.2, 1.1);
  const woodMat = new THREE.MeshPhysicalMaterial({
    color: 0x6b3d1e,
    map: woodTex,
    roughness: 0.88,
    metalness: 0,
    clearcoat: 0,
    envMapIntensity: 0.02,
  });

  const pocketMat = new THREE.MeshStandardMaterial({
    color: 0x05070a, roughness: 0.98, metalness: 0, side: THREE.DoubleSide,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0x14161a, roughness: 0.55, metalness: 0.65, envMapIntensity: 0.8,
  });

  /* ── 台呢（带六个袋口洞的板） ── */
  const bedShape = new THREE.Shape();
  const px = HALF_L + T.clothPad, pz = HALF_W + T.clothPad;
  bedShape.moveTo(m(-px), m(-pz));
  bedShape.lineTo(m(px), m(-pz));
  bedShape.lineTo(m(px), m(pz));
  bedShape.lineTo(m(-px), m(pz));
  bedShape.closePath();
  for (const p of POCKETS) {
    const hole = new THREE.Path();
    hole.absarc(m(p.x), m(p.z), m(p.r), 0, Math.PI * 2, true);
    bedShape.holes.push(hole);
  }
  const bedGeo = new THREE.ExtrudeGeometry(bedShape, {
    depth: m(T.bedThickness), bevelEnabled: false, curveSegments: 28,
  });
  bedGeo.rotateX(Math.PI / 2);          // 形状的 y 变成世界的 z，挤出方向朝下
  const bed = new THREE.Mesh(bedGeo, clothMat);
  bed.receiveShadow = true;
  scene.add(bed);

  /* ── 库皮与木框 ── */
  const edges = (a: { x: number; z: number }, b: { x: number; z: number }, n: { x: number; z: number }, depth: number) => {
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    const t = { x: dx / len, z: dz / len };
    return {
      front0: { x: a.x, z: a.z },
      front1: { x: b.x, z: b.z },
      back0: { x: a.x + (t.x + n.x) * depth, z: a.z + (t.z + n.z) * depth },
      back1: { x: b.x + (-t.x + n.x) * depth, z: b.z + (-t.z + n.z) * depth },
    };
  };

  const extrudePolygon = (
    points: { x: number; z: number }[], height: number, yBase: number, material: any, bevel?: number,
  ): any => {
    const shape = new THREE.Shape();
    points.forEach((p, i) => (i === 0 ? shape.moveTo(m(p.x), m(p.z)) : shape.lineTo(m(p.x), m(p.z))));
    shape.closePath();
    const b = bevel || 0;
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: m(height),
      bevelEnabled: b > 0,
      bevelThickness: m(b),
      bevelSize: m(b),
      bevelSegments: 2,
      curveSegments: 8,
    });
    geo.rotateX(Math.PI / 2);           // 挤出方向朝下
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.y = m(yBase + height);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  };

  for (const seg of CUSHION_SEGMENTS) {
    const e = edges(seg.a, seg.b, seg.n, T.cushionDepth);
    scene.add(extrudePolygon([e.front0, e.front1, e.back1, e.back0], T.noseHeight, 0, cushionMat, 3.5));
  }

  /* ── 木框：一整圈，袋口处按弧线切边 ── */
  {
    const ox = HALF_L + T.cushionDepth + T.railWidth;
    const oz = HALF_W + T.cushionDepth + T.railWidth;
    const shape = new THREE.Shape();
    shape.moveTo(m(-ox), m(-oz));
    shape.lineTo(m(ox), m(-oz));
    shape.lineTo(m(ox), m(oz));
    shape.lineTo(m(-ox), m(oz));
    shape.closePath();

    const hole = new THREE.Path();
    railInnerContour().forEach((p, i) => (i === 0 ? hole.moveTo(m(p.x), m(p.z)) : hole.lineTo(m(p.x), m(p.z))));
    hole.closePath();
    shape.holes.push(hole);

    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: m(T.railHeight),
      bevelEnabled: true,
      bevelThickness: m(1.5), bevelSize: m(1.5), bevelSegments: 2, curveSegments: 4,
    });
    geo.rotateX(Math.PI / 2);
    const ring = new THREE.Mesh(geo, woodMat);
    ring.position.y = m(T.railHeight);
    ring.castShadow = true;
    ring.receiveShadow = true;
    scene.add(ring);
  }

  /* ── 袋口：暗筒 + 一圈金属边 ── */
  for (const p of POCKETS) {
    const tube = new THREE.Mesh(
      new THREE.CylinderGeometry(m(p.r), m(p.r * 0.82), m(76), 32, 1, true),
      pocketMat,
    );
    tube.position.set(m(p.x), m(-38), m(p.z));
    scene.add(tube);

    const rim = new THREE.Mesh(new THREE.TorusGeometry(m(p.r * 0.97), m(3.4), 10, 40), rimMat);
    rim.rotation.x = Math.PI / 2;
    rim.position.set(m(p.x), m(-1.5), m(p.z));
    scene.add(rim);

    // 袋底：封住筒口，否则能透过袋口看到裙板
    const bottom = new THREE.Mesh(new THREE.CircleGeometry(m(p.r * 0.82), 24), pocketMat);
    bottom.rotation.x = -Math.PI / 2;
    bottom.position.set(m(p.x), m(-75), m(p.z));
    scene.add(bottom);
  }

  /* ── 裙板与桌腿 ── */
  const frameX = HALF_L + T.cushionDepth + T.railWidth;
  const frameZ = HALF_W + T.cushionDepth + T.railWidth;

  const apronMat = new THREE.MeshStandardMaterial({
    color: 0x1b0f08, map: woodTex, roughness: 0.72, metalness: 0, envMapIntensity: 0.04,
  });
  const apron = new THREE.Mesh(
    new THREE.BoxGeometry(m(frameX * 2 - 30), m(T.apronDrop), m(frameZ * 2 - 30)),
    apronMat,
  );
  apron.position.y = m(-T.bedThickness - T.apronDrop / 2);
  apron.castShadow = true;
  apron.receiveShadow = true;
  scene.add(apron);

  const legGeo = new THREE.BoxGeometry(m(150), m(T.legHeight), m(150));
  for (const [lx, lz] of [[-1, -1], [-1, 1], [1, -1], [1, 1], [0, -1], [0, 1]]) {
    const leg = new THREE.Mesh(legGeo, apronMat);
    leg.position.set(m(lx * (frameX - 260)), m(-T.bedThickness - T.apronDrop - T.legHeight / 2 + 2), m(lz * (frameZ - 190)));
    leg.castShadow = true;
    scene.add(leg);
  }

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 40),
    new THREE.MeshStandardMaterial({ color: 0x090c10, roughness: 0.96, metalness: 0 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = m(-T.bedThickness - T.apronDrop - T.legHeight + 2);
  floor.receiveShadow = true;
  scene.add(floor);

  /* ── 22 颗球 ── */
  const layout = initialLayout();
  const ballGeo = new THREE.SphereGeometry(m(BALL_R), 40, 28);
  const ballMeshes = new Map<string, any>();
  for (const b of layout) {
    const mat = new THREE.MeshPhysicalMaterial({
      color: b.hex,
      roughness: 0.13,
      metalness: 0,
      clearcoat: 1,
      clearcoatRoughness: 0.055,
      envMapIntensity: 1.7,
    });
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

  /* ── squirt 双线 ── */
  const aimLines = buildAimLines();
  scene.add(aimLines.axis, aimLines.shot, aimLines.ghost, aimLines.depart);

  /* ── 目标球高亮环：合法球描一圈细环，Tab 选中的那圈更亮 ── */
  const ringGeo = new THREE.TorusGeometry(m(BALL_R + 7), m(1.1), 6, 40);
  const ringLegalMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.32 });
  const ringSelMat = new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.95 });
  const targetRings = new Map<string, any>();
  for (const b of layout) {
    const ring = new THREE.Mesh(ringGeo, ringLegalMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(m(b.x), m(1.2), m(b.z));
    ring.visible = false;
    ring.frustumCulled = false;
    scene.add(ring);
    targetRings.set(b.id, ring);
  }

  /* ── 灯光 ── */
  scene.add(new THREE.HemisphereLight(0x223547, 0x05080a, 0.16));

  const fill = new THREE.DirectionalLight(0x9b7a5c, 0.2);
  fill.position.set(m(-2200), m(2400), m(1500));
  scene.add(fill);

  for (const side of [-1, 1]) {
    const spot = new THREE.SpotLight(0xfff2dd, 26, 0, 0.95, 0.7, 2);
    spot.position.set(m(side * 1100), m(1700), 0);
    spot.castShadow = true;
    spot.shadow.mapSize.set(2048, 2048);
    spot.shadow.camera.near = 0.5;
    spot.shadow.camera.far = 4.2;
    spot.shadow.bias = -0.0008;
    spot.shadow.normalBias = 0.012;
    spot.shadow.radius = 3;
    const target = new THREE.Object3D();
    target.position.set(m(side * 1100), 0, 0);
    scene.add(target, spot);
    spot.target = target;
  }

  /* ── 环境反射 ── */
  const envTex = makeEnvTexture();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromEquirectangular(envTex);
  scene.environment = envRT.texture;
  envTex.dispose();
  pmrem.dispose();

  return {
    scene, camera, renderer, canvas,
    ballMeshes, cueGroup, aimLines, targetRings, ringLegalMat, ringSelMat,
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

/** 相机：把当前机位（毫米）换成米，直接把相机放到位。 */
export function placeCamera(stage: { camera: any }, cue: { x: number; z: number } | null | undefined): void {
  const pose = currentPose(cue);
  stage.camera.position.set(m(pose.eye.x), m(pose.eye.y), m(pose.eye.z));
  stage.camera.lookAt(m(pose.target.x), m(pose.target.y), m(pose.target.z));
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
    lines.depart.visible = false;
    return;
  }

  const f = { x: Math.cos(yaw), z: Math.sin(yaw) };
  const dir = shotDirection({ yaw, spin, elevation });
  const hitAim = firstHit(cueBall, f, balls);
  const hitShot = firstHit(cueBall, dir, balls);

  // 两条线起点都在母球中心，高度错开 0.3mm 避开 z-fighting
  const ya = m(BALL_R + 0.9);
  const ys = m(BALL_R + 0.6);
  const ax = m(cueBall.x), az = m(cueBall.z);

  placeLine(lines.axis, { x: ax, y: ya, z: az },
    { x: ax + m(f.x * hitAim.dist), y: ya, z: az + m(f.z * hitAim.dist) });
  placeLine(lines.shot, { x: ax, y: ys, z: az },
    { x: ax + m(dir.x * hitShot.dist), y: ys, z: az + m(dir.z * hitShot.dist) });

  // 幽灵球（等级 2）：接触时的母球位置 + 目标球出射方向
  const obj = hitShot.ballId ? balls.find(b => b.id === hitShot.ballId) : null;
  if (level >= 2 && obj) {
    const gx = cueBall.x + dir.x * hitShot.dist;
    const gz = cueBall.z + dir.z * hitShot.dist;
    lines.ghost.position.set(m(gx), m(BALL_R + 0.4), m(gz));
    lines.ghost.visible = true;

    const dx = obj.x - gx, dz = obj.z - gz;
    const len = Math.hypot(dx, dz) || 1;
    const DEP = 320;                                    // mm
    placeLine(lines.depart,
      { x: m(obj.x), y: m(BALL_R + 0.4), z: m(obj.z) },
      { x: m(obj.x + (dx / len) * DEP), y: m(BALL_R + 0.4), z: m(obj.z + (dz / len) * DEP) });
    lines.depart.visible = true;
  } else {
    lines.ghost.visible = false;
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
  stage.renderer.render(stage.scene, stage.camera);
}

/** 毫米 → 米 */
export const MM_TO_M = U;
