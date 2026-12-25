/* 08 + 09 会话层：把物理（simulateShot）、裁判（core/rules）与界面接起来。
   纯决策在 session-pure.ts（无 DOM，可单测）；这里持有活状态（台面球位、play、stats），
   把结算计划落到场景、HUD 与音频。键位/鼠标在 input.ts。 */

import { BALL_R, initialLayout } from '../core/table';
import type { BallLayout } from '../core/table';
import { simulateShot } from '../core/physics';
import type { Shot, ShotResult } from '../core/physics';
import { scoreShot, summarizeScores } from '../core/score';
import type { ShotScore } from '../core/score';
import { isOn, labelOf, newFrame, onLabel, touchingBallOn } from '../core/rules';
import type { Frame, PlayerIndex } from '../core/rules';
import { aim, CAM, charge, view } from '../view/rig';
import { advanceReplayCamera, placeReplayCamera, replayCam, updatePlayback } from '../view/basic';
import type { Stage } from '../view/basic';
import { placeMeshes } from '../view/basic';
import { difficultyOf, store } from './store';
import { drainSoundEvents } from './audio';
import {
  paintSpinPad,
  refreshAimReadout,
  refreshHud as hudRefresh,
  toast as hudToast,
  updatePowerBar,
} from './hud';
import { spinLabel, targetReadout } from './aim';
import {
  gradeClass,
  historySummaryText,
  pushScoreHistory,
  SCORE_HISTORY_MAX,
  scoreLines,
} from './scorecard-pure';
import { hideShotScore, shotScoreShown, showShotScore } from './scorecard';
import {
  askChoice,
  hideScorecard,
  renderScore,
  setNotice,
  showScorecard,
  toast,
} from './hud';
import { DRILLS, frameForLayout, frameFromBuild, validateLayout, withHiddenReds } from '../core/drills';
import type { DrillDef } from '../core/drills';
import { cloneFrame } from '../core/rules';
import {
  cloneBalls,
  concededState,
  isPractice,
  needsCuePlacement,
  newGameState,
  placeCueInD,
  replayAfterMissPure,
  resetBalls,
  settleShot,
  snapshotOf,
  undoPracticePure,
} from './session-pure';
import type { Mode, SettlePlan } from './session-pure';

/* ── 活状态 ── */
export const state = {
  balls: initialLayout() as BallLayout[],
  game: newGameState({ best: Number(store.get<number>('bestBreak', 0)) || 0 }),
  placingCue: false,
  stats: { shots: 0, pottingShots: 0, shotTimes: [] as number[], readyAt: 0 },
  /** 练习模式本次会话的评分历史（最近 SCORE_HISTORY_MAX 杆） */
  scores: [] as ShotScore[],
};

/** 最近一次出杆的评分（2D 图与调试可读） */
export const lastScore: { current: ShotScore | null } = { current: null };

export interface PlayState {
  active: boolean;
  t: number;
  result: ShotResult | null;
  last: ShotResult | null;
  evIndex: number;
  replay: boolean;
  speed: number;
  clipMs: number;
}

export const play: PlayState = {
  active: false, t: 0, result: null, last: null, evIndex: 0, replay: false, speed: 1, clipMs: 0,
};

let stageRef: Stage | null = null;

export function attachStage(stage: Stage | null): void {
  stageRef = stage;
}

/* ── T11：好友房（duel）适配钩子 ──────────────────────────────────────────
   本地模式（练习 / 热座）下全部为 null，行为与 T10 之前逐位一致。
   好友房模式下由 src/ui/duel.ts 注入：
   · beforeShot(shot)：拦截本地 startShot（不本地模拟，交给服务端权威结算）；
   · afterSettle(res)：远程/本地一杆播完后接管结算（直接采用服务端下发的 frame/balls）；
   · getDifficulty()：远端权威档位（本地 difficultyOf() 仅练习/热座用）；
   · inputAllowed()：当前是否轮到本玩家（false 时锁住出杆与摆母球）。 */
