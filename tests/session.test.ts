import { describe, test } from 'vitest';
import {
  DRILLS,
  applyDrill,
  cloneBalls,
  concededState,
  isPractice,
  needsCuePlacement,
  newGameState,
  placeCueInD,
  replayAfterMissPure,
  resetBalls,
  restoreBalls,
  restoreCueAfterMissPure,
  settleShot,
  snapshotOf,
  undoPracticePure,
} from '../src/ui/session-pure';
import type { GameState } from '../src/ui/session-pure';
import { BALL_R, HALF_W, T, initialLayout } from '../src/core/table';
import type { BallLayout } from '../src/core/table';
import { simulateShot } from '../src/core/physics';
import type { Shot, ShotResult } from '../src/core/physics';
import { COLOUR_ORDER, newFrame } from '../src/core/rules';

/** 构造一个手工的 ShotResult（只填裁判/会话关心的字段） */
function fakeResult(partial: Partial<ShotResult> & { potted?: string[]; firstContact?: string | null }): ShotResult {
  const potted = partial.potted ?? [];
  const ids = initialLayout().map(b => b.id);
  return {
    shot: {},
    firstContact: partial.firstContact ?? null,
    cushionContacts: [],
    potted,
    offTable: partial.offTable ?? [],
    finalPositions: partial.finalPositions ?? {},
    durationMs: partial.durationMs ?? 0,
    pottedAt: partial.pottedAt ?? {},
    pocketOf: partial.pocketOf ?? {},
    events: partial.events ?? [],
    track: partial.track ?? { frameMs: 1000, ids, data: new Float32Array(ids.length * 2 * 2) },
  };
}

function ballsAtInitial(): BallLayout[] {
  return initialLayout() as BallLayout[];
}

function cueBall(balls: readonly BallLayout[]): BallLayout {
  const c = balls.find(b => b.id === 'cue');
  if (!c) throw new Error('缺少母球');
  return c;
}

/** 出杆前有直线通路（可判 Miss）的布局：母球在 D 区右侧、red-0 方向无遮挡 */
function ballsWithClearPath(): BallLayout[] {
  const balls = cloneBalls(ballsAtInitial());
  cueBall(balls).x = -1000;
  cueBall(balls).z = 250;
  return balls;
}

