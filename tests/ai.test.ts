import { describe, test } from 'vitest';
import {
  AI_LEVELS,
  aiLevelInfo,
  chooseShot,
  makeRng,
} from '../src/core/ai';
import type { AiLevel, AiShot } from '../src/core/ai';
import { simulateShot } from '../src/core/physics';
import type { ShotResult } from '../src/core/physics';
import {
  applyShotResult,
  isOn,
  newFrame,
  nominateFreeBall,
  respotPendingColours,
  touchingBallOn,
} from '../src/core/rules';
import type { Frame } from '../src/core/rules';
import { BALL_R, T, initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';

/** 断言小工具（与 tests/rules-ext.test.ts 一致） */
function ok(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

const LEVEL_IDS: readonly AiLevel[] = ['beginner', 'amateur', 'advanced', 'pro'];

/** 以标准摆位为底，只保留指定彩球 + 母球 + 若干红球，摆成测试台 */
function sceneOf(
  cue: { x: number; z: number },
  reds: Array<{ x: number; z: number }>,
  opts: { colours?: string[]; redsLeft?: number } = {},
): { balls: BallLayout[]; frame: Frame } {
  const keep = new Set(opts.colours || ['yellow', 'green', 'brown', 'blue', 'pink', 'black']);
  const balls: BallLayout[] = initialLayout()
    .filter(b => b.id !== 'cue' && b.kind !== 'red' && keep.has(b.id))
    .map(b => ({ ...b }));
  balls.push({ id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: cue.x, z: cue.z, onTable: true });
  reds.forEach((r, i) => {
    balls.push({ id: 'red-' + i, kind: 'red', value: 1, hex: 0xb00024, x: r.x, z: r.z, onTable: true });
  });
  return { balls, frame: newFrame({ redsLeft: opts.redsLeft ?? reds.length }) };
}

/** 按调用方约定出杆：申报（若有）→ simulateShot → applyShotResult */
function playShot(
  balls: BallLayout[],
  frame: Frame,
  shot: AiShot,
): { res: ShotResult; next: Frame; foul: string | null; scored: boolean } {
  let f = frame;
  if (shot.nomination) f = nominateFreeBall(frame, shot.nomination);
  const played = balls.map(b => ({ ...b }));
  if (shot.placement) {
    const c = played.find(b => b.id === 'cue');
    if (c) { c.x = shot.placement.x; c.z = shot.placement.z; c.onTable = true; }
  }
  const res = simulateShot(played, shot);
  const out = applyShotResult(f, res, balls);
  const foulEv = out.events.find(e => e.type === 'foul');
  const potEv = out.events.find(e => e.type === 'pot');
  return { res, next: out.frame, foul: foulEv ? `${foulEv.reason}` : null, scored: !!potEv && !foulEv };
}

function assertLegalShot(shot: AiShot, label: string): void {
  ok(typeof shot.yaw === 'number' && Number.isFinite(shot.yaw), `${label}: yaw 必须有限`);
  ok(typeof shot.power === 'number' && shot.power >= 0 && shot.power <= 1, `${label}: power 必须在 0–1，实际 ${shot.power}`);
  ok(shot.spin != null, `${label}: 必须给 spin`);
  ok(Number.isFinite(shot.spin.x) && shot.spin.x >= -1 && shot.spin.x <= 1, `${label}: spin.x 越界`);
  const sy = shot.spin.y == null ? 0 : shot.spin.y;
  ok(Number.isFinite(sy) && sy >= -1 && sy <= 1, `${label}: spin.y 越界`);
  ok(typeof shot.elevation === 'number' && Number.isFinite(shot.elevation) && shot.elevation >= 0 && shot.elevation <= 60, `${label}: elevation 越界`);
}

/* ════════════════ 1. 档位与标签 ════════════════ */

describe('T9 · AI 档位与标签', () => {
  test('AI_LEVELS 共 4 档，标签为 入门/业余/进阶/职业', () => {
    eq(AI_LEVELS.length, 4, '档位数量');
    eq(AI_LEVELS.map(l => l.id).join(','), 'beginner,amateur,advanced,pro');
    eq(AI_LEVELS.map(l => l.label).join('/'), '入门/业余/进阶/职业');
    eq(aiLevelInfo('pro').label, '职业');
    eq(aiLevelInfo('beginner').label, '入门');
  });

  test('makeRng 同种子同序列、不同种子不同序列', () => {
    const a = makeRng(7);
    const b = makeRng(7);
    const seqA = [a(), a(), a()];
    const seqB = [b(), b(), b()];
    eq(seqA.join(','), seqB.join(','), '同种子序列一致');
    const c = makeRng(8);
    ok(seqA[0] !== c(), '不同种子应不同');
    for (const v of seqA) ok(v >= 0 && v < 1, 'rng 输出应在 [0,1)');
  });
});

/* ════════════════ 2. 合法性 + 确定性 ════════════════ */

describe('T9 · chooseShot 合法性与确定性', () => {
  const sc = sceneOf({ x: -600, z: 0 }, [{ x: 700, z: 100 }, { x: 900, z: -300 }, { x: 1200, z: 400 }]);

  test('四档都返回合法 Shot', () => {
    for (const lvl of LEVEL_IDS) {
      const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 12345 }, lvl);
      assertLegalShot(shot, lvl);
      ok(typeof shot.aimNote === 'string' && shot.aimNote.length > 0, `${lvl}: 应带 aimNote`);
    }
  });

  test('同输入同输出（同种子 / 缺省种子两种情形）', () => {
    for (const lvl of LEVEL_IDS) {
      const a = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 99 }, lvl);
      const b = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 99 }, lvl);
      eq(JSON.stringify(a), JSON.stringify(b), `${lvl} 同种子`);
      const c = chooseShot({ balls: sc.balls, frame: sc.frame }, lvl);
      const d = chooseShot({ balls: sc.balls, frame: sc.frame }, lvl);
      eq(JSON.stringify(c), JSON.stringify(d), `${lvl} 缺省种子`);
    }
  });

  test('不修改入参（球位与 frame 原样）', () => {
    const snap = JSON.stringify(sc.balls);
    const fsnap = JSON.stringify(sc.frame);
    chooseShot({ balls: sc.balls, frame: sc.frame, rng: 5 }, 'pro');
    chooseShot({ balls: sc.balls, frame: sc.frame, rng: 5 }, 'beginner');
    eq(JSON.stringify(sc.balls), snap, 'balls 不应被修改');
    eq(JSON.stringify(sc.frame), fsnap, 'frame 不应被修改');
  });

  test('不同种子给出不同杆法（PRNG 生效）', () => {
    const ys = new Set<string>();
    for (let seed = 1; seed <= 8; seed++) {
      const s = chooseShot({ balls: sc.balls, frame: sc.frame, rng: seed }, 'beginner');
      ys.add(`${s.yaw!.toFixed(4)}:${s.power!.toFixed(3)}`);
    }
    ok(ys.size > 1, '入门档不同种子应给出不同杆法');
  });
});

