/* ════════════ T11 · 最小 RFC6455 WebSocket 实现（零依赖） ════════════
   只做本服务用得到的子集：握手校验/响应、文本帧编解码（含分片重组）、
   close / ping / pong 控制帧、屏蔽客户端帧（服务端发出的帧不掩码）。
   不支持的扩展（permessage-deflate 等）：握手时忽略，不会协商启用。
   纯 Node 内置模块（node:crypto 只用于计算 Sec-WebSocket-Accept），方便单测。 */

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/** 固定 GUID（RFC6455 §1.3）——不是密钥 */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_OPCODE = Object.freeze({
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const);

/** 单个消息（含分片重组后）的最大字节数：超过即视为协议错误断开（防超大 JSON 内存攻击） */
export const WS_MAX_MESSAGE_BYTES = 256 * 1024;
/** 帧头声明长度超过该值直接拒绝（防止读入巨量载荷） */
export const WS_MAX_FRAME_BYTES = 512 * 1024;

/* ── 握手 ───────────────────────────────────────────────── */

/** RFC6455 ORIGIN：Sec-WebSocket-Key 是客户端随机 nonce，只有同时支持 13 版才合法（返回 false 让调用方回 400） */
export function isValidHandshake(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false;
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket') return false;
  const conn = String(req.headers.connection || '').toLowerCase();
  if (!/(^|,)\s*upgrade\s*(,|$)/.test(conn)) return false;
  if (req.headers['sec-websocket-version'] !== '13') return false;
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || key.trim().length === 0) return false;
  return true;
}

/** Sec-WebSocket-Accept = base64(sha1(key + GUID)) */
export function acceptKey(key: string): string {
  return createHash('sha1').update(String(key).trim() + WS_GUID).digest('base64');
}

/** 生成 101 响应文本（调用方写到 socket 上） */
export function handshakeResponse(key: string): string {
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    '',
  ].join('\r\n');
}

/* ── 帧编解码（纯函数，单测友好） ───────────────────────── */

/** 构造一帧（fin=true 的完整帧，或控制帧）。mask=true 时生成客户端掩码帧（服务端测试用）。 */
export function encodeFrame(opcode: number, payload: Buffer | Uint8Array | string, opts?: { fin?: boolean; mask?: boolean; maskKey?: Buffer }): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  const fin = opts && opts.fin === false ? 0 : 1;
  const masked = !!(opts && opts.mask);
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;
  if (masked) headerLen += 4;
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = (fin << 7) | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    out[1] = (masked ? 0x80 : 0) | len;
  } else if (len < 65536) {
    out[1] = (masked ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
    off = 4;
  } else {
    out[1] = (masked ? 0x80 : 0) | 127;
    out.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    out.writeUInt32BE(len >>> 0, 6);
    off = 10;
  }
  if (masked) {
    const key = opts && opts.maskKey && opts.maskKey.length === 4 ? opts.maskKey : Buffer.from([0x12, 0x34, 0x56, 0x78]);
    key.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i++) out[off + i] = data[i] ^ key[i & 3];
  } else {
    data.copy(out, off);
  }
  return out;
}

export interface DecodedFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

export type DecodeResult =
  | { kind: 'ok'; frame: DecodedFrame; consumed: number }
  | { kind: 'incomplete' }
  | { kind: 'error'; code: number; reason: string };

