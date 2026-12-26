/* 球台装配 —— 木框（圆角 + 倒边 + 木纹/法线）、库边（库鼻高度）、六个袋口（皮口 + 金属圈 + 网兜 + 深筒）、
   台呢（织纹 + 法线）、点位贴花（baulk 线 / D 区 / 彩球点）、裙板、车旋桌腿、木框瞄点。
   全部由代码生成几何与贴图；毫米单位，出界面统一 m() 转米。 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  BALL_R,
  CUSHION_SEGMENTS,
  HALF_L,
  HALF_W,
  POCKETS,
  T,
  railInnerContour,
} from '../core/table';
import { m } from './units';
import {
  makeClothMaps,
  makeLeatherTexture,
  makeMarkingsTexture,
  makeNetTexture,
  makeWoodNormal,
  makeWoodTexture,
} from './textures';
import { roundedRectShape, scaledTex } from './hall';

function mergeAll(geos: any[]): any {
  return geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
}

/** 库皮四条边：从鼻尖线 [a,b] 沿法线 n 退 depth，两端按切向斜接 */
function cushionQuad(a: { x: number; z: number }, b: { x: number; z: number }, n: { x: number; z: number }, depth: number) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  const tx = dx / len, tz = dz / len;
  return [
    { x: a.x, z: a.z },
    { x: b.x, z: b.z },
    { x: b.x + (-tx + n.x) * depth, z: b.z + (-tz + n.z) * depth },
    { x: a.x + (tx + n.x) * depth, z: a.z + (tz + n.z) * depth },
  ];
}

function extrudeXZ(
  shape: any, depthMm: number, material: any,
  opts: { bevelMm?: number; curveSegments?: number; topY?: number } = {},
): any {
  const b = opts.bevelMm || 0;
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: m(depthMm),
    bevelEnabled: b > 0,
    bevelThickness: m(b),
    bevelSize: m(b),
    bevelSegments: b > 0 ? 3 : 0,
    curveSegments: opts.curveSegments ?? 12,
  });
  geo.rotateX(Math.PI / 2);             // shape 的 y → 世界 z；挤出朝 -y
  // 注意：shape 用米写，所以 ExtrudeGeometry 的 UV 直接是「米」；
  // 木纹贴图若 repeat = 2.6（每米 2.6 个周期）就会在 4m 的台面上长成巨纹。
  // 这里统一把 UV 换成 0..1 归一化，让材质的 repeat 按「每整圈铺几遍」理解。
  // （ExtrudeGeometry 的 uv 与 position 的 x/z 对应，side/bevel 面用轮廓弧长，归一化后连贯。）
  const pos = geo.attributes.position, uv = geo.attributes.uv;
  const bb = new THREE.Box3().setFromBufferAttribute(pos);
  const sx = Math.max(1e-6, bb.max.x - bb.min.x), sz = Math.max(1e-6, bb.max.z - bb.min.z);
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, (pos.getX(i) - bb.min.x) / sx, (pos.getZ(i) - bb.min.z) / sz);
  }
  uv.needsUpdate = true;
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.y = m(opts.topY ?? depthMm);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** 点集 → 平铺在 XZ 的 Shape（用 m() 后的米） */
function polyShape(points: { x: number; z: number }[]): any {
  const s = new THREE.Shape();
  points.forEach((p, i) => (i === 0 ? s.moveTo(m(p.x), m(p.z)) : s.lineTo(m(p.x), m(p.z))));
  s.closePath();
  return s;
}

export interface TableBundle {
  group: any;
  clothMat: any;
  cushionMat: any;
  woodMat: any;
}