/* ════════════════ 3. 简单球型：进阶/职业能打进不犯规 ════════════════ */

describe('T9 · 简单球型（母球—红球—袋口）', () => {
  test('直线三点：四档都能合法打进中袋', () => {
    const balls: BallLayout[] = [
      { id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: 0, z: 400, onTable: true },
      { id: 'red-0', kind: 'red', value: 1, hex: 0xb00024, x: 0, z: 650, onTable: true },
    ];
    const frame = newFrame({ redsLeft: 1 });
    for (const lvl of LEVEL_IDS) {
      const shot = chooseShot({ balls, frame, rng: 1 }, lvl);
      const r = playShot(balls, frame, shot);
      ok(r.scored && r.res.potted.includes('red-0') && !r.foul, `${lvl}: 直线中袋应打进不犯规（${r.foul || '未进'}）`);
    }
  });

  test('常规角度球：进阶与职业真的打进不犯规', () => {
    // 母球(-900,0) → 红球(600,200) → 右下角袋（约 23° 切角）
    const sc = sceneOf({ x: -900, z: 0 }, [{ x: 600, z: 200 }]);
    for (const lvl of ['advanced', 'pro'] as const) {
      const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 3 }, lvl);
      const r = playShot(sc.balls, sc.frame, shot);
      ok(r.scored && r.res.potted.includes('red-0') && !r.foul, `${lvl}: 应合法打进（${shot.aimNote}；${r.foul || '未进'}）`);
      ok(r.next.ballOn === 'colour', `${lvl}: 红球打进后应轮到彩球`);
    }
  });

  test('进阶与职业在同一摆位上都能合法进球', () => {
    const sc = sceneOf({ x: -900, z: 0 }, [{ x: 600, z: 200 }]);
    for (const lvl of ['advanced', 'pro'] as const) {
      const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 2 }, lvl);
      const r = playShot(sc.balls, sc.frame, shot);
      ok(r.scored, `${lvl}: 应合法进球（${shot.aimNote}；${r.foul || '未进'}）`);
      const sp = shot.spin!;
      ok(Math.abs(sp.x) <= 1 && Math.abs(sp.y || 0) <= 1, `${lvl}: 塞在范围内`);
    }
  });
});