/** 从缓冲区头部解一帧；incomplete = 字节还不够。 */
export function decodeFrame(buf: Buffer): DecodeResult {
  if (buf.length < 2) return { kind: 'incomplete' };
  const b0 = buf[0], b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const rsv = b0 & 0x70;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;
  if (rsv !== 0) return { kind: 'error', code: 1002, reason: '保留位非零（不支持扩展）' };
  if (len === 126) {
    if (buf.length < 4) return { kind: 'incomplete' };
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return { kind: 'incomplete' };
    const hi = buf.readUInt32BE(2);
    if (hi !== 0) return { kind: 'error', code: 1009, reason: '帧过大' };
    len = buf.readUInt32BE(6);
    off = 10;
  }
  if (len > WS_MAX_FRAME_BYTES) return { kind: 'error', code: 1009, reason: '帧过大' };
  // 控制帧约束（RFC6455 §5.5）：必须 fin 且 ≤125 字节
  if (opcode >= 0x8) {
    if (!fin) return { kind: 'error', code: 1002, reason: '控制帧不能分片' };
    if (len > 125) return { kind: 'error', code: 1002, reason: '控制帧过长' };
  } else if (opcode !== WS_OPCODE.TEXT && opcode !== WS_OPCODE.CONT) {
    // BINARY 我们不使用；按不支持处理
    return { kind: 'error', code: 1003, reason: '仅支持文本消息' };
  }
  if (!masked) return { kind: 'error', code: 1002, reason: '客户端帧必须掩码' };
  if (buf.length < off + 4 + len) return { kind: 'incomplete' };
  const key = buf.subarray(off, off + 4);
  const payload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ key[i & 3];
  return { kind: 'ok', frame: { fin, opcode, payload }, consumed: off + 4 + len };
}

/* ── 连接封装 ───────────────────────────────────────────── */

export interface WsConnectionHandlers {
  onMessage(text: string): void;
  onClose(code: number, reason: string): void;
  onError?(err: Error): void;
}

/**
 * 一条协商好的 WebSocket 连接：解析入站帧、处理 ping/pong/close、编码发送。
 * 同一时间只允许一个数据分片序列在途（浏览器客户端不会并行发分片）。
 */
export class WsConnection {
  private socket: Duplex;
  private handlers: WsConnectionHandlers;
  private chunks: Buffer[] = [];
  private fragBytes = 0;
  private fragOpcode = -1;
  private closed = false;
  private closeSent = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** 最近一次收到任何帧（含 pong）的时间，用于心跳超时判定 */
  lastSeenAt = Date.now();
  /** 是否已完成 resume/join/create 第二段身份绑定（只给服务端用） */
  boundRoomCode: string | null = null;
  boundRole: 'player' | 'spectator' | null = null;
  boundPlayerId: 0 | 1 | null = null;
  /** 绑定的玩家令牌（create/join/resume 成功时记录；只存在服务端内存里，绝不下发） */
  boundToken: string | null = null;
  private sendSeq = 0;

  constructor(socket: Duplex, handlers: WsConnectionHandlers, opts?: { heartbeatMs?: number }) {
    this.socket = socket;
    this.handlers = handlers;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.finish(1006, 'socket closed'));
    socket.on('end', () => this.finish(1006, 'socket ended'));
    socket.on('error', (err: Error) => {
      try { this.handlers.onError?.(err); } catch { /* ignore */ }
      this.finish(1006, 'socket error');
    });
    const hb = opts && opts.heartbeatMs && opts.heartbeatMs > 0 ? opts.heartbeatMs : 0;
    if (hb) {
      this.pingTimer = setInterval(() => {
        if (this.closed) return;
        // 半开连接（对端静默掉线，收不到 FIN）：连续两个心跳周期没有任何入站帧（含 pong）→ 回收
        if (Date.now() - this.lastSeenAt > hb * 2 + 1000) {
          this.destroy();
          return;
        }
        try { this.rawWrite(encodeFrame(WS_OPCODE.PING, Buffer.alloc(0))); } catch { /* closed */ }
      }, hb);
      if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
    }
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** 发送文本消息；返回是否写出成功。seq 由调用方决定（这里只计数日志用）。 */
  send(text: string): boolean {
    if (this.closed) return false;
    try {
      this.sendSeq += 1;
      this.rawWrite(encodeFrame(WS_OPCODE.TEXT, text));
      return true;
    } catch (err) {
      this.finish(1006, 'write failed');
      return false;
    }
  }

