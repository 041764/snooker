/* T11：工程未安装 @types/node（不新增 devDependencies），这里只给 server/* 实际用到的
   Node 内置模块与全局做最小声明，供 `npm run typecheck`（tsc --noEmit）使用；
   运行时由 Node 24 自身提供类型无关的实现。
   注意：本文件是「环境声明」（无顶层 import/export），否则 declare module 会变成模块增强而失效。 */

interface Buffer extends Uint8Array<ArrayBuffer> {
  toString(encoding?: string, start?: number, end?: number): string;
  readonly length: number;
  subarray(start?: number, end?: number): Buffer;
  copy(target: Uint8Array, targetStart?: number, start?: number, end?: number): number;
  readUInt16BE(offset?: number): number;
  readUInt32BE(offset?: number): number;
  writeUInt16BE(value: number, offset?: number): number;
  writeUInt32BE(value: number, offset?: number): number;
}
declare var Buffer: {
  from(input: string | Uint8Array | ArrayBuffer | readonly number[], encoding?: string): Buffer;
  alloc(size: number, fill?: number | string): Buffer;
  allocUnsafe(size: number): Buffer;
  concat(list: readonly Uint8Array[]): Buffer;
  byteLength(input: string | Uint8Array, encoding?: string): number;
  isBuffer(v: unknown): v is Buffer;
  new (size: number): Buffer;
};
declare var process: {
  version: string;
  env: Record<string, string | undefined>;
  uptime(): number;
  exit(code?: number): never;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
};
declare class TextDecoder {
  constructor(label?: string, opts?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(input?: ArrayBufferView): string;
}
declare function setInterval(handler: (...args: unknown[]) => void, timeout?: number): { unref?(): void };
declare function clearInterval(timeout: unknown): void;
declare function setTimeout(handler: (...args: unknown[]) => void, timeout?: number): { unref?(): void };
declare function clearTimeout(timeout: unknown): void;

declare module 'node:http' {
  export interface IncomingMessage {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    on(event: string, listener: (...args: any[]) => void): this;
  }
  export interface ServerResponse {
    writeHead(status: number, headers?: Record<string, string | number>): this;
    end(chunk?: string | Uint8Array): this;
  }
  export interface Socket {
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    write(chunk: string | Uint8Array): boolean;
    end(): this;
    destroy(): void;
    unshift(chunk: Buffer): void;
    destroyed: boolean;
  }
  export interface Server {
    listen(port: number, host?: string, cb?: () => void): this;
    close(cb?: () => void): this;
    address(): { port: number; address: string } | string | null;
    once(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    on(event: 'upgrade', listener: (req: IncomingMessage, socket: Socket, head: Buffer) => void): this;
    on(event: 'connection', listener: (socket: Socket) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}

declare module 'node:stream' {
  export interface Duplex {
    on(event: string, listener: (...args: any[]) => void): this;
    write(chunk: string | Uint8Array): boolean;
    end(): this;
    destroy(): void;
    unshift(chunk: Buffer): void;
    destroyed: boolean;
  }
}

declare module 'node:crypto' {
  export function randomBytes(size: number): Buffer;
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: 'base64' | 'hex'): string;
  }
  export function createHash(algorithm: string): Hash;
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function mkdtempSync(prefix: string): string;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
  export function mkdirSync(path: string, opts?: { recursive?: boolean }): void;
  export function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:events' {
  export class EventEmitter {
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: any[]): boolean;
  }
}

declare module 'node:fs/promises' {
  export interface Stats { isFile(): boolean; isDirectory(): boolean }
  export function readFile(path: string): Promise<Buffer>;
  export function stat(path: string): Promise<Stats>;
}

declare module 'node:path' {
  const p: {
    resolve(...parts: string[]): string;
    dirname(p: string): string;
    basename(p: string): string;
    extname(p: string): string;
    join(...parts: string[]): string;
    sep: string;
  };
  export default p;
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string;
  export function pathToFileURL(path: string): URL;
}

declare module 'node:module' {
  export type ResolveHook = (
    specifier: string,
    context: { parentURL?: string; conditions?: string[] },
    next: (s: string, c: unknown) => unknown,
  ) => unknown;
  export function registerHooks(hooks: { resolve?: ResolveHook }): void;
}
