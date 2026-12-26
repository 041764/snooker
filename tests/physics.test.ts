import { describe, test } from 'vitest';
import {
  DIFFICULTY,
  PHYS,
  simulateShot,
  shotDirection,
  squirtAngle,
} from '../src/core/physics';
import type { BallLayout, Shot, ShotResult } from '../src/core/physics';
import { BALL_R, HALF_L, HALF_W, POCKETS, T, initialLayout } from '../src/core/table';

/** legacy/snooker.html ?test 的断言小工具，保持中文原样消息 */
function ok(cond: unknown, msg?: string): void {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}
function near(actual: number, expected: number, eps: number, msg?: string): void {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${msg ? msg + '：' : ''}期望 ≈${expected}（±${eps}），实际 ${actual}`);
  }
}

const CLAMP = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** 用简写摆位造一张测试台（与旧套件 tableOf 一致） */
function tableOf(list: Array<{ id: string; kind?: string; value?: number; x: number; z: number }>): BallLayout[] {
  return list.map(b => ({
    id: b.id,
    kind: b.kind || (b.id === 'cue' ? 'cue' : 'red'),
    value: b.value == null ? (b.id === 'cue' ? 0 : 1) : b.value,
    hex: 0xffffff,
    x: b.x,
    z: b.z,
  }));
}

const trackFrames = (res: ShotResult): number => res.track.data.length / (res.track.ids.length * 2);

function trackAt(res: ShotResult, id: string, f: number): { x: number; z: number } {
  const n = res.track.ids.length;
  const o = (f * n + res.track.ids.indexOf(id)) * 2;
  return { x: res.track.data[o], z: res.track.data[o + 1] };
}

const LAYOUT = initialLayout();

describe('物理内核（迁移自 legacy/snooker.html 02 段 / ?test）', () => {
  /* ── 袋口：进球判定不是“进入某个圆”，而是“球心穿过两牙之间的袋口线” ── */

  test('贴库滚过中袋不会掉（旧版直接吃掉）', () => {
    // 球心贴着顶库（距库线正好一个球径）沿 +x 滚过中袋；力度只够滑过中袋、到不了角袋
    const z = HALF_W - BALL_R;
    const r = simulateShot(tableOf([{ id: 'cue', kind: 'cue', x: -300, z }]), { yaw: 0, power: 0.08 });
    ok(!r.potted.includes('cue'), `贴库球滚过中袋被吃掉了（potted=${r.potted.join(',')}）`);
    const p = r.finalPositions['cue'];
    ok(p && p.x > 100, `贴库球应该滚过中袋继续前进，实际停在 x=${p ? p.x.toFixed(0) : 'n/a'}`);
  });

  test('正对中袋的球仍然进', () => {
    const r = simulateShot(
      tableOf([{ id: 'cue', kind: 'cue', x: 0, z: HALF_W - 700 }]),
      { yaw: Math.PI / 2, power: 0.2 },
    );
    ok(r.potted.includes('cue'), '正对中袋中心应该进袋');
  });

  test('打在中袋牙口上会晍出来，而不是被吸进', () => {
    // 球心瞄准袋口宽度之外的区域：应该撞上牙、被弹回台面
    const offAxis = T.middleMouth / 2 - BALL_R + 8;      // 超出袋口线可供球心通过的宽度
    const r = simulateShot(
      tableOf([{ id: 'cue', kind: 'cue', x: offAxis, z: HALF_W - 700 }]),
      { yaw: Math.PI / 2, power: 0.2 },
    );
    ok(!r.potted.includes('cue'), `打在牙口上的球不应该进（potted=${r.potted.join(',')}）`);
    const p = r.finalPositions['cue'];
    ok(p, '球应该还在台面上');
    ok(p.z < HALF_W - 100, `球应该被牙口弹回台面，实际 z=${p.z.toFixed(0)}`);
  });

  /* ── 加塞：出球方向偏离杆指方向 ── */

  test('加塞让出球方向偏离杆指方向，且随侧塞单调', () => {
    const deg = (rad: number): number => rad * 180 / Math.PI;

    eq(deg(squirtAngle(0, 0)), 0, '不加塞不该偏');

    const full = deg(squirtAngle(1, 0));
    ok(full >= 1.5, `满侧塞只偏 ${full.toFixed(2)}°，D13 第 5 条要求 ≥1.5°`);
    ok(full <= 6, `满侧塞偏了 ${full.toFixed(2)}°，过头了`);

    ok(deg(squirtAngle(-1, 0)) < 0, '左塞应该往反侧偏');
    near(deg(squirtAngle(-1, 0)), -full, 1e-12, '左塞应与右塞对称');

    let prev = -1;
    for (const s of [0, 0.25, 0.5, 0.75, 1]) {
      const a = Math.abs(deg(squirtAngle(s, 0)));
      ok(a >= prev, `侧塞 ${s} 的偏角反而变小（${prev.toFixed(3)} → ${a.toFixed(3)}）`);
      prev = a;
    }

    ok(deg(squirtAngle(1, 60)) > full, '抬杆应放大 squirt');

    // 实际出球方向必须真的偏了，而且偏角大小与 squirtAngle 一致
    const dir = shotDirection({ yaw: 0, spin: { x: 1 }, elevation: 0 });
    near(Math.hypot(dir.x, dir.z), 1, 1e-12, '出球方向应是单位向量');
    const f = { x: Math.cos(0), z: Math.sin(0) };                       // 杆指方向 = +x
    const between = Math.acos(CLAMP(f.x * dir.x + f.z * dir.z, -1, 1));
    near(deg(between), full, 1e-9, '出球方向与杆指的夹角');
    ok(dir.z < 0, '右侧塞应把母球带向观察者左手边（−z），否则 squirt 方向反了');

    const straight = shotDirection({ yaw: 0.4, spin: { x: 0 }, elevation: 0 });
    near(Math.atan2(straight.z, straight.x), 0.4, 1e-12, '不加塞时应与杆指完全重合');
  });

  /* ── 事件（音效的声源） ── */

  test('物理层吐出带时间的碰撞事件（音效的声源）', () => {
    const r = simulateShot(tableOf([
      { id: 'cue', kind: 'cue', x: -800, z: 0 },
      { id: 'red-0', kind: 'red', x: 400, z: 0 },
    ]), { yaw: 0, power: 0.5 });

    ok(Array.isArray(r.events) && r.events.length > 0, '应该产出碰撞事件');
    ok(r.events.some(e => e.kind === 'strike'), '应有出杆声');
    ok(r.events.some(e => e.kind === 'ball'), '应有球–球碰撞声');
    ok(r.events.some(e => e.kind === 'cushion'), '应有球–库碰撞声');

    // 时间必须落在模拟区间内，且单调不减（音频按这个顺序点火）
    let prev = -1;
    for (const e of r.events) {
      ok(e.t >= prev - 1e-9, `事件时间倒退了：${prev} → ${e.t}`);
      ok(e.t <= r.durationMs / 1000 + 0.02, `事件时间 ${e.t.toFixed(3)}s 超出模拟区间`);
      prev = e.t;
    }

    // 轻碰与重打的速度必须差得开（声音才有强弱之分）
    const speeds = r.events.filter(e => e.kind === 'ball').map(e => e.speed);
    ok(Math.max(...speeds) > 3 * Math.min(...speeds) || speeds.length === 1, '碰撞速度应该有明显差异');

    // 落袋事件带袋口 id
    const pot = simulateShot(tableOf(
      [{ id: 'cue', kind: 'cue', x: 1600, z: 700 }, { id: 'red-0', kind: 'red', x: 1700, z: 800 }],
    ), { yaw: Math.PI / 4, power: 0.2 });
    const ev = pot.events.find(e => e.kind === 'pot');
    ok(ev && ev.pocket, '落袋事件应带袋口 id');
  });

  /* ── 物理内核：只断言行为，不断言摩擦系数的具体数值 ── */

  test('simulateShot 产出 SPEC 约定的击球事件对象', () => {
    const r = simulateShot(tableOf([
      { id: 'cue', x: -800, z: 0 },
      { id: 'red-0', x: 0, z: 0 },
    ]), { yaw: 0, power: 0.5 });
    for (const k of ['shot', 'firstContact', 'cushionContacts', 'potted', 'offTable', 'finalPositions', 'durationMs']) {
      ok(k in r, `缺少字段 ${k}`);
    }
    ok(Array.isArray(r.potted), 'potted 应是数组');
    ok(Array.isArray(r.cushionContacts), 'cushionContacts 应是数组');
    ok(typeof r.durationMs === 'number', 'durationMs 应是数字');
    eq(r.firstContact, 'red-0', '母球第一颗碰到的球');
  });

  test('不出杆时一颗球都不动', () => {
    const r = simulateShot(LAYOUT, { yaw: 0.3, power: 0 });
    eq(r.firstContact, null, '不该碰到任何球');
    eq(r.potted.length, 0, '不该有球落袋');
    for (const b of LAYOUT) {
      const p = r.finalPositions[b.id];
      ok(p, `${b.id} 不该被移出台面`);
      near(p.x, b.x, 1e-9, `${b.id} 的 x`);
      near(p.z, b.z, 1e-9, `${b.id} 的 z`);
    }
  });

  test('同一摆位 + 同一出杆描述，两次模拟结果完全一致', () => {
    const shot = { yaw: 0.41, power: 0.62 };
    const a = simulateShot(LAYOUT, shot);
    const b = simulateShot(LAYOUT, shot);
    eq(a.durationMs, b.durationMs, '模拟时长');
    eq(a.potted.join(','), b.potted.join(','), '落袋清单');
    eq(a.firstContact, b.firstContact, '首次接触');
    const ids = Object.keys(a.finalPositions);
    eq(ids.length, Object.keys(b.finalPositions).length, '台面球数');
    for (const id of ids) {
      near(a.finalPositions[id].x, b.finalPositions[id].x, 1e-9, `${id} 的 x`);
      near(a.finalPositions[id].z, b.finalPositions[id].z, 1e-9, `${id} 的 z`);
    }
    const fa = trackFrames(a);
    eq(fa, trackFrames(b), '轨迹帧数');
    for (let i = 0; i < a.track.data.length; i += 97) {
      eq(a.track.data[i], b.track.data[i], `轨迹第 ${i} 个采样`);
    }
  });

  test('同输入两次 simulateShot 的完整轨迹逐位一致（确定性）', () => {
    const shots: Shot[] = [
      { yaw: 0, power: 1 },
      { yaw: 0.37, power: 0.58, elevation: 18, spin: { x: 0.6, y: -0.4 } },
    ];
    for (const shot of shots) {
      const a = simulateShot(LAYOUT, shot);
      const b = simulateShot(LAYOUT, shot);
      eq(a.track.data.length, b.track.data.length, '轨迹长度');
      eq(a.track.ids.join(','), b.track.ids.join(','), '轨迹球序');
      eq(a.track.frameMs, b.track.frameMs, '轨迹帧间隔');
      for (let i = 0; i < a.track.data.length; i++) {
        eq(a.track.data[i], b.track.data[i], `轨迹第 ${i} 个采样`);
      }
      eq(a.durationMs, b.durationMs, '时长');
      eq(JSON.stringify(a.finalPositions), JSON.stringify(b.finalPositions), '终态球位');
      eq(JSON.stringify(a.pottedAt), JSON.stringify(b.pottedAt), '落袋时刻');
      eq(JSON.stringify(a.pocketOf), JSON.stringify(b.pocketOf), '袋口归属');
      eq(JSON.stringify(a.events), JSON.stringify(b.events), '事件序列');
      eq(a.cushionContacts.join(','), b.cushionContacts.join(','), '吃库球');
    }
  });

  test('库边弹性与袋口宽容度是显式参数，默认即真实档', () => {
    eq(DIFFICULTY.real.mouthBonus, 0, '真实档不该额外宽容');
    eq(DIFFICULTY.real.cushion, 0.80, '真实档库边弹性');
    ok(DIFFICULTY.real.cushion > DIFFICULTY.normal.cushion, '标准档库边弹性更低');
    ok(DIFFICULTY.normal.cushion > DIFFICULTY.casual.cushion, '休闲档库边弹性最低');
    ok(DIFFICULTY.real.mouthBonus < DIFFICULTY.normal.mouthBonus, '标准档袋口更宽容');
    ok(DIFFICULTY.normal.mouthBonus < DIFFICULTY.casual.mouthBonus, '休闲档袋口最宽容');

    // 同一杆、仅改变库边弹性：反弹后停点不同（选项确实生效，且不依赖全局状态）
    const layout = tableOf([{ id: 'cue', kind: 'cue', x: 0, z: 0 }]);
    const shot = { yaw: 0, power: 0.5 };
    const asReal = simulateShot(layout, shot, { difficulty: 'real' });
    const asCasual = simulateShot(layout, shot, { difficulty: 'casual' });
    const explicitReal = simulateShot(layout, shot, { cushion: 0.80, mouthBonus: 0 });
    const explicitCasual = simulateShot(layout, shot, { cushion: 0.74, mouthBonus: 8 });
    eq(JSON.stringify(asReal.finalPositions), JSON.stringify(explicitReal.finalPositions), 'real 选项等价于显式数值');
    eq(JSON.stringify(asCasual.finalPositions), JSON.stringify(explicitCasual.finalPositions), 'casual 选项等价于显式数值');
    ok(asReal.finalPositions['cue'].x < asCasual.finalPositions['cue'].x, '库边弹性越小，反弹后停得越近');

    // 袋口宽容度：真实档擦牙不进，放宽 8mm 的休闲档同一杆落袋
    // 球心偏离中袋中心线 32.75mm：真实档允许 ±25.75，休闲档允许 ±33.75
    const half = T.middleMouth / 2 - BALL_R;
    const potLayout = tableOf([{ id: 'cue', kind: 'cue', x: half + 7, z: HALF_W - 50 }]);
    const realPot = simulateShot(potLayout, { yaw: Math.PI / 2, power: 0.8 }, { difficulty: 'real' });
    const casualPot = simulateShot(potLayout, { yaw: Math.PI / 2, power: 0.8 }, { difficulty: 'casual' });
    ok(!realPot.potted.includes('cue'), '真实档超出袋口线半宽 7mm 不应进');
    ok(casualPot.potted.includes('cue'), '休闲档袋口放宽 8mm 后同一杆应进');
    ok(POCKETS.find(p => p.id === 'middle-p')?.mouth.halfWidth === half, '中袋袋口线半宽');
  });

  test('满力直击：目标球被打到母球前方（没有穿过去）', () => {
    const r = simulateShot(tableOf([
      { id: 'cue', kind: 'cue', x: -1200, z: 0 },
      { id: 'red-0', kind: 'red', x: -600, z: 0 },
    ]), { yaw: 0, power: 1 });
    eq(r.firstContact, 'red-0', '母球第一次碰到的球');
    const frames = trackFrames(r);
    let maxAdvance = -Infinity;
    for (let f = 0; f < frames; f++) maxAdvance = Math.max(maxAdvance, trackAt(r, 'red-0', f).x);
    ok(maxAdvance > -200, `红球最远只到 x=${maxAdvance.toFixed(0)}，看起来母球直接穿过去了`);
  });

  test('满力打向库边，球心从不越过库鼻线', () => {
    const r = simulateShot(tableOf([{ id: 'cue', kind: 'cue', x: 0, z: 0 }]), { yaw: 0, power: 1 });
    const frames = trackFrames(r);
    ok(frames > 10, '轨迹帧数太少，这一杆没算够');
    for (let f = 0; f < frames; f++) {
      const p = trackAt(r, 'cue', f);
      ok(Math.abs(p.x) <= HALF_L + 1e-6, `第 ${f} 帧球心 x=${p.x.toFixed(1)} 越过库鼻线 ${HALF_L}`);
      ok(Math.abs(p.z) <= HALF_W + 1e-6, `第 ${f} 帧球心 z=${p.z.toFixed(1)} 越过库鼻线 ${HALF_W}`);
    }
  });

  test('满力开球撞开后，任何两颗球都不重叠', () => {
    const r = simulateShot(LAYOUT, { yaw: 0, power: 1 });
    const ids = Object.keys(r.finalPositions);
    ok(ids.length > 1, '撞开后台面应该还有球');
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = r.finalPositions[ids[i]], b = r.finalPositions[ids[j]];
        const d = Math.hypot(a.x - b.x, a.z - b.z);
        ok(d >= T.ballDiameter - 1e-6, `${ids[i]} 与 ${ids[j]} 重叠（球心距 ${d.toFixed(3)}）`);
      }
    }
  });

  test('球受阻力单调减速，并最终停下', () => {
    const r = simulateShot(tableOf([{ id: 'cue', kind: 'cue', x: -1200, z: 300 }]), { yaw: 0.6, power: 0.3 });
    const frames = trackFrames(r);
    ok(frames > 40, '轨迹帧数太少');
    ok(r.durationMs < PHYS.maxTime * 1000, `这一杆跑满了 ${PHYS.maxTime}s 上限还没停`);

    // 单帧位移在吃库那一下会因为「帧内掉头」而失真，所以按累计路程测速：
    // 路程只在球真的走完一段距离时才增加，不受方向反转影响。
    const path = [0];
    for (let f = 1; f < frames; f++) {
      const a = trackAt(r, 'cue', f - 1), b = trackAt(r, 'cue', f);
      path.push(path[f - 1] + Math.hypot(b.x - a.x, b.z - a.z));
    }

    const W = 16;
    const span = (r.track.frameMs / 1000) * W;
    let prevSpeed = Infinity;
    for (let f = W; f < frames; f += W) {
      const sp = (path[f] - path[f - W]) / span;
      ok(sp <= prevSpeed + 1e-6, `第 ${f} 帧处的窗内均速回升：${prevSpeed.toFixed(1)} → ${sp.toFixed(1)} mm/s`);
      prevSpeed = sp;
    }

    const last = trackAt(r, 'cue', frames - 1);
    const prevF = trackAt(r, 'cue', frames - 2);
    const lastSpeed = Math.hypot(last.x - prevF.x, last.z - prevF.z) / (r.track.frameMs / 1000);
    ok(
      lastSpeed < PHYS.restSpeed,
      `最后一帧还在以 ${lastSpeed.toFixed(2)} mm/s 移动（静止阀值 ${PHYS.restSpeed}）`,
    );
  });

  test('球进袋后从台面移除，轨迹就此冻住', () => {
    // 母球、红球、角袋在同一条 45° 线上
    const r = simulateShot(tableOf([
      { id: 'cue', kind: 'cue', x: 1600, z: 700 },
      { id: 'red-0', kind: 'red', x: 1700, z: 800 },
    ]), { yaw: Math.PI / 4, power: 0.2 });
    ok(r.firstContact === 'red-0', '母球应碰到红球');
    ok(r.potted.includes('red-0'), '红球应落袋');
    ok(!('red-0' in r.finalPositions), '落袋的球不该留在台面上');
    ok(r.pottedAt['red-0'] > 0, '应记录落袋时刻');

    const frames = trackFrames(r);
    const last = trackAt(r, 'red-0', frames - 1);
    const from = Math.min(frames - 1, Math.ceil(r.pottedAt['red-0'] / r.track.frameMs));
    for (let f = from; f < frames; f++) {
      const p = trackAt(r, 'red-0', f);
      near(p.x, last.x, 1e-6, `落袋后第 ${f} 帧红球仍在动 x`);
      near(p.z, last.z, 1e-6, `落袋后第 ${f} 帧红球仍在动 z`);
    }
  });
});