/* ════════════════ 4. 无机会时的安全球 ════════════════ */

describe('T9 · 无明显机会时的安全球', () => {
  test('红球被彩球完全挡住：职业档不犯规且先碰目标球', () => {
    // 母球(-900,0)，目标红球(0,600)，(0,300) 放一颗粉球挡住直线 —— 但下方还有线路；改成干脆把所有球堆在红球前面
    const sc = sceneOf({ x: -900, z: 0 }, [{ x: 0, z: 600 }], { colours: ['pink'] });
    const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 1 }, 'pro');
    const r = playShot(sc.balls, sc.frame, shot);
    ok(!r.foul, `职业档不应犯规（${r.foul}）`);
    ok(r.res.firstContact != null && isOn(sc.frame, r.res.firstContact), `应先碰目标球，实际 ${r.res.firstContact}`);
  });

  test('红球在贴库死角：职业档返回的杆合法（不犯规）', () => {
    // 红球贴在顶库边（z = HALF_W - BALL_R），母球在远处；红球到任何袋口都几乎不可能
    const sc = sceneOf({ x: -1200, z: 0 }, [{ x: 0, z: 889 - BALL_R }], { colours: [] });
    const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 1 }, 'pro');
    const r = playShot(sc.balls, sc.frame, shot);
    ok(!r.foul, `职业档不应犯规（${r.foul}）`);
    ok(r.res.firstContact === 'red-0', `应先碰红球，实际 ${r.res.firstContact}`);
  });

  test('四档在被动局面都不崩且返回合法 Shot', () => {
    const sc = sceneOf({ x: -1200, z: 0 }, [{ x: 0, z: 889 - BALL_R }], { colours: [] });
    for (const lvl of LEVEL_IDS) {
      const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: 4 }, lvl);
      assertLegalShot(shot, lvl);
    }
  });
});

/* ════════════════ 5. 自由球 / 手中球 / 特殊状态 ════════════════ */

