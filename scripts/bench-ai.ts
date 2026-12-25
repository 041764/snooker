/* ════════════════ T9 · AI 四档离线基准（npm run bench:ai） ════════════════
   用真实物理（simulateShot）+ 完整裁判规则（applyShotResult + 彩球回点）离线模拟：
   1) 四档各 10 个「单杆回合」：15 红标准摆位开球，一直打到失误/犯规/清台为止，记单杆分；
   2) 职业档 10 局完整对局（职业 vs 职业，双方各自同一套决策、各自带种子）：收集每杆的单杆得分；
   3) 四档各 5 局完整对局（该档 vs 职业）：看相对强弱（可选，耗时较长）。

   运行：npm run bench:ai（node 直接运行本 TS 文件；内置一个极小的解析钩子把无扩展名的
   相对 import 补成 .ts，不依赖额外 npm 包）。 */

import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

/* Node 原生 strip-types 要求 import 带扩展名，而 src/core 内部按 bundler 习惯写 './table'；
   这里注册一个只在本进程生效的解析钩子，把相对且无扩展名的路径解析到同目录的 .ts。 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../'))
      && context.parentURL
      && !/\.[a-z]+$/i.test(specifier)
    ) {
      const cand = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier + '.ts');
      if (existsSync(cand)) return { url: pathToFileURL(cand).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const here = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(here, '../src/core');
const urlOf = (name: string): string => pathToFileURL(path.join(coreDir, name)).href;

const PH = await import(urlOf('physics.ts'));
const TB = await import(urlOf('table.ts'));
const RL = await import(urlOf('rules.ts'));
const AI = await import(urlOf('ai.ts'));

type Level = 'beginner' | 'amateur' | 'advanced' | 'pro';
const LEVEL_IDS: Level[] = ['beginner', 'amateur', 'advanced', 'pro'];

interface VisitResult {
  player: number;
  points: number;
  shots: number;
  foul: boolean;
  finished: boolean;      // 清台结束本局
  sumMs: number;          // 本回合每杆决策耗时合计
  maxMs: number;          // 本回合最慢一杆
}

interface FrameResult {
  visits: VisitResult[];
  shots: number;
  over: boolean;
  scores: [number, number];
  elapsedMs: number;
  maxShotMs: number;
  sumShotMs: number;
}

/** 模拟一局：A/B 两方各用自己的档位与种子；默认 A 开球。 */
function simulateFrame(levelA: Level, levelB: Level, seed: number, maxShots: number, aBreaks = true): FrameResult {
  let balls: any[] = TB.initialLayout().map((b: any) => ({ ...b }));
  let frame: any = RL.newFrame({ a: 'A', b: 'B' });
  if (!aBreaks) frame.turn = 1;
  let shots = 0;
  const visits: VisitResult[] = [];
  let cur: VisitResult | null = null;
  let maxShotMs = 0;
  let sumShotMs = 0;
  const tFrame = performance.now();

  while (!frame.over && shots < maxShots) {
    const shooter: number = frame.turn;
    const level: Level = shooter === 0 ? levelA : levelB;
    const rngSeed = (seed * 100003 + shots * 7919 + shooter * 104729) >>> 0;
    const t0 = performance.now();
    const shot: any = AI.chooseShot({ balls, frame, rng: rngSeed }, level);
    const ms = performance.now() - t0;
    maxShotMs = Math.max(maxShotMs, ms);
    sumShotMs += ms;

    // 开球/手中球时 AI 可能要求把母球放到某个位置
    const played: any[] = balls.map((b: any) => ({ ...b }));
    if (shot.placement) {
      const c = played.find((b: any) => b.id === 'cue');
      if (c) { c.x = shot.placement.x; c.z = shot.placement.z; c.onTable = true; }
    }
    let f2: any = frame;
    if (shot.nomination) f2 = RL.nominateFreeBall(frame, shot.nomination);
    const res: any = PH.simulateShot(played, shot);
    const out: any = RL.applyShotResult(f2, res, balls);
    const foulEv = out.events.find((e: any) => e.type === 'foul');
    const gained = out.frame.players[shooter].score - frame.players[shooter].score;

    // 落台：轨迹终点 → 球位；裁判标为待重摆的彩球回点
    const next: any[] = balls.map((b: any) => {
      const fp = res.finalPositions[b.id];
      if (fp) return { ...b, x: fp.x, z: fp.z, onTable: true };
      return res.track.ids.includes(b.id) ? { ...b, onTable: false } : b;
    });
    const resp = RL.respotPendingColours(out.frame, next);
    balls = resp.balls.map((b: any, i: number) => ({ ...next[i], ...b }));
    frame = resp.frame;
    shots++;

    if (!cur || cur.player !== shooter) {
      if (cur) visits.push(cur);
      cur = { player: shooter, points: 0, shots: 0, foul: false, finished: false, sumMs: 0, maxMs: 0 };
    }
    cur.points += gained;
    cur.shots++;
    cur.sumMs += ms;
    if (ms > cur.maxMs) cur.maxMs = ms;
    if (foulEv) cur.foul = true;
    if (frame.over) { cur.finished = true; visits.push(cur); cur = null; break; }
    if (frame.turn !== shooter) {
      visits.push(cur);
      cur = null;
    }
  }
  if (cur) visits.push(cur);
  return {
    visits,
    shots,
    over: frame.over,
    scores: [frame.players[0].score, frame.players[1].score],
    elapsedMs: performance.now() - tFrame,
    maxShotMs,
    sumShotMs,
  };
}