export interface DuelHooks {
  beforeShot?: (shot: Shot) => boolean;
  afterSettle?: (res: ShotResult) => boolean;
  getDifficulty?: () => ReturnType<typeof difficultyOf> | undefined;
  inputAllowed?: () => boolean;
  /** 好友房：母球在 D 区放好 → 通知服务端（placeCue） */
  onPlaceCue?: (x: number, z: number) => void;
  /** 好友房：G 认输 / R 重开等本地会话命令被拦截（返回 true = 已接管） */
  interceptKey?: (key: string) => boolean;
  /** 好友房：计分条模式标签（如「好友房」） */
  modeLabel?: () => string | undefined;
}
export const duelHooks: DuelHooks = {};

export function setDuelHooks(next: Partial<DuelHooks> | null): void {
  const d = duelHooks as Record<string, unknown>;
  for (const k of ['beforeShot', 'afterSettle', 'getDifficulty', 'inputAllowed', 'onPlaceCue', 'interceptKey', 'modeLabel']) delete d[k];
  if (next) Object.assign(d, next);
}

/** 好友房：用服务端下发的 frame + 球位直接落地（不跑本地裁判） */
export function applyServerPosition(frame: Frame, balls: readonly BallLayout[]): void {
  state.game.frame = cloneFrame(frame);
  state.balls.length = 0;
  for (const b of balls) state.balls.push({ ...b });
  state.placingCue = false;
  state.game.placedInHand = false;
  aim.targetId = null;
  placeAll();
  refreshScore();
  refreshNotice();
}

/** 好友房：用同一份出杆参数在本地重算轨迹（物理确定性），仅用于播放，不结算 */
export function playRemoteShot(shot: Shot, difficultyName?: 'real' | 'normal' | 'casual'): ShotResult | null {
  if (play.active) return null;
  const layout = state.balls.map(b => ({ ...b }));
  const result = simulateShot(layout, shot, { difficulty: difficultyName || difficultyOf() });
  pendingScore = null;
  play.result = result;
  play.t = 0;
  play.evIndex = 0;
  play.active = true;
  play.replay = false;
  play.speed = 1;
  play.clipMs = 0;
  return result;
}

/** 好友房：取消正在播放的轨迹（重连快照 / 重开一局时） */
export function cancelPlayback(): void {
  play.active = false;
  play.result = null;
  play.replay = false;
  play.speed = 1;
  play.clipMs = 0;
}

/** 好友房：把台面立即对齐到给定球位（不做回放；快照/重连/重打回滚用） */
export function syncTableFromWire(frame: Frame, wireBalls: readonly { id: string; x: number; z: number; onTable: boolean }[]): void {
  const next = state.balls.map(b => {
    const w = wireBalls.find(x => x.id === b.id);
    return w ? { ...b, x: w.x, z: w.z, onTable: w.onTable !== false } : { ...b };
  });
  applyServerPosition(frame, next);
}

/* ── 练习起始摆位：球型的 build 结果或手动摆球「应用」的结果（T8）。
   「重开」(R) / 练习失误重摆都会回到这里；null = 标准 22 颗开局。 ── */
interface StartLayout {
  balls: BallLayout[];      // 完整 22 颗（不在台上的 onTable=false）
  frame: Frame;             // 全新 frame（零分、对应红球阶段 / 清彩）
  label: string;
  drill: number;            // DRILLS 下标；-1 = 自定义摆位 / 教程等
  custom: boolean;
}
let start: StartLayout | null = null;

function replaceBalls(src: readonly BallLayout[]): void {
  state.balls.length = 0;
  for (const b of src) state.balls.push({ ...b });
}

/** 当前球型显示名（给计分条上的「球型」按钮） */
export function currentDrillLabel(): string {
  return start ? start.label : DRILLS[0].label;
}

/** 当前是否是自定义（手动摆球）起始摆位 */
export function isCustomStart(): boolean {
  return !!start && start.custom;
}

