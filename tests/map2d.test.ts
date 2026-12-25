import { describe, test } from 'vitest';
import {
  DEFAULT_MAP_CAPTION,
  MAP_BOUNDS,
  ballColour,
  drawMap2D,
  fitTransform,
  renderMap2D,
} from '../src/view/map2d';
import type { Ctx2DLike, Map2DView } from '../src/view/map2d';
import { initialLayout, POCKETS, T } from '../src/core/table';
import type { BallLayout } from '../src/core/table';
import { aimGuide, previewShot } from '../src/core/preview';
import {
  SCORE_HISTORY_MAX,
  gradeClass,
  historySummaryText,
  pushScoreHistory,
  scoreLines,
  thicknessText,
} from '../src/ui/scorecard-pure';
import { scoreShot, summarizeScores } from '../src/core/score';

function ok(cond: unknown, msg?: string): void {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

/** 记录型假 2D 上下文：只记调用，不断言内部实现 */
function fakeCtx(): Ctx2DLike & { calls: Array<{ op: string; args: any[] }> } {
  const calls: Array<{ op: string; args: any[] }> = [];
  const rec = (op: string) => (...args: any[]): void => { calls.push({ op, args }); };
  return {
    calls,
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter',
    font: '', textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1,
    save: rec('save'), restore: rec('restore'), beginPath: rec('beginPath'), closePath: rec('closePath'),
    moveTo: rec('moveTo'), lineTo: rec('lineTo'), arc: rec('arc'), fillRect: rec('fillRect'),
    strokeRect: rec('strokeRect'), fill: rec('fill'), stroke: rec('stroke'), fillText: rec('fillText'),
    setLineDash: rec('setLineDash'),
  };
}

const W = 1000, H = 560;

describe('2D 全台俯视图：比例与底图', () => {
  test('变换保持台面长宽比：整张台（含木框）等比放进画布并居中', () => {
    const tf = fitTransform(W, H, 10);
    const left = tf.sx(-MAP_BOUNDS.halfX), right = tf.sx(MAP_BOUNDS.halfX);
    const top = tf.sy(-MAP_BOUNDS.halfZ), bottom = tf.sy(MAP_BOUNDS.halfZ);
    const scaleX = (right - left) / (MAP_BOUNDS.halfX * 2);
    const scaleY = (bottom - top) / (MAP_BOUNDS.halfZ * 2);
    eq(scaleX, scaleY, 'x / z 比例必须一致（不拉伸）');
    near(tf.sx(0), W / 2, 1e-9, '台面中心在画布中心 x');
    near(tf.sy(0), H / 2, 1e-9, '台面中心在画布中心 y');
    ok(left >= 10 - 1e-9 && right <= W - 10 + 1e-9, '左右留边距');
    ok(top >= 10 - 1e-9 && bottom <= H - 10 + 1e-9, '上下留边距');
    ok(right - left > bottom - top, '台是长的：屏幕横向更宽');
    ok(tf.sx(-1784.5) < tf.sx(1784.5), 'baulk 端在左、黑球端在右（与 legacy 俯视一致）');
    ok(tf.sy(-889) < tf.sy(889), '+z 在下方');
  });

  test('球色与台面一致：母球奶白、红球暗红、彩球用 layout 的 hex', () => {
    const layout = initialLayout();
    const cue = layout.find(b => b.id === 'cue')!;
    const red = layout.find(b => b.id === 'red-0')!;
    const black = layout.find(b => b.id === 'black')!;
    const blue = layout.find(b => b.id === 'blue')!;
    eq(ballColour(cue), '#f6f3e7');
    eq(ballColour(red), '#b00024');
    eq(ballColour(black), '#0b0b0e');
    eq(ballColour(blue), '#17479e');
    eq(ballColour({ kind: 'red' }), '#b00024', '缺 hex 时的红球色');
  });

  test('画完整一帧：底色/木框/台呢/袋口/baulk 线/D 区/点位都画了；已落袋的球不画', () => {
    const ctx = fakeCtx();
    const balls = initialLayout() as BallLayout[];
    const view: Map2DView = { balls, width: W, height: H, caption: DEFAULT_MAP_CAPTION };
    drawMap2D(ctx, view);
    const ops = ctx.calls.map(c => c.op);
    ok(ops.filter(o => o === 'fillRect').length >= 3, '背景 + 木框 + 台呢');
    ok(ops.includes('strokeRect'), '台呢边线 / 库皮');
    // 6 个袋口 + 6 个点位 + 22 颗球(+高光) 的 arc
    const arcs = ctx.calls.filter(c => c.op === 'arc').length;
    ok(arcs >= 6 + 6 + 22 + 22, `弧线数量应覆盖袋口/点位/球/高光，实际 ${arcs}`);
    ok(ops.includes('fillText'), '底部说明文字');
    // 说明文字内容
    const texts = ctx.calls.filter(c => c.op === 'fillText').map(c => c.args[0]);
    ok(texts.includes(DEFAULT_MAP_CAPTION), '说明文字应含「2D 俯视 · T 回 3D」');

    // 计算袋口应有 6 个，且都在画布内
    const tf = fitTransform(W, H, Math.max(8, Math.min(W, H) * 0.03));
    for (const p of POCKETS) {
      ok(tf.sx(p.x) > 0 && tf.sx(p.x) < W && tf.sy(p.z) > 0 && tf.sy(p.z) < H, `袋口 ${p.id} 应在画布内`);
    }
    // baulk 线在 x = BAULK_X 处附近有一条竖线（moveTo + lineTo 同 x）
    const hasBaulk = ctx.calls.some((c, i) => c.op === 'moveTo' && ctx.calls[i + 1]?.op === 'lineTo'
      && Math.abs(c.args[0] - tf.sx(-1784.5 + T.baulkFromBaulk)) < 1e-6
      && Math.abs(ctx.calls[i + 1].args[0] - c.args[0]) < 1e-6
      && Math.abs(ctx.calls[i + 1].args[1] - c.args[1]) > 100);
    ok(hasBaulk, '应画出 baulk 线（x = BAULK_X 的竖线）');
  });

  test('落袋的球不画：去掉一颗红球，画布上的球弧少一个', () => {
    const balls = initialLayout() as BallLayout[];
    const a = fakeCtx();
    drawMap2D(a, { balls, width: W, height: H });
    // 用球半径 r≈>3 的 arc 计数（球与高光）：把母球落袋后小球数应减少
    const cue = balls.find(b => b.id === 'cue')!;
    cue.onTable = false;
    const b = fakeCtx();
    drawMap2D(b, { balls, width: W, height: H });
    ok(b.calls.length < a.calls.length, '少画一颗球，调用数应变少');
  });

  test('叠加辅助线与走位预览：画幽灵球圈 / 出射方向 / 两条轨迹带 / 停点环 / 进袋绿环', () => {
    // 直球进中袋：母球 (0,-300)，红球 (0,100)，正对中袋
    const balls = initialLayout() as BallLayout[];
    for (const b of balls) b.onTable = false;
    const cue = balls.find(b => b.id === 'cue')!;
    const red = balls.find(b => b.id === 'red-0')!;
    cue.x = 0; cue.z = -300; cue.onTable = true;
    red.x = 0; red.z = 100; red.onTable = true;
    const yaw = Math.PI / 2;
    const shot = { yaw, power: 0.35 };
    const guide = aimGuide(cue, yaw, balls);
    const pv = previewShot(balls, shot);

    const plain = fakeCtx();
    drawMap2D(plain, { balls, width: W, height: H });
    const rich = fakeCtx();
    drawMap2D(rich, { balls, width: W, height: H, guide, preview: pv, yaw });
    ok(rich.calls.length > plain.calls.length + 10, '叠加辅助线/预览后应多画很多图元');
    ok(rich.calls.filter(c => c.op === 'stroke').length > plain.calls.filter(c => c.op === 'stroke').length + 5,
      '轨迹带/辅助线需要额外的 stroke');

    // 进袋的绿环：目标球进袋 → 预览里 targetPotted 为真，potted 给出袋口中心
    ok(pv.targetPotted, '该摆位目标球应进袋');
    const tp = pv.potted.find(p => p.id === pv.target!.id)!;
    const tf = fitTransform(W, H, Math.max(8, Math.min(W, H) * 0.03));
    const gx = tf.sx(tp.x), gy = tf.sy(tp.z);
    const greenRing = rich.calls.some((c, i) => c.op === 'arc' && c.args[0] === gx && c.args[1] === gy
      && rich.calls.slice(i + 1, i + 4).some(x => x.op === 'stroke'));
    ok(greenRing, '进袋应在袋口位置画环（arc + stroke）');
    // 停点环：母球停在台面
    ok(pv.cueStop, '母球应有停点');
    const sx = tf.sx(pv.cueStop!.x), sy = tf.sy(pv.cueStop!.z);
    ok(rich.calls.some(c => c.op === 'arc' && c.args[0] === sx && c.args[1] === sy), '母球停点应画环');

    // 没有 guide 时只用 yaw 画一条瞄准虚线
    const yawOnly = fakeCtx();
    drawMap2D(yawOnly, { balls, width: W, height: H, yaw });
    const dash = yawOnly.calls.filter(c => c.op === 'setLineDash' && c.args[0].length === 2 && c.args[0][0] === 4);
    ok(dash.length >= 1, '只有 yaw 时应画虚线瞄准方向');
  });

  test('摆母球时在 D 区画提示；画布尺寸/渲染入口不抛错', () => {
    const ctx = fakeCtx();
    const balls = initialLayout() as BallLayout[];
    drawMap2D(ctx, { balls, width: 390, height: 260, placingCue: true });
    ok(ctx.calls.length > 20, '小尺寸画布也应画出内容');
    // 假 canvas：renderMap2D 负责设 canvas.width/height（DPR 适配）
    const c = {
      width: 0, height: 0,
      getContext: () => null,
    } as unknown as HTMLCanvasElement;
    renderMap2D(c, { balls, width: 500, height: 280 });
    ok(c.width >= 500 && c.height >= 280, 'canvas 像素尺寸应按 DPR 设置');
  });
});

describe('评分卡纯辅助（ui/scorecard-pure）', () => {
  const layout = (() => {
    const balls = initialLayout() as BallLayout[];
    for (const b of balls) b.onTable = false;
    const cue = balls.find(b => b.id === 'cue')!; cue.x = 0; cue.z = -200; cue.onTable = true;
    const red = balls.find(b => b.id === 'red-0')!; red.x = 0; red.z = 400; red.onTable = true;
    return balls;
  })();

  test('完美直球：四行指标都是「好」色调，结果=目标球进袋', () => {
    const s = scoreShot({ layout, shot: { yaw: Math.PI / 2, power: 0.25 } });
    const lines = scoreLines(s);
    eq(lines.map(l => l.key).join(','), 'aim,power,landing,result');
    eq(lines.find(l => l.key === 'aim')!.tone, 'good');
    eq(lines.find(l => l.key === 'power')!.tone, 'good');
    eq(lines.find(l => l.key === 'landing')!.value, '进袋');
    eq(lines.find(l => l.key === 'landing')!.tone, 'good');
    eq(lines.find(l => l.key === 'result')!.value, '目标球进袋');
    eq(lines.find(l => l.key === 'result')!.tone, 'good');
    ok(lines.find(l => l.key === 'aim')!.value.includes('厚薄正好'), '瞄准行带厚薄判定');
  });

  test('犯规 / 空杆 / 力度过大：文案与色调变差', () => {
    const whiff = scoreShot({ layout, shot: { yaw: Math.PI / 2 + 1.4, power: 0.4 } });
    const wl = scoreLines(whiff);
    eq(wl.find(l => l.key === 'result')!.tone, 'bad');
    ok(wl.find(l => l.key === 'result')!.value.startsWith('犯规'), '结果行应标犯规');
    if (whiff.foulPoints) ok(wl.find(l => l.key === 'result')!.value.includes(`罚 ${whiff.foulPoints}`), '带罚分');

    const hard = scoreShot({ layout, shot: { yaw: Math.PI / 2, power: 0.95 } });
    const hl = scoreLines(hard);
    eq(hl.find(l => l.key === 'power')!.tone, 'bad');
    ok(hl.find(l => l.key === 'power')!.value.includes('过大'), '力度文案应说过大');

    const soft = scoreShot({ layout, shot: { yaw: Math.PI / 2, power: 0.1 } });
    ok(scoreLines(soft).find(l => l.key === 'result')!.value.includes('没进'), '碰到没进');
  });

  test('厚薄 / 等级文案与历史滚动窗口 / 汇总文本', () => {
    eq(thicknessText('on'), '厚薄正好');
    eq(thicknessText('thick'), '打厚');
    eq(thicknessText('thin'), '打薄');
    eq(thicknessText(null), '—');
    eq(gradeClass('S'), 'g-s');
    eq(gradeClass('D'), 'g-d');

    eq(historySummaryText(summarizeScores([])), '', '没有记录时为空串');
    eq(historySummaryText({ count: 3, mean: 82.44, best: 97 }), '3 杆 · 均分 82.4 · 最高 97');
    eq(historySummaryText({ count: 2, mean: 75, best: 90.5 }), '2 杆 · 均分 75.0 · 最高 90.5', '非整数最高分保留一位');

    const h: number[] = [];
    for (let i = 0; i < SCORE_HISTORY_MAX + 3; i++) h.push(i);
    let win: number[] = [];
    for (const v of h) win = pushScoreHistory(win, v);
    eq(win.length, SCORE_HISTORY_MAX, '只保留最近若干杆');
    eq(win[0], 3, '窗口滚动：最早的是第 4 条');
    eq(win[win.length - 1], SCORE_HISTORY_MAX + 2, '最后一条是最新');
  });
});

function near(actual: number, expected: number, eps: number, msg?: string): void {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${msg ? msg + '：' : ''}期望 ≈${expected}（±${eps}），实际 ${actual}`);
  }
}
