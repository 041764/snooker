import { describe, test } from 'vitest';
import {
  AI_SEAT,
  PLAYER_SEAT,
  aiFoulDecision,
  aiPlanFromState,
  aiReplayPreference,
  aiShotFromPlan,
  applyAiPlacement,
  freeSpotInD,
  isAiTurn,
} from '../src/core/ai-match';
import type { AiPlan } from '../src/core/ai-match';
import type { AiLevel } from '../src/core/ai';
import { simulateShot } from '../src/core/physics';
import {
  applyShotResult,
  isOn,
  newFrame,
  nominateFreeBall,
  respotPendingColours,
  spotFree,
} from '../src/core/rules';
import type { Frame } from '../src/core/rules';
import { BALL_R, T, initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';

function ok(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

const LEVEL_IDS: readonly AiLevel[] = ['beginner', 'amateur', 'advanced', 'pro'];

function insideD(p: { x: number; z: number }): boolean {
  return p.x <= -T.playLength / 2 + T.baulkFromBaulk + 1e-6
    && Math.hypot(p.x - (-T.playLength / 2 + T.baulkFromBaulk), p.z) <= T.dRadius - BALL_R + 1e-6;
}

function tableLayout(): BallLayout[] {
  return initialLayout() as BallLayout[];
}

/** 只保留彩球 + 母球 + 指定红球（与 tests/ai.test.ts 的 sceneOf 同思路） */
function sceneOf(cue: { x: number; z: number }, reds: Array<{ x: number; z: number }>): { balls: BallLayout[]; frame: Frame } {
  const balls: BallLayout[] = initialLayout()
    .filter(b => b.id !== 'cue' && b.kind !== 'red')
    .map(b => ({ ...b }));
  balls.push({ id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: cue.x, z: cue.z, onTable: true });
  reds.forEach((r, i) => {
    balls.push({ id: 'red-' + i, kind: 'red', value: 1, hex: 0xb00024, x: r.x, z: r.z, onTable: true });
  });
  return { balls, frame: newFrame({ redsLeft: reds.length }) };
}

/** 按会话层的方式把 plan 打一杆：切杆 → simulateShot → applyShotResult（layout 用 plan.balls） */
function playPlan(plan: AiPlan) {
  const shot = aiShotFromPlan(plan);
  const res = simulateShot(plan.balls, shot);
  const out = applyShotResult(plan.frame, res, plan.balls);
  const resp = respotPendingColours(out.frame, plan.balls);
  return { res, out, frame: resp.frame };
}

describe('T13 · AI 回合判定', () => {
  test('isAiTurn：仅 AI 模式、未局终、轮到 AI 座位时为真', () => {
    const f = newFrame();
    ok(!isAiTurn('practice', f), '练习不触发');
    ok(!isAiTurn('match', f), '热座不触发');
    ok(!isAiTurn('ai', f), 'AI 模式轮到玩家（座位 0）不触发');
    ok(isAiTurn('ai', { ...f, turn: 1 }), 'AI 模式轮到座位 1 应触发');
    ok(!isAiTurn('ai', { ...f, turn: 1, over: true }), '局终后不再触发');
    ok(!isAiTurn('ai', { ...f, turn: 1, phase: 'over' }), 'phase=over 不再触发');
    eq(PLAYER_SEAT, 0, '玩家座位');
    eq(AI_SEAT, 1, 'AI 座位');
  });

  test('玩家回合不被 AI 抢：turn=0 时 AI 计划不适用，且 aiFoulDecision 不出手', () => {
    const f = newFrame();
    ok(!isAiTurn('ai', f), '玩家回合');
    const decided = aiFoulDecision({ frameAfter: f, offender: 1, manualEligible: true, mechanicalMiss: false });
    eq(decided.callMiss, false, '不是 AI 回合不判 Miss');
    eq(decided.choice, 'playOn', '不是 AI 回合不要求重打');
  });

  test('本局已结束：aiPlanFromState 返回 null（局终停止）', () => {
    const balls = tableLayout();
    const over: Frame = { ...newFrame(), over: true, phase: 'over', winner: 0 };
    eq(aiPlanFromState(balls, over, 'pro'), null, 'over → null');
    eq(aiPlanFromState(balls, { ...newFrame(), phase: 'over' }, 'beginner'), null, 'phase over → null');
  });
});

describe('T13 · AiShot → 回合计划（摆位 / 申报 / 出杆）', () => {
  test('四档开局都能返回合法计划：母球落点合法且在 D 区，balls 与 placement 一致', () => {
    const balls = tableLayout();
    const frame = { ...newFrame(), turn: 1 as const };
    for (const lvl of LEVEL_IDS) {
      const plan = aiPlanFromState(balls, frame, lvl, 123);
      ok(plan, `${lvl}: 应有计划`);
      const cue = plan.balls.find(b => b.id === 'cue');
      ok(cue && cue.onTable !== false, `${lvl}: 母球应在台面`);
      if (plan.placement) {
        ok(Math.abs(cue.x - plan.placement.x) < 1e-9 && Math.abs(cue.z - plan.placement.z) < 1e-9, `${lvl}: balls 应与 placement 一致`);
        ok(insideD(plan.placement), `${lvl}: placement 应在 D 区`);
        ok(spotFree(plan.placement.x, plan.placement.z, plan.balls, 'cue'), `${lvl}: placement 不应与其他球重叠`);
      }
      const shot = aiShotFromPlan(plan);
      ok(typeof shot.yaw === 'number' && Number.isFinite(shot.yaw), `${lvl}: yaw 有限`);
      ok(typeof shot.power === 'number' && shot.power >= 0 && shot.power <= 1, `${lvl}: power 0–1`);
      ok(shot.elevation === 0, `${lvl}: elevation 0`);
      ok(shot.spin && Number.isFinite(shot.spin.x) && Number.isFinite(shot.spin.y), `${lvl}: spin`);
      ok(typeof plan.aimNote === 'string' && plan.aimNote.length > 0, `${lvl}: aimNote`);
      ok(!('nomination' in shot) && !('aimNote' in shot) && !('placement' in shot), `${lvl}: 纯 Shot 不带 AI 字段`);
    }
  });

  test('确定性：同输入同输出（同种子 / 缺省种子），且不修改入参', () => {
    const balls = tableLayout();
    const frame = { ...newFrame(), turn: 1 as const };
    const bSnap = JSON.stringify(balls);
    const fSnap = JSON.stringify(frame);
    for (const lvl of ['beginner', 'pro'] as AiLevel[]) {
      const a = aiPlanFromState(balls, frame, lvl, 7);
      const b = aiPlanFromState(balls, frame, lvl, 7);
      eq(JSON.stringify(a), JSON.stringify(b), `${lvl}: 同种子一致`);
      const c = aiPlanFromState(balls, frame, lvl);
      const d = aiPlanFromState(balls, frame, lvl);
      eq(JSON.stringify(c), JSON.stringify(d), `${lvl}: 缺省种子一致`);
    }
    eq(JSON.stringify(balls), bSnap, 'balls 未被修改');
    eq(JSON.stringify(frame), fSnap, 'frame 未被修改');
  });

  test('手中球：先在 D 区空位放母球（cuePlaced），plan 可直接模拟且不因 D 区规则犯规', () => {
    // 母球不在台面
    const balls = tableLayout().map(b => (b.id === 'cue' ? { ...b, onTable: false } : { ...b }));
    const frame: Frame = { ...newFrame({ redsLeft: 3 }), turn: 1, handInHand: true };
    for (const lvl of LEVEL_IDS) {
      const plan = aiPlanFromState(balls, frame, lvl, 5);
      ok(plan && plan.cuePlaced, `${lvl}: 应标记 cuePlaced`);
      ok(plan.placement && insideD(plan.placement), `${lvl}: placement 在 D 区`);
      const cue = plan.balls.find(b => b.id === 'cue');
      ok(cue && cue.onTable !== false && cue.x === plan.placement.x && cue.z === plan.placement.z, `${lvl}: 母球已落位`);
      ok(spotFree(plan.placement.x, plan.placement.z, plan.balls, 'cue'), `${lvl}: D 区空位`);
      const { out } = playPlan(plan);
      const foul = out.events.find(e => e.type === 'foul');
      ok(!foul || !(foul.type === 'foul' && foul.reason.startsWith('手中球')), `${lvl}: 不应因 D 区位置犯规`);
    }
  });

  test('自由球：nomination 透传到 plan.frame（freeBallNominee），出杆按申报后的 frame 判罚不犯规', () => {
    const sc = sceneOf({ x: -800, z: 0 }, [{ x: 700, z: 150 }, { x: 900, z: -250 }, { x: 1100, z: 300 }]);
    const frame: Frame = { ...newFrame({ redsLeft: 3 }), turn: 1, freeBall: true };
    for (const lvl of LEVEL_IDS) {
      const plan = aiPlanFromState(sc.balls, frame, lvl, 2);
      ok(plan, `${lvl}: 应有计划`);
      ok(typeof plan.nomination === 'string' && plan.nomination.length > 0, `${lvl}: 应给出申报`);
      const nom = plan.balls.find(b => b.id === plan.nomination);
      ok(nom && nom.kind === 'colour', `${lvl}: 申报应为彩球`);
      eq(plan.frame.freeBallNominee, plan.nomination, `${lvl}: frame 已写入申报`);
      ok(isOn(plan.frame, plan.nomination), `${lvl}: 申报球为 on`);
      const { out } = playPlan(plan);
      const foul = out.events.find(e => e.type === 'foul');
      ok(!foul, `${lvl}: 申报后出杆不应犯规（${foul && foul.type === 'foul' ? foul.reason : ''}）`);
    }
  });

  test('自由球：不重复申报 / 申报不合法时不越权改写 frame', () => {
    const sc = sceneOf({ x: -800, z: 0 }, [{ x: 700, z: 150 }]);
    const frame: Frame = { ...newFrame({ redsLeft: 3 }), turn: 1, freeBall: false };
    const plan = aiPlanFromState(sc.balls, frame, 'amateur', 1);
    ok(plan, '应有计划');
    eq(plan.nomination, null, '非自由球不申报');
    eq(plan.frame.freeBallNominee, null, 'frame 保持未申报');
  });

  test('一整个回合：plan → simulateShot → applyShotResult 走通（分 / 换手 / 杆数语义正常）', () => {
    const balls = tableLayout();
    const frame: Frame = { ...newFrame(), turn: 1 };
    const plan = aiPlanFromState(balls, frame, 'advanced', 42);
    ok(plan, '应有计划');
    const { res, out } = playPlan(plan);
    ok(res.firstContact !== null || out.events.some(e => e.type === 'foul'), '要么碰到球，要么判犯规');
    ok(out.events.length > 0, '裁判应产出事件');
    const next = out.frame;
    ok(next.players[0].score + next.players[1].score >= 0, '比分非负');
    // AI 犯规 → 换手到玩家且玩家加分；AI 合法进球 → 仍轮到 AI 或合法推进
    const foul = out.events.find(e => e.type === 'foul');
    if (foul) {
      eq(next.turn, 0, 'AI 犯规后应轮到玩家');
      ok(next.players[0].score >= (foul.type === 'foul' ? foul.points : 4), '玩家应得罚分');
    } else {
      ok(out.events.some(e => e.type === 'turn') || next.turn === 1, '未犯规时不应错误换手');
    }
    // 自由球申报过时由 applyShotResult 清掉
    eq(next.freeBallNominee, null, '结算后申报清空');
  });

  test('applyAiPlacement：不改入参、无母球时补一颗、非法 placement 原样返回', () => {
    const balls = tableLayout();
    const snap = JSON.stringify(balls);
    const moved = applyAiPlacement(balls, { x: -1000, z: 50 });
    ok(moved !== balls, '应返回新数组');
    eq(JSON.stringify(balls), snap, '入参未被修改');
    eq(moved.find(b => b.id === 'cue')!.x, -1000, '母球已移动');
    const noCue = balls.filter(b => b.id !== 'cue');
    const added = applyAiPlacement(noCue, { x: -1000, z: 0 });
    ok(added.some(b => b.id === 'cue' && b.onTable !== false), '无母球应补一颗');
    const same = applyAiPlacement(balls, null);
    eq(JSON.stringify(same), snap, 'null placement 原样');
    const p = freeSpotInD(balls);
    ok(spotFree(p.x, p.z, balls, 'cue') && insideD(p), 'freeSpotInD 返回 D 区空位');
  });
});

describe('T13 · AI 对手的犯规 / Miss 自主决策', () => {
  test('aiReplayPreference：AI 落后或平分要求重打，领先则自己接手', () => {
    const f0: Frame = { ...newFrame(), turn: 0 };
    const behind: Frame = { ...f0, players: [{ name: '你', score: 20, break: 0 }, { name: 'AI', score: 10, break: 0 }] };
    const level: Frame = { ...f0, players: [{ name: '你', score: 10, break: 0 }, { name: 'AI', score: 10, break: 0 }] };
    const ahead: Frame = { ...f0, players: [{ name: '你', score: 10, break: 0 }, { name: 'AI', score: 30, break: 0 }] };
    eq(aiReplayPreference(behind), true, '落后 → 重打');
    eq(aiReplayPreference(level), true, '平分 → 重打');
    eq(aiReplayPreference(ahead), false, '领先 → 自己打');
  });

  test('aiFoulDecision：可手动 Miss 时落后判 Miss 并重打、领先判 Miss 但自己打；机械 Miss 不重复判', () => {
    // 玩家（座位 0）犯规后 turn 换到 AI（座位 1），AI 是受益 / 选择方
    const mk = (s0: number, s1: number): Frame => ({
      ...newFrame(), turn: 1,
      players: [{ name: '你', score: s0, break: 0 }, { name: 'AI', score: s1, break: 0 }],
    });
    const behind = mk(30, 8);            // AI 落后
    const ahead = mk(8, 30);
    const d1 = aiFoulDecision({ frameAfter: behind, offender: 0, manualEligible: true, mechanicalMiss: false });
    eq(d1.callMiss, true, '落后：判 Miss');
    eq(d1.choice, 'replay', '落后：让他重打');
    const d2 = aiFoulDecision({ frameAfter: ahead, offender: 0, manualEligible: true, mechanicalMiss: false });
    eq(d2.callMiss, true, '领先：也判 Miss');
    eq(d2.choice, 'playOn', '领先：自己接手');
    const d3 = aiFoulDecision({ frameAfter: behind, offender: 0, manualEligible: true, mechanicalMiss: true });
    eq(d3.callMiss, false, '已按机械规则判 Miss 不重复判');
    eq(d3.choice, 'replay', '机械 Miss 后仍按比分选重打');
    const d4 = aiFoulDecision({ frameAfter: { ...behind, over: true }, offender: 0, manualEligible: true, mechanicalMiss: false });
    eq(d4.callMiss, false, '局终不出手');
    eq(d4.choice, 'playOn', '局终 playOn');
  });

  test('nominateFreeBall 与 aiPlanFromState 一致：手动预申报后 AI 沿用既有申报', () => {
    const sc = sceneOf({ x: -800, z: 0 }, [{ x: 700, z: 150 }]);
    const f: Frame = { ...newFrame({ redsLeft: 3 }), turn: 1, freeBall: true };
    const pre = nominateFreeBall(f, 'blue');
    const plan = aiPlanFromState(sc.balls, pre, 'pro', 3);
    ok(plan, '应有计划');
    eq(plan.nomination, 'blue', '沿用已申报的蓝球');
    eq(plan.frame.freeBallNominee, 'blue', 'plan.frame 保留申报');
  });
});