/** 搭整张球台（坐标原点 = 台面中心，台呢顶面 y = 0） */
export function buildTable(): TableBundle {
  const group = new THREE.Group();

  /* ── 材质 ── */
  const cloth = makeClothMaps();
  // ExtrudeGeometry 的 UV 直接是米（shape 坐标），所以 repeat = 1 / 平铺周期（米）
  cloth.normal.repeat.set(1 / 0.30, 1 / 0.30);     // 绒毛团簇每 30cm 循环
  cloth.weave.repeat.set(1 / 0.055, 1 / 0.055);    // 经纬织纹每 5.5cm 循环

  const clothMat = new THREE.MeshStandardMaterial({
    color: 0x0a5638,                    // 经典锦标赛绿（深一档，灯下不发白）
    map: cloth.weave,
    normalMap: cloth.normal,
    normalScale: new THREE.Vector2(0.55, 0.55),
    roughness: 0.93,
    metalness: 0,
    envMapIntensity: 0.32,
  });

  const cushionMat = new THREE.MeshStandardMaterial({
    color: 0x084b33,                    // 库皮略深一档，和台面拉开层次
    map: cloth.weave,
    normalMap: cloth.normal,
    normalScale: new THREE.Vector2(0.42, 0.42),
    roughness: 0.86,                    // 橡皮质感：比台呢有一点点反光
    metalness: 0,
    envMapIntensity: 0.42,
  });

  const woodCanvas = makeWoodTexture();
  const woodNormal = makeWoodNormal();
  const woodMat = new THREE.MeshPhysicalMaterial({
    map: scaledTex(woodCanvas, 2.6, 1.0),
    normalMap: scaledTex(woodNormal, 2.6, 1.0),
    normalScale: new THREE.Vector2(0.75, 0.75),
    color: 0xc99368,                    // 把深红木底色提到暖棕红木
    roughness: 0.42,
    metalness: 0,
    clearcoat: 0.55,
    clearcoatRoughness: 0.22,
    envMapIntensity: 0.9,
    reflectivity: 0.4,
  });

  const darkWoodMat = new THREE.MeshPhysicalMaterial({
    map: scaledTex(woodCanvas, 2.2, 0.6),
    normalMap: scaledTex(woodNormal, 2.2, 0.6),
    normalScale: new THREE.Vector2(0.6, 0.6),
    color: 0x8a5a3c,
    roughness: 0.5,
    metalness: 0,
    clearcoat: 0.4,
    clearcoatRoughness: 0.3,
    envMapIntensity: 0.7,
  });

  const pocketDarkMat = new THREE.MeshStandardMaterial({
    color: 0x030404, roughness: 0.95, metalness: 0, side: THREE.DoubleSide, envMapIntensity: 0.05,
  });

  const leatherMat = new THREE.MeshStandardMaterial({
    map: scaledTex(makeLeatherTexture(), 3, 1),
    color: 0x5a3524,
    roughness: 0.58,
    metalness: 0,
    envMapIntensity: 0.45,
  });

  const netMat = new THREE.MeshStandardMaterial({
    map: scaledTex(makeNetTexture(), 7, 2.2),
    color: 0xc2aa7e,
    alphaTest: 0.28,
    side: THREE.DoubleSide,
    roughness: 0.9,
    metalness: 0,
    envMapIntensity: 0.2,
  });

  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xc99d55, roughness: 0.28, metalness: 0.92, envMapIntensity: 1.1,
  });

  const sightMat = new THREE.MeshStandardMaterial({
    color: 0xefe6cc, roughness: 0.35, metalness: 0, envMapIntensity: 0.6,
  });

  /* ── 台呢床（带六个袋口洞的挤出板） ── */
  {
    const px = HALF_L + T.clothPad, pz = HALF_W + T.clothPad;
    const bedShape = polyShape([
      { x: -px, z: -pz }, { x: px, z: -pz }, { x: px, z: pz }, { x: -px, z: pz },
    ]);
    for (const p of POCKETS) {
      const hole = new THREE.Path();
      hole.absarc(m(p.x), m(p.z), m(p.r * 0.985), 0, Math.PI * 2, true);
      bedShape.holes.push(hole);
    }
    const bedGeo = new THREE.ExtrudeGeometry(bedShape, {
      depth: m(T.bedThickness), bevelEnabled: false, curveSegments: 32,
    });
    bedGeo.rotateX(Math.PI / 2);
    const bed = new THREE.Mesh(bedGeo, clothMat);
    bed.receiveShadow = true;
    group.add(bed);

    // 点位贴花（叠在台呢上方 0.8mm，不写深度避免与台呢 z-fight）
    const markTex = makeMarkingsTexture();
    const markMat = new THREE.MeshStandardMaterial({
      map: markTex,
      transparent: true,
      depthWrite: false,
      roughness: 0.94,
      metalness: 0,
      envMapIntensity: 0.25,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mark = new THREE.Mesh(new THREE.PlaneGeometry(m(px * 2), m(pz * 2)), markMat);
    mark.rotation.x = -Math.PI / 2;
    mark.position.y = 0.0009;
    mark.receiveShadow = true;
    mark.renderOrder = 1;
    group.add(mark);
  }

  /* ── 库皮（六段，倒圆角的库鼻） ── */
  {
    const geos: any[] = [];
    for (const seg of CUSHION_SEGMENTS) {
      const quad = cushionQuad(seg.a, seg.b, seg.n, T.cushionDepth);
      const geo = new THREE.ExtrudeGeometry(polyShape(quad), {
        depth: m(T.noseHeight),
        bevelEnabled: true,
        bevelThickness: m(3.2),
        bevelSize: m(3.2),
        bevelSegments: 3,
        curveSegments: 4,
      });
      geo.rotateX(Math.PI / 2);
      geo.translate(0, m(T.noseHeight - 1.2), 0);
      geos.push(geo);
    }
    const cushions = new THREE.Mesh(mergeAll(geos), cushionMat);
    cushions.castShadow = true;
    cushions.receiveShadow = true;
    group.add(cushions);
  }

  /* ── 木框（圆角外沿 + 内沿按袋口弧线切边，顶面倒边） ── */
  const frameX = HALF_L + T.cushionDepth + T.railWidth;
  const frameZ = HALF_W + T.cushionDepth + T.railWidth;
  {
    const shape = roundedRectShape(m(frameX), m(frameZ), m(58));
    const hole = new THREE.Path();
    railInnerContour().forEach((p, i) => (i === 0 ? hole.moveTo(m(p.x), m(p.z)) : hole.lineTo(m(p.x), m(p.z))));
    hole.closePath();
    shape.holes.push(hole);
    const rail = extrudeXZ(shape, T.railHeight, woodMat, { bevelMm: 2.2, topY: T.railHeight });
    // 注意：不要在同一挤出体上再加"带内孔的细分嵌线"—— 内孔绕向反了会把整个台面填成木纹。
    group.add(rail);

  }

  /* ── 木框瞄点（象牙白小圆点：长边 4 颗 × 2，短边 3 颗 × 2） ── */
  {
    const dotGeo = new THREE.CylinderGeometry(m(4.6), m(4.6), m(2.4), 18);
    dotGeo.translate(0, m(T.railHeight + 2.0), 0);
    const geos: any[] = [];
    const addDot = (x: number, z: number): void => {
      const g = dotGeo.clone();
      g.translate(m(x), 0, m(z));
      geos.push(g);
    };
    const railMidZ = HALF_W + T.cushionDepth + T.railWidth / 2;
    const railMidX = HALF_L + T.cushionDepth + T.railWidth / 2;
    for (const z of [-railMidZ, railMidZ]) {
      for (const x of [-1370, -470, 470, 1370]) addDot(x, z);
    }
    for (const x of [-railMidX, railMidX]) {
      for (const z of [-430, 0, 430]) addDot(x, z);
    }
    const sights = new THREE.Mesh(mergeAll(geos), sightMat);
    group.add(sights);
  }

  /* ── 六个袋口：深筒 + 网兜 + 皮口 + 黄铜圈 + 袋底 ── */
  {
    const linerGeos: any[] = [];
    const netGeos: any[] = [];
    const leatherGeos: any[] = [];
    const brassGeos: any[] = [];
    const bottomGeos: any[] = [];

    for (const p of POCKETS) {
      const r = p.r;
      // 深筒（内壁，越往下越收）
      const liner = new THREE.CylinderGeometry(m(r * 1.005), m(r * 0.84), m(86), 36, 1, true);
      liner.translate(m(p.x), m(-43), m(p.z));
      linerGeos.push(liner);

      // 网兜（套在筒内壁，半透明镂空感）
      const net = new THREE.CylinderGeometry(m(r * 0.955), m(r * 0.83), m(62), 36, 1, true);
      net.translate(m(p.x), m(-41), m(p.z));
      netGeos.push(net);

      // 皮口：包裹袋口的一圈皮革带（从台面略高处包到筒壁）
      const collar = new THREE.CylinderGeometry(m(r * 1.05), m(r * 0.99), m(16), 36, 1, true);
      collar.translate(m(p.x), m(-4), m(p.z));
      leatherGeos.push(collar);
      // 皮口翻边：圆环
      const lip = new THREE.TorusGeometry(m(r * 1.02), m(5.2), 10, 40);
      lip.rotateX(Math.PI / 2);
      lip.translate(m(p.x), m(2.2), m(p.z));
      leatherGeos.push(lip);

      // 黄铜外圈（压住皮口边缘）
      const ring = new THREE.TorusGeometry(m(r * 1.115), m(2.3), 8, 44);
      ring.rotateX(Math.PI / 2);
      ring.translate(m(p.x), m(3.2), m(p.z));
      brassGeos.push(ring);

      // 袋底
      const bottom = new THREE.CircleGeometry(m(r * 0.84), 24);
      bottom.rotateX(-Math.PI / 2);
      bottom.translate(m(p.x), m(-85.5), m(p.z));
      bottomGeos.push(bottom);
    }

    const pocketGroup = new THREE.Group();
    pocketGroup.add(new THREE.Mesh(mergeAll(linerGeos), pocketDarkMat));
    const nets = new THREE.Mesh(mergeAll(netGeos), netMat);
    pocketGroup.add(nets);
    const leather = new THREE.Mesh(mergeAll(leatherGeos), leatherMat);
    leather.castShadow = true;
    leather.receiveShadow = true;
    pocketGroup.add(leather);
    const brass = new THREE.Mesh(mergeAll(brassGeos), brassMat);
    pocketGroup.add(brass);
    pocketGroup.add(new THREE.Mesh(mergeAll(bottomGeos), pocketDarkMat));
    group.add(pocketGroup);
  }

  /* ── 裙板（圆角挤出）+ 下沿线脚 ── */
  {
    const apronShape = roundedRectShape(m(frameX - 16), m(frameZ - 16), m(48));
    const apron = extrudeXZ(apronShape, T.apronDrop, darkWoodMat, { bevelMm: 2, topY: -T.bedThickness });
    group.add(apron);

    // 下沿一圈凸出的线脚（木条），让裙板有收边
    const lipOuter = roundedRectShape(m(frameX - 2), m(frameZ - 2), m(56));
    const lipInner = new THREE.Path();
    lipInner.absarc(0, 0, 1, 0, Math.PI * 2, true);
    // 用圆角矩形内孔代替圆（Path 不能直接圆角矩形，手写）
    const hw = frameX - 26, hh = frameZ - 26, rr = 38;
    lipInner.curves.length = 0;
    const k = m(rr);
    const HX = m(hw), HZ = m(hh);
    lipInner.moveTo(-HX + k, -HZ);
    lipInner.lineTo(HX - k, -HZ);
    lipInner.quadraticCurveTo(HX, -HZ, HX, -HZ + k);
    lipInner.lineTo(HX, HZ - k);
    lipInner.quadraticCurveTo(HX, HZ, HX - k, HZ);
    lipInner.lineTo(-HX + k, HZ);
    lipInner.quadraticCurveTo(-HX, HZ, -HX, HZ - k);
    lipInner.lineTo(-HX, -HZ + k);
    lipInner.quadraticCurveTo(-HX, -HZ, -HX + k, -HZ);
    lipInner.closePath();
    lipOuter.holes.push(lipInner);
    const lip = extrudeXZ(lipOuter, 20, darkWoodMat, { bevelMm: 1.5, topY: -T.bedThickness - T.apronDrop + 6 });
    group.add(lip);
  }

  /* ── 六条车旋桌腿（合并成一个网格） ── */
  {
    const profile: [number, number][] = [
      [0, 86], [26, 86], [40, 74], [70, 64], [105, 64], [135, 50],
      [190, 54], [300, 46], [430, 40], [520, 36], [575, 46], [610, 64],
      [648, 62], [690, 78], [700, 86],
    ];
    const pts = profile.map(([y, r]) => new THREE.Vector2(m(r), m(y)));
    const legGeo = new THREE.LatheGeometry(pts, 24);
    const geos: any[] = [];
    const legH = T.bedThickness + T.apronDrop + T.legHeight;      // 820
    const legX = frameX - 252, legZ = frameZ - 168;
    const spots: [number, number][] = [
      [-legX, -legZ], [legX, -legZ], [-legX, legZ], [legX, legZ],
      [0, -legZ], [0, legZ],
    ];
    for (const [x, z] of spots) {
      const g = legGeo.clone();
      g.translate(m(x), m(-legH), m(z));
      geos.push(g);
    }
    const legs = new THREE.Mesh(mergeAll(geos), woodMat);
    legs.castShadow = true;
    legs.receiveShadow = true;
    group.add(legs);
  }

  return { group, clothMat, cushionMat, woodMat };
}

/** 球体上的视觉球色（按真实球色校过：色相/饱和比 core 的 hex 更准，仅渲染用） */
export const BALL_VIEW_HEX: Readonly<Record<string, number>> = Object.freeze({
  cue: 0xf7f2e1,
  red: 0xb20f2a,
  yellow: 0xf2b21c,
  green: 0x10743d,
  brown: 0x6f3d1c,
  blue: 0x1343a6,
  pink: 0xee7f9c,
  black: 0x0a0b0d,
});

export function viewHexFor(ball: { id: string; kind: string; hex?: number }): number {
  if (ball.kind === 'cue') return BALL_VIEW_HEX.cue;
  if (ball.kind === 'red') return BALL_VIEW_HEX.red;
  if (ball.kind === 'colour' && BALL_VIEW_HEX[ball.id] != null) return BALL_VIEW_HEX[ball.id];
  return ball.hex ?? 0xffffff;
}

/** 球材质：低粗糙度 + clearcoat 的树脂球；黑球稍亮的环境反射让它有轮廓 */
export function makeBallMaterial(hex: number, isBlack: boolean): any {
  return new THREE.MeshPhysicalMaterial({
    color: hex,
    roughness: isBlack ? 0.12 : 0.14,
    metalness: 0,
    clearcoat: 1,
    clearcoatRoughness: isBlack ? 0.03 : 0.04,
    envMapIntensity: isBlack ? 1.9 : 1.3,
    reflectivity: 0.6,
  });
}

export const BALL_GEOM = (): any => new THREE.SphereGeometry(m(BALL_R), 48, 32);