  /** 主动关闭：发 close 帧后结束 socket。 */
  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        const r = Buffer.from(reason, 'utf8').subarray(0, 123);
        const p = Buffer.allocUnsafe(2 + r.length);
        p.writeUInt16BE(code, 0);
        r.copy(p, 2);
        this.rawWrite(encodeFrame(WS_OPCODE.CLOSE, p));
      } catch { /* ignore */ }
    }
    try { this.socket.end(); } catch { /* ignore */ }
    // 不立刻依赖 socket close 事件：等对端回应或强制收尾
    setTimeout(() => this.finish(code, reason), 300).unref?.();
  }

  /** 立即销毁底层连接（测试/服务关闭时用） */
  destroy(): void {
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.finish(1006, 'destroyed');
  }

  private rawWrite(buf: Buffer): void {
    if (this.socket.destroyed) throw new Error('socket destroyed');
    this.socket.write(buf);
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.lastSeenAt = Date.now();
    this.chunks.push(chunk);
    let buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    for (;;) {
      const res = decodeFrame(buf);
      if (res.kind === 'incomplete') break;
      if (res.kind === 'error') {
        this.chunks = [];
        this.fail(res.code, res.reason);
        return;
      }
      buf = buf.subarray(res.consumed);
      this.handleFrame(res.frame);
      if (this.closed) return;
    }
    this.chunks = buf.length ? [buf] : [];
  }

  private handleFrame(frame: DecodedFrame): void {
    switch (frame.opcode) {
      case WS_OPCODE.PING:
        try { this.rawWrite(encodeFrame(WS_OPCODE.PONG, frame.payload)); } catch { /* ignore */ }
        return;
      case WS_OPCODE.PONG:
        return;
      case WS_OPCODE.CLOSE: {
        let code = 1000, reason = '';
        if (frame.payload.length >= 2) code = frame.payload.readUInt16BE(0);
        if (frame.payload.length > 2) reason = frame.payload.subarray(2).toString('utf8');
        this.closeSent = true;
        try {
          const r = Buffer.from(reason, 'utf8').subarray(0, 123);
          const p = Buffer.allocUnsafe(2 + r.length);
          p.writeUInt16BE(1000, 0);
          r.copy(p, 2);
          this.rawWrite(encodeFrame(WS_OPCODE.CLOSE, p));
        } catch { /* ignore */ }
        try { this.socket.end(); } catch { /* ignore */ }
        this.finish(code, reason);
        return;
      }
      case WS_OPCODE.TEXT:
      case WS_OPCODE.CONT: {
        if (frame.opcode === WS_OPCODE.TEXT) {
          if (this.fragOpcode !== -1) { this.fail(1002, '上一条分片消息未结束'); return; }
          if (frame.fin) { this.deliver(frame.payload); return; }
          this.fragOpcode = WS_OPCODE.TEXT;
          this.fragBytes = frame.payload.length;
          this.fragments = [frame.payload];
          return;
        }
        // CONT
        if (this.fragOpcode === -1) { this.fail(1002, '意外的续帧'); return; }
        this.fragBytes += frame.payload.length;
        if (this.fragBytes > WS_MAX_MESSAGE_BYTES) { this.fragments = []; this.fragOpcode = -1; this.fail(1009, '消息过大'); return; }
        this.fragments.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragOpcode = -1;
          this.fragBytes = 0;
          this.deliver(full);
        }
        return;
      }
      default:
        this.fail(1002, '未知 opcode');
    }
  }

  private fragments: Buffer[] = [];

  private deliver(payload: Buffer): void {
    if (payload.length > WS_MAX_MESSAGE_BYTES) { this.fail(1009, '消息过大'); return; }
    let text: string;
    try {
      // 非法 UTF-8 视为协议错误（fatal 解码）
      text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    } catch {
      this.fail(1007, '文本不是合法 UTF-8');
      return;
    }
    try { this.handlers.onMessage(text); } catch (err) {
      try { this.handlers.onError?.(err instanceof Error ? err : new Error(String(err))); } catch { /* ignore */ }
    }
  }

  private fail(code: number, reason: string): void {
    if (this.closed) return;
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        const r = Buffer.from(reason, 'utf8').subarray(0, 123);
        const p = Buffer.allocUnsafe(2 + r.length);
        p.writeUInt16BE(code, 0);
        r.copy(p, 2);
        this.rawWrite(encodeFrame(WS_OPCODE.CLOSE, p));
      } catch { /* ignore */ }
    }
    try { this.socket.end(); } catch { /* ignore */ }
    this.finish(code, reason);
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.chunks = [];
    this.fragments = [];
    try { this.handlers.onClose(code, reason); } catch { /* ignore */ }
  }
}
