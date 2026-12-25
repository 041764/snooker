/* 出杆评分卡 + 2D 地图的小型纯辅助（零 DOM，可在 node 下单测）：
   把 ShotScore / ScoreSummary 变成给 hud 用的文本；以及练习评分列表的滚动窗口。 */

import type { ShotScore, ScoreSummary } from '../core/score';

export type ScoreTone = 'good' | 'ok' | 'bad' | 'neutral';

export interface ScoreLine {
  key: 'aim' | 'power' | 'landing' | 'result';
  label: string;
  value: string;
  tone: ScoreTone;
}

const signed = (v: number, digits: number): string => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

export function thicknessText(t: ShotScore['thickness']): string {
  if (t === 'on') return '厚薄正好';
  if (t === 'thick') return '打厚';
  if (t === 'thin') return '打薄';
  return '—';
}

/** 评分卡指标行（界面直接渲染）：瞄准 / 力度 / 落点 / 结果 */
export function scoreLines(s: ShotScore): ScoreLine[] {
  const lines: ScoreLine[] = [];

  // 瞄准
  if (s.aimErrorDeg == null) {
    lines.push({ key: 'aim', label: '瞄准', value: '—', tone: 'neutral' });
  } else {
    const a = Math.abs(s.aimErrorDeg);
    const tone: ScoreTone = a <= 0.15 ? 'good' : a <= 0.6 ? 'ok' : 'bad';
    const cut = s.cutErrorDeg == null ? '' : ` · ${thicknessText(s.thickness)} ${signed(s.cutErrorDeg, 1)}°`;
    lines.push({ key: 'aim', label: '瞄准', value: `${signed(s.aimErrorDeg, 2)}°${cut}`, tone });
  }

  // 力度
  if (s.powerErrorPct == null) {
    lines.push({ key: 'power', label: '力度', value: `—（${Math.round(s.actualPower * 100)}%）`, tone: 'neutral' });
  } else {
    const e = s.powerErrorPct;
    // 与 core/score.ts 的力度分一致：0–100%（1–2 倍最小力度）满分 good；负的偏小、>200% 过大判 bad
    const tone: ScoreTone = e < -15 ? 'bad' : e < 0 ? 'ok' : e <= 100 ? 'good' : e <= 200 ? 'ok' : 'bad';
    const note = e < 0 ? '偏小' : e > 100 ? '过大' : '合适';
    lines.push({ key: 'power', label: '力度', value: `${signed(e, 0)}% · ${note}`, tone });
  }

  // 落点
  if (s.landingDeviationMm == null) {
    lines.push({ key: 'landing', label: '落点', value: '—', tone: 'neutral' });
  } else if (s.targetPotted) {
    lines.push({ key: 'landing', label: '落点', value: '进袋', tone: 'good' });
  } else {
    const d = s.landingDeviationMm;
    lines.push({
      key: 'landing', label: '落点', value: `${d >= 100 ? Math.round(d) : d.toFixed(1)}mm 偏差`,
      tone: d <= 45 ? 'ok' : 'bad',
    });
  }

  // 结果
  if (s.foul) {
    lines.push({
      key: 'result', label: '结果',
      value: `犯规${s.foulReason ? '：' + s.foulReason : ''}${s.foulPoints ? ` · 罚 ${s.foulPoints}` : ''}`,
      tone: 'bad',
    });
  } else if (s.targetPotted) {
    lines.push({ key: 'result', label: '结果', value: '目标球进袋', tone: 'good' });
  } else if (s.pottedAny) {
    lines.push({ key: 'result', label: '结果', value: '进了别的球', tone: 'ok' });
  } else if (s.firstContact) {
    lines.push({ key: 'result', label: '结果', value: '碰到球，没进', tone: 'ok' });
  } else {
    lines.push({ key: 'result', label: '结果', value: '没碰到球', tone: 'bad' });
  }
  return lines;
}

/** 练习模式保留的最近评分条数上限 */
export const SCORE_HISTORY_MAX = 8;

/** 追加一条评分到历史（滚动窗口，不可变返回） */
export function pushScoreHistory<T>(history: readonly T[], entry: T, max = SCORE_HISTORY_MAX): T[] {
  const next = [...history, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

/** 评分卡的短摘要行：「8 杆 · 均分 82.4 · 最高 97」；没有记录时返回空串 */
export function historySummaryText(sum: ScoreSummary): string {
  if (!sum.count) return '';
  const best = Number.isInteger(sum.best) ? String(sum.best) : sum.best.toFixed(1);
  return `${sum.count} 杆 · 均分 ${sum.mean.toFixed(1)} · 最高 ${best}`;
}

/** 等级配色类（hud.css 用） */
export function gradeClass(grade: ShotScore['grade']): string {
  return `g-${grade.toLowerCase()}`;
}
