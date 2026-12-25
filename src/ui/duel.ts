/* ════════════ T11 · 好友房 + 观战 UI 接入（src/ui/duel.ts） ════════════
   把 src/net/client.ts 与现有会话/视图接起来：
   · 入口：#duelbtn（顶栏「好友房」按钮）或邀请链接 ?room=CODE / ?spectate=CODE；
   · 建房 / 加入 / 观战 / 断线自动 resume（localStorage 存 playerToken + roomCode）；
   · 远端 shotResult → 用同参数本地重算轨迹播放（playRemoteShot），播完采用服务端权威 frame + 球位；
   · Miss / 手动 Miss 选择（foulPrompt）、手中球 placeCue、自由球 nominate、认输、重赛、记分卡；
   · 观战模式只读：不显示可操作按钮，输入锁死，只跟随广播。
   本地单机模式（练习 / 热座）通过 session 的 duelHooks 隔离，未开启好友房时行为不变。 */

import './duel.css';
import { NetClient, newPlayerToken, describeServerError } from '../net/client';
import { buildInviteLink, parseInviteLink } from '../core/protocol';
import type {
  CreatedMessage,
  JoinedMessage,
  LobbyMessage,
  StartedMessage,
  ShotResultMessage,
  TurnMessage,
  FoulPromptMessage,
  FoulChoiceEchoMessage,
  FrameOverMessage,
  RematchRequestMessageOut,
  RematchAcceptMessageOut,
  LeftMessage,
  PresenceMessage,
  SnapshotMessage,
  StateMessage,
  ErrorMessage,
  PublicRoomState,
  PublicPlayerInfo,
  FoulChoice,
  OverReason,
} from '../core/protocol';
import type { Shot, ShotResult } from '../core/physics';
import { clampToD, cloneFrame, isManualMissEligible, nominateFreeBall, replayFrameAfterMiss } from '../core/rules';
import type { Frame, PlayerIndex } from '../core/rules';
import type { BallLayout } from '../core/table';
import {
  play,
  state as STATE,
  applyServerPosition,
  beginPlaceCueBall,
  cancelCharge,
  cancelPlaceCueBall,
  cancelPlayback,
  placeAll,
  playRemoteShot,
  refreshScore,
  restartGame,
  setDuelHooks,
  syncTableFromWire,
} from './session';
import type { Mode } from './session-pure';
import { hidePrompt, hideScorecard, toast } from './hud';
import { store } from './store';

/* ── 小工具 ── */

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

type ViewMode = 'home' | 'connecting' | 'lobby' | 'playing' | 'over' | 'spectating';
type ChoiceKind = 'miss2' | 'manual3' | 'concede' | 'leave';

interface PromptInfo {
  offender: PlayerIndex;
  chooser: PlayerIndex;
  manual: boolean;
  consecutive: number;
  points: number;
  reason: string | null;
  shotSeq: number;
}

interface StoredIdentity {
  token: string;
  roomCode: string;
  name: string;
  playerId: PlayerIndex;
}

const ID_KEY = 'duel.identity';
const NAME_KEY = 'duel.name';
/** 本标签页是否正在某房间（sessionStorage：刷新同一标签页自动恢复；不同标签页互不干扰） */
const TAB_KEY = 'snooker.duel.tab';