export interface StartSnapshot {
  /** 当前自定义摆位（在台球位）；标准 / 球形起始为 null */
  customBalls: BallLayout[] | null;
  drillId: string;
  custom: boolean;
}

/** 给新手教程「进入时记住、退出时恢复」用：当前起始摆位的快照 + 对应球形 id */
export function startSnapshot(): StartSnapshot {
  if (start && start.custom) {
    return { customBalls: start.balls.filter(b => b.onTable !== false).map(b => ({ ...b })), drillId: 'break', custom: true };
  }
  if (start && start.drill >= 0) return { customBalls: null, drillId: DRILLS[start.drill].id, custom: false };
  return { customBalls: null, drillId: 'free', custom: false };
}

export function placeAll(): void {
  placeMeshes(stageRef, state.balls);
}

export const cueBall = (): BallLayout | null => state.balls.find(b => b.id === 'cue') || null;

/* ── 08 · 轨迹回放 ── */

interface PendingScore {
  layout: BallLayout[];
  frame: Frame;
  shot: Shot;
}
let pendingScore: PendingScore | null = null;

/** 摆回 22 颗球。注意：**不要**清 play.last —— 练习每相都重开，清了就没法回放最近一杆。 */
export function resetTable(): void {
  resetBalls(state.balls);
  play.active = false;
  play.result = null;
  placeAll();
}

/** 把当前瞄准状态固化成一次出杆描述。 */
export function shotFromAim(power: number): Shot {
  return {
    yaw: aim.yaw,
    power,
    elevation: aim.elevation,
    spin: { x: aim.spin.x, y: aim.spin.y },
  };
}

export function startShot(shot: Shot): ShotResult | null {
  if (play.active) return null;
  if (duelHooks.beforeShot && duelHooks.beforeShot(shot)) return null;   // T11：好友房交给服务端
  if (state.game.frame.over) {
    toast('本局已结束，按 R 重开一局');
    return null;
  }
  if (needsCuePlacement(state.game, state.balls)) {
    beginPlaceCueBall();
    toast('先点 D 区放下母球');
    return null;
  }
  snapshotPractice();
  aim.power = Math.min(1, Math.max(0, shot.power || 0));
  // 出杆前摆位与 frame 给评分用（format: 纯快照，防止后续结算改到引用）
  pendingScore = {
    layout: cloneBalls(state.balls),
    frame: {
      ...state.game.frame,
      players: [{ ...state.game.frame.players[0] }, { ...state.game.frame.players[1] }] as Frame['players'],
      coloursOn: state.game.frame.coloursOn.slice(),
      pendingRespot: state.game.frame.pendingRespot.slice(),
    },
    shot: { ...shot, spin: shot.spin ? { ...shot.spin } : undefined },
  };
  const result = simulateShot(state.balls, shot, { difficulty: difficultyOf() });
  play.result = result;
  play.t = 0;
  play.evIndex = 0;
  play.active = true;
  play.replay = false;
  play.speed = 1;
  play.clipMs = 0;
  recordShotStats(result);
  return result;
}

/** 轨迹播完：把结果落回台面真实状态，再交给会话结算。 */
function settleTable(): void {
  const res = play.result;
  if (!res) return;

  // 慢镜回放播完：只收摊，绝不能再裁一次
  if (play.replay) {
    play.replay = false;
    play.speed = 1;
    play.clipMs = 0;
    play.active = false;
    play.result = null;
    placeAll();
    markReady();
    return;
  }
  for (const b of state.balls) {
    const fp = res.finalPositions[b.id];
    if (fp) { b.x = fp.x; b.z = fp.z; b.onTable = true; }
    else if (res.track.ids.includes(b.id)) b.onTable = false;
  }
  play.last = res;
  play.active = false;
  play.result = null;
  placeAll();
  if (!(duelHooks.afterSettle && duelHooks.afterSettle(res))) onShotSettled(res);
  markReady();
}