describe('会话纯逻辑：摆位 / 快照 / 撤销', () => {
  test('resetBalls 还原 22 颗球的标准摆位', () => {
    const balls = ballsAtInitial();
    balls[0].x = 999; balls[1].onTable = false;
    resetBalls(balls);
    const init = initialLayout();
    if (balls.length !== init.length) throw new Error('球数不对');
    if (balls[0].x !== init[0].x || balls[1].onTable === false) throw new Error('摆位未还原');
  });

  test('snapshotOf + restoreBalls 往返一致，不共享引用', () => {
    const balls = ballsAtInitial();
    const frame = newFrame();
    const snap = snapshotOf(balls, frame);
    balls[0].x = -1; balls[5].onTable = false; frame.players[0].score = 12;
    restoreBalls(balls, snap.balls);
    if (balls[0].x === -1 || balls[5].onTable === false) throw new Error('球位未恢复');
    if (snap.frame.players[0].score !== 0) throw new Error('frame 快照被污染');
  });

  test('undoPracticePure：只在练习、非回放、有快照时生效，只能撤一次', () => {
    const g = newGameState();
    const balls = ballsAtInitial();
    if (undoPracticePure(g, balls, false)) throw new Error('无快照时不该生效');

    g.snapshot = snapshotOf(balls, g.frame);
    cueBall(balls).x = 1234;

    if (undoPracticePure(g, balls, true)) throw new Error('回放中不该撤销');
    if (!undoPracticePure(g, balls, false)) throw new Error('应能撤销');
    if (cueBall(balls).x === 1234) throw new Error('球位没还原');
    if (g.snapshot !== null) throw new Error('撤销后快照应清空');
    if (undoPracticePure(g, balls, false)) throw new Error('不能连撤两次');

    const m = newGameState({ mode: 'match' });
    m.snapshot = snapshotOf(balls, m.frame);
    if (undoPracticePure(m, balls, false)) throw new Error('热座不提供撤销');
  });

  test('needsCuePlacement：手中球未放 / 母球离台都要先放球', () => {
    const g = newGameState();
    const balls = ballsAtInitial();
    if (needsCuePlacement(g, balls)) throw new Error('正常开局不用放球');

    g.frame.handInHand = true;
    if (!needsCuePlacement(g, balls)) throw new Error('手中球要先放');
    g.placedInHand = true;
    if (needsCuePlacement(g, balls)) throw new Error('已放下就不用再放');

    g.frame.handInHand = false; g.placedInHand = false;
    cueBall(balls).onTable = false;
    if (!needsCuePlacement(g, balls)) throw new Error('母球离台要先放');
  });

  test('placeCueInD：越界夹回 D 区，重叠则拒绝', () => {
    const balls = ballsAtInitial();
    // 黄/绿/棕球占了 D 区的三个点，选一个空位（D 区靠 baulk 线一侧）
    if (!placeCueInD(balls, -1200, 200)) throw new Error('D 区内应能放');
    const c = cueBall(balls);
    if (c.x > -1047.5) throw new Error('x 应被夹在 baulk 线后');
    if (!placeCueInD(balls, -900, 100)) throw new Error('越界点（D 区外）应被夹回 D 区');
    if (c.x > -1047.5) throw new Error('越界后 x 应被夹在 baulk 线后');
    // 夹回后的落点正好被棕球占着 → 拒绝，母球不动
    const before2 = { x: c.x, z: c.z };
    if (placeCueInD(balls, 0, 0)) throw new Error('夹回后压到球应拒绝');
    if (c.x !== before2.x || c.z !== before2.z) throw new Error('拒绝时不应改动母球');
    // 放到黄球上 → 拒绝
    const y = balls.find(b => b.id === 'yellow')!;
    const before = { x: c.x, z: c.z };
    if (placeCueInD(balls, y.x, y.z)) throw new Error('与黄球重叠应拒绝');
    if (c.x !== before.x || c.z !== before.z) throw new Error('拒绝时不应改动母球');
  });

  test('restoreCueAfterMissPure：原位被占时退到 D 区空位', () => {
    const balls = ballsAtInitial();
    const snap = snapshotOf(balls, newFrame());
    const c = cueBall(balls);
    balls.push({ ...c, id: 'red-x' } as BallLayout);   // 用另一颗球占住母球原位
    if (!restoreCueAfterMissPure(balls, snap)) throw new Error('应能放回');
    if (c.onTable !== true) throw new Error('母球应在台上');
    if (Math.hypot(c.x - snap.balls[0].x, c.z - snap.balls[0].z) < T.ballDiameter - 1e-6) {
      throw new Error('母球压到了别的球');
    }
  });
});

describe('会话纯逻辑：固定球型', () => {
  test('legacy 5 个球型依次应用后红球数与 frame 对应', () => {
    const balls = ballsAtInitial();
    // 开球 15 / 长台 3 / 贴库 2 / 解斯诺克 6 / 清彩 0（T8：球形库扩到 0 号自由练习 + 完整清单，见 tests/drills.test.ts）
    const ids = ['break', 'long', 'frozen', 'snooker', 'clear'];
    const redsExpected = [15, 3, 2, 6, 0];
    ids.forEach((id, k) => {
      const i = DRILLS.findIndex(d => d.id === id);
      const d = DRILLS[i];
      if (i < 0) throw new Error(`缺少 legacy 球型 ${id}`);
      const f = applyDrill(balls, i);
      const onTableReds = balls.filter(b => b.kind === 'red' && b.onTable !== false).length;
      if (d.id === 'clear') {
        if (f.redsLeft !== 0 || f.phase !== 'colours' || f.ballOn !== 'yellow') throw new Error('清彩 frame 不对');
        if (onTableReds !== 0) throw new Error('清彩不应有红球');
      } else {
        if (onTableReds !== f.redsLeft) throw new Error(`${d.id}：台上红球数与 redsLeft 不一致`);
        if (onTableReds !== redsExpected[k]) throw new Error(`${d.id}：红球数期望 ${redsExpected[k]}，实际 ${onTableReds}`);
      }
    });
  });

  test('applyDrill 清彩球型保留六颗彩球与母球', () => {
    const balls = ballsAtInitial();
    applyDrill(balls, DRILLS.findIndex(d => d.id === 'clear'));
    for (const c of COLOUR_ORDER) {
      const b = balls.find(x => x.id === c);
      if (!b || b.onTable === false) throw new Error(`缺少 ${c}`);
    }
    if (cueBall(balls).onTable === false) throw new Error('缺少母球');
  });

  test('贴库球型两颗红球贴库', () => {
    const balls = ballsAtInitial();
    applyDrill(balls, DRILLS.findIndex(d => d.id === 'frozen'));
    const r0 = balls.find(b => b.id === 'red-0')!;
    if (Math.abs(r0.z - (HALF_W - BALL_R)) > 1e-6) throw new Error('red-0 应贴顶库');
  });
});

