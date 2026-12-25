/* 05 · 程序化贴图（无外链资源）—— 迁移自 legacy/snooker.html 05 段。
   台呢法线/织纹、木纹、环境反射贴图全部用 canvas 代码生成。 */

import * as THREE from 'three';

type Ctx2D = CanvasRenderingContext2D;

function canvas2d(w: number, h: number): [HTMLCanvasElement, Ctx2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('2D canvas unavailable');
  return [c, g];
}

/** 在画布上平铺绘制随机软斑，令贴图四边可以无缝相接 */
function tileableBlobs(
  g: Ctx2D, size: number, count: number, radius: readonly [number, number],
  jitter: readonly [number, number], fill: (v: number) => string,
): void {
  for (let i = 0; i < count; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const r = radius[0] + Math.random() * (radius[1] - radius[0]);
    const v = jitter[0] + Math.random() * (jitter[1] - jitter[0]);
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

/** 高度图 → 法线贴图 */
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

/** 台呢：细密绒毛的法线 + 一点点织纹明暗 */
export function makeClothMaps(): { normal: any; weave: any } {
  const size = 256;
  const [height, hg] = canvas2d(size, size);
  hg.fillStyle = '#808080';
  hg.fillRect(0, 0, size, size);
  tileableBlobs(hg, size, 900, [0.8, 2.6], [-40, 40], v => `rgb(${128 + v},${128 + v},${128 + v})`);

  const [blurred, bg] = canvas2d(size, size);
  bg.filter = 'blur(1.4px)';
  bg.drawImage(height, 0, 0);

  const normal = new THREE.CanvasTexture(heightToNormal(blurred, 2.2));
  normal.wrapS = normal.wrapT = THREE.RepeatWrapping;
  normal.colorSpace = THREE.NoColorSpace;

  // 织纹：横竖各一条很淡的经纬线
  const [c, g] = canvas2d(size, size);
  g.fillStyle = '#f0f0f0';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < size; i += 2) {
    g.fillStyle = 'rgba(0,0,0,0.045)';
    g.fillRect(i, 0, 1, size);
    g.fillStyle = 'rgba(255,255,255,0.05)';
    g.fillRect(0, i, size, 1);
  }
  const weave = new THREE.CanvasTexture(c);
  weave.wrapS = weave.wrapT = THREE.RepeatWrapping;
  weave.colorSpace = THREE.SRGBColorSpace;

  return { normal, weave };
}

/** 木纹：沿 x 方向的年轮线 */
export function makeWoodTexture(): any {
  const w = 512, h = 512;
  const [c, g] = canvas2d(w, h);
  g.fillStyle = '#2a1911';
  g.fillRect(0, 0, w, h);

  for (let i = 0; i < 380; i++) {
    const y0 = Math.random() * h;
    const amp = 1.5 + Math.random() * 9;
    const freq = 0.004 + Math.random() * 0.012;
    const light = Math.random() > 0.42;
    const alpha = (light ? 0.03 : 0.04) + Math.random() * 0.1;
    g.strokeStyle = light ? `rgba(126,78,46,${alpha})` : `rgba(8,4,2,${alpha})`;
    g.lineWidth = 0.5 + Math.random() * 2.4;
    g.beginPath();
    for (let x = 0; x <= w; x += 6) {
      const y = y0 + Math.sin(x * freq + i * 1.7) * amp;
      if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  }

  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(255,220,190,0.07)');
  grad.addColorStop(0.5, 'rgba(0,0,0,0.10)');
  grad.addColorStop(1, 'rgba(255,220,190,0.05)');
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** 程序生成的环境贴图：黑房间里两盏顶灯，给球提供高光与环境反射 */
export function makeEnvTexture(): any {
  const w = 1024, h = 512;
  const [c, g] = canvas2d(w, h);

  const bg = g.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#05070b');
  bg.addColorStop(0.45, '#070b10');
  bg.addColorStop(0.75, '#0a1410');
  bg.addColorStop(1, '#04080a');
  g.fillStyle = bg;
  g.fillRect(0, 0, w, h);

  // 台呢的绿色回光
  const bounce = g.createRadialGradient(w * 0.5, h * 0.86, 0, w * 0.5, h * 0.86, w * 0.42);
  bounce.addColorStop(0, 'rgba(30,86,60,0.30)');
  bounce.addColorStop(1, 'rgba(30,86,60,0)');
  g.fillStyle = bounce;
  g.fillRect(0, 0, w, h);

  // 两盏灯
  for (const cx of [w * 0.25, w * 0.75]) {
    const halo = g.createRadialGradient(cx, h * 0.1, 0, cx, h * 0.1, 190);
    halo.addColorStop(0, 'rgba(255,244,224,0.95)');
    halo.addColorStop(0.16, 'rgba(255,236,205,0.55)');
    halo.addColorStop(0.55, 'rgba(255,226,190,0.10)');
    halo.addColorStop(1, 'rgba(255,226,190,0)');
    g.fillStyle = halo;
    g.fillRect(0, 0, w, h);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
