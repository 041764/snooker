/* ════════════ T11 · 好友房服务入口（npm run server） ════════════
   启动：npm run server            → 默认 http://127.0.0.1:8787 （可用 PORT / HOST 覆盖）
         npm run build && npm run server  → 同端口同时托管 dist/ 站点（浏览器打开即是应用）
   Node 24 原生 strip-types 直接跑本 TS 文件；src/core 的无扩展名 import 由下方解析钩子补成 .ts
   （与 scripts/bench-ai.ts 同一做法，不新增 npm 依赖）。
   房间数据只在内存，重启即清。 */

import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../'))
      && context.parentURL
      && !/\.[a-z]+$/i.test(specifier)
    ) {
      const cand = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier + '.ts');
      if (existsSync(cand)) return { url: pathToFileURL(cand).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { startRoomServer } = await import(pathToFileURL(path.join(here, 'http.ts')).href);

const port = numberEnv('PORT', 8787);
const host = process.env.HOST || '127.0.0.1';
const idleRoomMin = numberEnv('IDLE_ROOM_MIN', 30);
const graceSec = numberEnv('DISCONNECT_GRACE_SEC', 75);

const srv = await startRoomServer({
  port,
  host,
  config: {
    idleRoomMs: idleRoomMin * 60 * 1000,
    disconnectGraceMs: graceSec * 1000,
  },
});

const distIndex = path.resolve(here, '..', 'dist', 'index.html');
// eslint-disable-next-line no-console
console.log(
  `[snooker] 好友房服务已启动：${srv.url}  （WebSocket ${srv.wsUrl}）\n`
  + `         房间空闲回收 ${idleRoomMin} 分钟 · 断线保留席位 ${graceSec} 秒 · 房间仅在内存，重启即清\n`
  + (existsSync(distIndex)
    ? '         已检测到 dist/：直接打开上面的地址即可进入好友房\n'
    : '         未找到 dist/：请先 npm run build，或只把它当纯 WS 服务端使用（/api/health 可探活）\n'),
);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  // eslint-disable-next-line no-console
  console.log('\n[snooker] 正在关闭服务…');
  await srv.close();
  process.exit(0);
};
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}