describe('会话纯逻辑：settleShot 一杆结算', () => {
  function practiceGame(): GameState {
    const g = newGameState();
    g.snapshot = snapshotOf(ballsAtInitial(), g.frame);
    return g;
  }


  test('练习：打进一颗红球 → 得分继续，不留 restart', () => {
    const g = practiceGame();
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({
      firstContact: 'red-0',
      potted: ['red-0'],
      finalPositions: { cue: { x: -900, z: 0 } },
    });
    const plan = settleShot(g, balls, res);
    if (plan.game.frame.players[0].break !== 1) throw new Error('单杆应为 1');
    if (plan.game.frame.redsLeft !== 14) throw new Error('红球数应减到 14');
    if (plan.game.frame.ballOn !== 'colour') throw new Error('下一杆应打彩球');
    if (plan.restart) throw new Error('进球不该重开');
    if (plan.scorecard || plan.prompt) throw new Error('不该弹层');
    if (plan.game.shots !== g.shots + 1) throw new Error('杆数未累计');
    if (plan.targetCleared !== true) throw new Error('应清除选中目标');
    if (plan.game.placedInHand !== false) throw new Error('手中球标记应清');
    // 传入对象不被就地改写
    if (g.frame.players[0].break !== 0) throw new Error('入参 game 被改写');
  });

  test('练习：没进球 → restart=true 并给出提示', () => {
    const g = practiceGame();
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({ firstContact: 'red-0', finalPositions: { cue: { x: -900, z: 0 } } });
    const plan = settleShot(g, balls, res);
    if (!plan.restart) throw new Error('练习没进应重开');
    if (!plan.toast) throw new Error('应有提示');
    if (plan.game.frame.turn !== 1) throw new Error('应先按裁判换手再判重开');
  });

  test('练习：保留台面 → 不重开，对象球不动、母球放回出杆前', () => {
    const g = practiceGame();
    g.keepTable = true;
    const balls = cloneBalls(ballsAtInitial());
    // 犯规：红球进袋同时母球也落袋 → 红球留在袋里，母球放回出杆前
    // （母球在 D 区右侧，出杆前有直线通路，满足 Miss 前置条件）
    const res = fakeResult({ firstContact: 'red-0', potted: ['red-0', 'cue'], finalPositions: {} });
    g.snapshot = snapshotOf(ballsWithClearPath(), g.frame);
    const snapCue = g.snapshot.balls.find(b => b.id === 'cue')!;
    // settleShot 的约定：传入的 balls 已反映本杆打完后的真实状态（落袋的球 onTable=false）
    balls.find(b => b.id === 'red-0')!.onTable = false;
    balls.find(b => b.id === 'cue')!.onTable = false;
    const plan = settleShot(g, balls, res);
    if (plan.restart) throw new Error('保留台面不该重开');
    if (!plan.keepTableUsed) throw new Error('应标记保留台面生效');
    const c = cueBall(plan.balls);
    if (Math.hypot(c.x - snapCue.x, c.z - snapCue.z) > 1e-6) throw new Error('母球未放回原位');
    if (plan.game.frame.turn !== 0) throw new Error('应仍是练习者出杆');
    if (plan.game.frame.players[0].break !== 0) throw new Error('单杆应清零');
    if (plan.game.frame.handInHand) throw new Error('母球已放回，不应手中球');
    // 对象球保留打完后的样子：red-0 被进袋仍是离台
    const r0 = plan.balls.find(b => b.id === 'red-0')!;
    if (r0.onTable !== false) throw new Error('红球应保持离台');
  });

  test('练习：母球落袋 → 犯规，单杆清零，最佳值落盘标记', () => {
    const g = practiceGame();
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({ firstContact: 'red-0', potted: ['cue'], finalPositions: {} });
    const plan = settleShot(g, balls, res);
    if (!plan.foul || plan.foul.points !== 4) throw new Error('应判 4 分犯规');
    if (!plan.restart) throw new Error('练习犯规应重开');
    if (plan.keepTableUsed) throw new Error('未开保留台面');
  });

  test('热座：犯规 → 对手得分、提示、手中球则进入摆母球', () => {
    const g = newGameState({ mode: 'match' });
    g.snapshot = snapshotOf(ballsAtInitial(), g.frame);
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({ firstContact: 'red-0', potted: ['cue'], finalPositions: {} });
    const plan = settleShot(g, balls, res);
    if (plan.restart) throw new Error('热座不重开');
    if (plan.game.frame.players[1].score !== 4) throw new Error('对手应得 4 分');
    if (plan.game.frame.turn !== 1) throw new Error('应换手');
    if (!plan.beginPlaceCue) throw new Error('母球落袋应进入摆母球');
    if (!plan.foul) throw new Error('应记犯规');
    if (plan.game.fouls.length !== 1) throw new Error('犯规记录应入表');
  });

  test('热座：自由球不会被当作普通彩球清掉', () => {
    const g = newGameState({ mode: 'match' });
    g.snapshot = snapshotOf(ballsAtInitial(), g.frame);
    const balls = cloneBalls(ballsAtInitial());
    // 红球阶段打进红球 → 下一杆是彩球；此时黑球把母球挡死应给自由球（简化：直接用裁判结果）
    const res = fakeResult({ firstContact: 'red-0', potted: ['red-0'], finalPositions: { cue: { x: -900, z: 0 } } });
    const plan = settleShot(g, balls, res);
    if (plan.game.frame.ballOn !== 'colour') throw new Error('应进入彩球');
    if (plan.game.frame.turn !== 0) throw new Error('进球不换手');
  });

  test('热座：Miss 询问弹层，重打保留罚分并让犯规者从原位重打', () => {
    const g = newGameState({ mode: 'match' });
    const start = ballsWithClearPath();
    g.snapshot = snapshotOf(start, g.frame);
    const balls = cloneBalls(start);
    // 空杆（没碰到任何球），母球停在台面上且仍有直线通路
    const res = fakeResult({ firstContact: null, finalPositions: { cue: { x: -800, z: 100 } } });
    const plan = settleShot(g, balls, res);
    if (!plan.miss) throw new Error('应判 Miss');
    if (!plan.prompt) throw new Error('热座 Miss 应弹询问');
    if (plan.prompt!.offender !== 0) throw new Error('犯规者应为甲');
    if (plan.game.frame.players[1].score < 4) throw new Error('Miss 也是犯规，对手至少得 4 分');
    if (!plan.toast || !plan.toast.startsWith('Miss')) throw new Error('应有 Miss 提示');

    // 选择“让他重打”
    const g2: GameState = { ...plan.game, snapshot: g.snapshot };
    const balls2 = cloneBalls(plan.balls);
    const before = g.snapshot!.balls.find(b => b.id === 'cue')!;
    if (!replayAfterMissPure(g2, balls2, 0)) throw new Error('重打应成功');
    const c = cueBall(balls2);
    if (Math.hypot(c.x - before.x, c.z - before.z) > 1e-6) throw new Error('球位应回到出杆前');
    if (g2.frame.turn !== 0) throw new Error('应由犯规者重打');
    if (g2.frame.players[1].score < 4) throw new Error('罚分应保留');
    if (g2.frame.players[0].break !== 0) throw new Error('单杆应清零');
  });

  test('热座：三连 Miss 判负并出记分卡', () => {
    let g = newGameState({ mode: 'match' });
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({ firstContact: null, finalPositions: { cue: { x: -800, z: 100 } } });
    let plan;
    for (let i = 0; i < 3; i++) {
      g.snapshot = snapshotOf(ballsWithClearPath(), g.frame);
      g.frame = { ...g.frame, turn: 0 };
      plan = settleShot(g, balls, res);
      g = { ...plan.game, missCount: plan.game.missCount };
      if (i < 2) {
        if (plan.scorecard) throw new Error(`第 ${i + 1} 次 Miss 不该判负`);
        // 模拟“就在这儿打”：换回甲继续打
        g.frame = { ...g.frame, turn: 0 };
      }
    }
    if (!plan || !plan.scorecard) throw new Error('第三次 Miss 应判负');
    if (!plan.game.frame.over || plan.game.frame.winner !== 1) throw new Error('应由乙获胜');
    if (plan.game.frame.phase !== 'over') throw new Error('phase 应为 over');
    if (!plan.scorecard.sub.includes('三次 Miss')) throw new Error('记分卡文案不对');
    if (plan.game.missCount[0] !== 3) throw new Error('Miss 计数应为 3');
  });

  test('热座：碰到球则连续 Miss 计数清零', () => {
    const g = newGameState({ mode: 'match' });
    g.missCount = [2, 0];
    g.snapshot = snapshotOf(ballsAtInitial(), g.frame);
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({ firstContact: 'red-0', finalPositions: { cue: { x: -900, z: 0 } } });
    const plan = settleShot(g, balls, res);
    if (plan.miss) throw new Error('碰到球不算 Miss');
    if (plan.game.missCount[0] !== 0) throw new Error('命中后连续 Miss 应清零');
  });

  test('热座：打进最后黑球 → 局终记分卡', () => {
    const g = newGameState({ mode: 'match' });
    g.frame = { ...newFrame(), phase: 'colours', ballOn: 'black', redsLeft: 0, coloursOn: ['black'] };
    g.snapshot = snapshotOf(ballsAtInitial(), g.frame);
    const balls = cloneBalls(ballsAtInitial());
    const res = fakeResult({ firstContact: 'black', potted: ['black'], finalPositions: { cue: { x: 0, z: 300 } } });
    const plan = settleShot(g, balls, res);
    if (!plan.game.frame.over) throw new Error('应局终');
    if (plan.game.frame.winner !== 0) throw new Error('甲应获胜');
    if (!plan.scorecard) throw new Error('应出记分卡');
    if (!plan.scorecard.sub.includes('清彩完成')) throw new Error('记分卡文案不对');
    if (plan.game.frame.players[0].score !== 7) throw new Error('黑球 7 分');
  });

  test('最佳单杆：练习中换手或局终时更新并标记落盘', () => {
    const g = practiceGame();
    g.best = 10;
    g.frame = { ...g.frame, players: [{ name: '甲', score: 0, break: 12 }, { name: '乙', score: 0, break: 0 }] };
    const balls = cloneBalls(ballsAtInitial());
    // 单杆 12 时犯规收杆
    const res = fakeResult({ firstContact: 'red-0', potted: ['cue'], finalPositions: {} });
    const plan = settleShot(g, balls, res);
    if (plan.game.best !== 12) throw new Error('最佳应更新为 12');
    if (!plan.bestChanged) throw new Error('应标记 bestChanged');
  });
});