/** 每帧推进回放；返回本帧是否正在回放。 */
export function tickPlayback(dtMs: number): boolean {
  const res = play.result;
  if (!play.active || !res) return false;
  play.t += dtMs * (play.speed || 1);
  drainSoundEvents(res.events, play.t, play);          // 该响的碰撞按时间点火
  const done = updatePlayback(stageRef, res, play.t, play.clipMs);
  if (done) settleTable();
  return play.active;
}

/* ── 09 · 会话：快照 / 撤销 / 重开 / 模式 / 结算 ── */

/** 一杆开始前存快照（练习的撤销、热座的 Miss 重打都要用） */
export function snapshotPractice(): void {
  state.game.snapshot = snapshotOf(state.balls, state.game.frame);
}

/** Backspace：回到上一杆前。只在练习模式生效。 */
export function undoPractice(): boolean {
  const ok = undoPracticePure(state.game, state.balls, play.active);
  if (!ok) return false;
  // 这一杆作废：评分历史里也撤掉最后一条，并收起评分卡
  if (state.scores.length) state.scores = state.scores.slice(0, -1);
  lastScore.current = state.scores.length ? state.scores[state.scores.length - 1] : null;
  hideShotScore();
  placeAll();
  refreshScore();
  return true;
}

/** 清空本次会话的评分历史（R 重开一局 / N 换球型时调用；练习失误重摆不清） */
export function resetScoreHistory(): void {
  state.scores = [];
  lastScore.current = null;
  hideShotScore();
}

export function restartGame(): void {
  if (start) {
    // 回到练习会话的起始摆位（球型 / 自定义摆位），而不是一律标准 22 颗
    replaceBalls(start.balls);
  } else {
    resetBalls(state.balls);
  }
  play.active = false;
  play.result = null;
  pendingScore = null;
  // 注意：不清评分历史、不隐藏评分卡 —— 练习失误后重摆台面也要能看到这一杆的评分（T6 验收）
  state.game.frame = start ? cloneFrame(start.frame) : newFrame();
  state.game.snapshot = null;
  state.game.fouls = [];
  state.game.missCount = [0, 0];
  state.game.placedInHand = false;
  state.placingCue = false;
  placeAll();
  refreshScore();
  refreshNotice();
  markReady();
}

/** 切换模式（练习 ⇄ 热座），会重开一局 */
export function setMode(mode: Mode): Mode {
  state.game.mode = mode;
  state.game.drill = 0;
  start = null;
  state.game.keepTable = false;
  state.game.missCount = [0, 0];
  state.game.fouls = [];
  state.scores = [];
  lastScore.current = null;
  hideScorecard();
  restartGame();
  toast(mode === 'match' ? '热座对局：两人轮流' : '练习模式：追自己的单杆');
  return mode;
}

/** 认输：当前球员认输，对手赢下本局 */
export function concede(): Frame | null {
  const next = concededState(state.game);
  if (!next) return null;
  state.game.frame = next.frame;
  showScorecard(next.frame, `${next.frame.players[next.frame.turn].name} 认输`, state.game.fouls);
  refreshScore();
  return next.frame;
}

/** Miss：把台面与目标恢复到出杆前，罚分保留，让犯规的人重打 */
export function replayAfterMiss(offender: PlayerIndex): boolean {
  const ok = replayAfterMissPure(state.game, state.balls, offender);
  if (!ok) return false;
  placeAll();
  refreshScore();
  refreshNotice();
  return true;
}

/** 把一份起始摆位落到会话：替换台面球位、重置分数 / 快照 / 评分历史。只在练习模式有效。 */
function useStart(next: StartLayout): boolean {
  const g = state.game;
  if (!isPractice(g)) { toast('球型只在练习模式里有（按 M 切回练习）'); return false; }
  if (play.active) { toast('这一杆还在走，等球停了再换'); return false; }
  start = { balls: cloneBalls(next.balls), frame: cloneFrame(next.frame), label: next.label, drill: next.drill, custom: next.custom };
  g.drill = next.drill;
  g.frame = cloneFrame(next.frame);
  g.snapshot = null;
  g.fouls = [];
  g.missCount = [0, 0];
  g.placedInHand = false;
  g.keepTable = false;
  state.placingCue = false;
  aim.targetId = null;
  replaceBalls(start.balls);
  resetScoreHistory();
  placeAll();
  refreshScore();
  refreshNotice();
  markReady();
  return true;
}