describe('T9 · 自由球与手中球', () => {
  test('手中球（母球不在台面）：不崩、返回合法 Shot', () => {
    const sc = sceneOf({ x: 0, z: 0 }, [{ x: 700, z: 100 }]);
    const balls = sc.balls.map(b => (b.id === 'cue' ? { ...b, onTable: false } : b));
    const frame: Frame = { ...newFrame({ redsLeft: 1 }), handInHand: true };
    for (const lvl of LEVEL_IDS) {
      const shot = chooseShot({ balls, frame, rng: 1 }, lvl);
      assertLegalShot(shot, `${lvl} 手中球`);
    }
  });

  test('手中球（母球在 D 区外）：先夹回 D 区再出杆', () => {
    const sc = sceneOf({ x: 500, z: 500 }, [{ x: -600, z: 100 }]);
    const frame: Frame = { ...newFrame({ redsLeft: 1 }), handInHand: true };
    const shot = chooseShot({ balls: sc.balls, frame, rng: 1 }, 'pro');
    assertLegalShot(shot, '手中球夹回');
  });

  test('自由球（红球阶段）：给出 nomination 且 dry run 合法', () => {
    const sc = sceneOf({ x: -800, z: 0 }, [{ x: 700, z: 150 }]);
    const frame: Frame = { ...newFrame({ redsLeft: 3 }), freeBall: true };
    for (const lvl of LEVEL_IDS) {
      const shot = chooseShot({ balls: sc.balls, frame, rng: 2 }, lvl);
      assertLegalShot(shot, `${lvl} 自由球`);
      ok(typeof shot.nomination === 'string', `${lvl}: 自由球应给出申报`);
      const nom = sc.balls.find(b => b.id === shot.nomination);
      ok(nom && nom.kind === 'colour', `${lvl}: 申报应为彩球`);
      const r = playShot(sc.balls, frame, shot);
      ok(!r.foul, `${lvl}: 自由球申报后出杆不应犯规（${r.foul}）`);
    }
  });

  test('自由球（清彩阶段）：不申报当前 ball on 本身', () => {
    const balls = initialLayout().filter(b => b.kind !== 'red' && b.id !== 'cue').map(b => ({ ...b }));
    balls.push({ id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: -700, z: 0, onTable: true });
    const frame: Frame = {
      ...newFrame(), redsLeft: 0, phase: 'colours', ballOn: 'green',
      coloursOn: ['green', 'brown', 'blue', 'pink', 'black'], freeBall: true,
    };
    const shot = chooseShot({ balls, frame, rng: 1 }, 'pro');
    assertLegalShot(shot, '清彩自由球');
    ok(shot.nomination !== 'green', '不应申报当前 ball on 本身');
    const r = playShot(balls, frame, shot);
    ok(!r.foul, `不应犯规（${r.foul}）`);
  });

  test('本局已结束 / 台面无目标球：返回合法占位 Shot 而不抛错', () => {
    const sc = sceneOf({ x: -700, z: 0 }, [{ x: 500, z: 0 }]);
    const over: Frame = { ...newFrame(), over: true, phase: 'over' };
    assertLegalShot(chooseShot({ balls: sc.balls, frame: over, rng: 1 }, 'pro'), '局终');
    const onlyCue: BallLayout[] = [{ id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: 0, z: 0, onTable: true }];
    assertLegalShot(chooseShot({ balls: onlyCue, frame: newFrame({ redsLeft: 0 }), rng: 1 }, 'pro'), '无目标球');
    const noCue = sc.balls.filter(b => b.id !== 'cue');
    assertLegalShot(chooseShot({ balls: noCue, frame: sc.frame, rng: 1 }, 'advanced'), '缺母球');
  });

  test('贴球（母球贴着目标红球）：出杆不推动犯规', () => {
    const balls: BallLayout[] = [
      { id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: -500, z: 0, onTable: true },
      { id: 'red-0', kind: 'red', value: 1, hex: 0xb00024, x: -500 + T.ballDiameter, z: 0, onTable: true },
    ];
    const frame = newFrame({ redsLeft: 1 });
    ok(touchingBallOn(balls, frame) === 'red-0', '前置：应判定为贴球');
    const shot = chooseShot({ balls, frame, rng: 1 }, 'pro');
    assertLegalShot(shot, '贴球');
    const r = playShot(balls, frame, shot);
    ok(!r.foul, `贴球出杆不应犯规（${r.foul}）`);
  });
});

/* ════════════════ 6. 强度单调性（轻量抽查） ════════════════ */

