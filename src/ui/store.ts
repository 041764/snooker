/* localStorage（键名沿用 snooker.*）与用户可持久化的设置：
   力度预设 / 最佳单杆 / 保留台面 / 袋口宽容度 / 辅助线档位 / 音量。 */

import { DIFFICULTY, DIFFICULTY_ORDER } from '../core/physics';
import type { Difficulty, DifficultyName } from '../core/physics';

export const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem('snooker.' + key);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem('snooker.' + key, JSON.stringify(value));
    } catch {
      /* 隐私模式，忽略 */
    }
  },
};

/* ── 袋口宽容度三档：只影响袋口有效开口（mouthBonus，mm）与库边弹性 ── */
const savedDifficulty = store.get<string>('difficulty', 'real');
export const settings: { difficulty: DifficultyName } = {
  difficulty: DIFFICULTY_ORDER.includes(savedDifficulty as DifficultyName)
    ? (savedDifficulty as DifficultyName)
    : 'real',
};

export function difficultyOf(): Difficulty {
  return DIFFICULTY[settings.difficulty] || DIFFICULTY.real;
}

export function cycleDifficulty(): string {
  const i = DIFFICULTY_ORDER.indexOf(settings.difficulty);
  settings.difficulty = DIFFICULTY_ORDER[(i + 1) % DIFFICULTY_ORDER.length];
  store.set('difficulty', settings.difficulty);
  return difficultyOf().label;
}

/* ── 辅助线档位：0 无 / 1 出球线 / 2 +幽灵球 / 3 +放大镜 / 4 +走位预览 ──
   T3 只接了前两档的画面，L 仍按 legacy 循环五档（放大镜与走位预览待 T6 接上）。 */
export const AID_LEVELS = 5;
const savedAid = Number(store.get<number>('aidLevel', 1));
export const aids: { level: number } = {
  level: Number.isInteger(savedAid) && savedAid >= 0 && savedAid < AID_LEVELS ? savedAid : 1,
};

export function toggleAidLine(): number {
  aids.level = (aids.level + 1) % AID_LEVELS;
  store.set('aidLevel', aids.level);
  return aids.level;
}

export function aidLabel(): string {
  return [
    '关闭', '出球线', '出球线 + 幽灵球', '出球线 + 幽灵球 + 接触点放大镜', '以上全部 + 走位预览',
  ][aids.level] || '关闭';
}