function startFromDrill(d: DrillDef, index: number): StartLayout {
  const b = d.build();
  return { balls: b.balls, frame: frameFromBuild(b), label: d.label, drill: index, custom: false };
}

/** 直接切到某个球形（球形面板 / 教程入口）。只在练习模式有效。 */
export function setDrill(d: DrillDef): boolean {
  const idx = DRILLS.indexOf(d);
  return useStart(startFromDrill(d, idx));
}

/** 按 id 切到某个球形（'free' / 'long' …）。找不到返回 false。 */
export function setDrillById(id: string): boolean {
  const d = DRILLS.find(x => x.id === id);
  return d ? setDrill(d) : false;
}

/** N：切到下一个球型。只在练习模式有效。 */
export function nextDrill(): { id: string; label: string } | null {
  if (!isPractice(state.game)) { toast('球型只在练习模式里有（按 M 切回练习）'); return null; }
  const cur = start && start.drill >= 0 ? start.drill : 0;
  const d = DRILLS[(cur + 1) % DRILLS.length];
  return setDrill(d) ? d : null;
}

/** 手动摆球「应用」：校验通过后设为当前练习会话的起始摆位（重开 / 失误重摆都回到它）。 */
export function applyCustomLayout(balls: readonly BallLayout[], label = '自定义摆位'): { ok: boolean; issues: string[] } {
  const full = withHiddenReds(balls);
  const frame = frameForLayout(full);
  const check = validateLayout(full, frame);
  if (!check.ok) return check;
  if (!isPractice(state.game)) { toast('摆球只在练习模式里有（按 M 切回练习）'); return { ok: false, issues: ['只在练习模式可用'] }; }
  if (play.active) return { ok: false, issues: ['这一杆还在走，等球停了再应用'] };
  const ok = useStart({ balls: full, frame, label, drill: -1, custom: true });
  return ok ? { ok: true, issues: [] } : { ok: false, issues: ['当前无法应用'] };
}

/** K：练习模式「保留台面」开关 */
export function toggleKeepTable(): boolean | null {
  if (!isPractice(state.game)) { toast('保留台面只在练习模式里有'); return null; }
  state.game.keepTable = !state.game.keepTable;
  store.set('keepTable', state.game.keepTable);
  refreshScore();
  return state.game.keepTable;
}

/** 一杆结算后评分：用出杆前的摆位 + 出杆参数 + 物理结果 + 出杆前 frame（完整裁判判定）。 */
function evaluateShot(res: ShotResult): ShotScore | null {
  const p = pendingScore;
  pendingScore = null;
  if (!p) return null;
  try {
    return scoreShot({
      layout: p.layout,
      shot: p.shot,
      result: res,
      frame: p.frame,
      sim: { difficulty: difficultyOf() },
    });
  } catch {
    return null;
  }
}