function getTab(): { roomCode: string; token: string } | null {
  try {
    const raw = sessionStorage.getItem(TAB_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as { roomCode?: unknown; token?: unknown };
    if (typeof o.roomCode === 'string' && typeof o.token === 'string') return { roomCode: o.roomCode, token: o.token };
  } catch { /* ignore */ }
  return null;
}
function setTab(id: StoredIdentity): void {
  try { sessionStorage.setItem(TAB_KEY, JSON.stringify({ roomCode: id.roomCode, token: id.token })); } catch { /* ignore */ }
}
function clearTab(): void {
  try { sessionStorage.removeItem(TAB_KEY); } catch { /* ignore */ }
}

function wsUrlFor(): string {
  if (typeof location === 'undefined' || location.protocol === 'file:') return '';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

/* ── 模块状态 ── */

let inited = false;
let active = false;
let view: ViewMode = 'home';
let net: NetClient | null = null;
let identity: StoredIdentity | null = null;
let myId: PlayerIndex | null = null;
let roomCode = '';
let spectating = false;
let lobbyPlayers: [PublicPlayerInfo | null, PublicPlayerInfo | null] = [null, null];
let currentFrame: Frame | null = null;
let currentTurn: PlayerIndex = 0;
let pendingMissFlag = false;
let serverCuePlaced = false;
let presence: [boolean, boolean] = [true, true];
let overInfo: { winner: PlayerIndex; reason: OverReason; scores: [number, number] } | null = null;
let rematch: [boolean, boolean] = [false, false];
let pendingFoulPrompt: PromptInfo | null = null;
let manualPrompt: PromptInfo | null = null;
let preShot: { balls: BallLayout[]; frame: Frame } | null = null;
let pendingShots: ShotResultMessage[] = [];
let runningShot: ShotResultMessage | null = null;
let playingBy: PlayerIndex | null = null;
let pendingToken: string | null = null;
let resumeAttempt = false;
let prevMode: Mode | null = null;
let displayName = '';
let prefillCode = '';
let savedName = '';

let choiceOpen = false;
let choiceKind: ChoiceKind = 'leave';
let choiceData: { title: string; sub: string } | null = null;
let choiceSent: FoulChoice | null = null;

let panelEl: HTMLElement | null = null;
let barEl: HTMLElement | null = null;
let choiceEl: HTMLElement | null = null;
let barNote = '';
/** 重连次数用尽：连接已死，等待玩家点「重连」 */
let connDead = false;

/* ── 名字 / 身份持久化 ── */

function loadIdentity(): StoredIdentity | null {
  const raw = store.get<StoredIdentity | null>(ID_KEY, null);
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.token !== 'string' || !raw.token || typeof raw.roomCode !== 'string' || !/^[A-Z0-9]{6}$/.test(raw.roomCode)) return null;
  return { token: raw.token, roomCode: raw.roomCode, name: typeof raw.name === 'string' ? raw.name : '玩家', playerId: raw.playerId === 1 ? 1 : 0 };
}
function saveIdentity(id: StoredIdentity): void { store.set(ID_KEY, id); }
function clearIdentity(): void { store.set(ID_KEY, null); }

function nameOf(p: PlayerIndex): string {
  if (myId !== null && p === myId) return '你';
  const nm = currentFrame?.players?.[p]?.name || (p === 0 ? '甲' : '乙');
  return nm;
}

/* ── DOM 搭建 ── */

function ensureDom(root: HTMLElement): void {
  root.innerHTML = `
    <div id="duelpanel" class="duel-modal"><div class="panel" id="duelpanel-inner"></div></div>
    <div id="duelbar" class="duel-bar"></div>
    <div id="duelchoice" class="duel-modal"><div class="panel" id="duelchoice-inner"></div></div>
  `;
  panelEl = byId('duelpanel');
  barEl = byId('duelbar');
  choiceEl = byId('duelchoice');
}

function panelInner(): HTMLElement | null { return byId('duelpanel-inner'); }
function choiceInner(): HTMLElement | null { return byId('duelchoice-inner'); }

/* ── 视图：弹层 / 状态条 / 选择 ── */

function renderAll(): void {
  renderPanel();
  renderBar();
  renderChoice();
}

function renderPanel(): void {
  if (!panelEl) return;
  const inner = panelInner();
  if (!inner) return;
  if (!active || view === 'playing' || view === 'spectating') {
    panelEl.classList.remove('show');
    inner.innerHTML = '';
    return;
  }
  let html = '';
  if (view === 'home') html = homeHtml();
  else if (view === 'connecting') html = `<div class="dh-head"><h2>好友房</h2></div><p class="sub">正在连接服务器…</p>`;
  else if (view === 'lobby') html = lobbyHtml();
  else if (view === 'over') html = overHtml();
  inner.innerHTML = html;
  panelEl.classList.add('show');
  bindPanel();
}

function homeHtml(): string {
  const saved = loadIdentity();
  const fileHint = typeof location !== 'undefined' && location.protocol === 'file:'
    ? `<p class="warn">当前是本地文件打开的，无法连接好友房。请运行 <code>npm run build &amp;&amp; npm run server</code>，然后访问 <code>http://127.0.0.1:8787</code>。</p>`
    : '';
  const resume = saved && view === 'home'
    ? `<div class="dh-sep">上次的房间</div>
       <div class="dh-row"><span>${esc(saved.roomCode)}</span><button id="dh-resume" class="blue" type="button">用 ${esc(saved.name)} 恢复</button></div>`
    : '';
  return `
    <div class="dh-head"><h2>好友房</h2><button id="dh-close" class="dh-close-x" type="button">返回单机</button></div>
    <p class="sub">两个浏览器（或同机两个标签页）用房间码或邀请链接加入同一房间；双方准备后开局。观战链接只读。</p>
    ${fileHint}
    <label class="dh-row"><span>你的名字</span><input id="duel-name" maxlength="24" value="${esc(savedName)}" placeholder="例如：小刘" autocomplete="off" /></label>
    <div class="dh-actions"><button id="dh-create" class="primary" type="button">创建房间</button></div>
    <div class="dh-sep">或加入已有房间</div>
    <div class="dh-row">
      <input id="duel-code" maxlength="6" placeholder="6 位房间码（或粘贴邀请链接）" value="${esc(prefillCode)}" autocomplete="off" />
      <button id="dh-join" type="button">加入房间</button>
    </div>
    ${resume}
    <div class="dh-tip">观战：打开房主给的观战链接即可。房间数据存内存，服务重启即清。对局中短时断线会自动重连恢复。</div>
  `;
}

function inviteLinkFor(): string {
  if (typeof location === 'undefined' || location.protocol === 'file:') return buildInviteLink(roomCode);
  return buildInviteLink(roomCode, { base: `${location.origin}${location.pathname}` });
}
function spectateLinkFor(): string {
  if (typeof location === 'undefined' || location.protocol === 'file:') return buildInviteLink(roomCode, { spectate: true });
  return buildInviteLink(roomCode, { spectate: true, base: `${location.origin}${location.pathname}` });
}

function lobbyHtml(): string {
  const me = myId;
  const rows = lobbyPlayers.map((p, i) => {
    if (!p) return `<div class="dh-player"><span class="nm">（空位，等待好友加入…）</span><span class="tag">—</span></div>`;
    const isMe = me !== null && i === me;
    return `<div class="dh-player${p.ready ? ' ready' : ''}${isMe ? ' me' : ''}"><span class="nm">${esc(p.name)}${isMe ? ' <span class="me-tag">（你）</span>' : ''}</span><span class="tag">${p.ready ? '已准备' : '未准备'}</span></div>`;
  }).join('');
  const meInfo = me !== null ? lobbyPlayers[me] : null;
  const ready = !!meInfo && meInfo.ready;
  const both = !!(lobbyPlayers[0] && lobbyPlayers[1]);
  return `
    <div class="dh-head"><h2>等待对手准备</h2><button id="dh-leave" class="dh-close-x" type="button">离开房间</button></div>
    <div class="dh-code-big">${esc(roomCode)}</div>
    <p class="sub" style="text-align:center">把房间码或邀请链接发给好友；双方都点「准备」后开局。</p>
    <div class="dh-links">
      <div class="lk"><span>邀请链接</span><code id="lk-invite">${esc(inviteLinkFor())}</code><button id="dh-copy-invite" type="button">复制</button></div>
      <div class="lk"><span>观战链接</span><code id="lk-spectate">${esc(spectateLinkFor())}</code><button id="dh-copy-spectate" type="button">复制</button></div>
    </div>
    <div class="dh-players">${rows}</div>
    <div class="dh-actions">
      <button id="dh-ready" class="${ready ? '' : 'primary'}" type="button">${ready ? '取消准备' : '准备'}</button>
      ${both ? '' : '<span class="tag" style="align-self:center;color:#7d8f9c;font-size:12px">等待另一位玩家加入</span>'}
    </div>
  `;
}

function reasonText(reason: OverReason): string {
  switch (reason) {
    case 'rules': return '清台结束';
    case 'concede': return '认输';
    case 'miss': return '连续三次 Miss 判负';
    case 'left': return '对手离开房间';
    default: return '';
  }
}

function overHtml(): string {
  if (!overInfo) return '';
  const [s0, s1] = overInfo.scores;
  const w = overInfo.winner;
  const p0 = currentFrame?.players?.[0]?.name || (lobbyPlayers[0]?.name || '甲');
  const p1 = currentFrame?.players?.[1]?.name || (lobbyPlayers[1]?.name || '乙');
  const names = [p0, p1];
  const myWin = myId !== null && w === myId;
  const title = myId === null ? '本局结束' : myWin ? '你赢了！' : '你输了';
  const overRow = (i: 0 | 1): string => `
    <div class="os${w === i ? ' win' : ''}">
      <div class="nm">${esc(names[i])}${myId === i ? '（你）' : ''}${w === i ? ' · 胜' : ''}</div>
      <div class="sc">${i === 0 ? s0 : s1}</div>
    </div>`;
  const meAsked = myId !== null && rematch[myId];
  const oppAsked = myId !== null && rematch[1 - myId];
  const canRematch = !!(lobbyPlayers[0] && lobbyPlayers[1]) && (presence[0] !== false && presence[1] !== false);
  const waitText = !canRematch ? '对手已离开，无法重赛' : oppAsked && !meAsked ? '对手想再来一局！' : meAsked ? '已请求重赛，等待对手…' : '';
  return `
    <div class="dh-head"><h2>${esc(title)}</h2><button id="dh-over-leave" class="dh-close-x" type="button">离开房间</button></div>
    <p class="over-reason">${esc(reasonText(overInfo.reason))}</p>
    <div class="over-scores">${overRow(0)}${overRow(1)}</div>
    <div class="dh-actions">
      <button id="dh-rematch" class="${meAsked ? '' : 'primary'}" type="button" ${(!canRematch || meAsked) ? 'disabled' : ''}>${meAsked ? '等待对手…' : '再来一局'}</button>
      <button id="dh-over-home" type="button">返回好友房首页</button>
    </div>
    <div class="over-wait">${esc(waitText)}</div>
  `;
}

function renderChoice(): void {
  if (!choiceEl) return;
  const inner = choiceInner();
  if (!inner) return;
  if (!active || !choiceOpen || !choiceData) {
    choiceEl.classList.remove('show');
    inner.innerHTML = '';
    return;
  }
  const d = choiceData;
  const dis = choiceSent !== null ? 'disabled' : '';
  let btns = '';
  if (choiceKind === 'miss2') {
    btns = `<button id="ch-a" class="primary" type="button" ${dis}>就在这儿打</button><button id="ch-b" class="blue" type="button" ${dis}>让他重打</button>`;
  } else if (choiceKind === 'manual3') {
    btns = `<button id="ch-a" class="primary" type="button" ${dis}>就在这儿打</button><button id="ch-b" class="blue" type="button" ${dis}>让他重打</button><button id="ch-c" class="danger" type="button" ${dis}>判 Miss</button>`;
  } else if (choiceKind === 'concede') {
    btns = `<button id="ch-a" type="button">继续打</button><button id="ch-b" class="danger" type="button">认输</button>`;
  } else {
    btns = `<button id="ch-a" type="button">留在房间</button><button id="ch-b" class="danger" type="button">离开${view === 'playing' ? '（判负）' : ''}</button>`;
  }
  inner.innerHTML = `<h2 class="choice-title">${esc(d.title)}</h2><p class="choice-sub">${esc(d.sub)}</p><div class="choice-btns">${btns}</div>`;
  choiceEl.classList.add('show');

  const a = byId('ch-a'), b = byId('ch-b'), c = byId('ch-c');
  if (choiceKind === 'miss2' || choiceKind === 'manual3') {
    a?.addEventListener('click', () => sendFoulChoice('playOn'));
    b?.addEventListener('click', () => sendFoulChoice('replay'));
    c?.addEventListener('click', () => sendFoulChoice('callMiss'));
  } else if (choiceKind === 'concede') {
    a?.addEventListener('click', () => closeChoice());
    b?.addEventListener('click', () => { closeChoice(); doConcede(); });
  } else {
    a?.addEventListener('click', () => closeChoice());
    b?.addEventListener('click', () => { closeChoice(); doLeave(true); });
  }
}

function renderBar(): void {
  if (!barEl) return;
  if (!active || (view !== 'playing' && view !== 'spectating') || !currentFrame) {
    barEl.classList.remove('show');
    barEl.innerHTML = '';
    return;
  }
  const f = currentFrame;
  const s = [f.players[0].score, f.players[1].score];
  const names = [f.players[0].name, f.players[1].name];
  const me = myId;
  const isMyTurn = me !== null && currentTurn === me && !f.over;
  const side = (i: 0 | 1): string => {
    const up = currentTurn === i && !f.over;
    const you = me === i ? '（你）' : '';
    const off = me !== null && presence[i] === false ? ' ⚠' : '';
    return `<span class="db-side${up ? ' up' : ''}">${esc(names[i])}${you}${off} <b>${s[i]}</b>${up ? ' ▲' : ''}</span>`;
  };
  let status = '';
  let statusCls = '';
  if (play.active && playingBy !== null && !f.over) {
    status = `${esc(names[playingBy])} 出杆中…`;
  } else if (spectating) {
    status = f.over ? '本局结束' : '观战中 · 只读';
    statusCls = ' ro';
  } else if (f.over) {
    status = '本局结束';
  } else if (pendingFoulPrompt && pendingFoulPrompt.chooser !== me) {
    status = '等待对手做 Miss 选择…';
  } else if (manualPrompt && manualPrompt.chooser !== me) {
    status = '等待对手决定是否判 Miss…';
  } else if (isMyTurn) {
    status = pendingMissFlag || pendingFoulPrompt || manualPrompt
      ? '请做出选择'
      : (f.handInHand && !serverCuePlaced ? '手中球：在 D 区点击放下母球' : '轮到你出杆');
    statusCls = ' mine';
  } else {
    status = `${esc(names[currentTurn])} 出杆中…`;
  }
  if (barNote) { status = esc(barNote); statusCls = ''; }
  let canConcede = false;
  if (!spectating && me !== null && isMyTurn && !f.over) canConcede = true;
  // 自由球申报
  let nomHtml = '';
  if (!spectating && isMyTurn && f.freeBall && !f.over && !pendingMissFlag && !pendingFoulPrompt && !manualPrompt) {
    const colours = ['yellow', 'green', 'brown', 'blue', 'pink', 'black'];
    const cur = f.freeBallNominee ?? '';
    const opts = [`<option value="">不指定</option>`].concat(colours.map(c => {
      const on = STATE.balls.some(b => b.id === c && b.onTable !== false);
      const disabled = (c === f.ballOn || !on) ? ' disabled' : '';
      return `<option value="${c}"${cur === c ? ' selected' : ''}${disabled}>${c}</option>`;
    })).join('');
    nomHtml = `<span class="db-nom">自由球<select id="duel-nom" title="自由球申报：指定一颗彩球作为目标球">${opts}</select></span>`;
  }
  const reconnectBtn = connDead ? '<button id="db-reconnect" class="blue" type="button">重连</button>' : '';
  const btns = spectating ? reconnectBtn
    : `${canConcede ? '<button id="db-concede" class="danger" type="button">认输</button>' : ''}${reconnectBtn}<button id="db-leave" type="button">离开</button>`;
  barEl.innerHTML = `
    <span class="db-room">房间 ${esc(roomCode)}</span>
    ${side(0)}
    <span class="db-status${statusCls}">${status}</span>
    ${side(1)}
    ${nomHtml}
    ${btns ? `<span class="db-spacer"></span>${btns}` : ''}
  `;
  barEl.classList.add('show');
  byId('db-concede')?.addEventListener('click', () => openConcede());
  byId('db-leave')?.addEventListener('click', () => openLeave());
  byId('db-reconnect')?.addEventListener('click', () => {
    if (!net) return;
    connDead = false;
    barNote = '正在重连…';
    renderBar();
    net.connect();
  });
  const nom = byId<HTMLSelectElement>('duel-nom');
  nom?.addEventListener('change', () => {
    const v = nom.value || null;
    if (!net || !identity) return;
    net.send({ type: 'nominate', playerToken: identity.token, ballId: v });
  });
}

/* ── 面板事件绑定 ── */

function readNameInput(): string {
  const el = byId<HTMLInputElement>('duel-name');
  const name = (el?.value || '').trim().slice(0, 24);
  if (name) { savedName = name; store.set(NAME_KEY, name); }
  return name || savedName || '玩家';
}

function normalizeCodeInput(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  const inv = parseInviteLink(s);
  if (inv) return inv.roomCode;
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function bindPanel(): void {
  const inner = panelInner();
  if (!inner) return;
  byId('dh-close')?.addEventListener('click', () => closeDuel());
  byId('dh-create')?.addEventListener('click', () => { const n = readNameInput(); if (n) createRoom(n); });
  byId('dh-join')?.addEventListener('click', () => {
    const el = byId<HTMLInputElement>('duel-code');
    const code = normalizeCodeInput(el?.value || '');
    if (!/^[A-Z0-9]{6}$/.test(code)) { toast('房间码是 6 位字母数字'); return; }
    const n = readNameInput();
    if (n) joinRoom(code, n);
  });
  byId('dh-resume')?.addEventListener('click', () => { const id = loadIdentity(); if (id) resumeStored(id); });
  byId('dh-ready')?.addEventListener('click', () => {
    if (!net || !identity || myId === null) return;
    const cur = lobbyPlayers[myId];
    net.send({ type: 'ready', playerToken: identity.token, ready: !(cur && cur.ready) });
  });
  byId('dh-leave')?.addEventListener('click', () => doLeave(false));
  byId('dh-over-leave')?.addEventListener('click', () => doLeave(false));
  byId('dh-over-home')?.addEventListener('click', () => { resetToHome(); });
  byId('dh-rematch')?.addEventListener('click', () => {
    if (!net || !identity || myId === null || rematch[myId]) return;
    net.send({ type: 'rematchRequest', playerToken: identity.token });
  });
  byId('dh-copy-invite')?.addEventListener('click', (e) => copyWithFeedback(inviteLinkFor(), e.currentTarget as HTMLElement));
  byId('dh-copy-spectate')?.addEventListener('click', (e) => copyWithFeedback(spectateLinkFor(), e.currentTarget as HTMLElement));
}

function copyWithFeedback(text: string, btn: HTMLElement): void {
  const done = (): void => {
    const old = btn.textContent;
    btn.textContent = '已复制';
    window.setTimeout(() => { btn.textContent = old || '复制'; }, 1200);
    toast('已复制到剪贴板');
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else fallbackCopy(text, done);
  } catch { fallbackCopy(text, done); }
}

function fallbackCopy(text: string, done: () => void): void {
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    done();
  } catch { toast('复制失败，请手动选中复制'); }
}

/* ── 选择弹层控制 ── */

function closeChoice(): void {
  choiceOpen = false;
  choiceSent = null;
  choiceData = null;
  renderChoice();
}

function openChoice(kind: ChoiceKind, title: string, sub: string): void {
  choiceKind = kind; choiceOpen = true; choiceSent = null; choiceData = { title, sub };
  renderChoice();
}

function openMiss2(p: PromptInfo): void {
  const who = nameOf(p.offender);
  const title = p.manual ? `${who} 被判 Miss（连续第 ${p.consecutive} 次）` : `${who} 空杆（Miss）`;
  const sub = `连续第 ${p.consecutive} 次${p.reason ? `（${p.reason}）` : ''}，罚 ${p.points} 分。你可以让他从原位重打，也可以就在这儿接手。`;
  openChoice('miss2', title, sub);
}

function openManual3(p: PromptInfo): void {
  openChoice('manual3', `${nameOf(p.offender)} 犯规`, `罚 ${p.points} 分${p.reason ? `（${p.reason}）` : ''}。你可以就在这儿打、让他重打，或判他 Miss。`);
}

function openConcede(): void {
  openChoice('concede', '确认认输？', '认输后对手赢下本局。');
}

function openLeave(): void {
  openChoice('leave', '离开房间？', view === 'playing' ? '对局中离开会被判负，对手获胜。' : '离开后当前房间的席位会被释放。');
}

function sendFoulChoice(choice: FoulChoice): void {
  if (!net || !identity || choiceSent !== null) return;
  choiceSent = choice;
  net.send({ type: 'foulChoice', playerToken: identity.token, choice });
  renderChoice();
}

function maybeShowPrompt(): void {
  if (view !== 'playing' || choiceOpen || play.active || pendingShots.length > 0 || !currentFrame || currentFrame.over) return;
  if (pendingFoulPrompt) {
    if (pendingFoulPrompt.chooser === myId) openMiss2(pendingFoulPrompt);
  } else if (manualPrompt) {
    if (manualPrompt.chooser === myId) openManual3(manualPrompt);
  }
}

/* ── 连接 / 会话生命周期 ── */

function validWs(): boolean {
  return wsUrlFor().length > 0;
}

function makeNet(): NetClient {
  const n = new NetClient({
    url: wsUrlFor(),
    reconnect: { baseMs: 400, maxMs: 8000, maxAttempts: 12 },
  });
  wireHandlers(n);
  return n;
}

function enterDuel(): void {
  if (!inited) return;
  if (!active) {
    active = true;
    prevMode = STATE.game.mode;
    view = 'home';
    renderAll();
  }
}

function createRoom(name: string): void {
  if (!validWs()) { toast('当前页面无法连接好友房服务'); return; }
  displayName = name;
  savedName = name; store.set(NAME_KEY, name);
  const token = newPlayerToken();
  resetSessionState();
  pendingToken = token;
  net = makeNet();
  net.connect();
  net.send({ type: 'create', name, playerToken: token });
  view = 'connecting';
  renderAll();
}

function joinRoom(code: string, name: string): void {
  if (!validWs()) { toast('当前页面无法连接好友房服务'); return; }
  displayName = name;
  savedName = name; store.set(NAME_KEY, name);
  const token = newPlayerToken();
  resetSessionState();
  pendingToken = token;
  net = makeNet();
  net.connect();
  net.send({ type: 'join', roomCode: code, name, playerToken: token });
  view = 'connecting';
  renderAll();
}

function resumeStored(id: StoredIdentity): void {
  if (!validWs()) { toast('当前页面无法连接好友房服务'); return; }
  displayName = id.name;
  resumeAttempt = true;
  resetSessionState();
  identity = { ...id };
  roomCode = id.roomCode;
  myId = id.playerId;
  net = makeNet();
  net.setIdentity(id.token, id.roomCode);
  net.connect();
  net.send({ type: 'resume', playerToken: id.token, lastSeq: 0 });
  view = 'connecting';
  renderAll();
}

function spectateRoom(code: string, key?: string): void {
  if (!validWs()) { toast('当前页面无法连接好友房服务'); return; }
  resetSessionState();
  net = makeNet();
  net.connect();
  net.send({ type: 'spectate', roomCode: code, ...(key ? { spectateToken: key } : {}) });
  view = 'connecting';
  renderAll();
}

/** 清空会话运行态（不动 active / prevMode / 已存身份） */
function resetSessionState(): void {
  if (net) { try { net.destroy(); } catch { /* ignore */ } net = null; }
  myId = null; roomCode = ''; spectating = false;
  lobbyPlayers = [null, null];
  currentFrame = null; currentTurn = 0; pendingMissFlag = false; serverCuePlaced = false;
  presence = [true, true];
  overInfo = null; rematch = [false, false];
  pendingFoulPrompt = null; manualPrompt = null;
  preShot = null; pendingShots = []; runningShot = null; playingBy = null;
  pendingToken = null; resumeAttempt = false;
  choiceOpen = false; choiceSent = null; choiceData = null;
  barNote = '';
  cancelPlayback();
}

/** 回到好友房首页（保留浮层打开） */
function resetToHome(): void {
  resetSessionState();
  setDuelHooks(null);
  view = 'home';
  if (barEl) { barEl.classList.remove('show'); barEl.innerHTML = ''; }
  renderAll();
}

/** 主动离开房间：通知服务端 leave → 清身份 → 回首页 */
function doLeave(intentional: boolean): void {
  const n = net;
  const id = identity;
  if (n && id && !spectating) {
    try { n.send({ type: 'leave', playerToken: id.token }); } catch { /* ignore */ }
  }
  if (intentional || !spectating) { clearIdentity(); clearTab(); }
  identity = null;
  // 留一点点时间把 leave 发出去再断开
  window.setTimeout(() => { try { n?.destroy(); } catch { /* ignore */ } }, 60);
  if (net === n) net = null;
  resetToHome();
}

/** 关闭好友房浮层，恢复单机会话 */
function closeDuel(): void {
  const n = net;
  const id = identity;
  if (n && id && !spectating) {
    try { n.send({ type: 'leave', playerToken: id.token }); } catch { /* ignore */ }
  }
  clearIdentity(); clearTab();
  window.setTimeout(() => { try { n?.destroy(); } catch { /* ignore */ } }, 60);
  net = null;
  resetSessionState();
  identity = null;
  setDuelHooks(null);
  active = false;
  if (panelEl) panelEl.classList.remove('show');
  if (barEl) { barEl.classList.remove('show'); barEl.innerHTML = ''; }
  if (choiceEl) choiceEl.classList.remove('show');
  hidePrompt(); hideScorecard();
  const pm = prevMode; prevMode = null;
  if (pm !== null) {
    STATE.game.mode = pm;
    restartGame();
  }
  refreshScore();
  toast('已退出好友房，回到单机');
}

function doConcede(): void {
  if (!net || !identity) return;
  net.send({ type: 'concede', playerToken: identity.token });
}

/* ── 消息处理 ── */

function applyIdentity(token: string, name: string, room: string, playerId: PlayerIndex): void {
  identity = { token, roomCode: room, name, playerId };
  myId = playerId;
  roomCode = room;
  spectating = false;
  net?.setIdentity(token, room);
  saveIdentity(identity);
  setTab(identity);
}

function wireHandlers(n: NetClient): void {
  n.on('created', (m: CreatedMessage) => {
    if (n !== net) return;
    const token = pendingToken;
    if (!token) return;
    pendingToken = null;
    applyIdentity(token, displayName || m.player.name, m.roomCode, m.playerId);
    lobbyPlayers = [m.player, null];
    view = 'lobby';
    renderAll();
  });

  n.on('joined', (m: JoinedMessage) => {
    if (n !== net) return;
    const token = pendingToken;
    if (!token) return;
    pendingToken = null;
    applyIdentity(token, displayName, m.roomCode, m.playerId);
    lobbyPlayers = m.players;
    view = 'lobby';
    renderAll();
  });

  n.on('lobby', (m: LobbyMessage) => {
    if (n !== net) return;
    lobbyPlayers = m.players;
    if (view === 'lobby') renderPanel();
    else if (view === 'spectating') renderBar();
  });

  n.on('started', (m: StartedMessage) => {
    if (n !== net) return;
    overInfo = null; rematch = [false, false];
    pendingFoulPrompt = null; manualPrompt = null;
    pendingShots = []; runningShot = null; preShot = null; playingBy = null;
    pendingMissFlag = false; serverCuePlaced = false;
    barNote = '';
    closeChoice();
    cancelPlayback();
    cancelCharge();
    hideScorecard(); hidePrompt();
    currentFrame = cloneFrame(m.frame);
    currentTurn = m.breaker;
    STATE.game.mode = 'match';
    STATE.game.placedInHand = false;
    applyServerPosition(currentFrame, m.balls);
    view = spectating ? 'spectating' : 'playing';
    renderAll();
    if (!spectating) toast(`新一局开始 · 开球：${m.frame.players[m.breaker]?.name || ''}`);
  });

  n.on('turn', (m: TurnMessage) => {
    if (n !== net) return;
    if (view !== 'playing' && view !== 'spectating') return;
    handleTurn(m);
  });

  n.on('shotResult', (m: ShotResultMessage) => {
    if (n !== net) return;
    if (view !== 'playing' && view !== 'spectating') return;
    pendingFoulPrompt = null; manualPrompt = null;
    closeChoice();
    pendingShots.push(m);
    pumpShots();
  });

  n.on('foulPrompt', (m: FoulPromptMessage) => {
    if (n !== net) return;
    pendingFoulPrompt = {
      offender: m.offender, chooser: m.chooser, manual: m.manual,
      consecutive: m.consecutive, points: m.points, reason: m.reason, shotSeq: m.shotSeq,
    };
    manualPrompt = null;
    if (view === 'playing' && !play.active && pendingShots.length === 0) maybeShowPrompt();
    renderBar();
  });

  n.on('foulChoice', (m: FoulChoiceEchoMessage) => {
    if (n !== net) return;
    pendingFoulPrompt = null; manualPrompt = null;
    closeChoice();
    const who = m.by === myId ? '你' : nameOf(m.by);
    if (view === 'playing' || view === 'spectating') {
      const txt = m.choice === 'playOn' ? `${who}选择就在这儿打` : m.choice === 'replay' ? `${who}选择让对手重打` : `${who}判了 Miss`;
      toast(txt);
    }
    renderBar();
  });

  n.on('frameOver', (m: FrameOverMessage) => {
    if (n !== net) return;
    overInfo = { winner: m.winner, reason: m.reason, scores: m.scores };
    pendingFoulPrompt = null; manualPrompt = null;
    closeChoice();
    if (currentFrame) {
      const f = cloneFrame(currentFrame);
      f.over = true; f.phase = 'over'; f.winner = m.winner;
      f.players[0].score = m.scores[0]; f.players[1].score = m.scores[1];
      currentFrame = f;
      STATE.game.frame = cloneFrame(f);
      refreshScore();
    }
    if (view === 'playing') {
      view = 'over';
      rematch = [false, false];
      renderAll();
    } else {
      renderBar();
    }
  });

  n.on('rematchRequest', (m: RematchRequestMessageOut) => {
    if (n !== net) return;
    rematch[m.by] = true;
    if (view === 'over') renderPanel();
  });
  n.on('rematchAccept', (m: RematchAcceptMessageOut) => {
    if (n !== net) return;
    rematch[m.by] = true;
    if (view === 'over') renderPanel();
  });

  n.on('left', (m: LeftMessage) => {
    if (n !== net) return;
    if (view !== 'playing' && view !== 'spectating' && view !== 'lobby' && view !== 'over') return;
    if (spectating && m.name === '观战者') return;
    toast(`${m.name || '对手'}${m.forfeited ? ' 离开了，对手获胜' : ' 离开了房间'}`);
  });

  n.on('presence', (m: PresenceMessage) => {
    if (n !== net) return;
    presence[m.playerId] = m.connected;
    if (myId !== null && m.playerId !== myId && (view === 'playing' || view === 'over')) {
      toast(m.connected ? '对手已重新连接' : '对手断线，等待重连…');
    }
    renderBar();
  });

  n.on('snapshot', (m: SnapshotMessage) => {
    if (n !== net) return;
    resumeAttempt = false;
    if (m.playerId !== null) myId = m.playerId;
    if (identity) {
      identity.playerId = m.playerId !== null ? m.playerId : identity.playerId;
      roomCode = m.state.roomCode;
    } else if (m.playerId !== null && m.state.players[m.playerId]) {
      // 通过自动 resume 恢复（比如刷新页面后由调用方恢复过身份）
      const p = m.state.players[m.playerId] as PublicPlayerInfo;
      identity = { token: '', roomCode: m.state.roomCode, name: p.name, playerId: m.playerId };
    }
    if (!roomCode) roomCode = m.state.roomCode;
    applyFullState(m.state);
    renderAll();
    if (view === 'playing') toast('已重新连接，恢复到当前对局');
  });

  n.on('state', (m: StateMessage) => {
    if (n !== net) return;
    spectating = true;
    myId = null;
    identity = null;
    roomCode = m.state.roomCode;
    applyFullState(m.state);
    renderAll();
  });

  n.on('error', (m: ErrorMessage) => {
    if (n !== net) return;
    const wasResume = resumeAttempt;
    const wasConnect = view === 'connecting';
    const msg = describeServerError(m);
    toast(msg);
    if (choiceSent === 'callMiss') { choiceSent = null; renderChoice(); }
    if (m.code === 'bad_token' || m.code === 'no_room') {
      if (wasResume || wasConnect) {
        clearIdentity(); clearTab();
        resetToHome();
      }
      return;
    }
    if (wasConnect) resetToHome();
  });

  n.onConn('reconnecting', (e) => {
    if (n !== net) return;
    barNote = `连接断开，重连中（第 ${e.attempt} 次）…`;
    renderBar();
  });
  n.onConn('open', (e) => {
    if (n !== net) return;
    if (e.reconnected) { barNote = '已重连，正在恢复…'; renderBar(); }
  });
  n.onConn('close', (e) => {
    if (n !== net) return;
    if (e.willReconnect) return;
    barNote = '';
    if (e.code === 4001) {
      toast('该座位已在别处恢复，本连接已断开');
      clearIdentity(); clearTab();
      resetToHome();
      return;
    }
    if (e.code === 4002) {
      toast('房间已过期或已释放');
      clearIdentity(); clearTab();
      resetToHome();
      return;
    }
    if (e.code !== 1000 && view !== 'home') {
      // 重连次数用尽：锁输入，并在房间条上给出「重连」入口（否则界面停滞，只能刷新页面）
      if (!identity) resetToHome();
      else { connDead = true; barNote = '连接已断开，请点「重连」'; renderBar(); }
    }
  });
  n.onConn('transport-error', (e) => {
    if (n !== net) return;
    if (view === 'connecting' || view === 'home') {
      toast(e.message || '连接失败');
      if (view === 'connecting' && pendingToken) { pendingToken = null; resetToHome(); }
    }
  });
  n.onConn('resumed', () => {
    if (n !== net) return;
    connDead = false;
    barNote = '';
    renderBar();
  });
}

/* ── 状态落地 ── */

function handleTurn(m: TurnMessage): void {
  currentTurn = m.player;
  pendingMissFlag = m.pendingMiss;
  serverCuePlaced = m.cuePlaced;
  const replayMsg = m.replay === true;
  if (currentFrame) {
    currentFrame.turn = m.player;
    currentFrame.ballOn = (m.ballOn ?? null) as Frame['ballOn'];
    currentFrame.handInHand = m.handInHand;
    currentFrame.freeBall = m.freeBall;
    currentFrame.freeBallNominee = m.freeBallNominee;
    if (m.frameOver) { currentFrame.over = true; currentFrame.phase = 'over'; }
  }
  if (m.cuePos) {
    const cue = STATE.balls.find(b => b.id === 'cue');
    if (cue) { cue.x = m.cuePos.x; cue.z = m.cuePos.z; cue.onTable = true; }
  }
  if (replayMsg && preShot && currentFrame) {
    const restored = replayFrameAfterMiss(preShot.frame, currentFrame, preShot.frame.turn);
    currentFrame = restored;
    STATE.game.frame = cloneFrame(restored);
    STATE.game.mode = 'match';
    applyServerPosition(restored, preShot.balls);
    currentTurn = restored.turn;
  } else if (currentFrame) {
    STATE.game.frame = cloneFrame(currentFrame);
    STATE.game.mode = 'match';
    if (m.cuePos) placeAll();
    refreshScore();
  }
  STATE.game.placedInHand = m.cuePlaced;
  // 手中球：只在我方回合且尚未落位时进入摆球态
  if (myId !== null && m.player === myId && m.handInHand && !m.cuePlaced && !m.frameOver && !m.pendingMiss) {
    if (!STATE.placingCue) beginPlaceCueBall();
  } else if (STATE.placingCue) {
    cancelPlaceCueBall();
  }
  renderBar();
  renderChoice();
}

function applyFullState(st: PublicRoomState): void {
  cancelPlayback();
  pendingShots = []; runningShot = null; playingBy = null;
  pendingFoulPrompt = null; manualPrompt = null; closeChoice();
  lobbyPlayers = st.players;
  currentFrame = cloneFrame(st.frame);
  currentTurn = st.turn;
  pendingMissFlag = !!st.pendingMiss;
  serverCuePlaced = st.cuePlaced;
  rematch = [st.rematch[0], st.rematch[1]];
  presence = [st.players[0] ? st.players[0].connected : true, st.players[1] ? st.players[1].connected : true];
  barNote = '';
  if (st.phase === 'over') {
    overInfo = {
      winner: st.winner ?? st.frame.winner ?? 0,
      reason: st.overReason ?? 'rules',
      scores: [st.frame.players[0].score, st.frame.players[1].score],
    };
  } else {
    overInfo = null;
  }
  STATE.game.mode = 'match';
  STATE.game.placedInHand = st.cuePlaced;
  applyServerPosition(currentFrame, st.balls);
  if (st.phase === 'lobby') {
    view = 'lobby';
  } else if (st.phase === 'over') {
    view = spectating ? 'spectating' : 'over';
  } else {
    view = spectating ? 'spectating' : 'playing';
    if (st.pendingMiss && myId !== null && st.pendingMiss.chooser === myId) {
      pendingFoulPrompt = {
        offender: st.pendingMiss.offender, chooser: st.pendingMiss.chooser, manual: st.pendingMiss.manual,
        consecutive: st.pendingMiss.consecutive, points: st.pendingMiss.points, reason: st.pendingMiss.reason,
        shotSeq: st.pendingMiss.shotSeq,
      };
    }
    if (myId !== null && currentTurn === myId && currentFrame.handInHand && !st.cuePlaced && !st.frame.over && !st.pendingMiss) {
      beginPlaceCueBall();
    }
  }
  maybeShowPrompt();
}

/* ── 远端出杆播放（本地重算轨迹） ── */

function pumpShots(): void {
  if (!pendingShots.length || play.active || runningShot) return;
  if (view !== 'playing' && view !== 'spectating') return;
  const sr = pendingShots.shift() as ShotResultMessage;
  const frameBefore = currentFrame ? cloneFrame(currentFrame) : cloneFrame(sr.frame);
  // 出杆前摆位（含手中球 placement，夹回 D 区，与服务端一致）
  const balls = STATE.balls.map(b => ({ ...b }));
  if (sr.placement) {
    const p = clampToD(sr.placement.x, sr.placement.z);
    const cue = balls.find(b => b.id === 'cue');
    if (cue) { cue.x = p.x; cue.z = p.z; cue.onTable = true; }
    const liveCue = STATE.balls.find(b => b.id === 'cue');
    if (liveCue) { liveCue.x = p.x; liveCue.z = p.z; liveCue.onTable = true; }
  }
  if (sr.nomination && frameBefore.freeBall && frameBefore.freeBallNominee !== sr.nomination) {
    try { // 让本地 frame 的自由球申报与服务端一致（只影响裁判复算，不影响物理）
      const nominated = nominateFreeBall(frameBefore, sr.nomination);
      currentFrame = nominated;
      STATE.game.frame = cloneFrame(nominated);
    } catch { /* ignore */ }
  }
  preShot = { balls, frame: cloneFrame(frameBefore) };
  runningShot = sr;
  playingBy = sr.by;
  pendingFoulPrompt = null; manualPrompt = null; closeChoice();
  const r = playRemoteShot(sr.shot, sr.difficulty);
  if (!r) {
    runningShot = null;
    pendingShots.unshift(sr);
    return;
  }
  renderBar();
}

function afterSettle(res: ShotResult): boolean {
  if (!active) return false;
  const sr = runningShot;
  if (!sr) return false;
  runningShot = null;
  playingBy = null;
  // 采用服务端权威结果：frame（比分/目标球/轮次）+ 球位（含回点）
  const frame = cloneFrame(sr.frame);
  currentFrame = frame;
  currentTurn = frame.turn;
  pendingMissFlag = sr.pendingMiss;
  serverCuePlaced = false;
  STATE.game.mode = 'match';
  STATE.game.placedInHand = false;
  STATE.game.frame = cloneFrame(frame);
  syncTableFromWire(frame, sr.balls);

  // 结果提示
  const foulEv = sr.ruleEvents.find(e => e.type === 'foul');
  if (foulEv && foulEv.type === 'foul') {
    toast(`犯规：${foulEv.reason} · ${frame.players[foulEv.player].name} 得 ${foulEv.points} 分`);
  } else if (sr.potted && sr.potted.some(id => id !== 'cue')) {
    toast(`进球：${sr.potted.map(id => labelOfBall(id)).join('、')}`);
  }

  // 手动 Miss 资格（与服务端 room.ts 同条件）：犯规、未先碰 ball on、无直线通路、贴球打走除外
  manualPrompt = null;
  if (!sr.pendingMiss && !frame.over && foulEv && frame.turn !== sr.by) {
    try {
      const f2 = sr.nomination && preShot ? nominateFreeBall(preShot.frame, sr.nomination) : (preShot ? preShot.frame : frame);
      const layout = preShot ? preShot.balls.map(b => ({ id: b.id, x: b.x, z: b.z, onTable: b.onTable !== false })) : null;
      if (layout && isManualMissEligible(f2, res, layout)) {
        manualPrompt = {
          offender: sr.by, chooser: frame.turn, manual: false, consecutive: 0,
          points: foulEv.points, reason: foulEv.reason, shotSeq: sr.shotSeq,
        };
      }
    } catch { /* 判定失败就不显示手动 Miss，交给下一杆 */ }
  }

  renderBar();
  renderChoice();
  maybeShowPrompt();
  if (pendingShots.length && !play.active) pumpShots();
  return true;
}

function labelOfBall(id: string): string {
  if (id === 'cue') return '母球';
  if (id.startsWith('red')) return '红球';
  return id;
}

/* ── 会话钩子（注入 session） ── */

function installHooks(): void {
  setDuelHooks({
    beforeShot(shot: Shot): boolean {
      if (!active) return false;
      if (view === 'spectating') { toast('观战中不能出杆'); return true; }
      if (view !== 'playing') return true;
      if (!net || !identity || myId === null) return true;
      if (play.active || pendingShots.length > 0) { toast('这一杆还在走'); return true; }
      if (currentFrame && currentFrame.over) return true;
      if (pendingMissFlag || pendingFoulPrompt || manualPrompt) { toast('请先做出选择'); return true; }
      if (currentTurn !== myId) { toast('还没轮到你'); return true; }
      if (currentFrame && currentFrame.handInHand && !serverCuePlaced) { toast('先点 D 区放下母球'); return true; }
      const out: Shot = {
        yaw: shot.yaw, power: shot.power, elevation: shot.elevation,
        spin: shot.spin ? { x: shot.spin.x, y: shot.spin.y } : { x: 0, y: 0 },
      };
      net.send({ type: 'shot', playerToken: identity.token, shot: out });
      renderBar();
      return true;
    },
    afterSettle(res: ShotResult): boolean {
      return afterSettle(res);
    },
    onPlaceCue(x: number, z: number): void {
      if (!active || !net || !identity || spectating || myId === null) return;
      if (currentTurn !== myId) return;
      net.send({ type: 'placeCue', playerToken: identity.token, x, z });
    },
    modeLabel(): string | undefined {
      return active ? (spectating ? '观战' : '好友房') : undefined;
    },
    interceptKey(key: string): boolean {
      if (!active) return false;
      // 好友房对局中：本地会话命令键不生效（让玩家用房间条上的认输/离开、房间里的 Miss 选择等）
      const k = key.length === 1 ? key.toLowerCase() : key;
      return k === 'm' || k === 'g' || k === 'r' || k === 'h' || k === 'n' || k === 'k'
        || k === 'b' || k === 'i' || k === 'Backspace';
    },
  });
}

/* ── 输入锁（main 传给 input 钩子） ── */

function isLocked(): boolean {
  if (!active) return false;
  if (connDead) return true;
  if (view === 'spectating') return true;
  if (view !== 'playing') return true;
  if (choiceOpen || pendingMissFlag || pendingFoulPrompt || manualPrompt) return true;
  if (play.active || pendingShots.length > 0 || runningShot) return true;
  if (myId === null || currentTurn !== myId) return true;
  if (currentFrame && currentFrame.over) return true;
  return false;
}

function isModalOpen(): boolean {
  return active && (view !== 'playing' || choiceOpen);
}

/* ── 键盘捕获：浮层/锁定时拦截出杆键位（不干扰本地模式；输入框照常可打字） ── */

function onKeyCapture(e: KeyboardEvent): void {
  if (!active) return;
  const el = e.target as HTMLElement | null;
  const tag = el ? el.tagName : '';
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (typing) {
    e.stopPropagation();
    if (e.key === 'Escape') { try { (el as HTMLElement).blur(); } catch { /* ignore */ } e.preventDefault(); return; }
    if (e.key === 'Enter' && tag === 'INPUT') {
      e.preventDefault();
      const id = (el as HTMLElement).id;
      if (id === 'duel-code') byId('dh-join')?.click();
      else if (id === 'duel-name') byId('dh-create')?.click();
    }
    return;
  }
  const modal = isModalOpen();
  const locked = isLocked();
  if (!modal && !locked) return;
  if (e.key === 'Escape' && choiceOpen && (choiceKind === 'concede' || choiceKind === 'leave')) {
    closeChoice();
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (e.key === 'Escape' && modal) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  // 拦截其余按键（Z/X、Enter、Tab、L 等）不让底层 input 处理
  e.stopPropagation();
  if (e.key === 'Backspace' || e.key === ' ' || e.key === 'Enter' || e.key === 'Tab') e.preventDefault();
}

/* ── 初始化（main.ts 调用一次） ── */

export interface DuelController {
  /** 是否锁住出杆/瞄准输入（非好友房模式恒为 false） */
  locked: () => boolean;
  /** 是否有全屏弹层打开（首页/大厅/记分卡/选择） */
  modalOpen: () => boolean;
  /** 每帧调用：播放队列推进 + 延迟弹出的选择框 */
  tick: () => void;
}

export function initDuel(): DuelController {
  if (inited) return { locked: isLocked, modalOpen: isModalOpen, tick: tickDuel };
  inited = true;
  savedName = store.get<string>(NAME_KEY, '') || '';
  const root = document.getElementById('duel');
  if (root) ensureDom(root);

  const btn = document.getElementById('duelbtn');
  if (btn) {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      if (active) closeDuel();
      else { enterDuel(); installHooks(); }
    });
  }

  window.addEventListener('keydown', onKeyCapture, true);

  // 邀请链接：?room=CODE 或 ?spectate=CODE（&key=TOKEN）
  if (typeof location !== 'undefined' && location.search) {
    const inv = parseInviteLink(location.href);
    if (inv) {
      window.setTimeout(() => autoOpenFromInvite(inv), 0);
    }
  }
  return { locked: isLocked, modalOpen: isModalOpen, tick: tickDuel };
}

