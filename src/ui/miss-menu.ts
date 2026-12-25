/* T13 · 手动 Miss 入口：上一杆是犯规、出杆方没有先碰到 ball on（isManualMissEligible）时，
   在提示条下方出现「判 Miss」按钮（与 J 键同效）。点击后由 core/rules 的 applyManualMiss 结算，
   再弹出「自己接手 / 让他从原位重打」的二选一。人机对战里由 AI 自动决定，不显示此按钮；
   练习模式不启用。 */

import { state, manualMissOffer, callManualMiss } from './session';

const esc = (v: unknown): string => String(v).replace(/[&<>"']/g, ch => (
  ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
));

export interface MissMenu {
  sync(): void;
}

export function createMissMenu(): MissMenu {
  const el = document.getElementById('missmenu');
  let lastKey = '\u0000';

  if (el) {
    el.addEventListener('click', e => {
      const btn = (e.target as HTMLElement | null)?.closest?.('button#missbtn') as HTMLButtonElement | null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      callManualMiss();
      btn.blur();
    });
  }

  const sync = (): void => {
    if (!el) return;
    const offer = manualMissOffer();
    const key = offer ? `${offer.offender}|${offer.points}|${offer.reason || ''}` : '';
    if (key === lastKey) return;
    lastKey = key;
    if (!offer) {
      el.classList.remove('show');
      el.innerHTML = '';
      return;
    }
    const f = state.game.frame;
    const who = f.players[offer.offender]?.name || '对手';
    el.innerHTML = `<button id="missbtn" type="button" title="判对手 Foul and a Miss（J）：未先碰到目标球可判">判 Miss <span class="mm-who">${esc(who)} 犯规${offer.reason ? ` · ${esc(offer.reason)}` : ''}</span> <kbd>J</kbd></button>`;
    el.classList.add('show');
  };

  return { sync };
}
