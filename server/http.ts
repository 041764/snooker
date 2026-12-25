/* ════════════ T11 · HTTP + WebSocket 服务外壳 ════════════
   node:http 提供：静态站点（dist/）、/api/health、WebSocket 升级（/ws）。
   WebSocket 用 ws.ts 的最小 RFC6455 实现（无第三方依赖）。
   createRoomServer() 返回可编程句柄（随机端口 0 / 注入时钟 / 关闭），供 server/index.ts 与集成测试共用。 */

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION } from '../src/core/protocol.ts';
import { WsConnection, handshakeResponse, isValidHandshake } from './ws.ts';
import { RoomManager } from './rooms.ts';
import type { RoomManagerOptionsFlat } from './rooms.ts';

export interface RoomServerOptions extends RoomManagerOptionsFlat {
  port?: number;
  host?: string;
  /** 静态站点目录（默认 ../dist） */
  staticDir?: string;
  /** WS 路径（默认 /ws；其它路径的升级请求返回 404） */
  wsPath?: string;
  /** 空闲扫描间隔（毫秒，默认 60s；0 = 不开定时器，测试手动 sweepIdle） */
  sweepIntervalMs?: number;
  /** 心跳 ping 间隔（毫秒，默认 30s；0 = 不发） */
  heartbeatMs?: number;
}

export interface RoomServerHandle {
  server: Server;
  manager: RoomManager;
  port(): number;
  host(): string;
  /** 关闭 HTTP 服务、断开所有 WS 连接、清理房间定时器 */
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

const defaultStaticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/** 解析静态资源请求路径：防目录穿越；返回 { file, found } 或 null（非法路径） */
function resolveStatic(staticDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded === '/' ? '/index.html' : decoded;
  const root = path.resolve(staticDir);
  const full = path.resolve(root, '.' + rel);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

async function serveStatic(staticDir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed');
    return;
  }
  const url = req.url || '/';
  if (url.startsWith('/api/')) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
  const file = resolveStatic(staticDir, url);
  if (!file) { sendText(res, 400, 'Bad Request'); return; }
  let target = file;
  try {
    let st = await stat(target).catch(() => null);
    if (st && st.isDirectory()) {
      target = path.join(target, 'index.html');
      st = await stat(target).catch(() => null);
    }
    if (!st || !st.isFile()) {
      // SPA 兜底：无扩展名的路径回 index.html（便于 /room/CODE 之类路由），资源路径直接 404
      const base = path.basename(file);
      if (!base.includes('.')) {
        target = path.join(staticDir, 'index.html');
        const idx = await stat(target).catch(() => null);
        if (idx && idx.isFile()) st = idx;
      }
      if (!st || !st.isFile()) {
        if (url === '/' || url === '/index.html') {
          sendText(res, 503, '前端尚未构建：请先运行 npm run build（产出 dist/）再启动服务。');
          return;
        }
        sendText(res, 404, 'Not Found');
        return;
      }
    }
    const ext = path.extname(target).toLowerCase();
    const body = await readFile(target);
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  } catch {
    sendText(res, 500, 'Internal Server Error');
  }
}

export function createRoomServer(opts?: RoomServerOptions): RoomServerHandle {
  const o = opts || {};
  const staticDir = o.staticDir || defaultStaticDir;
  const wsPath = o.wsPath || '/ws';
  const manager = new RoomManager(o);

  const sockets = new Set<{ destroy(): void }>();
  const wsConns = new Set<WsConnection>();
  const sweepMs = o.sweepIntervalMs != null ? o.sweepIntervalMs : 60_000;
  const heartbeatMs = o.heartbeatMs != null ? o.heartbeatMs : 30_000;

  const server = createServer((req, res) => {
    const url = req.url || '/';
    if (url === wsPath || url.startsWith(wsPath + '?')) {
      // 非升级请求打到 WS 入口：明确告知需要 Upgrade
      sendJson(res, 426, { ok: false, error: 'WebSocket endpoint: 请用 ws:// 连接' });
      return;
    }
    if (url === '/api/health' || url.startsWith('/api/health?')) {
      sendJson(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        rooms: manager.roomCount,
        uptimeMs: Math.round(process.uptime() * 1000),
      });
      return;
    }
    void serveStatic(staticDir, req, res);
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = (req.url || '').split('?')[0];
    if (url !== wsPath) {
      try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }
    if (!isValidHandshake(req)) {
      try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] || '');
    try {
      socket.write(handshakeResponse(key));
    } catch {
      socket.destroy();
      return;
    }
    if (head && head.length) socket.unshift(head);

    type Conn = WsConnection & { __attached?: boolean };
    const ws: Conn = new WsConnection(socket, {
      onMessage(text: string): void {
        if (!ws.__attached) { ws.__attached = true; manager.attach(ws); }
        manager.handleText(ws, text);
      },
      onClose(): void {
        wsConns.delete(ws);
        if (ws.__attached) { manager.handleClose(ws); manager.detach(ws); }
      },
      onError(err: Error): void {
        void err;
      },
    }, { heartbeatMs });
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    wsConns.add(ws);
    // 先 attach：这样即使客户端第一条消息之前就断开，handleClose 也能处理（未绑定时无操作）
    ws.__attached = true;
    manager.attach(ws);
  });

  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (sweepMs > 0) {
    sweepTimer = setInterval(() => {
      try { manager.sweepIdle(); } catch { /* ignore */ }
    }, sweepMs);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  }

  const close = async (): Promise<void> => {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    for (const ws of [...wsConns]) { try { ws.destroy(); } catch { /* ignore */ } }
    wsConns.clear();
    manager.dispose();
    for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
    sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    manager,
    port(): number {
      const addr = server.address();
      return addr && typeof addr === 'object' ? addr.port : 0;
    },
    host(): string {
      return o.host || '127.0.0.1';
    },
    close,
  };
}

/** 启动并在随机端口/指定端口监听。 */
export function startRoomServer(opts?: RoomServerOptions): Promise<RoomServerHandle & { url: string; wsUrl: string }> {
  const handle = createRoomServer(opts);
  const port = opts && opts.port != null ? opts.port : 8787;
  const host = opts && opts.host ? opts.host : '127.0.0.1';
  return new Promise((resolve, reject) => {
    handle.server.once('error', reject);
    handle.server.listen(port, host, () => {
      handle.server.removeListener('error', reject);
      const p = handle.port();
      const h = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      resolve({ ...handle, url: `http://${h}:${p}`, wsUrl: `ws://${h}:${p}/ws` });
    });
  });
}
