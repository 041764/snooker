/* 08 + 09 会话层：把物理（simulateShot）、裁判（core/rules）与界面接起来。
   纯决策在 session-pure.ts（无 DOM，可单测）；这里持有活状态（台面球位、play、stats），
   把结算计划落到场景、HUD 与音频。键位/鼠标在 input.ts。 */

import { BALL_R, initialLayout } from '../core/table';
import type { BallLayout } from '../core/table';
import { simulateShot } from '../core/physics';
import type { Shot, ShotResult } from '../core/physics';
import { scoreShot, summarizeScores } from '../core/score';
import type { ShotScore } from '../core/score';
import {
  applyManualMiss,
  isOn,
  labelOf,
  newFrame,
  onLabel,
  respotPendingColours,
} from '../core/rules';
import type { BallPosition, Frame, PlayerIndex } from '../core/rules';
import { AI_LEVELS, aiLevelInfo } from '../core/ai';
import type { AiLevel } from '../core/ai';
import { AI_SEAT, PLAYER_SEAT, aiFoulDecision, aiPlanFromState, aiShotFromPlan, freeSpotInD } from '../core/ai-match';
import {
  applyFreeBallNomination,
  currentFreeBallNominee,
  freeBallCandidates,
} from '../core/nomination';
import type { FreeBallCandidate } from '../core/nomination';
import { aiTurnNow, noticeText, seatNames, withSeatNames } from './notice-pure';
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
  helpShown,
  hidePrompt,
  hideScorecard,
  promptShown,
  renderScore,
  scorecardShown,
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
import { nextMode } from './session-pure';
import type { Mode, SettlePlan } from './session-pure';

/* ── T13：AI 档位持久化 + 人机运行时 ── */
function savedAiLevel(): AiLevel {
  const v = store.get<string>('aiLevel', 'advanced');
  return AI_LEVELS.some(l => l.id === v) ? (v as AiLevel) : 'advanced';
}
export const AI_THINK_MS = 450;                // AI 思考延迟（毫秒）：由主循环 tickAi 计时
const aiRuntime = { thinking: false, acc: 0 };

/** 手动 Miss 入口（T13）：对局中上一杆犯规且未先碰 ball on、尚未按机械规则判 Miss 时挂起。
    玩家按 J / 点按钮 → callManualMiss() 走 applyManualMiss，再给出「自己接手 / 让他重打」。 */
interface ManualMissOffer {
  offender: PlayerIndex;
  chooser: PlayerIndex;
  frameBefore: Frame;
  /** 出杆前球位（BallPosition[]，来自 startShot 时的 snapshot） */
  layout: BallPosition[];
  res: ShotResult;
  missCounts: [number, number];
  reason: string | null;
  points: number;
}
let manualOffer: ManualMissOffer | null = null;
/** 出杆前连续 Miss 计数（手动判 Miss 沿用 updateMissCounts(..., manual) 的计数基准） */
let pendingMissCounts: [number, number] = [0, 0];

