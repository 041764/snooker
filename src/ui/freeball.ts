/* T13 · 自由球申报菜单：frame.freeBall 为真且轮到玩家时，在屏幕上方列出可指定的彩球
   （黄→绿→棕→蓝→粉→黑，只列台面上的球，清彩阶段排除当前 ball on 本身），点选写入
   freeBallNominee；「不指定」取消申报（维持旧行为：先碰哪颗算哪颗）。
   纯逻辑在 core/nomination.ts；这里只做 DOM 胶水。 */

import { freeBallMenuState, nominateFreeBallForPlayer } from './session';

export interface FreeBallMenu {
  /** 每帧调用（内部缓存，只在内容变化时改 DOM） */
  sync(): void;
}

export function createFreeBallMenu(): FreeBallMenu {
  const el = document.getElementById('freeball');
  let lastKey = '\u0000';

  if (el) {
    el.addEventListener('click', e => {
      const btn = (e.target as HTMLElement | null)?.closest?.('button[data-ball]') as HTMLButtonElement | null;
      if (!btn) return;
      e.preventDefault();
      const id = btn.dataset.ball || '';
      nominateFreeBallForPlayer(id === '__none__' ? null : id);
      e.stopPropagation();
    });
  }

  const sync = (): void => {
    if (!el) return;
    const st = freeBallMenuState();
    const key = st.available ? `${st.nominee || ''}|${st.candidates.map(c => c.id).join(',')}` : '';
    if (key === lastKey) return;
    lastKey = key;
    if (!st.available) {
      el.classList.remove('show');
      el.innerHTML = '';
      return;
    }
    const noneOn = st.nominee == null;
    const btns = [
      `<span class="fb-label">自由球申报</span>`,
      `<button type="button" data-ball="__none__" class="${noneOn ? 'on' : ''}" title="不指定：先碰到哪颗球算哪颗">不指定</button>`,
      ...st.candidates.map(c => (
        `<button type="button" data-ball="${c.id}" class="${st.nominee === c.id ? 'on' : ''}" title="指定${c.label}作为这一杆的目标球">${c.label}</button>`
      )),
    ];
    el.innerHTML = btns.join('');
    el.classList.add('show');
  };

  return { sync };
}
