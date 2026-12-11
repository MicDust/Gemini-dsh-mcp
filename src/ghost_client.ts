import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Stream } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { BridgeError } from "./common.js";
import { ghostSettings, validateGhostBinaryPath } from "./config_loader.js";
import { assertGhostToolContract, formatGhostSchemaSummary, sanitizeGhostResult } from "./ghost_policy.js";
import type { GhostCall, GhostResult, GhostToolMetadata } from "./ghost_policy.js";
import type { BridgeConfig, ConfigProvider } from "./types.js";

type GhostTransport = Transport & { pid?: number | null; stderr?: Stream | NodeJS.ReadableStream | null };
type McpClient = Pick<Client, "connect" | "listTools" | "callTool" | "close" | "getServerVersion"> & {
  onclose?: () => void;
  onerror?: (error: Error) => void;
};
export interface GhostClientDeps {
  createTransport?: (params: { command: string; args: string[]; env: Record<string, string>; cwd: string }) => GhostTransport;
  createClient?: () => McpClient;
  now?: () => number;
  killProcessTree?: (pid: number) => Promise<void>;
  onEvent?: (event: "ghost_start" | "ghost_stop", detail: { code: string; elapsedMs: number; reason?: string; serverVersion?: string }) => void;
}

interface Fingerprint { path: string; mtimeMs: number; size: number }
interface Session {
  client: McpClient;
  transport: GhostTransport;
  fingerprint: Fingerprint;
  controller: AbortController;
  tools: Map<string, GhostToolMetadata>;
  ready: boolean;
  exited: boolean;
  pid?: number;
  serverVersion?: string;
  detachStderr?: () => void;
  timeouts: number;
  closing?: Promise<void>;
}
interface Waiter {
  mutating: boolean;
  timer: ReturnType<typeof setTimeout>;
  start(): void;
  reject(error: BridgeError): void;
}

const timeoutError = () => new BridgeError("GHOST_TIMEOUT", "Ghost 操作超时；界面动作可能已部分生效，请先调用 dsh_ghost_see 查看当前窗口状态，切勿盲目重复执行。");
const exitedError = () => new BridgeError("GHOST_PROCESS_EXITED", "本机 Ghost 子进程的连接已断开。");
const busyError = () => new BridgeError("GHOST_BUSY", "Ghost 调用正在排队或已达并发上限，请稍后再试。");
const disabledError = () => new BridgeError("GHOST_DISABLED", "Ghost 桌面工具当前未启用。");
const actDisabledError = () => new BridgeError("GHOST_ACT_DISABLED", "Ghost 桌面交互当前未启用。");

function fingerprint(config: BridgeConfig): Fingerprint {
  const binary = validateGhostBinaryPath(ghostSettings(config).binary, {
    projectRoot: config.projectRoot, allowedWorkspaces: config.allowed_workspaces, worktreeRoot: config.isolation.worktree_root
  });
  let stats: fs.Stats;
  try { stats = fs.statSync(binary); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new BridgeError("GHOST_NOT_INSTALLED", "本机未找到 Ghost MCP 可执行文件，请检查 config.yaml 的 ghost.binary 路径。");
    }
    throw new BridgeError("GHOST_BINARY_INVALID", "无法读取 Ghost 可执行文件，请检查本机权限和配置路径。");
  }
  if (!stats.isFile()) throw new BridgeError("GHOST_BINARY_INVALID", "Ghost 路径必须指向普通可执行文件。");
  return { path: binary, mtimeMs: stats.mtimeMs, size: stats.size };
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
function forceKill(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    if (processAlive(pid)) process.kill(pid, "SIGKILL");
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, error => {
      if (error && processAlive(pid)) reject(error);
      else resolve();
    });
  });
}
function codeOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}
function isConnectionClosed(error: unknown): boolean {
  return codeOf(error) === ErrorCode.ConnectionClosed
    || (error instanceof Error && /not connected|connection closed|transport closed|EPIPE|ERR_STREAM_DESTROYED/i.test(error.message));
}
async function waitFor<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([operation, interrupted]); }
  finally { signal.removeEventListener("abort", abort); }
}

export class GhostClient {
  private readonly shutdown = new AbortController();
  private readonly interval: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly sendAttempt = new AsyncLocalStorage<{ sent: boolean }>();
  private readonly queue: Waiter[] = [];
  private session?: Session;
  private connecting?: Promise<Session>;
  private retiring?: Promise<void>;
  private activeReads = 0;
  private activeWrites = 0;
  private activeStops = 0;
  private lastActivity = 0;
  private failures: number[] = [];
  private unavailableUntil = 0;

  constructor(private readonly getConfig: ConfigProvider, private readonly deps: GhostClientDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.interval = setInterval(() => {
      void this.reconcile().catch(() => console.warn("Ghost 巡检回收失败，请检查本机 Ghost 进程状态。"));
    }, 15_000).unref();
  }