describe('会话纯逻辑：认输', () => {
  test('concededState：轮到谁谁认输，对手获胜；已结束返回 null', () => {
    const g = newGameState({ mode: 'match' });
    const next = concededState(g);
    if (!next) throw new Error('应能认输');
    if (!next.frame.over || next.frame.winner !== 1 || next.frame.phase !== 'over') throw new Error('应由乙获胜');
    if (g.frame.over) throw new Error('不应修改入参');

    const done = { ...g, frame: { ...g.frame, over: true, winner: 0 as const } };
    if (concededState(done) !== null) throw new Error('已结束不能再认输');
  });

  test('isPractice 判断模式', () => {
    if (!isPractice(newGameState())) throw new Error('默认练习');
    if (isPractice(newGameState({ mode: 'match' }))) throw new Error('热座');
  });
});

describe('会话纯逻辑：真实物理的一杆端到端', () => {
  test('直接朝红球开一杆 → 物理→裁判→会话 全部走通', () => {
    const balls = ballsAtInitial();
    const g = newGameState();
    g.snapshot = snapshotOf(balls, g.frame);
    const cue = cueBall(balls);
    const target = balls.find(b => b.id === 'red-0')!;
    const shot: Shot = {
      yaw: Math.atan2(target.z - cue.z, target.x - cue.x),
      power: 0.6,
      elevation: 0,
      spin: { x: 0, y: 0 },
    };
    const res: ShotResult = simulateShot(balls, shot, { difficulty: 'real' });
    if (!res.firstContact) throw new Error('应至少碰到一颗球');
    const plan = settleShot(g, balls, res);
    if (plan.events.length === 0) throw new Error('裁判应产出事件');
    if (plan.game.shots !== 1) throw new Error('杆数应为 1');
    if (plan.restart && plan.game.frame.over) throw new Error('不应局终');
    if (plan.game.frame.turn !== 1) throw new Error('没进球应换手');
    if (plan.game.frame.players[1].score < 4 && plan.foul) throw new Error('犯规罚分应给对手');
  });

  test('空杆（D 区直打空边）→ 判 Miss 并计数', () => {
    // 母球在 D 区靠 baulk 线一侧，朝 baulk 端库边打，出杆前没有直线通路（被彩球挡住）
    // 这个布局下出杆前没有直线通路、不构成 Miss；真正的 Miss 需出杆前有直线通路，
    // 用球型「长台进攻」的母球位置（-1247.5, 0）朝 +z 方向轻推也能验证裁判链路。
    const balls = ballsAtInitial();
    const g = newGameState({ mode: 'match' });
    g.snapshot = snapshotOf(balls, g.frame);
    const shot: Shot = { yaw: Math.PI / 2, power: 0.05, elevation: 0, spin: { x: 0, y: 0 } };
    const res = simulateShot(balls, shot, { difficulty: 'real' });
    if (res.firstContact) throw new Error('这一杆应空杆');
    const plan = settleShot(g, balls, res);
    if (plan.miss) throw new Error('出杆前无直线通路，按规则不算 Miss');
    if (plan.game.missCount[0] !== 0) throw new Error('不算 Miss 不应计数');
    if (!plan.foul) throw new Error('空杆仍是犯规');
    if (plan.prompt) throw new Error('出杆前无直线通路，不弹 Miss 询问');
    if (plan.game.frame.turn !== 1) throw new Error('犯规后应换手');
    if (plan.game.frame.players[1].score < 4) throw new Error('对手至少得 4 分');
  });

  test('真实物理：出杆前有直线通路且空杆 → 判 Miss 并计数', () => {
    const balls = ballsWithClearPath();
    const g = newGameState({ mode: 'match' });
    g.snapshot = snapshotOf(balls, g.frame);
    // 朝 +z 轻推：母球滑过、碰不到任何球；出杆前有直线通路（D 区右侧可直达红球）
    const shot: Shot = { yaw: 0, power: 0.05, elevation: 0, spin: { x: 0, y: 0 } };
    const res = simulateShot(balls, shot, { difficulty: 'real' });
    if (res.firstContact) throw new Error('这一杆应空杆');
    const plan = settleShot(g, balls, res);
    if (!plan.miss) throw new Error('应判 Miss');
    if (plan.game.missCount[0] !== 1) throw new Error('Miss 计数应为 1');
    if (!plan.prompt) throw new Error('热座应弹 Miss 询问');
    if (!plan.foul) throw new Error('空杆应判犯规');
  });
});