/** 回放结束后的结算：接上裁判，按模式分流。 */
function onShotSettled(res: ShotResult): void {
  if (!res) return;
  const score = evaluateShot(res);
  const plan: SettlePlan = settleShot(state.game, state.balls, res);

  if (score) {
    lastScore.current = score;
    const lines = scoreLines(score);
    const practice = isPractice(state.game) || plan.game.mode === 'practice';
    if (practice) {
      state.scores = pushScoreHistory(state.scores, score, SCORE_HISTORY_MAX);
    }
    const sum = summarizeScores(state.scores);
    showShotScore({
      grade: score.grade,
      gradeClass: gradeClass(score.grade),
      score: score.score,
      lines,
      history: practice ? historySummaryText(sum) : '',
    });
  }

  state.game = plan.game;
  state.balls = plan.balls;
  aim.targetId = null;                            // 选中的目标球随这一杆作废

  if (plan.bestChanged) store.set('bestBreak', state.game.best);
  placeAll();

  if (plan.scorecard) {
    showScorecard(state.game.frame, plan.scorecard.sub, state.game.fouls);
    refreshScore();
    return;
  }

  if (plan.prompt) {
    const pr = plan.prompt;
    askChoice(
      pr.title,
      pr.sub,
      '就在这儿打', '让他重打',
      null,
      () => { replayAfterMiss(pr.offender); },
    );
    if (plan.toast) toast(plan.toast);
    refreshScore();
    refreshNotice();
    return;
  }

  if (plan.restart) {
    if (plan.toast) toast(plan.toast);
    restartGame();
    return;
  }

  if (plan.targetCleared) aim.targetId = null;
  if (plan.beginPlaceCue) beginPlaceCueBall();
  if (plan.toast) toast(plan.toast);
  refreshScore();
  refreshNotice();
}

/* ── 手中球（H / 犯规后母球落袋） ── */

export function beginPlaceCueBall(): boolean {
  if (play.active) return false;
  charge.active = false;                        // 半按着的拉杆要作废
  charge.pull = 0;
  aim.power = 0;
  refreshHud();
  state.placingCue = true;
  state.game.placedInHand = false;
  state.game.frame.handInHand = true;
  refreshNotice();
  return true;
}

export function cancelPlaceCueBall(): void {
  state.placingCue = false;
  refreshNotice();
}

/** 手中球：把母球放到 D 区内。越界会被夹回，与其他球重叠则拒绝。 */
export function placeCueBallAt(x: number, z: number): boolean {
  if (!placeCueInD(state.balls, x, z)) return false;
  state.game.placedInHand = true;
  state.placingCue = false;
  placeAll();
  refreshNotice();
  if (duelHooks.onPlaceCue) {
    const cue = state.balls.find(b => b.id === 'cue');
    if (cue) duelHooks.onPlaceCue(cue.x, cue.z);
  }
  return true;
}

/* ── HUD 刷新 ── */

export function refreshNotice(): void {
  let msg = '';
  if (state.placingCue) msg = '手中球：点击 D 区放下母球（右键取消）';
  else if (state.game.frame.handInHand && !state.game.placedInHand) msg = '手中球：点 D 区放下母球';
  else if (state.game.frame.freeBall) msg = '自由球：这一杆任何球都算目标球';
  else if (state.game.frame.handInHand) msg = '手中球：只能朝 D 区外打';
  else {
    const t = touchingBallOn(state.balls, state.game.frame);
    if (t) msg = `贴球：母球贴着${labelOf(t)}，必须往反方向打`;
  }
  setNotice(msg);
}

export function refreshScore(): void {
  const f = state.game.frame;
  const tail = f.phase === 'colours' ? `清彩 · ${onLabel(f)}` : `红球 ${f.redsLeft}`;
  const st = statSummary();
  const stat = st.shots ? `<span class="stat">命中 ${st.rate}% · 均 ${st.avg.toFixed(1)}s</span>` : '';
  renderScore({
    mode: state.game.mode,
    modeLabel: duelHooks.modeLabel ? duelHooks.modeLabel() : undefined,
    frame: f,
    best: state.game.best,
    keepTable: state.game.keepTable,
    drillLabel: start && (start.drill !== 0 || start.custom) ? start.label : null,
    drillButton: currentDrillLabel(),
    tail,
    stat,
  });
}

/* ── HUD（读数 / 力量条 / 塞盘） ── */

/** 抬杆角度、眼高读数 + 力量条 */
export function refreshHud(): void {
  hudRefresh(aim.elevation, view.height, CAM.eyeMaxHeight);
  updatePowerBar(charge.active, aim.power, aim.powerPreset);
}

