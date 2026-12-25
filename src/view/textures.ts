/* 05 · 程序化贴图（无外链资源，全部 canvas 代码生成）。
   台呢法线/织纹、木纹 + 木纹法线、皮革、网兜、地板、墙面、灯罩、光锥、点位标记、环境反射贴图。
   T4 重写：颜色/纹理更克制、可平铺，并给球房与灯具补齐材质。 */

import * as THREE from 'three';
import { BAULK_X, HALF_L, HALF_W, SPOTS } from '../core/table';

type Ctx2D = CanvasRenderingContext2D;

function canvas2d(w: number, h: number): [HTMLCanvasElement, Ctx2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('2D canvas unavailable');
  return [c, g];
}

/** 可复现的小随机数发生器（贴图每次启动长得一样，方便截图对比） */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 在画布上平铺绘制随机软斑，令贴图四边可以无缝相接 */
function tileableBlobs(
  g: Ctx2D, size: number, count: number, radius: readonly [number, number],
  jitter: readonly [number, number], fill: (v: number) => string, rand: () => number = Math.random,
): void {
  for (let i = 0; i < count; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = radius[0] + rand() * (radius[1] - radius[0]);
    const v = jitter[0] + rand() * (jitter[1] - jitter[0]);
    g.fillStyle = fill(v);
    for (const ox of [-size, 0, size]) {
      for (const oy of [-size, 0, size]) {
        g.beginPath();
        g.arc(x + ox, y + oy, r, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
}

/** 高度图 → 法线贴图（可平铺） */
function heightToNormal(canvas: HTMLCanvasElement, strength: number): HTMLCanvasElement {
  const w = canvas.width, h = canvas.height;
  const src = (canvas.getContext('2d') as Ctx2D).getImageData(0, 0, w, h).data;
  const [out, og] = canvas2d(w, h);
  const img = og.createImageData(w, h);
  const at = (x: number, y: number): number =>
    src[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      let nx = -dx, ny = -dy, nz = 1;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      const i = (y * w + x) * 4;
      img.data[i] = (nx * 0.5 + 0.5) * 255;
      img.data[i + 1] = (ny * 0.5 + 0.5) * 255;
      img.data[i + 2] = (nz * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  og.putImageData(img, 0, 0);
  return out;
}

/* ── 台呢：细密绒毛的法线 + 织纹明暗 ── */
export function makeClothMaps(): { normal: any; weave: any } {
  const size = 256;
  const rand = rng(0xc10b);
  const [height, hg] = canvas2d(size, size);
  hg.fillStyle = '#808080';
  hg.fillRect(0, 0, size, size);
  tileableBlobs(hg, size, 900, [0.8, 2.6], [-40, 40], v => `rgb(${128 + v},${128 + v},${128 + v})`, rand);

  const [blurred, bg] = canvas2d(size, size);
  bg.filter = 'blur(1.4px)';
  bg.drawImage(height, 0, 0);

  const normal = new THREE.CanvasTexture(heightToNormal(blurred, 2.4));
  normal.wrapS = normal.wrapT = THREE.RepeatWrapping;
  normal.colorSpace = THREE.NoColorSpace;

  // 织纹：横竖经纬线 + 极淡的纱线抖动
  const [c, g] = canvas2d(size, size);
  g.fillStyle = '#f2f4f1';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < size; i += 2) {
    g.fillStyle = 'rgba(0,0,0,0.05)';
    g.fillRect(i, 0, 1, size);
    g.fillStyle = 'rgba(255,255,255,0.055)';
    g.fillRect(0, i, size, 1);
  }
  for (let i = 0; i < 520; i++) {
    const x = Math.floor(rand() * size), y = Math.floor(rand() * size);
    g.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.045)';
    g.fillRect(x, y, 1 + Math.floor(rand() * 6), 1);
  }
  const weave = new THREE.CanvasTexture(c);
  weave.wrapS = weave.wrapT = THREE.RepeatWrapping;
  weave.colorSpace = THREE.SRGBColorSpace;
  weave.anisotropy = 8;

  return { normal, weave };
}

/* ── 木纹：红木/桃花心木色的年轮线，沿 x 方向；另出一张法线给倒边高光 ── */
export function makeWoodTexture(): any {
  const w = 512, h = 512;
  const rand = rng(0x0d00d);
  const [c, g] = canvas2d(w, h);
  g.fillStyle = '#3a1d12';
  g.fillRect(0, 0, w, h);

  // 宽色带（心材深浅变化）
  for (let i = 0; i < 14; i++) {
    const y = rand() * h;
    const bh = 12 + rand() * 44;
    const dark = rand() > 0.5;
    const grd = g.createLinearGradient(0, y, 0, y + bh);
    const a = 0.10 + rand() * 0.14;
    grd.addColorStop(0, dark ? 'rgba(14,6,3,0)' : 'rgba(150,86,44,0)');
    grd.addColorStop(0.5, dark ? `rgba(14,6,3,${a})` : `rgba(150,86,44,${a})`);
    grd.addColorStop(1, dark ? 'rgba(14,6,3,0)' : 'rgba(150,86,44,0)');
    g.fillStyle = grd;
    g.fillRect(0, y, w, bh);
  }

  // 细年轮：正弦年轮 + 轻微弯折
  for (let i = 0; i < 420; i++) {
    const y0 = rand() * h;
    const amp = 1.2 + rand() * 7;
    const freq = 0.004 + rand() * 0.011;
    const light = rand() > 0.45;
    const alpha = (light ? 0.035 : 0.05) + rand() * 0.11;
    g.strokeStyle = light ? `rgba(176,102,54,${alpha})` : `rgba(10,5,3,${alpha})`;
    g.lineWidth = 0.5 + rand() * 2.2;
    g.beginPath();
    for (let x = 0; x <= w; x += 6) {
      const y = ((y0 + Math.sin(x * freq + i * 1.7) * amp) % h + h) % h;
      if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  }

  // 两道拼板缝，让一整圈木框看起来像多块木板拼接
  g.fillStyle = 'rgba(8,4,2,0.55)';
  g.fillRect(0, h * 0.33, w, 2);
  g.fillRect(0, h * 0.68, w, 2);
  g.fillStyle = 'rgba(196,120,66,0.14)';
  g.fillRect(0, h * 0.33 + 2, w, 1);
  g.fillRect(0, h * 0.68 + 2, w, 1);

  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(255,214,178,0.07)');
  grad.addColorStop(0.5, 'rgba(0,0,0,0.08)');
  grad.addColorStop(1, 'rgba(255,214,178,0.05)');
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** 木纹法线：由同一套年轮线生成的灰度高度图转出来 */
export function makeWoodNormal(): any {
  const w = 512, h = 512;
  const rand = rng(0x0d00d);
  const [c, g] = canvas2d(w, h);
  g.fillStyle = '#808080';
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 420; i++) {
    const y0 = rand() * h;
    const amp = 1.2 + rand() * 7;
    const freq = 0.004 + rand() * 0.011;
    const up = rand() > 0.5;
    const a = 0.10 + rand() * 0.22;
    g.strokeStyle = up ? `rgba(230,230,230,${a})` : `rgba(30,30,30,${a})`;
    g.lineWidth = 0.6 + rand() * 2;
    g.beginPath();
    for (let x = 0; x <= w; x += 6) {
      const y = ((y0 + Math.sin(x * freq + i * 1.7) * amp) % h + h) % h;
      if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  }
  const [blurred, bg] = canvas2d(w, h);
  bg.filter = 'blur(0.8px)';
  bg.drawImage(c, 0, 0);
  const n = new THREE.CanvasTexture(heightToNormal(blurred, 1.6));
  n.wrapS = n.wrapT = THREE.RepeatWrapping;
  n.colorSpace = THREE.NoColorSpace;
  return n;
}

/* ── 球杆木纹：纵向细纹（沿 v 方向），浅色枫木 / 深色乌木两用（靠材质 color 染色） ── */
export function makeMapleTexture(): any {
  const w = 128, h = 512;
  const rand = rng(0x3a9e);
  const [c, g] = canvas2d(w, h);
  g.fillStyle = '#d9c9a8';
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 90; i++) {
    const x0 = rand() * w;
    const light = rand() > 0.5;
    const alpha = 0.05 + rand() * 0.16;
    g.strokeStyle = light ? `rgba(255,246,224,${alpha})` : `rgba(96,66,34,${alpha})`;
    g.lineWidth = 0.6 + rand() * 2.4;
    g.beginPath();
    for (let y = 0; y <= h; y += 8) {
      const x = x0 + Math.sin(y * 0.018 + i) * 2.4;
      if (y === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  }
  // 木节的淡斑
  for (let i = 0; i < 5; i++) {
    const x = rand() * w, y = rand() * h;
    const gr = g.createRadialGradient(x, y, 0, x, y, 16 + rand() * 10);
    gr.addColorStop(0, 'rgba(90,58,28,0.28)');
    gr.addColorStop(1, 'rgba(90,58,28,0)');
    g.fillStyle = gr;
    g.fillRect(x - 30, y - 30, 60, 60);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/* ── 皮革：袋口包边 / 皮袋，细荔枝纹 ── */
export function makeLeatherTexture(): any {
  const size = 256;
  const rand = rng(0x1ea7);
  const [c, g] = canvas2d(size, size);
  g.fillStyle = '#3a241a';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < 2600; i++) {
    const x = rand() * size, y = rand() * size, r = 1.2 + rand() * 2.6;
    const v = 30 + Math.floor(rand() * 44);
    g.fillStyle = `rgba(${v + 28},${v + 6},${v - 6},0.5)`;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/* ── 网兜：斜方格 + 透明底，套在袋筒内壁看得见深度 ── */
export function makeNetTexture(): any {
  const size = 128;
  const [c, g] = canvas2d(size, size);
  g.clearRect(0, 0, size, size);
  g.strokeStyle = 'rgba(214,196,160,0.85)';
  g.lineWidth = 2.2;
  for (let i = -size; i < size * 2; i += 16) {
    g.beginPath(); g.moveTo(i, 0); g.lineTo(i + size, size); g.stroke();
    g.beginPath(); g.moveTo(i + size, 0); g.lineTo(i, size); g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/* ── 地板：深色胡桃木长条地板，可平铺 ── */
export function makeFloorTexture(): any {
  const w = 512, h = 512;
  const rand = rng(0xf100);
  const [c, g] = canvas2d(w, h);
  const plank = 64;
  for (let row = 0; row < h / plank; row++) {
    const y = row * plank;
    const base = 26 + Math.floor(rand() * 12);
    g.fillStyle = `rgb(${base + 20},${base + 6},${base - 4})`;
    g.fillRect(0, y, w, plank);
    // 木纹
    for (let i = 0; i < 26; i++) {
      const yy = y + 3 + rand() * (plank - 6);
      const light = rand() > 0.5;
      g.strokeStyle = light ? 'rgba(150,96,54,0.16)' : 'rgba(6,3,2,0.26)';
      g.lineWidth = 0.6 + rand() * 1.6;
      g.beginPath();
      for (let x = 0; x <= w; x += 16) {
        const dy = Math.sin(x * 0.02 + i) * 2.2;
        if (x === 0) g.moveTo(x, yy + dy); else g.lineTo(x, yy + dy);
      }
      g.stroke();
    }
    // 横向接缝
    g.fillStyle = 'rgba(0,0,0,0.55)';
    g.fillRect(0, y, w, 2);
    // 每排错开一块竖缝
    const jx = ((row * 197) % w);
    g.fillRect(jx, y, 2, plank);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/* ── 墙面：暗色布纹墙纸 + 极淡的竖向条纹，可平铺 ── */
export function makeWallTexture(): any {
  const w = 256, h = 256;
  const rand = rng(0x4a11);
  const [c, g] = canvas2d(w, h);
  g.fillStyle = '#1d2422';
  g.fillRect(0, 0, w, h);
  for (let x = 0; x < w; x += 32) {
    g.fillStyle = 'rgba(255,255,255,0.022)';
    g.fillRect(x, 0, 14, h);
    g.fillStyle = 'rgba(0,0,0,0.10)';
    g.fillRect(x + 28, 0, 2, h);
  }
  for (let i = 0; i < 2400; i++) {
    const x = rand() * w, y = rand() * h;
    g.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.022)' : 'rgba(0,0,0,0.05)';
    g.fillRect(x, y, 1 + rand() * 3, 1 + rand() * 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/* ── 灯罩：奶白布罩，透光时的经纬肌理 ── */
export function makeShadeTexture(): any {
  const w = 256, h = 128;
  const rand = rng(0x5ade);
  const [c, g] = canvas2d(w, h);
  const grd = g.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0, '#d9b77e');
  grd.addColorStop(0.45, '#f4e0b4');
  grd.addColorStop(1, '#ffe9bc');
  g.fillStyle = grd;
  g.fillRect(0, 0, w, h);
  for (let y = 0; y < h; y += 2) {
    g.fillStyle = 'rgba(120,80,36,0.07)';
    g.fillRect(0, y, w, 1);
  }
  for (let x = 0; x < w; x += 3) {
    g.fillStyle = 'rgba(120,80,36,0.05)';
    g.fillRect(x, 0, 1, h);
  }
  for (let i = 0; i < 160; i++) {
    g.fillStyle = `rgba(255,240,210,${0.02 + rand() * 0.04})`;
    g.fillRect(rand() * w, rand() * h, 2 + rand() * 5, 1 + rand() * 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/* ── 光锥：上浓下淡的暖白光柱；横向按 sin²(2πu) 在轮廓边缘渐隐（叠加混色用） ── */
export function makeConeTexture(): any {
  const w = 128, h = 256;
  const [c, g] = canvas2d(w, h);
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1);                               // 0 = 灯罩端，1 = 落台端
    const vertical = Math.pow(1 - t, 2.2) * 0.72 + Math.pow(1 - t, 6) * 0.28;
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const side = Math.pow(Math.abs(Math.sin(u * Math.PI * 2)), 2.2);   // 侧视轮廓边缘 → 0
      const a = Math.max(0, Math.min(1, vertical * side));
      const i = (y * w + x) * 4;
      img.data[i] = 255;
      img.data[i + 1] = 232;
      img.data[i + 2] = 190;
      img.data[i + 3] = Math.round(a * 255);
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/** 台面点位标记（透明贴花）：baulk 线、D 区弧线、六个彩球点，外加极淡的台呢磨损/巧粉痕 */
export function makeMarkingsTexture(): any {
  const pad = 100;                           // 与 T.clothPad 一致；调用方按同一范围铺贴花
  const spanX = (HALF_L + pad) * 2;
  const spanZ = (HALF_W + pad) * 2;
  const W = 2048, H = Math.round(W * spanZ / spanX);
  const [c, g] = canvas2d(W, H);
  const X = (x: number): number => (x + spanX / 2) / spanX * W;
  const Y = (z: number): number => (z + spanZ / 2) / spanZ * H;
  const rand = rng(0x0a7c);

  g.clearRect(0, 0, W, H);

  /* 细微磨损：baulk 线附近的开球区、六个点位周围、库边一线的淡淡巧粉/绒毛压痕 */
  const px = (mm: number): number => (mm / spanX) * W;
  const wear = g.createLinearGradient(X(BAULK_X - 170), 0, X(BAULK_X + 170), 0);
  wear.addColorStop(0, 'rgba(232,236,214,0)');
  wear.addColorStop(0.5, 'rgba(232,236,214,0.055)');
  wear.addColorStop(1, 'rgba(232,236,214,0)');
  g.fillStyle = wear;
  g.fillRect(X(BAULK_X - 170), 0, px(340), H);
  for (const k of Object.keys(SPOTS) as (keyof typeof SPOTS)[]) {
    const s = SPOTS[k];
    const rr = px(120);
    const gr = g.createRadialGradient(X(s.x), Y(s.z), 0, X(s.x), Y(s.z), rr);
    gr.addColorStop(0, 'rgba(236,238,220,0.055)');
    gr.addColorStop(1, 'rgba(236,238,220,0)');
    g.fillStyle = gr;
    g.fillRect(X(s.x) - rr, Y(s.z) - rr, rr * 2, rr * 2);
  }
  for (let i = 0; i < 520; i++) {
    const x = rand() * W, y = rand() * H;
    const a = 0.012 + rand() * 0.03;
    g.fillStyle = rand() > 0.45 ? `rgba(226,236,210,${a})` : `rgba(6,26,16,${a * 1.4})`;
    g.beginPath();
    g.ellipse(x, y, 2 + rand() * 10, 1 + rand() * 3, rand() * Math.PI, 0, Math.PI * 2);
    g.fill();
  }

  /* 点位线：象牙白，略透明，能被灯光照到 */
  g.strokeStyle = 'rgba(240,234,214,0.90)';
  g.fillStyle = 'rgba(240,234,214,0.90)';
  g.lineWidth = Math.max(1.6, (3.2 / spanX) * W);
  g.lineCap = 'round';
  g.shadowColor = 'rgba(0,0,0,0.35)';
  g.shadowBlur = 3;

  // baulk 线
  g.beginPath();
  g.moveTo(X(BAULK_X), Y(-HALF_W));
  g.lineTo(X(BAULK_X), Y(HALF_W));
  g.stroke();

  // D 区半圆（朝 baulk 端）
  g.beginPath();
  g.arc(X(BAULK_X), Y(0), (292 / spanX) * W, Math.PI / 2, Math.PI * 1.5);
  g.stroke();

  g.shadowBlur = 0;
  // 六个彩球点
  const rSpot = Math.max(1.8, (4.8 / spanX) * W);
  for (const k of Object.keys(SPOTS) as (keyof typeof SPOTS)[]) {
    const s = SPOTS[k];
    g.beginPath();
    g.arc(X(s.x), Y(s.z), rSpot, 0, Math.PI * 2);
    g.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/** 辅助线管状贴图：u 绕圆周 —— 两侧深色描边、中心亮芯，在亮台呢与暗处都读得出 */
export function makeLineTexture(): any {
  const w = 64, h = 8;
  const [c, g] = canvas2d(w, h);
  const grd = g.createLinearGradient(0, 0, w, 0);
  grd.addColorStop(0.0, 'rgba(8,16,12,0.0)');
  grd.addColorStop(0.16, 'rgba(8,16,12,0.62)');
  grd.addColorStop(0.34, 'rgba(255,255,255,1)');
  grd.addColorStop(0.5, 'rgba(255,255,255,1)');
  grd.addColorStop(0.66, 'rgba(255,255,255,1)');
  grd.addColorStop(0.84, 'rgba(8,16,12,0.62)');
  grd.addColorStop(1.0, 'rgba(8,16,12,0.0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** 程序生成的环境贴图：暖色球房 + 两盏明亮的罩灯（球面高光的主要来源）
    等距柱状：u=0.5 朝 +x（黑球端），u=0/1 朝 -x（baulk 端），v=0 天顶。 */
export function makeEnvTexture(): any {
  const w = 1024, h = 512;
  const [c, g] = canvas2d(w, h);

  // 天顶 → 墙面 → 地面
  const bg = g.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#1b140d');
  bg.addColorStop(0.32, '#241a12');
  bg.addColorStop(0.5, '#150f0c');
  bg.addColorStop(0.72, '#0c1210');
  bg.addColorStop(0.86, '#0d1110');
  bg.addColorStop(1, '#070909');
  g.fillStyle = bg;
  g.fillRect(0, 0, w, h);

  // 台呢的绿色回光（下半球）
  const bounce = g.createRadialGradient(w * 0.5, h * 0.80, 0, w * 0.5, h * 0.80, w * 0.46);
  bounce.addColorStop(0, 'rgba(26,104,70,0.55)');
  bounce.addColorStop(0.55, 'rgba(22,86,60,0.22)');
  bounce.addColorStop(1, 'rgba(22,86,60,0)');
  g.fillStyle = bounce;
  g.fillRect(0, 0, w, h);

  // 墙面暖色壁灯 / 护墙板的低亮度反射，让暗部球（黑球）有轮廓
  for (const u of [0.05, 0.28, 0.52, 0.78]) {
    const gx = u * w, gy = h * 0.56;
    const gr = g.createRadialGradient(gx, gy, 0, gx, gy, 120);
    gr.addColorStop(0, 'rgba(255,196,126,0.42)');
    gr.addColorStop(0.4, 'rgba(206,140,84,0.16)');
    gr.addColorStop(1, 'rgba(120,80,50,0)');
    g.fillStyle = gr;
    g.fillRect(gx - 130, gy - 130, 260, 260);
  }

  // 两盏罩灯：世界坐标 (±1.05m, 1.85m, 0) → 仰角 60°、经度在 x 轴两端
  // equirect 约定：u = atan2(z,x)/2π + 0.5（+x → 0.5，−x → 0/1），canvas 顶部 = 天顶
  const lampV = 0.5 - Math.atan2(1.85, 1.05) / Math.PI;   // ≈ 0.164
  const cy = lampV * h;
  for (const cx of [0.5 * w, 0, w]) {
    // 灯罩外形：亮暖色椭圆（给球面两枚清晰高光）
    g.save();
    g.translate(cx, cy);
    g.scale(1.75, 1.0);
    const halo = g.createRadialGradient(0, 0, 0, 0, 0, 95);
    halo.addColorStop(0, 'rgba(255,250,236,1)');
    halo.addColorStop(0.30, 'rgba(255,241,212,0.97)');
    halo.addColorStop(0.52, 'rgba(255,226,180,0.48)');
    halo.addColorStop(0.78, 'rgba(255,214,160,0.10)');
    halo.addColorStop(1, 'rgba(255,210,150,0)');
    g.fillStyle = halo;
    g.fillRect(-105, -105, 210, 210);
    g.restore();
    // 灯罩下沿（灯口）更亮的一圈
    g.save();
    g.translate(cx, cy + 16);
    g.scale(2.1, 0.42);
    const mouth = g.createRadialGradient(0, 0, 0, 0, 0, 46);
    mouth.addColorStop(0, 'rgba(255,255,250,1)');
    mouth.addColorStop(0.7, 'rgba(255,247,228,0.98)');
    mouth.addColorStop(1, 'rgba(255,238,204,0)');
    g.fillStyle = mouth;
    g.beginPath();
    g.arc(0, 0, 46, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }

  // 一侧极淡的冷色轮廓光（暗部边缘）
  const rim = g.createLinearGradient(w * 0.62, h * 0.2, w * 0.62, h * 0.95);
  rim.addColorStop(0, 'rgba(120,150,190,0)');
  rim.addColorStop(0.45, 'rgba(120,150,190,0.12)');
  rim.addColorStop(1, 'rgba(120,150,190,0)');
  g.fillStyle = rim;
  g.fillRect(w * 0.56, 0, w * 0.12, h);

  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