  stopAccepting(): void {
    if (this.shutdown.signal.aborted) return;
    clearInterval(this.interval);
    this.shutdown.abort(exitedError());
    for (const waiter of this.queue.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(exitedError());
    }
  }

  private emit(event: "ghost_start" | "ghost_stop", detail: Parameters<NonNullable<GhostClientDeps["onEvent"]>>[1]): void {
    try { this.deps.onEvent?.(event, detail); }
    catch { console.warn("Ghost 进程事件记录失败。"); }
  }

  private checkActive(mutating: boolean): BridgeConfig {
    if (this.shutdown.signal.aborted) throw exitedError();
    const config = this.getConfig(), settings = ghostSettings(config);
    if (!settings.enabled) throw disabledError();
    if (mutating && !settings.allow_actions) throw actDisabledError();
    return config;
  }

  private noteStartupFailure(): void {
    const now = this.now();
    this.failures = this.failures.filter(time => now - time < 60_000);
    this.failures.push(now);
    if (this.failures.length >= 3) {
      this.unavailableUntil = now + 30_000;
      this.failures = [];
    }
  }

  private async start(): Promise<Session> {
    const config = this.checkActive(false);
    const settings = ghostSettings(config), file = fingerprint(config), start = this.now();
    const params = { command: file.path, args: [], env: { GHOST_SHELL: "off", GHOST_FOCUS_POLICY: "background" }, cwd: path.dirname(file.path) };
    let session: Session | undefined;
    try {
      const client = this.deps.createClient?.() ?? new Client({ name: "gemini-dsh-bridge", version: "0.1.0" });
      const transport = this.deps.createTransport?.(params) ?? new StdioClientTransport({ ...params, stderr: "pipe" });
      const owned: Session = {
        client, transport, fingerprint: file, controller: new AbortController(),
        tools: new Map(), ready: false, exited: false, timeouts: 0
      };
      session = owned;
      this.session = owned;
      // SDK 的 onclose 会拒绝在途请求。发送已完成的标记可以区分断线重连与操作已交付后的失败。
      const send = transport.send.bind(transport);
      transport.send = async (message, options) => {
        const attempt = this.sendAttempt.getStore();
        await send(message, options);
        if (attempt && "method" in message && message.method === "tools/call") attempt.sent = true;
      };
      let stderr: Stream | NodeJS.ReadableStream | undefined, stderrOffset = 0;
      const stderrTail = Buffer.alloc(4096);
      const drain = (chunk: Buffer | string) => {
        const bytes = (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)).subarray(-stderrTail.length);
        const first = Math.min(bytes.length, stderrTail.length - stderrOffset);
        bytes.copy(stderrTail, stderrOffset, 0, first);
        bytes.copy(stderrTail, 0, first);
        stderrOffset = (stderrOffset + bytes.length) % stderrTail.length;
      };
      const attachStderr = () => {
        const current = transport.stderr;
        if (!stderr && current) {
          stderr = current;
          current.on("data", drain);
        }
      };
      owned.detachStderr = () => {
        stderr?.removeListener("data", drain);
        stderrTail.fill(0);
      };
      client.onclose = () => {
        owned.exited = true;
        if (this.session === owned) {
          void this.closeSession(owned, "连接断开").catch(() => console.warn("Ghost 连接断开后回收失败。"));
        }
      };
      client.onerror = () => { /* 各请求返回经桥接清洗的错误，子进程诊断留在有界内存中。 */ };
      attachStderr();
      const signal = AbortSignal.any([this.shutdown.signal, owned.controller.signal, AbortSignal.timeout(settings.call_timeout_ms)]);
      const connect = client.connect(transport, { signal, timeout: settings.call_timeout_ms });
      owned.pid = transport.pid ?? undefined;
      attachStderr();
      await waitFor(connect, signal);
      signal.throwIfAborted();
      owned.pid = transport.pid ?? owned.pid;
      attachStderr();
      let cursor: string | undefined, pages = 0;
      const seen = new Set<string>();
      do {
        if (++pages > 10) throw new Error("Ghost 工具列表分页超出上限。");
        const page = await waitFor(client.listTools(cursor ? { cursor } : undefined, { signal, timeout: settings.call_timeout_ms }), signal);
        signal.throwIfAborted();
        for (const tool of page.tools) owned.tools.set(tool.name, tool);
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("Ghost 工具列表返回重复游标。");
        if (cursor) seen.add(cursor);
      } while (cursor);
      signal.throwIfAborted();
      const version = client.getServerVersion()?.version;
      owned.serverVersion = version && /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : undefined;
      owned.ready = true;
      this.lastActivity = this.now();
      this.failures = [];
      this.emit("ghost_start", { code: "OK", elapsedMs: this.now() - start, serverVersion: owned.serverVersion });
      return owned;
    } catch {
      const intentionallyStopped = session?.controller.signal.aborted && !session.exited;
      if (session) {
        try { await this.closeSession(session, "握手失败"); }
        catch (error) {
          if (!this.shutdown.signal.aborted) this.noteStartupFailure();
          throw error;
        }
      }
      if (this.shutdown.signal.aborted || intentionallyStopped) throw exitedError();
      this.noteStartupFailure();
      this.emit("ghost_start", { code: "GHOST_UNAVAILABLE", elapsedMs: this.now() - start, reason: "握手失败" });
      throw new BridgeError("GHOST_UNAVAILABLE", "无法与本机 Ghost 建立连接，请检查安装状态后重试。");
    }
  }

  private async connection(): Promise<Session> {
    if (this.retiring) await this.retiring;
    if (this.shutdown.signal.aborted) throw exitedError();
    if (this.session?.ready && !this.session.exited) return this.session;
    if (this.connecting) return this.connecting;
    if (this.now() < this.unavailableUntil) {
      throw new BridgeError("GHOST_UNAVAILABLE", "Ghost 服务近期连续启动失败已触发短暂熔断，请检查本机 Ghost 安装状态后稍后重试。");
    }
    const connecting = this.start();
    this.connecting = connecting;
    try { return await connecting; }
    finally { if (this.connecting === connecting) this.connecting = undefined; }
  }

  private get inUse(): number { return this.activeReads + this.activeWrites + this.activeStops; }
  private canStart(mutating: boolean): boolean {
    return mutating ? this.activeWrites < 1 : this.activeReads < 2;
  }
  private occupy(mutating: boolean): () => void {
    if (mutating) this.activeWrites++;
    else this.activeReads++;
    return () => {
      if (mutating) this.activeWrites--;
      else this.activeReads--;
      this.lastActivity = this.now();
      for (let position = 0; position < this.queue.length;) {
        const waiter = this.queue[position];
        if (!this.canStart(waiter.mutating)) { position++; continue; }
        this.queue.splice(position, 1);
        clearTimeout(waiter.timer);
        waiter.start();
      }
    };
  }
  private async reserve(mutating: boolean, deadlineMs: number): Promise<() => void> {
    if (this.shutdown.signal.aborted) throw exitedError();
    if (this.inUse + this.queue.length >= 8) throw busyError();
    if (this.canStart(mutating)) return this.occupy(mutating);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        mutating,
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index !== -1) this.queue.splice(index, 1);
          reject(busyError());
        }, mutating ? Math.min(10_000, deadlineMs) : deadlineMs),
        start: () => resolve(this.occupy(mutating)),
        reject
      };
      this.queue.push(waiter);
    });
  }

  async call(call: GhostCall, includeImages = true, checkWrite?: () => void): Promise<GhostResult> {
    if (call.tool === "ghost_stop") return this.stop(call, includeImages);
    checkWrite?.();
    const settings = ghostSettings(this.checkActive(call.mutating));
    const deadlineAt = performance.now() + settings.call_timeout_ms;
    const remainingMs = (): number => {
      const left = Math.ceil(deadlineAt - performance.now());
      if (left <= 0) throw timeoutError();
      return left;
    };
    const release = await this.reserve(call.mutating, remainingMs());
    try {
      for (let attempt = 0; ; attempt++) {
        checkWrite?.();
        this.checkActive(call.mutating);
        let session: Session;
        try {
          session = await waitFor(this.connection(), AbortSignal.timeout(remainingMs()));
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          throw timeoutError();
        }
        checkWrite?.();
        const current = ghostSettings(this.checkActive(call.mutating));
        if (call.localSchema && !session.exited && !session.controller.signal.aborted) {
          return sanitizeGhostResult({ content: [{ type: "text", text: formatGhostSchemaSummary(session.tools) }] }, false, current.max_image_kb);
        }
        const delivery = { sent: false };
        try {
          return await this.send(session, call, includeImages, Math.min(current.call_timeout_ms, remainingMs()), current.max_image_kb, delivery);
        } catch (error) {
          if (attempt > 0 || call.mutating || delivery.sent || this.shutdown.signal.aborted
            || !(error instanceof BridgeError && error.code === "GHOST_PROCESS_EXITED")) throw error;
          await this.closeSession(session, "只读请求发送前断线");
        }
      }
    } finally { release(); }
  }

  private async stop(call: GhostCall, includeImages: boolean): Promise<GhostResult> {
    if (this.shutdown.signal.aborted) throw exitedError();
    const current = ghostSettings(this.getConfig());
    const idleReply = () => sanitizeGhostResult({ content: [{ type: "text", text: "当前没有运行中的 Ghost 子进程。" }] }, false, current.max_image_kb);
    const session = this.session;
    if (!session || session.exited || (!session.ready && !session.pid && !session.transport.pid)) {
      return idleReply();
    }
    this.activeStops++;
    try {
      if (!session.ready && this.connecting) {
        try { await this.connecting; } catch { return idleReply(); }
      }
      if (session.exited || !session.ready) return idleReply();
      return await this.send(session, { ...call, args: { scope: "process" } }, includeImages, current.call_timeout_ms, current.max_image_kb, { sent: false });
    } finally {
      this.activeStops--;
      this.lastActivity = this.now();
    }
  }

  private async send(session: Session, call: GhostCall, includeImages: boolean, deadlineMs: number, maxImageKb: number, delivery: { sent: boolean }): Promise<GhostResult> {
    if (session.exited || session.controller.signal.aborted || this.shutdown.signal.aborted) throw exitedError();
    assertGhostToolContract(call, session.tools.get(call.tool));
    const timeout = AbortSignal.timeout(deadlineMs);
    const signal = AbortSignal.any([this.shutdown.signal, session.controller.signal, timeout]);
    let result: unknown;
    try {
      const operation = this.sendAttempt.run(delivery, () => session.client.callTool({ name: call.tool, arguments: call.args }, undefined, { signal, timeout: deadlineMs }));
      result = await waitFor(operation, signal);
    } catch (error) {
      if (session.exited || session.controller.signal.aborted || this.shutdown.signal.aborted || isConnectionClosed(error)) {
        throw exitedError();
      }
      if (timeout.aborted || codeOf(error) === ErrorCode.RequestTimeout) {
        if (++session.timeouts >= 2) {
          try { await this.closeSession(session, "连续调用超时"); }
          catch { console.warn("Ghost 连续超时后未能回收子进程，请检查本机进程状态。"); }
        }
        throw timeoutError();
      }
      session.timeouts = 0;
      throw new BridgeError("GHOST_TOOL_FAILED", "本机 Ghost 调用失败，请检查实际窗口状态。");
    }
    session.timeouts = 0;
    return sanitizeGhostResult(result, includeImages, maxImageKb);
  }

  async reconcile(): Promise<void> {
    if (this.shutdown.signal.aborted || !this.session) return;
    const session = this.session, config = this.getConfig(), settings = ghostSettings(config);
    let changed = !settings.enabled;
    if (!changed) {
      try {
        const current = fingerprint(config), prior = session.fingerprint;
        changed = current.path !== prior.path || current.mtimeMs !== prior.mtimeMs || current.size !== prior.size;
      } catch { changed = true; }
    }
    const idle = session.ready && settings.idle_shutdown_minutes > 0 && this.inUse === 0 && !this.queue.length
      && this.now() - this.lastActivity >= settings.idle_shutdown_minutes * 60_000;
    if (changed || idle) await this.close("reconcile");
  }

  async close(reason: string): Promise<void> {
    if (reason === "dispose") this.stopAccepting();
    if (this.session) await this.closeSession(this.session, reason);
    else if (this.retiring) await this.retiring;
    if (this.connecting) await this.connecting.catch(() => undefined);
  }

  private closeSession(session: Session, reason: string): Promise<void> {
    if (session.closing) return session.closing;
    const start = this.now(), pid = session.transport.pid ?? session.pid;
    if (this.session === session) this.session = undefined;
    const closing = Promise.resolve().then(async () => {
      session.controller.abort(exitedError());
      let timer: ReturnType<typeof setTimeout> | undefined;
      let graceful = false;
      try {
        graceful = await Promise.race([
          (async () => {
            try { await session.client.close(); }
            finally { await session.transport.close(); }
            return true;
          })(),
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 3000); })
        ]);
      } catch {
        graceful = false;
      } finally {
        clearTimeout(timer);
      }
      try {
        if (pid && (!graceful || processAlive(pid))) await (this.deps.killProcessTree ?? forceKill)(pid);
        this.emit("ghost_stop", { code: !graceful && !pid ? "GHOST_UNAVAILABLE" : "OK", elapsedMs: this.now() - start, reason, serverVersion: session.serverVersion });
      } catch {
        this.emit("ghost_stop", { code: "GHOST_UNAVAILABLE", elapsedMs: this.now() - start, reason, serverVersion: session.serverVersion });
        throw new BridgeError("GHOST_UNAVAILABLE", "未能回收本机 Ghost 子进程，请检查本机进程状态。");
      } finally {
        session.detachStderr?.();
      }
    });
    session.closing = closing;
    this.retiring = closing;
    void closing.finally(() => { if (this.retiring === closing) this.retiring = undefined; }).catch(() => undefined);
    return closing;
  }
}