/** 目标球与厚薄、击球点读数 + 塞盘圆点 + 力量条 */
export function refreshAimUI(): void {
  const r = targetReadout(state.game.frame, state.balls);
  refreshAimReadout(r.target, r.thickness, spinLabel(aim.spin));
  paintSpinPad(aim.spin);
  refreshHud();
}

/** 取消正在进行的蓄力（右键 / Esc / pointercancel）。只复位状态，不出杆。 */
export function cancelCharge(msg?: string): boolean {
  if (play.active) return false;
  const was = charge.active || charge.pull > 0;
  charge.active = false;
  charge.pull = 0;
  aim.power = 0;
  refreshHud();
  if (was && msg) hudToast(msg);
  return was;
}

/* ── 慢镜回放（P 键） ── */

/** 回放速度：整段不超过 5 秒真实时间，短杆放慢、长杆不变慢挤压 */
export function replaySpeedFor(durationMs: number): number {
  const sec = Math.max(0.2, durationMs / 1000);
  return Math.min(1, Math.max(0.25, sec / 5));
}

/** 回放实际展示的杆内时长（秒）：与速度一起保证真实播放时间 ≤ 5s */
export function replayLimitSec(durationMs: number): number {
  const sec = durationMs / 1000;
  return Math.min(sec, 5 * replaySpeedFor(durationMs));
}

/** 回放的中心：取整段轨迹的包围盒中心 */
function replayCenter(res: ShotResult): { x: number; y: number; z: number } {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const n = res.track.ids.length;
  const d = res.track.data;
  for (let i = 0; i < n; i++) {
    for (let f = 0; f < d.length / (n * 2); f += 6) {
      const x = d[(f * n + i) * 2], z = d[(f * n + i) * 2 + 1];
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
  }
  if (!isFinite(minX)) return { x: 0, y: BALL_R, z: 0 };
  return { x: (minX + maxX) / 2, y: BALL_R, z: (minZ + maxZ) / 2 };
}

export function startReplay(): boolean {
  const last = play.last;
  if (!last || play.active) return false;
  play.result = last;
  play.t = 0;
  play.evIndex = 0;
  play.active = true;
  play.replay = true;
  play.speed = replaySpeedFor(last.durationMs);
  play.clipMs = replayLimitSec(last.durationMs) * 1000;
  replayCam.angle = 0.6;
  replayCam.center = replayCenter(last);
  if (stageRef) placeReplayCamera(stageRef.camera);
  refreshNotice();
  return true;
}

/** 回放中：相机慢慢环绕（每帧由主循环调用）。 */
export function tickReplayCamera(dtMs: number): void {
  if (!play.replay) return;
  advanceReplayCamera(dtMs);
  if (stageRef) placeReplayCamera(stageRef.camera);
}

/* ── 统计：命中率（有进球的杆数／总杆数）与平均出杆时间 ── */
export function markReady(): void {
  state.stats.readyAt = performance.now();
}

function recordShotStats(res: ShotResult | null): void {
  const st = state.stats;
  st.shots++;
  if (res && res.potted && res.potted.some(id => id !== 'cue')) st.pottingShots++;
  if (st.readyAt > 0) {
    const dt = performance.now() - st.readyAt;
    if (dt > 120 && dt < 180000) st.shotTimes.push(dt);    // 掉切后台的异常值
  }
  st.readyAt = 0;
}

export function statSummary(): { rate: number; avg: number; shots: number } {
  const st = state.stats;
  const rate = st.shots ? Math.round((st.pottingShots / st.shots) * 100) : 0;
  const avg = st.shotTimes.length
    ? st.shotTimes.reduce((a, b) => a + b, 0) / st.shotTimes.length / 1000
    : 0;
  return { rate, avg, shots: st.shots };
}

/* ── 供 input / main 查询的便捷函数 ── */
export const legalTargets = (): BallLayout[] => state.balls.filter(b => b.onTable !== false && isOn(state.game.frame, b.id));

/** 评分卡是否正显示（input 用来决定是否吞掉一次按键关闭） */
export const scoreCardShown = (): boolean => shotScoreShown();
