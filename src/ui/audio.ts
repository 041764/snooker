/* 10 · 台面之声 —— 迁移自 legacy/snooker.html 10 段。
   全程序合成，零音频文件：滑块、噪声、滤波、包络。
   声源是物理层吐出的碰撞事件（带时间），回放时按时间点火。 */

import type { ShotEvent } from '../core/physics';
import { store } from './store';

const CLAMP = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

interface AudioState {
  ctx: AudioContext | null;
  master: GainNode | null;
  volume: number;
  muted: boolean;
  noiseBuf: AudioBuffer | null;
}

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

export const audio: AudioState = {
  ctx: null,
  master: null,
  volume: CLAMP(Number(store.get<number>('volume', 0.7)), 0, 1),
  muted: false,
  noiseBuf: null,
};

/** 第一次用户操作时才能创建 AudioContext（浏览器策略） */
export function ensureAudio(): AudioContext | null {
  if (audio.ctx) {
    if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    return audio.ctx;
  }
  const AC = window.AudioContext || (window as AudioWindow).webkitAudioContext;
  if (!AC) return null;
  try {
    audio.ctx = new AC();
  } catch {
    return null;
  }
  audio.master = audio.ctx.createGain();
  audio.master.gain.value = audio.muted ? 0 : audio.volume;
  audio.master.connect(audio.ctx.destination);

  // 一段 0.25s 的白噪声，所有“嗒/啸/沙”都从它里切
  const len = Math.ceil(audio.ctx.sampleRate * 0.25);
  const buf = audio.ctx.createBuffer(1, len, audio.ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  audio.noiseBuf = buf;
  return audio.ctx;
}

export function setVolume(v: number): number {
  audio.volume = CLAMP(v, 0, 1);
  if (audio.master) audio.master.gain.value = audio.muted ? 0 : audio.volume;
  store.set('volume', audio.volume);
  return audio.volume;
}

export function toggleMute(): boolean {
  audio.muted = !audio.muted;
  if (audio.master) audio.master.gain.value = audio.muted ? 0 : audio.volume;
  return audio.muted;
}

/** 一段带通噪声（沙/嚓） */
function noiseHit(when: number, gain: number, decay: number, freq: number, q: number): void {
  const ctx = audio.ctx;
  if (!ctx || !audio.master || !audio.noiseBuf) return;
  const src = ctx.createBufferSource();
  src.buffer = audio.noiseBuf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = freq;
  bp.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(Math.max(gain, 1e-4), when);
  g.gain.exponentialRampToValueAtTime(1e-4, when + decay);
  src.connect(bp).connect(g).connect(audio.master);
  src.start(when, Math.random() * 0.2, decay + 0.02);
}

/** 一段带音高下滑的震铃（嗒/啸的本体） */
function toneHit(when: number, gain: number, decay: number, freq: number, toFreq: number, type: OscillatorType): void {
  const ctx = audio.ctx;
  if (!ctx || !audio.master) return;
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, when);
  osc.frequency.exponentialRampToValueAtTime(Math.max(toFreq, 20), when + decay);
  const g = ctx.createGain();
  g.gain.setValueAtTime(Math.max(gain, 1e-4), when);
  g.gain.exponentialRampToValueAtTime(1e-4, when + decay);
  osc.connect(g).connect(audio.master);
  osc.start(when);
  osc.stop(when + decay + 0.02);
}

const SOUND = Object.freeze({
  ballFullSpeed: 4000,        // 到这个速度声音就满
  cushionFullSpeed: 2600,
});

/** 播一个物理事件。atSec 是 AudioContext 时间轴上的时刻。 */
export function playSoundEvent(ev: ShotEvent, atSec: number): void {
  if (!audio.ctx || audio.muted) return;
  const when = Math.max(audio.ctx.currentTime, atSec);
  const sp = ev.speed || 0;

  if (ev.kind === 'ball') {
    const k = CLAMP(sp / SOUND.ballFullSpeed, 0, 1);
    if (k < 0.02) return;
    // 清脆：高频带通 + 短促震铃；力度拉音高与包络
    noiseHit(when, 0.10 + 0.30 * k, 0.030, 2200 + 1500 * k, 1.2);
    toneHit(when, 0.06 + 0.22 * k, 0.050 + 0.020 * k, 1500 + 1100 * k, 900 + 500 * k, 'triangle');
    return;
  }

  if (ev.kind === 'cushion') {
    const k = CLAMP(sp / SOUND.cushionFullSpeed, 0, 1);
    if (k < 0.03) return;
    // 啸：低频、更闷、比球声更短
    noiseHit(when, 0.05 + 0.14 * k, 0.026, 420 + 260 * k, 0.95);
    toneHit(when, 0.04 + 0.10 * k, 0.038, 260 + 120 * k, 150, 'sine');
    return;
  }

  if (ev.kind === 'pot') {
    // 袋底闷响
    toneHit(when, 0.30, 0.20, 150, 70, 'sine');
    noiseHit(when, 0.16, 0.05, 900, 0.8);
    // 网兜沙响，拖后一点
    noiseHit(when + 0.035, 0.10, 0.20, 2600, 0.6);
    return;
  }

  if (ev.kind === 'strike') {
    const k = CLAMP(ev.power || 0, 0, 1);
    noiseHit(when, 0.05 + 0.09 * k, 0.045, 1500 + 700 * k, 1.4);
    toneHit(when, 0.03 + 0.05 * k, 0.035, 320, 180, 'sine');
  }
}

/** 回放中：把到期的事件一次性点掉。evIndex 由调用方持有。 */
export function drainSoundEvents(
  evs: readonly ShotEvent[] | undefined,
  playMs: number,
  cursor: { evIndex: number },
): void {
  if (!evs) return;
  const limit = playMs / 1000;
  let fired = 0;
  while (cursor.evIndex < evs.length && evs[cursor.evIndex].t <= limit) {
    const ev = evs[cursor.evIndex++];
    if (fired++ > 24) continue;                   // 被大幅跳帧时不要炸耳朵
    playSoundEvent(ev, audio.ctx ? audio.ctx.currentTime : 0);
  }
}