/** 单个「单杆回合」：标准 15 红摆位，A 开球，一直打到换手/犯规/清台。返回该回合得分与详情。 */
function soloVisit(level: Level, seed: number, maxShots = 160): { points: number; shots: number; foul: boolean; cleared: boolean; maxShotMs: number; sumShotMs: number } {
  const r = simulateFrame(level, level, seed, maxShots, true);
  const first = r.visits[0];
  return {
    points: first ? first.points : 0,
    shots: first ? first.shots : 0,
    foul: first ? first.foul : false,
    cleared: r.over && first?.finished === true,
    maxShotMs: first ? first.maxMs : 0,
    sumShotMs: first ? first.sumMs : 0,
  };
}

function stats(nums: number[]): { median: number; mean: number; max: number; min: number } {
  if (!nums.length) return { median: 0, mean: 0, max: 0, min: 0 };
  const s = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return {
    median,
    mean: s.reduce((a, b) => a + b, 0) / s.length,
    max: s[s.length - 1],
    min: s[0],
  };
}

const fmt = (n: number, d = 1): string => (Number.isFinite(n) ? n.toFixed(d) : '-');

console.log('══════════ T9 · AI 四档离线基准（真实物理 + 完整裁判规则，15 红标准摆位） ══════════');

/* ── 1. 四档各 10 个单杆回合 ── */
console.log('\n【1】四档各 10 个单杆回合（从开球打到失误/犯规/清台）');
const soloTable: Record<string, { breaks: number[]; median: number; mean: number; max: number; avgShotMs: number; maxShotMs: number }> = {};
for (const lvl of LEVEL_IDS) {
  const breaks: number[] = [];
  let maxShotMs = 0, sumMs = 0, shots = 0;
  for (let i = 1; i <= 10; i++) {
    const r = soloVisit(lvl, i * 7919 + 13);
    breaks.push(r.points);
    maxShotMs = Math.max(maxShotMs, r.maxShotMs);
    sumMs += r.sumShotMs;
    shots += r.shots;
  }
  const st = stats(breaks);
  soloTable[lvl] = { breaks, ...st, avgShotMs: shots ? sumMs / shots : 0, maxShotMs };
  const label = AI.aiLevelInfo(lvl).label;
  console.log(`  ${label}(${lvl}): 单杆 [${breaks.join(', ')}]`);
  console.log(`    中位数 ${st.median}  均值 ${fmt(st.mean)}  最高 ${st.max}  最低 ${st.min}  | 每杆平均 ${fmt(shots ? sumMs / shots : 0, 1)}ms  最慢 ${fmt(maxShotMs, 0)}ms  共 ${shots} 杆`);
}

