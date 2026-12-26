import { describe, expect, test } from 'vitest';
import {
  TOUCH_AIM_SCALE,
  TOUCH_VERTICAL,
  ELEV_STOPS,
  POWER_STOPS,
  newSingleDrag,
  stepSingleDrag,
  touchAimDelta,
  touchEyeDelta,
  pinchScale,
  touchPowerDelta,
  powerFromRulerY,
  pointerSpread,
  pointerMid,
  twoFingerOf,
  classifyTwoFinger,
  nextElevation,
  curvePower,
} from '../src/ui/gesture';
import { AIM, CAM } from '../src/view/rig';

describe('touchAimDelta：单指横拖瞄准', () => {
  test('柔和手感（默认）的灵敏度低于鼠标基准', () => {
    const yaw0 = 0.3;
    const soft = touchAimDelta(yaw0, 100, AIM.radPerPx);
    const norm = touchAimDelta(yaw0, 100, AIM.radPerPx, 'norm');
    expect(soft).toBeGreaterThan(yaw0);
    expect(Math.abs(soft - yaw0)).toBeCloseTo(100 * AIM.radPerPx * TOUCH_AIM_SCALE.soft, 10);
    expect(Math.abs(norm - yaw0)).toBeCloseTo(100 * AIM.radPerPx, 10);
    expect(Math.abs(soft - yaw0)).toBeLessThan(Math.abs(norm - yaw0));
  });

  test('零位移不改变 yaw；反向拖对称', () => {
    expect(touchAimDelta(1.2, 0, AIM.radPerPx)).toBe(1.2);
    const r = touchAimDelta(0, 40, AIM.radPerPx);
    const l = touchAimDelta(0, -40, AIM.radPerPx);
    expect(r).toBeCloseTo(-l, 12);
  });

  test('单调性：同一基准 rate 下，横向位移越大 yaw 变化越大', () => {
    let prev = -Infinity;
    for (let dx = 0; dx <= 200; dx += 20) {
      const y = touchAimDelta(0, dx, AIM.radPerPx);
      expect(y).toBeGreaterThan(prev);
      prev = y;
    }
  });
});

describe('touchEyeDelta：单指竖拖调眼高', () => {
  test('向下拖压低眼高、向上拖抬高，并夹在相机范围内', () => {
    const mid = touchEyeDelta(400, 50, CAM.eyeMinHeight, CAM.eyeMaxHeight);
    expect(mid).toBeCloseTo(400 - 50 * TOUCH_VERTICAL.mmPerPx, 10);
    expect(touchEyeDelta(400, -50, CAM.eyeMinHeight, CAM.eyeMaxHeight)).toBeGreaterThan(400);
    expect(touchEyeDelta(CAM.eyeMinHeight + 1, 10000, CAM.eyeMinHeight, CAM.eyeMaxHeight)).toBe(CAM.eyeMinHeight);
    expect(touchEyeDelta(CAM.eyeMaxHeight - 1, -10000, CAM.eyeMinHeight, CAM.eyeMaxHeight)).toBe(CAM.eyeMaxHeight);
  });

  test('零位移保持不变', () => {
    expect(touchEyeDelta(230, 0, CAM.eyeMinHeight, CAM.eyeMaxHeight)).toBe(230);
  });
});

