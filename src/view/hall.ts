/* 球房环境（3D hall）—— 全部代码生成：暗色墙纸 + 木护墙板、胡桃木地板、两盏吊在台面上的罩灯
   （发光灯罩 + 暖白灯口 + 向下光锥）、壁灯、端墙俱乐部旗帜。
   导出 buildHall() 返回场景组 + 灯光，供 basic.ts 的 createStage 装配。 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { m } from './units';
import {
  makeConeTexture,
  makeFloorTexture,
  makeShadeTexture,
  makeWallTexture,
  makeWoodNormal,
  makeWoodTexture,
} from './textures';

export const ROOM = Object.freeze({
  halfX: 7.6,
  halfZ: 6.6,
  ceilingY: 3.45,              // 米（台面 y=0，地面 y=-0.818）
  floorY: -0.818,
  lampX: 1.05,                 // 两盏灯中心（与 legacy 聚光灯同位）
  lampShadeBottom: 1.88,
  shadeTopR: 0.17,
  shadeBotR: 0.37,
  shadeH: 0.27,
});

/** 改 UV 比例：克隆贴图（共享同一张 canvas），用于同一材质贴不同面积的物体 */
export function scaledTex(tex: any, rx: number, ry: number): any {
  const t = tex.clone();
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(rx, ry);
  t.needsUpdate = true;
  return t;
}

function mergeAll(geos: any[]): any {
  return geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
}

/** 圆角矩形路径（中心在原点的 XY 平面），供 ExtrudeGeometry 用 */
export function roundedRectShape(hw: number, hh: number, r: number): any {
  const s = new THREE.Shape();
  const x = hw, y = hh, k = Math.min(r, hw, hh);
  s.moveTo(-x + k, -y);
  s.lineTo(x - k, -y);
  s.quadraticCurveTo(x, -y, x, -y + k);
  s.lineTo(x, y - k);
  s.quadraticCurveTo(x, y, x - k, y);
  s.lineTo(-x + k, y);
  s.quadraticCurveTo(-x, y, -x, y - k);
  s.lineTo(-x, -y + k);
  s.quadraticCurveTo(-x, -y, -x + k, -y);
  s.closePath();
  return s;
}

/** 一面向内看的竖直墙面（自动朝房间中心），用于挂画/壁灯时对齐 */
function planeMesh(w: number, h: number, mat: any): any {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  return mesh;
}

