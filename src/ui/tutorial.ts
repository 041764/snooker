/* T8 · 新手教程引导：状态机在 core/drills.ts（TUTORIAL_STEPS + evaluateTutorial 等，纯函数可测）；
   本模块只负责 DOM 卡片（标题 / 正文 / 目标 / 进度点 / 按钮）和每帧把会话快照喂给状态机。
   快照字段由 main.ts 提供（它拿得到 aim / assist / 会话状态）。 */

import {
  TUTORIAL_STEPS,
  evaluateTutorial,
  finishTutorial,
  manualNext,
  restartTutorial,
  skipTutorial,
  startTutorial,
  tutorialStep,
  tutorialStepIndex,
} from '../core/drills';
import type { TutorialProgress, TutorialSnapshot } from '../core/drills';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

export interface TutorialHooks {
  /** 进入 / 离开教程（进入时调用方应用教程摆位、重置辅助线档位；离开时恢复进入前摆位与辅助线档位） */
  onEnter(): void;
  /** 教程进行中点「重来」：重摆教程球型、清零计数（不改变进入前保存的摆位） */
  onRestart?(): void;
  onExit(reason: 'done' | 'skip' | 'manual'): void;
  /** 快照读取（由 main 注入：读 aim / assist / 会话） */
  snapshot(): TutorialSnapshot;
  /** 步骤变化 / 推进时的轻提示 */
  toast?(msg: string): void;
}

export interface TutorialHandle {
  active: boolean;
  /** 每帧调用：判断当前步骤是否完成，完成则自动前进；返回当前步骤或 null */
  tick(): void;
  start(): void;
  skip(): void;
  finish(): void;
  restart(): void;
  /** Esc：等同跳过 */
  escape(): void;
  progress(): TutorialProgress;
}

export function createTutorial(hooks: TutorialHooks): TutorialHandle {
  const card = byId('tutorial');
  let prog: TutorialProgress = { stepId: null, skipped: false, completed: false };
  let active = false;
  let lastStepId: string | null | undefined = undefined;

  const render = (): void => {
    const step = tutorialStep(prog.stepId);
    if (!active || !step) {
      card?.classList.remove('show');
      document.body.classList.toggle('tutorial-on', false);
      lastStepId = null;
      return;
    }
    card?.classList.add('show');
    if (lastStepId === prog.stepId) return;
    lastStepId = prog.stepId;
    const idx = tutorialStepIndex(prog.stepId);
    const title = byId('tu-title');
    const text = byId('tu-text');
    const hint = byId('tu-hint');
    const stepEl = byId('tu-step');
    const dots = byId('tu-dots');
    const nextBtn = byId<HTMLButtonElement>('tu-next');
    document.body.classList.toggle('tutorial-on', true);
    if (title) title.textContent = step.title;
    if (text) text.textContent = step.text;
    if (hint) hint.textContent = step.hint;
    if (stepEl) stepEl.textContent = `${idx + 1} / ${TUTORIAL_STEPS.length}`;
    if (dots) {
      dots.innerHTML = TUTORIAL_STEPS.map((_s, i) => (
        `<i class="${i < idx ? 'done' : i === idx ? 'cur' : ''}"></i>`
      )).join('');
    }
    if (nextBtn) nextBtn.textContent = step.next ? '下一步 →' : '完成教程';
  };

  const enter = (): void => {
    active = true;
    prog = startTutorial();
    lastStepId = undefined;
    hooks.onEnter();
    render();
  };

  const leave = (reason: 'done' | 'skip' | 'manual'): void => {
    if (!active) return;
    active = false;
    if (reason === 'skip') prog = skipTutorial(prog);
    else if (reason === 'done') prog = finishTutorial(prog);
    else if (prog.stepId) prog = { stepId: null, skipped: false, completed: false };
    render();
    hooks.onExit(reason);
  };

  byId('tu-next')?.addEventListener('click', e => {
    e.preventDefault();
    if (!active) return;
    const step = tutorialStep(prog.stepId);
    if (!step) return;
    if (!step.next) { leave('done'); return; }
    prog = manualNext(prog);
    lastStepId = undefined;
    render();
  });
  byId('tu-skip')?.addEventListener('click', e => { e.preventDefault(); leave('skip'); });
  byId('tu-restart')?.addEventListener('click', e => {
    e.preventDefault();
    if (!active) return;
    prog = restartTutorial();
    lastStepId = undefined;
    hooks.onRestart?.();
    render();
  });

  const handle: TutorialHandle = {
    get active() { return active; },
    start(): void { enter(); },
    skip(): void { leave('skip'); },
    finish(): void { leave('done'); },
    escape(): void { leave('skip'); },
    restart(): void {
      if (!active) { enter(); return; }
      prog = restartTutorial();
      lastStepId = undefined;
      hooks.onRestart?.();
      render();
    },
    progress(): TutorialProgress { return prog; },
    tick(): void {
      if (!active) return;
      const step = tutorialStep(prog.stepId);
      if (!step) return;
      const snap = hooks.snapshot();
      const out = evaluateTutorial(prog, snap);
      if (out.advanced) {
        const before = step.title;
        prog = out.progress;
        lastStepId = undefined;
        render();
        const nextTitle = tutorialStep(prog.stepId)?.title || '完成';
        hooks.toast?.(`✓ ${before} · 下一步：${nextTitle}`);
      }
    },
  };
  return handle;
}