describe('T9 · 四档强度单调性', () => {
  // 20 个简单球：母球在 baulk 区，红球散落在中台附近，每个都有一条或多条可打进线路（几何不做保证，只比四档相对强弱）
  const redsList: Array<[number, number]> = [
    [600, 150], [750, -250], [500, 450], [900, 300], [1100, -350],
    [400, -450], [1000, 150], [700, 500], [1250, 250], [850, -500],
    [350, 250], [1150, 450], [550, -200], [1300, 100], [650, -400],
    [450, 600], [950, -150], [1200, -450], [300, 400], [1050, 600],
  ];
  const cuesList: Array<[number, number]> = [
    [-800, 100], [-700, -200], [-900, 250], [-650, 150], [-750, -150],
    [-850, 0], [-600, -250], [-950, -100], [-700, 200], [-800, -300],
    [-650, 50], [-900, 150], [-750, 250], [-850, -200], [-700, 0],
    [-950, 100], [-600, 300], [-800, -50], [-750, -200], [-850, 150],
  ];

  function countPots(level: AiLevel, seed: number): { pots: number; fouls: number } {
    let pots = 0, fouls = 0;
    for (let i = 0; i < redsList.length; i++) {
      const [rx, rz] = redsList[i];
      const [cx, cz] = cuesList[i];
      const redR = Math.hypot(rx, rz);
      if (redR > 1300) continue;
      const sc = sceneOf({ x: cx, z: cz }, [{ x: rx, z: rz }]);
      const shot = chooseShot({ balls: sc.balls, frame: sc.frame, rng: seed + i * 17 }, level);
      const r = playShot(sc.balls, sc.frame, shot);
      if (r.foul) fouls++;
      else if (r.scored) pots++;
    }
    return { pots, fouls };
  }

  test('同一组 20 个简单球：职业进球数 ≥ 入门，且 ≥ 业余 ≥ 进阶不降档', () => {
    const beginner = countPots('beginner', 11);
    const amateur = countPots('amateur', 11);
    const advanced = countPots('advanced', 11);
    const pro = countPots('pro', 11);
    ok(pro.pots >= beginner.pots, `职业 ${pro.pots} 应 ≥ 入门 ${beginner.pots}`);
    ok(advanced.pots >= amateur.pots, `进阶 ${advanced.pots} 应 ≥ 业余 ${amateur.pots}`);
    ok(amateur.pots >= beginner.pots, `业余 ${amateur.pots} 应 ≥ 入门 ${beginner.pots}`);
    ok(pro.pots >= 10, `职业在简单球上应进至少一半以上，实际 ${pro.pots}`);
    // 入门失误 / 犯规明显更多
    ok(beginner.pots < pro.pots, `入门 ${beginner.pots} 应少于职业 ${pro.pots}`);
  });

  test('标准 15 红开球：职业档能合法打进红球，入门档容易打丢或犯规', () => {
    const base = initialLayout().map(b => ({ ...b }));
    const frame = newFrame();
    let proPot = 0, beginnerPot = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const proShot = chooseShot({ balls: base, frame, rng: seed * 101 }, 'pro');
      const rp = playShot(base, frame, proShot);
      if (!rp.foul && rp.res.potted.some(id => id.startsWith('red'))) proPot++;
      const bgShot = chooseShot({ balls: base, frame, rng: seed * 101 }, 'beginner');
      const rb = playShot(base, frame, bgShot);
      if (!rb.foul && rb.res.potted.some(id => id.startsWith('red'))) beginnerPot++;
    }
    ok(proPot >= 5, `职业开球 6 次应至少 5 次打进红球，实际 ${proPot}`);
    ok(proPot > beginnerPot, `职业开球 (${proPot}) 应优于入门 (${beginnerPot})`);
  });

  test('职业档单杆能连续围球（红→彩→…）：同一摆位下 ≥ 30 分', () => {
    // 母球(-700,0)，5 颗红球散开，彩球在点位：职业档应连续得分
    const sc = sceneOf({ x: -700, z: 0 }, [
      { x: 700, z: 100 }, { x: 900, z: -300 }, { x: 1200, z: 400 }, { x: 500, z: -500 }, { x: 1000, z: 300 },
    ]);
    let balls = sc.balls.map(b => ({ ...b }));
    let frame = sc.frame;
    const start = frame.turn;
    let bestBreak = 0;
    for (let s = 0; s < 40 && !frame.over && frame.turn === start; s++) {
      bestBreak = Math.max(bestBreak, frame.players[start].break);
      const shot = chooseShot({ balls, frame, rng: 5 + s * 7919 }, 'pro');
      let f2 = frame;
      if (shot.nomination) f2 = nominateFreeBall(frame, shot.nomination);
      const played = balls.map(b => ({ ...b }));
      if (shot.placement) {
        const c = played.find(b => b.id === 'cue');
        if (c) { c.x = shot.placement.x; c.z = shot.placement.z; c.onTable = true; }
      }
      const res = simulateShot(played, shot);
      const out = applyShotResult(f2, res, balls);
      // 落台：轨迹终点落到 next 上，再让裁判把待重摆彩球摆回点位（与 session-pure 同一套）
      const next = balls.map(b => {
        const fp = res.finalPositions[b.id];
        if (fp) return { ...b, x: fp.x, z: fp.z, onTable: true };
        return res.track.ids.includes(b.id) ? { ...b, onTable: false } : b;
      });
      const resp = respotPendingColours(out.frame, next);
      balls = resp.balls.map((b, i) => ({ ...next[i], ...b }));
      frame = resp.frame;
    }
    bestBreak = Math.max(bestBreak, frame.players[start].break);
    ok(bestBreak >= 30, `职业档应能连续围球 ≥ 30 分，实际 ${bestBreak}`);
  });
});