function autoOpenFromInvite(inv: { roomCode: string; spectate: boolean; token?: string }): void {
  enterDuel();
  installHooks();
  if (inv.spectate) {
    spectateRoom(inv.roomCode, inv.token);
    return;
  }
  const saved = loadIdentity();
  const tab = getTab();
  // 同一标签页刷新（或带 resume=1 的断线重连链接）：自动用存下的 token 恢复座位；
  // 否则（同浏览器新标签页打开邀请链接）只预填房间码，避免抢占原标签页的座位。
  const wantResume = (tab && tab.roomCode === inv.roomCode && saved && saved.token === tab.token)
    || /(?:^|[?&])resume=1(?:&|$)/.test(location.search);
  if (wantResume && saved && saved.roomCode === inv.roomCode) {
    resumeStored(saved);
  } else {
    prefillCode = inv.roomCode;
    view = 'home';
    renderAll();
  }
}

function tickDuel(): void {
  if (!active) return;
  if (!play.active && pendingShots.length > 0 && !runningShot) pumpShots();
  if (view === 'playing' && !play.active && pendingShots.length === 0 && !choiceOpen) maybeShowPrompt();
}

/** 调试/测试用：脚本模拟客户端时读取内部状态（不参与逻辑） */
export function __duelDebug(): { active: boolean; view: ViewMode; roomCode: string; myId: PlayerIndex | null; spectating: boolean } {
  return { active, view, roomCode, myId, spectating };
}