/* ── 活状态 ── */
export const state = {
  balls: initialLayout() as BallLayout[],
  game: newGameState({ best: Number(store.get<number>('bestBreak', 0)) || 0, aiLevel: savedAiLevel() }),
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

export interface ShotOptions {
  /** 这一杆来自 AI 回合（跳过「轮到玩家 / 手动 Miss 待决」的输入拦截） */
  byAi?: boolean;
}

export function startShot(shot: Shot, opts: ShotOptions = {}): ShotResult | null {
  if (play.active) return null;
  if (duelHooks.beforeShot && duelHooks.beforeShot(shot)) return null;   // T11：好友房交给服务端
  if (aiTurnNow(state.game.mode, state.game.frame, AI_SEAT) && !opts.byAi) {
    toast('轮到 AI 出杆，请稍候');
    return null;
  }
  if (state.game.frame.over) {
    toast('本局已结束，按 R 重开一局');
    return null;
  }
  if (!opts.byAi && needsCuePlacement(state.game, state.balls)) {
    beginPlaceCueBall();
    toast('先点 D 区放下母球');
    return null;
  }
  // 玩家在自己的回合直接出杆 = 不判 Miss、自己接手上一杆的犯规
  manualOffer = null;
  if (opts.byAi) { aiRuntime.thinking = false; aiRuntime.acc = 0; }
  snapshotPractice();
  pendingMissCounts = [state.game.missCount[0] || 0, state.game.missCount[1] || 0];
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
  manualOffer = null;
  aiRuntime.thinking = false;
  aiRuntime.acc = 0;
  // T13：AI 模式给两个座位起名（你 / AI（档位））；其余模式保持 frame 自带的 甲 / 乙
  if (state.game.mode === 'ai') {
    state.game.frame = withSeatNames(state.game.frame, seatNames('ai', aiLevelInfo(state.game.aiLevel).label));
  }
  placeAll();
  refreshScore();
  refreshNotice();
  markReady();
}

/** 切换模式（练习 → 热座 → 人机），会重开一局 */
export function setMode(mode: Mode): Mode {
  state.game.mode = mode;
  state.game.drill = 0;
  start = null;
  state.game.keepTable = false;
  state.game.missCount = [0, 0];
  state.game.fouls = [];
  state.scores = [];
  lastScore.current = null;
  manualOffer = null;
  aiRuntime.thinking = false;
  aiRuntime.acc = 0;
  hideScorecard();
  hidePrompt();
  restartGame();
  toast(mode === 'ai'
    ? `人机对战：你是玩家先开球，对手 AI（${aiLevelInfo(state.game.aiLevel).label}）`
    : mode === 'match' ? '热座对局：两人轮流' : '练习模式：追自己的单杆');
  return mode;
}

/** M 键 / 球桌设置菜单：练习 → 热座 → 人机 → 练习 */
export function cycleMode(): Mode {
  return setMode(nextMode(state.game.mode));
}

/** 设置 AI 档位（人机模式下立即生效；已开局时同步座位名） */
export function setAiLevel(level: AiLevel): AiLevel {
  const id = aiLevelInfo(level).id;
  state.game.aiLevel = id;
  store.set('aiLevel', id);
  if (state.game.mode === 'ai' && !state.game.frame.over) {
    state.game.frame = withSeatNames(state.game.frame, seatNames('ai', aiLevelInfo(id).label));
  }
  refreshScore();
  refreshNotice();
  return id;
}

/** 循环 AI 档位：入门 → 业余 → 进阶 → 职业 → 入门 */
export function cycleAiLevel(): AiLevel {
  const i = AI_LEVELS.findIndex(l => l.id === state.game.aiLevel);
  const next = AI_LEVELS[(i + 1 + AI_LEVELS.length) % AI_LEVELS.length].id;
  return setAiLevel(next);
}

/** 认输：当前球员认输，对手赢下本局 */
export function concede(): Frame | null {
  // T13：人机对战只能由玩家认输（AI 回合时把出杆方先切回玩家座位，再判负）
  const g = state.game.mode === 'ai' && state.game.frame.turn === AI_SEAT
    ? { ...state.game, frame: { ...state.game.frame, turn: PLAYER_SEAT } }
    : state.game;
  const next = concededState(g);
  if (!next) return null;
  manualOffer = null;
  aiRuntime.thinking = false; aiRuntime.acc = 0;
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
  const before = snapshotPracticeFrame();          // 出杆前 frame（快照在 startShot 时存好）
  const offender = state.game.frame.turn;
  const countsBefore: [number, number] = [pendingMissCounts[0], pendingMissCounts[1]];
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

  // 手动 Miss 候选（T13）：在给玩家 / AI 决定之前先算出来。
  // isManualMissEligible / applyManualMiss 需要**出杆前**的摆位（判贴球与「出杆前有没有通路」），
  // 所以取 snapshot（startShot 存的出杆前球位）而不是 plan.balls（出杆后的球位）。
  const canManual = plan.manualEligible && !!before && !plan.prompt;
  const preLayout = state.game.snapshot ? state.game.snapshot.balls.map(b => ({ ...b })) : null;
  manualOffer = canManual && preLayout && !isPractice(state.game)
    ? {
      offender,
      chooser: state.game.frame.turn,
      frameBefore: before!,
      layout: preLayout,
      res,
      missCounts: countsBefore,
      reason: plan.foul ? plan.foul.reason : null,
      points: plan.foul ? plan.foul.points : 0,
    }
    : null;

  if (plan.scorecard) {
    aiRuntime.thinking = false;
    showScorecard(state.game.frame, plan.scorecard.sub, state.game.fouls);
    refreshScore();
    refreshNotice();
    return;
  }

  // 人机对战：轮到 AI 时由 AI 自己决定 Miss 询问 / 手动 Miss（不弹窗）
  if (aiTurnNow(state.game.mode, state.game.frame, AI_SEAT)) {
    handleAiFoul(plan, canManual, countsBefore, before, res);
    refreshScore();
    refreshNotice();
    return;
  }

  if (plan.prompt) {
    const pr = plan.prompt;
    manualOffer = null;                           // 已按机械规则判 Miss，不再给手动入口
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
    if (plan.toast) toast(canManual ? `${plan.toast} · 练习模式不判 Miss` : plan.toast);
    restartGame();
    return;
  }

  if (plan.targetCleared) aim.targetId = null;
  if (plan.beginPlaceCue) beginPlaceCueBall();
  if (plan.toast) toast(plan.toast);
  if (canManual) toast(`${plan.toast ? plan.toast + ' · ' : ''}按 J 可判 Miss`);
  refreshScore();
  refreshNotice();
}

/** 把 respotPendingColours 的结果写回 BallLayout[]（保留 kind/value/hex 等字段） */
function mergeRespotted(ballsIn: readonly BallLayout[], next: readonly { id: string; x: number; z: number; onTable?: boolean }[]): BallLayout[] {
  return ballsIn.map(b => {
    const o = next.find(x => x.id === b.id);
    return o ? { ...b, x: o.x, z: o.z, onTable: o.onTable !== false } : { ...b };
  });
}

/** 出杆前 frame（来自 startShot 存的快照；没有快照时以当前 frame 代） */
function snapshotPracticeFrame(): Frame | null {
  const snap = state.game.snapshot;
  return snap ? cloneFrame(snap.frame) : null;
}

/**
 * AI 作为对手时对犯规 / Miss 的自主决策（T13）：
 * · 机械 Miss 询问（plan.prompt）→ 按比分选「重打 / 自己打」；
 * · 可手动判 Miss（canManual）→ 走 applyManualMiss（连 Miss 计数沿用 updateMissCounts），再选「重打 / 自己打」；
 * 边缘情况（快照缺失等）一律兜底为「自己接手」，绝不卡住。
 */
function handleAiFoul(
  plan: SettlePlan,
  canManual: boolean,
  countsBefore: [number, number],
  before: Frame | null,
  res: ShotResult,
): void {
  const f = state.game.frame;
  // 1) 机械 Miss 询问：AI 自己选
  if (plan.prompt) {
    const dec = aiFoulDecision({
      frameAfter: f, offender: plan.prompt.offender, manualEligible: false, mechanicalMiss: true,
    });
    manualOffer = null;
    if (dec.choice === 'replay' && replayAfterMiss(plan.prompt.offender)) {
      toast(`${plan.toast || 'Miss'} · AI 让你从原位重打`);
    } else {
      if (plan.toast) toast(`${plan.toast} · AI 接手`);
      if (plan.beginPlaceCue) beginPlaceCueBall();
    }
    return;
  }
  // 2) 手动判 Miss：AI 自己决定是否判、再决定重打 / 自己打
  if (canManual && before && manualOffer) {
    const offer = manualOffer;
    const dec = aiFoulDecision({
      frameAfter: f, offender: offer.offender, manualEligible: true, mechanicalMiss: false,
    });
    if (dec.callMiss) {
      const out = applyManualMiss(before, res, offer.layout, { missCounts: countsBefore });
      if (!out.eligible) {
        manualOffer = null;
        if (plan.toast) toast(plan.toast);
        if (plan.beginPlaceCue) beginPlaceCueBall();
        return;
      }
      manualOffer = null;
      if (out.frameOver) {
        const resp = respotPendingColours(out.frame, state.balls);
        state.game.frame = resp.frame;
        state.balls = mergeRespotted(state.balls, resp.balls);
        state.game.missCount = out.missCounts || state.game.missCount;
        state.game.placedInHand = false;
        placeAll();
        showScorecard(state.game.frame, `${state.game.frame.players[out.offender].name} 连续三次 Miss，判负`, state.game.fouls);
        return;
      }
      const counts = out.missCounts || state.game.missCount;
      const consecutive = counts[out.offender] || 1;
      let nextFrame = out.frame;
      let nextBalls = state.balls;
      let toastMsg: string;
      if (dec.choice === 'replay' && out.choice) {
        // 台面回到出杆前（AI 要求犯规方从原位重打）；罚分保留
        nextFrame = out.choice.replay;
        const snap = state.game.snapshot;
        if (snap) {
          nextBalls = nextBalls.map(b => {
            const o = snap.balls.find(x => x.id === b.id);
            return o ? { ...b, x: o.x, z: o.z, onTable: o.onTable !== false } : { ...b };
          });
        }
        toastMsg = `AI 判 Miss：${nextFrame.players[out.offender].name} 从原位重打（连续第 ${consecutive} 次）`;
      } else {
        if (out.choice) nextFrame = out.choice.playOn;
        toastMsg = `AI 判 Miss（连续第 ${consecutive} 次）· 罚 ${offer.points} 分 · AI 接手`;
      }
      const resp = respotPendingColours(nextFrame, nextBalls);
      state.game.frame = resp.frame;
      state.balls = mergeRespotted(nextBalls, resp.balls);
      state.game.missCount = counts;
      state.game.placedInHand = false;
      placeAll();
      if (resp.frame.handInHand && resp.frame.turn === AI_SEAT) beginPlaceCueBall();
      toast(toastMsg);
      refreshScore();
      refreshNotice();
      return;
    }
    // 不判 Miss：保持犯规结算（若手中球，AI 自动在 D 区摆母球）
    manualOffer = null;
    if (plan.toast) toast(plan.toast);
    if (plan.beginPlaceCue) beginPlaceCueBall();
    return;
  }
  // 3) 其他
  if (plan.beginPlaceCue) beginPlaceCueBall();
  if (plan.toast) toast(plan.toast);
}

/* ── 手中球（H / 犯规后母球落袋） ── */

export function beginPlaceCueBall(): boolean {
  if (play.active) return false;
  if (aiTurnNow(state.game.mode, state.game.frame, AI_SEAT)) return false;   // AI 的手中球由 tickAi 自动落位
  charge.active = false;                        // 半按着的拉杆要作废
  charge.pull = 0;
  aim.power = 0;
  refreshHud();
  state.placingCue = true;
  state.game.placedInHand = false;
  refreshNotice();
  return true;
}

export function cancelPlaceCueBall(): void {
  state.placingCue = false;
  refreshNotice();
}

/** 手中球：把母球放到 D 区内。越界会被夹回，与其他球重叠则拒绝。 */
export function placeCueBallAt(x: number, z: number): boolean {
  if (aiTurnNow(state.game.mode, state.game.frame, AI_SEAT)) return false;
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

/* ── T13：人机对战运行时（AI 回合 / 手中球 / 自由球申报 / 手动 Miss） ── */

/** 当前是否轮到 AI（AI 模式 + 未局终 + turn === 1） */
export function isAiTurnNow(): boolean {
  return aiTurnNow(state.game.mode, state.game.frame, AI_SEAT);
}

/** 玩家输入是否应被锁住（AI 回合 / AI 思考中）。手动 Miss 待决时不锁：玩家直接出杆即「自己接手」。 */
export function aiLocked(): boolean {
  if (duelHooks.modeLabel) return false;                 // 好友房走自己的锁
  return isAiTurnNow();
}

/** 手动 Miss 入口是否可用（给按钮 / 菜单显示用） */
export function manualMissOffer(): { offender: PlayerIndex; reason: string | null; points: number } | null {
  if (!manualOffer) return null;
  const f = state.game.frame;
  if (f.over || manualOffer.chooser !== f.turn) return null;
  return { offender: manualOffer.offender, reason: manualOffer.reason, points: manualOffer.points };
}

/** 玩家请求手动判 Miss（J 键 / 「判 Miss」按钮）。AI 的回合由 AI 自己决定，这里不处理。
    返回是否成功进入选择。 */
export function callManualMiss(): boolean {
  const offer = manualOffer;
  if (!offer) {
    toast(isPractice(state.game) ? '练习模式不判 Miss' : '当前没有可判 Miss 的犯规');
    return false;
  }
  if (duelHooks.modeLabel) { toast('好友房里请用房间内的 Miss 选择'); return false; }
  if (isAiTurnNow()) { toast('轮到 AI 决定是否判 Miss'); return false; }
  const f = state.game.frame;
  if (f.over || offer.chooser !== f.turn) { manualOffer = null; return false; }
  const out = applyManualMiss(offer.frameBefore, offer.res, offer.layout, { missCounts: offer.missCounts });
  if (!out.eligible) { manualOffer = null; toast('这一杆不符合判 Miss 的条件'); return false; }
  manualOffer = null;

  const offenderName = f.players[offer.offender].name;
  const chooserName = f.players[offer.chooser].name;
  const counts = out.missCounts || state.game.missCount;
  const consecutive = counts[offer.offender] || 1;

  if (out.frameOver) {
    const resp = respotPendingColours(out.frame, state.balls);
    state.game.frame = resp.frame;
    state.balls = mergeRespotted(state.balls, resp.balls);
    state.game.missCount = counts;
    state.game.placedInHand = false;
    placeAll();
    refreshScore();
    refreshNotice();
    showScorecard(state.game.frame, `${offenderName} 连续三次 Miss，判负`, state.game.fouls);
    return true;
  }
  if (!out.choice) return false;
  const choice = out.choice;
  // 先落「判 Miss」后的状态，再让对手选：自己接手 / 让他从原位重打
  const applyChoice = (replay: boolean): void => {
    let target = replay ? choice.replay : choice.playOn;
    let balls = state.balls;
    if (replay) {
      const snap = state.game.snapshot;
      if (snap) balls = balls.map(b => {
        const o = snap.balls.find(x => x.id === b.id);
        return o ? { ...b, x: o.x, z: o.z, onTable: o.onTable !== false } : { ...b };
      });
    }
    const resp = respotPendingColours(target, balls);
    state.game.frame = resp.frame;
    state.balls = mergeRespotted(balls, resp.balls);
    state.game.missCount = counts;
    state.game.placedInHand = false;
    if (resp.frame.handInHand) beginPlaceCueBall();
    placeAll();
    refreshScore();
    refreshNotice();
    toast(replay
      ? `${offenderName} 被判 Miss · 从原位重打（连续第 ${consecutive} 次）`
      : `${offenderName} 被判 Miss（连续第 ${consecutive} 次）· ${chooserName} 接手`);
  };
  askChoice(
    `${offenderName} 被判 Miss（连续第 ${consecutive} 次）`,
    `罚 ${offer.points} 分${offer.reason ? `（${offer.reason}）` : ''}。你可以就在这儿接手，或让他从原位重打。`,
    '就在这儿打', '让他重打',
    () => { applyChoice(false); },
    () => { applyChoice(true); },
  );
  toast(`${offenderName} 犯规：判 Miss（连续第 ${consecutive} 次）`);
  refreshScore();
  refreshNotice();
  return true;
}

/** 玩家点选自由球申报（null = 不指定）。只在玩家回合的自由球状态生效。 */
export function nominateFreeBallForPlayer(ballId: string | null): boolean {
  const f = state.game.frame;
  if (!f.freeBall || f.over) return false;
  if (isAiTurnNow()) return false;
  if (duelHooks.modeLabel) return false;
  if (ballId != null) {
    const ok = freeBallCandidates(f, state.balls).some(c => c.id === ballId);
    if (!ok) { toast('这颗球不能作为自由球申报'); return false; }
  }
  state.game.frame = applyFreeBallNomination(f, ballId);
  const nominee = currentFreeBallNominee(state.game.frame);
  toast(nominee ? `自由球：指定 ${labelOf(nominee)}` : '自由球：不指定（先碰哪颗算哪颗）');
  refreshScore();
  refreshNotice();
  return true;
}

/** 自由球申报菜单的数据（UI 用）：当前是否可申报、候选、当前申报 */
export function freeBallMenuState(): { available: boolean; candidates: FreeBallCandidate[]; nominee: string | null } {
  const f = state.game.frame;
  const available = !!f.freeBall && !f.over && !isAiTurnNow() && !duelHooks.modeLabel && !state.placingCue && !play.active;
  return {
    available,
    candidates: available ? freeBallCandidates(f, state.balls) : [],
    nominee: currentFreeBallNominee(f),
  };
}

/** AI 回合持有球（手中球 / 母球离台）：在 D 区空位放下母球 */
function aiPlaceCue(): boolean {
  const p = freeSpotInD(state.balls);
  if (!placeCueInD(state.balls, p.x, p.z)) return false;
  state.game.placedInHand = true;
  state.placingCue = false;
  placeAll();
  return true;
}

/**
 * 人机对战 AI 回合推进（每帧由主循环调用，tickAi(dtMs)）：
 * 1. 只在 AI 模式、未局终、轮到 AI 时工作；玩家回合 / 弹层开着 / 回放中不推进。
 * 2. AI 思考延迟 AI_THINK_MS（约 0.45s）：期间 isAiTurnNow 为真 → input 被 aiLocked() 锁住。
 * 3. 延迟到点：处理手中球（自动 D 区落位）→ 调 aiPlanFromState → 落位、申报自由球 → startShot(shot, {byAi:true})。
 *    AI 出杆与玩家完全同一条 simulateShot → 回放 → settleTable → onShotSettled 路径。
 */
export function tickAi(dtMs: number): void {
  const g = state.game;
  if (duelHooks.modeLabel) return;
  const over = g.frame.over || g.frame.phase === 'over';
  if (g.mode !== 'ai' || over || g.frame.turn !== AI_SEAT) {
    aiRuntime.thinking = false; aiRuntime.acc = 0;
    return;
  }
  if (play.active) { aiRuntime.acc = 0; return; }
  // 弹层 / 帮助 / 提示卡开着时先等（避免在玩家做选择时抢跑）
  if (helpShown() || promptShown() || scorecardShown()) return;
  if (state.placingCue) { state.placingCue = false; state.game.placedInHand = false; }   // AI 回合不应停在摆母球态
  aiRuntime.thinking = true;
  aiRuntime.acc += Math.max(0, dtMs || 0);
  if (aiRuntime.acc < AI_THINK_MS) return;
  aiRuntime.acc = 0;
  aiRuntime.thinking = false;

  // AI 手中球：自动落位（chooseShot 的落点会在 aiPlanFromState 里再校正）
  if (needsCuePlacement(g, state.balls)) aiPlaceCue();

  const plan = aiPlanFromState(state.balls, g.frame, g.aiLevel);
  if (!plan) return;
  // 落位（开球线路 / 手中球）与自由球申报
  state.balls.length = 0;
  for (const b of plan.balls) state.balls.push(b);
  state.game.frame = cloneFrame(plan.frame);
  state.game.placedInHand = true;
  placeAll();
  const shot = aiShotFromPlan(plan);
  const note = plan.aimNote ? ` · ${plan.aimNote}` : '';
  toast(`AI（${aiLevelInfo(g.aiLevel).label}）出杆${note}`);
  aim.yaw = shot.yaw ?? aim.yaw;
  aim.power = Math.min(1, Math.max(0, shot.power ?? 0.3));
  startShot(shot, { byAi: true });
}

/* ── HUD 刷新 ── */

export function refreshNotice(): void {
  const f = state.game.frame;
  const aiTurn = aiTurnNow(state.game.mode, f, AI_SEAT);
  const msg = noticeText({
    placingCue: state.placingCue,
    mode: state.game.mode,
    frame: f,
    balls: state.balls,
    aiTurn,
    aiLevelLabel: aiLevelInfo(state.game.aiLevel).label,
    aiThinking: aiRuntime.thinking || (aiTurn && aiRuntime.acc < AI_THINK_MS),
  });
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
    aiLevelLabel: state.game.mode === 'ai' ? aiLevelInfo(state.game.aiLevel).label : undefined,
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