describe('stepSingleDrag：单指手势阶段判定', () => {
  test('小抖动（未过门槛）保持 pending，不产生增量', () => {
    const d = newSingleDrag();
    const r1 = stepSingleDrag(d, 100, 100, 100, 100, 10);
    expect(r1).toEqual({ phase: 'pending', aimDx: 0, eyeDy: 0 });
    const r2 = stepSingleDrag(d, 104, 102, 100, 100, 40);
    expect(r2.phase).toBe('pending');
    expect(r2.aimDx).toBe(0);
    expect(r2.eyeDy).toBe(0);
  });

  test('横向短拖 → aim；之后每帧给出横向增量', () => {
    const d = newSingleDrag();
    stepSingleDrag(d, 100, 200, 100, 200, 0);          // 基线
    const r = stepSingleDrag(d, 130, 203, 100, 200, 50);
    expect(r.phase).toBe('aim');
    // 判定当帧不产生增量（从下一点开始算）
    expect(r.aimDx).toBe(0);
    const r2 = stepSingleDrag(d, 150, 204, 100, 200, 80);
    expect(r2).toEqual({ phase: 'aim', aimDx: 20, eyeDy: 0 });
    const r3 = stepSingleDrag(d, 140, 204, 100, 200, 110);
    expect(r3.aimDx).toBe(-10);
  });

  test('纵向拖 → eye（调眼高）', () => {
    const d = newSingleDrag();
    stepSingleDrag(d, 100, 200, 100, 200, 0);
    const r = stepSingleDrag(d, 104, 240, 100, 200, 80);
    expect(r.phase).toBe('eye');
    const r2 = stepSingleDrag(d, 104, 260, 100, 200, 120);
    expect(r2).toEqual({ phase: 'eye', aimDx: 0, eyeDy: 20 });
  });

  test('长按（>600ms）后以纵向为主的拖也判为 eye', () => {
    // 横 20、纵 24：未长按时纵向还不够「明显偏竖」（24 <= 20×1.3）→ aim
    const dShort = newSingleDrag();
    stepSingleDrag(dShort, 100, 200, 100, 200, 0);
    expect(stepSingleDrag(dShort, 120, 224, 100, 200, 100).phase).toBe('aim');
    // 同样的位移但按了 700ms → 判为长按竖拖 → eye
    const dLong = newSingleDrag();
    stepSingleDrag(dLong, 100, 200, 100, 200, 0);
    expect(stepSingleDrag(dLong, 120, 224, 100, 200, 700).phase).toBe('eye');
  });

  test('阶段一旦确定就不再来回跳', () => {
    const d = newSingleDrag();
    stepSingleDrag(d, 100, 200, 100, 200, 0);
    stepSingleDrag(d, 130, 200, 100, 200, 30);         // aim
    expect(d.phase).toBe('aim');
    const r = stepSingleDrag(d, 130, 400, 100, 200, 60);  // 之后大幅纵向移动仍算 aim
    expect(r.phase).toBe('aim');
    expect(r.eyeDy).toBe(0);
    expect(r.aimDx).toBe(0);
  });
});

describe('pinchScale：双指捏合改镜头距离', () => {
  test('张开（spread 增大）→ 距离变小；捏合（spread 减小）→ 距离变大', () => {
    const out = pinchScale(1000, 100, 150, CAM.pullMin, CAM.pullMax);
    expect(out).toBeCloseTo(1000 * (100 / 150), 10);
    const pin = pinchScale(1000, 150, 100, CAM.pullMin, CAM.pullMax);
    expect(pin).toBeCloseTo(1000 * (150 / 100), 10);
    // 两个等幅反向的捏合互为逆
    expect(pinchScale(pin, 100, 150, CAM.pullMin, CAM.pullMax)).toBeCloseTo(1000, 8);
  });

  test('夹在 [minDist, maxDist] 之间；非法输入返回原值', () => {
    expect(pinchScale(1000, 10, 100000, CAM.pullMin, CAM.pullMax)).toBe(CAM.pullMin);
    expect(pinchScale(3000, 100000, 10, CAM.pullMin, CAM.pullMax)).toBe(CAM.pullMax);
    expect(pinchScale(1234, 0, 50, CAM.pullMin, CAM.pullMax)).toBe(1234);
    expect(pinchScale(1234, 50, 0, CAM.pullMin, CAM.pullMax)).toBe(1234);
    expect(pinchScale(1234, 50, NaN, CAM.pullMin, CAM.pullMax)).toBe(1234);
  });

  test('单调性：同一初始距离下 spread 越大距离越小', () => {
    let prev = Infinity;
    for (let s = 50; s <= 250; s += 25) {
      const d = pinchScale(2000, 100, s, 100, 100000);
      expect(d).toBeLessThan(prev);
      prev = d;
    }
  });
});

describe('touchPowerDelta：双指上下滑改力度', () => {
  test('上滑加重、下滑减轻，并在 [0.02, 1] 夹取', () => {
    expect(touchPowerDelta(0.5, -52)).toBeGreaterThan(0.5);
    expect(touchPowerDelta(0.5, 52)).toBeLessThan(0.5);
    expect(touchPowerDelta(0.5, 0)).toBe(0.5);
    expect(touchPowerDelta(0.1, 100000)).toBe(0.02);
    expect(touchPowerDelta(0.9, -100000)).toBe(1);
  });

  test('对称：上滑 x 与下滑 x 的增量互为相反数（未触边界时）', () => {
    const up = touchPowerDelta(0.5, -30) - 0.5;
    const dn = touchPowerDelta(0.5, 30) - 0.5;
    expect(up).toBeCloseTo(-dn, 10);
  });
});