/* ── 2. 职业档 10 局完整对局（职业 vs 职业） ── */
console.log('\n【2】职业档 10 局完整对局（职业 vs 职业，双方各自决策）');
const proAll: number[] = [];
const proFirst: number[] = [];
let proShots = 0, proSumMs = 0, proMaxShotMs = 0, proFrames = 0, proOver = 0;
const tPro0 = performance.now();
for (let seed = 1; seed <= 10; seed++) {
  const r = simulateFrame('pro', 'pro', seed * 9973 + 7, 600, true);
  proFrames++;
  if (r.over) proOver++;
  proShots += r.shots;
  proSumMs += r.sumShotMs;
  proMaxShotMs = Math.max(proMaxShotMs, r.maxShotMs);
  const aVisits = r.visits.filter(v => v.player === 0);
  const bVisits = r.visits.filter(v => v.player === 1);
  if (aVisits[0]) proFirst.push(aVisits[0].points);
  for (const v of r.visits) proAll.push(v.points);
  console.log(`  第 ${seed} 局: 比分 ${r.scores[0]}:${r.scores[1]}  杆数 ${r.shots}  ${r.over ? '打完' : '达杆数上限'}  A 单杆 [${aVisits.map(v => v.points).join(', ')}]  B 单杆 [${bVisits.map(v => v.points).join(', ')}]  用时 ${fmt(r.elapsedMs / 1000, 1)}s`);
}
const proStats = stats(proAll);
const proFirstStats = stats(proFirst);
console.log(`  10 局汇总: 全部单杆 ${proAll.length} 个，中位数 ${proStats.median}  均值 ${fmt(proStats.mean)}  最高 ${proStats.max}  最低 ${proStats.min}`);
console.log(`  开球方（A）单杆 ${proFirst.length} 个，中位数 ${proFirstStats.median}  均值 ${fmt(proFirstStats.mean)}  最高 ${proFirstStats.max}`);
console.log(`  每杆平均 ${fmt(proShots ? proSumMs / proShots : 0, 1)}ms  最慢 ${fmt(proMaxShotMs, 0)}ms  10 局总用时 ${fmt((performance.now() - tPro0) / 1000, 1)}s（打完 ${proOver}/10）`);

/* ── 3. 四档相对强弱（各 5 局 vs 职业，A 先开球） ── */
console.log('\n【3】四档 vs 职业 各 5 局完整对局（验证档位递减）');
for (const lvl of LEVEL_IDS) {
  const all: number[] = [];
  let over = 0, shots = 0, sumMs = 0, maxMs = 0, aWins = 0;
  const t0 = performance.now();
  for (let seed = 1; seed <= 5; seed++) {
    const r = simulateFrame(lvl, 'pro', seed * 4441 + 3, lvl === 'pro' ? 600 : 300, true);
    if (r.over) { over++; if (r.scores[0] > r.scores[1]) aWins++; }
    shots += r.shots; sumMs += r.sumShotMs; maxMs = Math.max(maxMs, r.maxShotMs);
    for (const v of r.visits) if (v.player === 0) all.push(v.points);
  }
  const st = stats(all);
  const label = AI.aiLevelInfo(lvl).label;
  console.log(`  ${label} vs 职业: 回合数 ${all.length}  单杆中位数 ${st.median}  均值 ${fmt(st.mean)}  最高 ${st.max}  胜局 ${aWins}/${over}  每杆平均 ${fmt(shots ? sumMs / shots : 0, 1)}ms  最慢 ${fmt(maxMs, 0)}ms  用时 ${fmt((performance.now() - t0) / 1000, 1)}s`);
}

/* ── 门槛结论 ── */
const soloStats = stats(soloTable.pro.breaks);
const pass = soloStats.median >= 50;
console.log('口径 A（主）：标准摆位下职业档 10 个单杆回合（开球打到失误/犯规/清台）单杆中位数 ' + soloStats.median + ' → ' + (soloStats.median >= 50 ? 'PASS' : 'FAIL'));
console.log('口径 B（参考）：职业 vs 职业 10 局完整对局，双方全部单杆中位数 ' + proStats.median + '，开球方单杆中位数 ' + proFirstStats.median + ' → ' + (proStats.median >= 50 ? 'PASS' : 'FAIL'));
console.log('\n────────────────────────────────────────────────────────────');
console.log(`门槛（口径 A，主口径）：职业档 10 个单杆回合中位数 ${soloStats.median} ≥ 50 → ${pass ? 'PASS' : 'FAIL'}`);
if (!pass) process.exitCode = 1;