/** 俱乐部旗帜/挂画的简单程序纹理：深绿台呢底 + 金边 + 金色徽记 */
function makeBannerTexture(): any {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 320;
  const g = c.getContext('2d') as CanvasRenderingContext2D;
  const grd = g.createLinearGradient(0, 0, 0, 320);
  grd.addColorStop(0, '#123f2c');
  grd.addColorStop(1, '#0a2a1e');
  g.fillStyle = grd;
  g.fillRect(0, 0, 512, 320);
  g.strokeStyle = '#c9a45c';
  g.lineWidth = 6;
  g.strokeRect(16, 16, 480, 288);
  g.lineWidth = 2;
  g.strokeRect(28, 28, 456, 264);
  // 徽记：球桌俯视轮廓 + 一颗球
  g.strokeStyle = 'rgba(218,186,118,0.85)';
  g.lineWidth = 5;
  g.strokeRect(150, 118, 212, 84);
  g.beginPath();
  g.arc(256, 160, 17, 0, Math.PI * 2);
  g.fillStyle = '#c9a45c';
  g.fill();
  g.font = '600 26px Georgia, serif';
  g.fillStyle = 'rgba(218,186,118,0.9)';
  g.textAlign = 'center';
  g.fillText('SNOOKER CLUB', 256, 248);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export interface HallBundle {
  group: any;
  lights: { hemi: any; fill: any; rim: any; sconces: any[] };
  /** 高机位俯视时淡出的吊灯材质（灯罩 / 灯口 / 光锥），避免灯罩挡住台面 */
  fade: { shade: any; glow: any; cone: any; brass: any };
}

/** 造整个球房（含灯与灯罩）。不碰 renderer；材质里的环境反射由 scene.environment 统一给。 */
export function buildHall(): HallBundle {
  const group = new THREE.Group();

  const wallTex = scaledTex(makeWallTexture(), 7, 2.2);
  const woodTex = makeWoodTexture();
  const woodNormal = makeWoodNormal();

  /* ── 房间外壳（内壁 + 天花）与地板 ── */
  const roomW = ROOM.halfX * 2, roomD = ROOM.halfZ * 2;
  const roomH = ROOM.ceilingY - ROOM.floorY;
  const shell = new THREE.Mesh(
    new THREE.BoxGeometry(roomW, roomH, roomD),
    new THREE.MeshStandardMaterial({
      map: wallTex, color: 0xb8b2a2, roughness: 0.96, metalness: 0, side: THREE.BackSide, envMapIntensity: 0.12,
    }),
  );
  shell.position.y = ROOM.floorY + roomH / 2;
  group.add(shell);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(roomW, roomD),
    new THREE.MeshStandardMaterial({
      map: scaledTex(makeFloorTexture(), 6, 5.2),
      color: 0xb9a48e, roughness: 0.62, metalness: 0,
      normalMap: scaledTex(woodNormal, 6, 5.2), normalScale: new THREE.Vector2(0.5, 0.5),
      envMapIntensity: 0.35,
    }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = ROOM.floorY + 0.002;
  floor.receiveShadow = true;
  group.add(floor);

  /* ── 护墙板 + 腰线（四面墙，沿墙内缩 1cm） ── */
  {
    const h = 0.95;
    const t = 0.035;
    const yMid = ROOM.floorY + h / 2;
    const wainMat = new THREE.MeshPhysicalMaterial({
      map: scaledTex(woodTex, 6, 0.45),
      normalMap: scaledTex(woodNormal, 6, 0.45), normalScale: new THREE.Vector2(0.7, 0.7),
      color: 0x8a705c, roughness: 0.5, metalness: 0, clearcoat: 0.25, clearcoatRoughness: 0.4,
      envMapIntensity: 0.35,
    });
    const geos: any[] = [];
    const addPanel = (w: number, d: number, x: number, z: number): void => {
      const bg = new THREE.BoxGeometry(w, h, d);
      bg.translate(x, yMid, z);
      geos.push(bg);
      const rg = new THREE.BoxGeometry(w, 0.07, d);
      rg.translate(x, ROOM.floorY + h + 0.02, z);
      geos.push(rg);
    };
    // 沿 z=±halfZ 的两面长墙、沿 x=±halfX 的两面端墙
    addPanel(roomW, t, 0, -ROOM.halfZ + t / 2 + 0.01);
    addPanel(roomW, t, 0, ROOM.halfZ - t / 2 - 0.01);
    addPanel(t, roomD, -ROOM.halfX + t / 2 + 0.01, 0);
    addPanel(t, roomD, ROOM.halfX - t / 2 - 0.01, 0);
    // 护墙板上的竖向压条（每 1.3m 一根），增加层次
    for (let x = -6; x <= 6; x += 1.5) {
      for (const sz of [-1, 1]) {
        const rib = new THREE.BoxGeometry(0.07, h - 0.14, 0.018);
        rib.translate(x, ROOM.floorY + h / 2 - 0.03, sz * (ROOM.halfZ - t - 0.012));
        geos.push(rib);
      }
    }
    for (let z = -5; z <= 5; z += 1.5) {
      for (const sx of [-1, 1]) {
        const rib = new THREE.BoxGeometry(0.018, h - 0.14, 0.07);
        rib.translate(sx * (ROOM.halfX - t - 0.012), ROOM.floorY + h / 2 - 0.03, z);
        geos.push(rib);
      }
    }
    const wainscot = new THREE.Mesh(mergeAll(geos), wainMat);
    wainscot.receiveShadow = true;
    group.add(wainscot);
  }

  /* ── 黄铜件：吊灯杆/吸盘/顶环（随俯视淡出）+ 壁灯托架 ── */
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xc79a52, roughness: 0.3, metalness: 0.9, envMapIntensity: 1.0, transparent: true,
  });
  const brassSconceMat = brassMat.clone();
  brassSconceMat.transparent = false;
  {
    const lampGeos: any[] = [];
    for (const sx of [-1, 1]) {
      const lx = sx * ROOM.lampX;
      // 吊杆：天花 → 灯罩顶
      const rodLen = ROOM.ceilingY - (ROOM.lampShadeBottom + ROOM.shadeH);
      const rod = new THREE.CylinderGeometry(0.011, 0.011, rodLen, 12);
      rod.translate(lx, ROOM.lampShadeBottom + ROOM.shadeH + rodLen / 2, 0);
      lampGeos.push(rod);
      // 天花吸盘
      const canopy = new THREE.CylinderGeometry(0.075, 0.095, 0.045, 20);
      canopy.translate(lx, ROOM.ceilingY - 0.022, 0);
      lampGeos.push(canopy);
      // 灯罩顶环 + 顶钮
      const topRing = new THREE.CylinderGeometry(ROOM.shadeTopR + 0.012, ROOM.shadeTopR + 0.016, 0.03, 28);
      topRing.translate(lx, ROOM.lampShadeBottom + ROOM.shadeH - 0.005, 0);
      lampGeos.push(topRing);
      const knob = new THREE.SphereGeometry(0.028, 14, 10);
      knob.translate(lx, ROOM.lampShadeBottom + ROOM.shadeH + 0.02, 0);
      lampGeos.push(knob);
    }
    // 壁灯托架（两长墙各两盏）
    const geos: any[] = [];
    const sconceSpots: { x: number; y: number; z: number; nx: number; nz: number }[] = [];
    for (const sx of [-2.6, 2.6]) {
      sconceSpots.push({ x: sx, y: 1.62, z: -ROOM.halfZ + 0.05, nx: 0, nz: 1 });
      sconceSpots.push({ x: sx, y: 1.62, z: ROOM.halfZ - 0.05, nx: 0, nz: -1 });
    }
    for (const s of sconceSpots) {
      // 背板 + 小臂 + 灯托
      const plate = new THREE.CylinderGeometry(0.07, 0.07, 0.02, 16);
      plate.rotateX(Math.PI / 2);
      plate.translate(s.x, s.y, s.z);
      geos.push(plate);
      const arm = new THREE.CylinderGeometry(0.014, 0.018, 0.14, 8);
      arm.translate(s.x, s.y + 0.04, s.z + s.nz * 0.05);
      geos.push(arm);
      const cup = new THREE.CylinderGeometry(0.065, 0.035, 0.06, 16, 1, true);
      cup.translate(s.x, s.y + 0.13, s.z + s.nz * 0.09);
      geos.push(cup);
    }
    group.add(new THREE.Mesh(mergeAll(lampGeos), brassMat));
    group.add(new THREE.Mesh(mergeAll(geos), brassSconceMat));
    (group as any).userData.sconceSpots = sconceSpots;
  }

  /* ── 灯罩（自发光）+ 灯口亮盘 + 光锥 ── */
  const shadeTex = makeShadeTexture();
  const shadeMat = new THREE.MeshStandardMaterial({
      map: shadeTex,
      emissive: 0xffd9a4,
      emissiveMap: shadeTex,
      emissiveIntensity: 1.35,
      roughness: 0.92,
      metalness: 0,
      side: THREE.DoubleSide,
      transparent: true,
      envMapIntensity: 0.1,
      toneMapped: true,
  });
  const glowMat = new THREE.MeshBasicMaterial({ color: 0xfff3d8, toneMapped: false, fog: false, transparent: true });
  const coneMat = new THREE.MeshBasicMaterial({
    map: makeConeTexture(), transparent: true, opacity: 0.62, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false, fog: false,
  });
  {
    const shadeGeos: any[] = [];
    for (const sx of [-1, 1]) {
      const geo = new THREE.CylinderGeometry(ROOM.shadeTopR, ROOM.shadeBotR, ROOM.shadeH, 48, 1, true);
      geo.translate(sx * ROOM.lampX, ROOM.lampShadeBottom + ROOM.shadeH / 2, 0);
      shadeGeos.push(geo);
    }
    group.add(new THREE.Mesh(mergeAll(shadeGeos), shadeMat));

    // 灯口：朝下的亮盘 + 中心灯泡（不受光照，纯发光）
    const glowGeos: any[] = [];
    for (const sx of [-1, 1]) {
      const disc = new THREE.CircleGeometry(ROOM.shadeBotR - 0.012, 40);
      disc.rotateX(Math.PI / 2);            // 朝下
      disc.translate(sx * ROOM.lampX, ROOM.lampShadeBottom + 0.006, 0);
      glowGeos.push(disc);
      const bulb = new THREE.SphereGeometry(0.065, 16, 12);
      bulb.translate(sx * ROOM.lampX, ROOM.lampShadeBottom + 0.07, 0);
      glowGeos.push(bulb);
    }
    // 壁灯的发光泡
    const spots: { x: number; y: number; z: number; nz: number }[] = (group as any).userData.sconceSpots;
    for (const s of spots) {
      const b = new THREE.SphereGeometry(0.042, 12, 10);
      b.translate(s.x, s.y + 0.175, s.z + s.nz * 0.09);
      glowGeos.push(b);
    }
    group.add(new THREE.Mesh(mergeAll(glowGeos), glowMat));

    // 光锥（叠加混色，向下渐隐）
    const coneGeos: any[] = [];
    const coneTop = ROOM.lampShadeBottom + 0.02;
    const coneH = coneTop - 0.05;
    for (const sx of [-1, 1]) {
      const cone = new THREE.ConeGeometry(1.42, coneH, 56, 1, true);
      cone.translate(sx * ROOM.lampX, coneTop - coneH / 2, 0);
      coneGeos.push(cone);
    }
    const cones = new THREE.Mesh(mergeAll(coneGeos), coneMat);
    cones.renderOrder = 4;
    group.add(cones);
  }

  /* ── 端墙俱乐部旗帜（两面，带深色木框） ── */
  {
    const bannerTex = makeBannerTexture();
    const bannerMat = new THREE.MeshStandardMaterial({
      map: bannerTex, roughness: 0.85, metalness: 0, envMapIntensity: 0.15,
      emissive: 0x0e2a1e, emissiveMap: bannerTex, emissiveIntensity: 0.35,
    });
    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x3a2315, roughness: 0.55, metalness: 0, envMapIntensity: 0.3,
    });
    const frames: any[] = [];
    const bw = 1.7, bh = 1.06;
    for (const sx of [-1, 1]) {
      const x = sx * (ROOM.halfX - 0.035);
      const y = 2.0, z = 0;
      const p = planeMesh(bw, bh, bannerMat);
      p.position.set(x - sx * 0.012, y, z);
      p.rotation.y = sx > 0 ? -Math.PI / 2 : Math.PI / 2;
      group.add(p);
      // 边框：四条木条
      for (const [dy, hh] of [[bh / 2 + 0.04, 0.08], [-bh / 2 - 0.04, 0.08]] as [number, number][]) {
        const b = new THREE.BoxGeometry(0.035, hh, bw + 0.16);
        b.translate(x - sx * 0.005, y + dy, z);
        frames.push(b);
      }
      for (const dz of [bw / 2 + 0.04, -bw / 2 - 0.04]) {
        const b = new THREE.BoxGeometry(0.035, bh + 0.12, 0.08);
        b.translate(x - sx * 0.005, y, z + dz);
        frames.push(b);
      }
    }
    group.add(new THREE.Mesh(mergeAll(frames), frameMat));
  }

  /* ── 灯光 ── */
  // r160 默认物理光照单位（无 LEGACY_LIGHTS 的 π 倍）：半径衰减按 1/d²，数值按实测调过
  const hemi = new THREE.HemisphereLight(0x9a7a5c, 0x1a1c1e, 0.85);
  group.add(hemi);

  // 暖色主方向的补光（从 baulk 端斜上方漫过来，给暗部球一点体积）
  const fill = new THREE.DirectionalLight(0xc79a6e, 0.42);
  fill.position.set(m(-2600), m(3400), m(1800));
  group.add(fill);

  // 冷色轮廓光（从黑球端后上方，打亮球与木框的边）
  const rim = new THREE.DirectionalLight(0x7f9cc4, 0.32);
  rim.position.set(m(3200), m(2600), m(-1600));
  group.add(rim);

  // 端墙洗墙灯（两盏弱光，单独把两面端墙/护墙板/旗帜从黑里托出来；挂得高、离台面远）
  for (const sx of [-1, 1]) {
    const wash = new THREE.PointLight(0xffc890, 9, 9, 2);
    wash.position.set(sx * (ROOM.halfX - 1.1), 2.85, 0);
    group.add(wash);
  }

  // 壁灯暖光（两盏点光，照亮两侧墙面与护墙板；距离收短，不扫亮台呢）
  const sconces: any[] = [];
  for (const sz of [-1, 1]) {
    const pl = new THREE.PointLight(0xffb478, 30, 6.5, 2);
    pl.position.set(0, 1.9, sz * (ROOM.halfZ - 0.9));
    group.add(pl);
    sconces.push(pl);
  }

  return { group, lights: { hemi, fill, rim, sconces }, fade: { shade: shadeMat, glow: glowMat, cone: coneMat, brass: brassMat } };
}