describe('powerFromRulerY：竖直力度尺点选', () => {
  test('底部 = 最小力度，顶部 = 1，越界夹取', () => {
    expect(powerFromRulerY(100, 0, 100)).toBe(0.02);
    expect(powerFromRulerY(0, 0, 100)).toBe(1);
    expect(powerFromRulerY(50, 0, 100)).toBeCloseTo(0.5, 10);
    expect(powerFromRulerY(9999, 0, 100)).toBe(0.02);
    expect(powerFromRulerY(-50, 0, 100)).toBe(1);
  });

  test('高度为 0 时不除零，返回最小力度', () => {
    expect(powerFromRulerY(10, 0, 0)).toBe(0.02);
  });

  test('单调性：y 越小（越靠上）力度越大', () => {
    let prev = -Infinity;
    for (let y = 200; y >= 0; y -= 20) {
      const p = powerFromRulerY(y, 0, 200);
      expect(p).toBeGreaterThanOrEqual(prev);
      prev = p;
    }
  });
});

describe('双指几何与意图分类', () => {
  test('pointerSpread / pointerMid 基本几何', () => {
    expect(pointerSpread({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(pointerMid({ x: 0, y: 0 }, { x: 10, y: 20 })).toEqual({ x: 5, y: 10 });
    const tf = twoFingerOf(
      { id: 1, x: 0, y: 0, startX: 0, startY: 0, startT: 0 },
      { id: 2, x: 6, y: 8, startX: 6, startY: 8, startT: 0 },
    );
    expect(tf.spread).toBe(10);
    expect(tf.midX).toBe(3);
    expect(tf.midY).toBe(4);
  });

  test('小变化归 none；spread 变化大归 pinch；中点纵移大归 power', () => {
    expect(classifyTwoFinger(100, 102, 50, 51)).toBe('none');
    expect(classifyTwoFinger(100, 130, 50, 51)).toBe('pinch');
    expect(classifyTwoFinger(100, 101, 50, 80)).toBe('power');
    // 大幅捏合（横向位移远大于纵向）即使中点也动了一点仍是 pinch
    expect(classifyTwoFinger(100, 180, 50, 62)).toBe('pinch');
  });
});

describe('仰角档位与力度曲线', () => {
  test('nextElevation 沿档位循环并回到 0', () => {
    expect(ELEV_STOPS[0]).toBe(0);
    expect(nextElevation(0)).toBe(ELEV_STOPS[1]);
    expect(nextElevation(4.8)).toBe(5);                // 已贴近下一档 → 直接到 5
    expect(nextElevation(4.9)).toBe(5);
    expect(nextElevation(5)).toBe(10);
    expect(nextElevation(60)).toBe(0);
    expect(nextElevation(59.2)).toBe(60);
    let cur = 0;
    for (let i = 0; i < ELEV_STOPS.length; i++) cur = nextElevation(cur);
    expect(cur).toBe(0);
  });

  test('POWER_STOPS 递增且在 (0,1]', () => {
    for (let i = 1; i < POWER_STOPS.length; i++) expect(POWER_STOPS[i]).toBeGreaterThan(POWER_STOPS[i - 1]);
    expect(POWER_STOPS[POWER_STOPS.length - 1]).toBe(1);
  });

  test('curvePower：linear 原样、soft 低段更细、端点与越界安全', () => {
    expect(curvePower(0.5, 'linear')).toBe(0.5);
    expect(curvePower(0.5, 'soft')).toBeLessThan(0.5);
    expect(curvePower(0, 'soft')).toBe(0);
    expect(curvePower(1, 'soft')).toBe(1);
    expect(curvePower(-3, 'soft')).toBe(0);
    expect(curvePower(9, 'soft')).toBe(1);
    expect(curvePower(0.5, 'soft')).toBeCloseTo(Math.pow(0.5, 1.6), 12);
  });
});
