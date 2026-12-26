import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { BridgeError, capOutput, KeyedQueue, redact } from "./common.js";
import { mcpGatewaySettings, validateExternalBinaryPath } from "./config_loader.js";
import { sanitizeGhostResult, type GhostToolMetadata } from "./ghost_policy.js";
import type { BridgeConfig, ConfigProvider, McpServerConfig, ToolContentBlock } from "./types.js";

const STRIPPED_ENV_KEYS = new Set([
  "ADMIN_APPROVAL_SECRET",
  "OAUTH_CLIENT_SECRET",
  "OAUTH_CLIENT_ID",
  "STATIC_BEARER_TOKEN",
  "AUTH_MODE",
  "PUBLIC_BASE_URL",
  "BRIDGE_HOST",
  "BRIDGE_PORT"
]);

type McpTransport = Transport & { pid?: number | null };
type McpClientLike = Pick<Client, "connect" | "listTools" | "callTool" | "close" | "getServerVersion"> & {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  setNotificationHandler?: Client["setNotificationHandler"];
};

interface ManagedSession {
  readonly serverName: string;
  readonly signature: string;
  readonly client: McpClientLike;
  readonly transport: McpTransport;
  readonly tools: Map<string, GhostToolMetadata>;
  toolsDirty: boolean;
  toolsEpoch: number;
  refreshing?: Promise<void>;
  freshFromConnect: boolean;
  serverVersion?: string;
  lastActivity: number;
  exited: boolean;
  pid?: number;
  closing?: Promise<void>;
}

export interface McpGatewayDeps {
  createClient?: () => McpClientLike;
  createTransport?: (serverName: string, cfg: McpServerConfig, env: Record<string, string>) => McpTransport;
  now?: () => number;
  killProcessTree?: (pid: number) => Promise<void>;
}

function forceKillTree(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try { process.kill(pid, "SIGKILL"); } catch { /* 进程已退出 */ }
    return Promise.resolve();
  }
  return new Promise(resolve => {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, () => resolve());
  });
}

function buildServerEnv(srv: McpServerConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "PATH", "Path", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATHEXT"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  for (const key of srv.env_from) {
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase()) || key.toUpperCase().startsWith("DSH_")) continue;
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

function serverSignature(srv: McpServerConfig): string {
  return JSON.stringify({
    enabled: srv.enabled,
    transport: srv.transport,
    command: srv.command,
    args: srv.args,
    env_from: srv.env_from,
    url: srv.url,
    allow_remote_http: srv.allow_remote_http
  });
}

function parseJsonArgs(raw?: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  if (Buffer.byteLength(raw) > 64 * 1024) {
    throw new BridgeError("MCP_ARGUMENT_INVALID", "外部 MCP arguments_json 超过 64KB 上限。");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new BridgeError("MCP_ARGUMENT_INVALID", "外部 MCP arguments_json 不是合法 JSON。"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError("MCP_ARGUMENT_INVALID", "外部 MCP arguments_json 必须是 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
}

function isReadAllowed(srv: McpServerConfig, toolName: string, meta: GhostToolMetadata): { ok: boolean; reason?: string } {
  if (srv.allow_write.includes(toolName)) {
    return { ok: false, reason: `工具 "${toolName}" 位于 allow_write 写白名单中，拒绝通过只读通道执行。` };
  }
  const explicit = srv.allow_read.includes(toolName);
  const wildcard = srv.allow_read.includes("*");
  if (!explicit && !wildcard) {
    return { ok: false, reason: `工具 "${toolName}" 不在 allow_read 白名单中；若为写工具请改用 dsh_mcp_act。` };
  }
  if (meta.annotations?.readOnlyHint !== true || meta.annotations?.destructiveHint === true) {
    return { ok: false, reason: `检测到工具 "${toolName}" 未满足严格只读契约（须声明 readOnlyHint: true 且不得为 destructiveHint: true），已拒绝静默执行。` };
  }
  return { ok: true };
}

function remainingMs(deadlineAt: number): number {
  const remaining = deadlineAt - performance.now();
  if (remaining <= 0) throw new BridgeError("MCP_CALL_FAILED", "外部 MCP 请求已超过总时限。");
  return Math.ceil(remaining);
}

async function withinDeadline<T>(deadlineAt: number, run: (options: { signal: AbortSignal; timeout: number }) => Promise<T>): Promise<T> {
  const timeout = remainingMs(deadlineAt);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new BridgeError("MCP_CALL_FAILED", "外部 MCP 请求已超过总时限。");
      reject(error);
      controller.abort(error);
    }, timeout);
  });
  try {
    const result = await Promise.race([run({ signal: controller.signal, timeout }), expiry]);
    remainingMs(deadlineAt);
    return result;
  }
  finally { clearTimeout(timer); }
}

async function fetchAllTools(client: McpClientLike, deadlineAt: number): Promise<Map<string, GhostToolMetadata>> {
  const result = new Map<string, GhostToolMetadata>();
  let cursor: string | undefined;
  let pages = 0;
  const seen = new Set<string>();
  do {
    if (++pages > 10) break;
    const page = await withinDeadline(deadlineAt, options => client.listTools(cursor ? { cursor } : undefined, options));
    for (const tool of page.tools) result.set(tool.name, tool);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return result;
}

export class McpGateway {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly serverLocks = new KeyedQueue();
  private readonly connecting = new Set<string>();
  private readonly now: () => number;
  private readonly interval: ReturnType<typeof setInterval>;
  private closing = false;

  constructor(private readonly getConfig: ConfigProvider, private readonly deps: McpGatewayDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.interval = setInterval(() => {
      void this.reconcile().catch(() => console.warn("外部 MCP 网关空闲回收检查失败。"));
    }, 15_000).unref();
  }

  private requireServer(config: BridgeConfig, serverName: string): McpServerConfig {
    const settings = mcpGatewaySettings(config);
    if (!settings.enabled) {
      throw new BridgeError("MCP_GATEWAY_DISABLED", "外部 MCP 网关未启用；请在 config.yaml 设置 mcp_gateway.enabled: true。");
    }
    const srv = settings.servers[serverName];
    if (!srv || !Object.hasOwn(settings.servers, serverName) || !srv.enabled) {
      throw new BridgeError("MCP_SERVER_NOT_FOUND", `外部 MCP 服务 "${serverName}" 未配置或已禁用。`);
    }
    return srv;
  }

  private assertCurrentSignature(serverName: string, signature: string): McpServerConfig {
    const srv = this.requireServer(this.getConfig(), serverName);
    if (serverSignature(srv) !== signature) {
      throw new BridgeError("MCP_CONFIG_CHANGED", `外部 MCP 服务 "${serverName}" 配置已变更，请重试。`);
    }
    return srv;
  }

  private async ensureSession(config: BridgeConfig, serverName: string, deadlineAt: number): Promise<ManagedSession> {
    const signature = serverSignature(this.requireServer(config, serverName));
    return withinDeadline(deadlineAt, ({ timeout }) => this.serverLocks.run(serverName, async () => {
      if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "桥接服务正在关闭。");
      remainingMs(deadlineAt);
      const srv = this.assertCurrentSignature(serverName, signature);
      const existing = this.sessions.get(serverName);
      if (existing && !existing.exited && existing.signature === signature) {
        existing.lastActivity = this.now();
        return existing;
      }
      this.connecting.add(serverName);
      try {
        if (existing) await this.closeSession(existing);
        if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "桥接服务正在关闭。");
        remainingMs(deadlineAt);
        this.assertCurrentSignature(serverName, signature);
        return await this.connectSession(this.getConfig(), serverName, srv, signature, deadlineAt);
      } finally {
        this.connecting.delete(serverName);
      }
    }, timeout));
  }

  private async connectSession(config: BridgeConfig, serverName: string, srv: McpServerConfig, signature: string, deadlineAt: number): Promise<ManagedSession> {
    const client = this.deps.createClient?.() ?? new Client({ name: "gemini-dsh-bridge-gateway", version: "0.2.0" });
    let transport: McpTransport;
    if (srv.transport === "stdio") {
      const physical = validateExternalBinaryPath(
        srv.command!,
        { projectRoot: config.projectRoot, allowedWorkspaces: config.allowed_workspaces, worktreeRoot: config.isolation.worktree_root },
        [".exe"],
        "MCP",
        `外部 MCP(${serverName})`
      );
      if (!fs.existsSync(physical) || !fs.statSync(physical).isFile()) {
        throw new BridgeError("MCP_BINARY_MISSING", `未找到外部 MCP 可执行文件：${serverName}`);
      }
      const env = buildServerEnv(srv);
      transport = this.deps.createTransport?.(serverName, srv, env) ?? new StdioClientTransport({
        command: physical,
        args: [...srv.args],
        env,
        cwd: path.dirname(physical),
        stderr: "pipe"
      });
    } else {
      const env = buildServerEnv(srv);
      transport = this.deps.createTransport?.(serverName, srv, env) ?? new StreamableHTTPClientTransport(new URL(srv.url!));
    }
    const owned: ManagedSession = {
      serverName,
      signature,
      client,
      transport,
      tools: new Map(),
      toolsDirty: true,
      toolsEpoch: 0,
      freshFromConnect: false,
      lastActivity: this.now(),
      exited: false
    };
    try {
      client.onclose = () => {
        owned.exited = true;
        if (!owned.closing && this.sessions.get(serverName) === owned) this.sessions.delete(serverName);
      };
      client.onerror = () => { /* 各调用自行返回清洗后的错误 */ };
      client.setNotificationHandler?.(ToolListChangedNotificationSchema, () => {
        owned.toolsDirty = true;
        owned.freshFromConnect = false;
        owned.toolsEpoch++;
      });
      await withinDeadline(deadlineAt, options => client.connect(transport, options));
      owned.pid = transport.pid ?? undefined;
      await this.refreshToolsIfNeeded(owned, deadlineAt, false);
      owned.freshFromConnect = !owned.toolsDirty;
      const version = client.getServerVersion()?.version;
      if (version && /^[0-9A-Za-z.+-]{1,64}$/.test(version)) owned.serverVersion = version;
      if (this.closing) {
        throw new BridgeError("BRIDGE_CLOSING", "桥接服务正在关闭。");
      }
      this.assertCurrentSignature(serverName, signature);
      if (owned.exited) throw new BridgeError("MCP_CONNECT_FAILED", `外部 MCP 服务 "${serverName}" 在握手期间已断开。`);
      remainingMs(deadlineAt);
      owned.lastActivity = this.now();
      this.sessions.set(serverName, owned);
      return owned;
    } catch (error) {
      await this.closeSession(owned);
      if (error instanceof BridgeError) throw error;
      throw new BridgeError("MCP_CONNECT_FAILED", `无法连接外部 MCP 服务 "${serverName}"，请检查本机配置与进程状态。`);
    }
  }

  private async refreshToolsIfNeeded(session: ManagedSession, deadlineAt: number, force: boolean): Promise<void> {
    while (force || session.toolsDirty || session.refreshing) {
      remainingMs(deadlineAt);
      if (!session.refreshing) {
        session.toolsDirty = true;
        session.freshFromConnect = false;
        const startEpoch = session.toolsEpoch;
        session.refreshing = fetchAllTools(session.client, deadlineAt).then(tools => {
          if (session.toolsEpoch !== startEpoch) return;
          session.tools.clear();
          for (const [name, meta] of tools) session.tools.set(name, meta);
          session.toolsDirty = false;
        }).catch(() => {
          throw new BridgeError("MCP_CALL_FAILED", `刷新外部 MCP "${session.serverName}" 工具列表失败，已拒绝继续使用过期缓存。`);
        }).finally(() => { session.refreshing = undefined; });
      }
      const refreshing = session.refreshing;
      await withinDeadline(deadlineAt, () => refreshing);
      force = false;
    }
  }

  private requireCurrentTools(config: BridgeConfig, session: ManagedSession): McpServerConfig {
    if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "桥接服务正在关闭。");
    const srv = this.requireServer(config, session.serverName);
    if (serverSignature(srv) !== session.signature || session.exited || this.sessions.get(session.serverName) !== session) {
      throw new BridgeError("MCP_CONFIG_CHANGED", `外部 MCP 服务 "${session.serverName}" 配置或连接已变化，请重试。`);
    }
    if (session.toolsDirty) {
      throw new BridgeError("MCP_CALL_FAILED", `外部 MCP "${session.serverName}" 的工具列表刚刚变化，请重试。`);
    }
    return srv;
  }

  manifest(config: BridgeConfig, serverFilter?: string): string {
    const settings = mcpGatewaySettings(config);
    if (!settings.enabled) {
      throw new BridgeError("MCP_GATEWAY_DISABLED", "外部 MCP 网关未启用；请在 config.yaml 设置 mcp_gateway.enabled: true。");
    }
    const entries = Object.entries(settings.servers)
      .filter(([name]) => !serverFilter || name === serverFilter)
      .map(([name, srv]) => {
        const live = this.sessions.get(name);
        return {
          server: name,
          enabled: srv.enabled,
          transport: srv.transport,
          connected: Boolean(live && !live.exited),
          ...(srv.description ? { description: srv.description } : {}),
          allow_read: srv.allow_read,
          allow_write: srv.allow_write,
          discovered_tools: live ? [...live.tools.keys()].slice(0, 64) : []
        };
      });
    return JSON.stringify({
      allow_actions: settings.allow_actions,
      servers: entries
    }, null, 2);
  }

  async describe(config: BridgeConfig, serverName: string, toolName?: string): Promise<string> {
    const deadlineAt = performance.now() + mcpGatewaySettings(config).call_timeout_ms;
    const session = await this.ensureSession(config, serverName, deadlineAt);
    await this.refreshToolsIfNeeded(session, deadlineAt, false);
    const srv = this.requireCurrentTools(this.getConfig(), session);
    const formatTool = (meta: GhostToolMetadata) => {
      const readCheck = isReadAllowed(srv, meta.name, meta);
      const writeAllowed = srv.allow_write.includes(meta.name);
      return {
        name: meta.name,
        readOnlyHint: meta.annotations?.readOnlyHint ?? null,
        channel: readCheck.ok ? "dsh_mcp" : writeAllowed ? "dsh_mcp_act" : "blocked",
        inputSchema: meta.inputSchema ?? {}
      };
    };
    if (toolName) {
      const meta = session.tools.get(toolName);
      if (!meta) throw new BridgeError("MCP_TOOL_NOT_FOUND", `外部 MCP "${serverName}" 未提供工具 "${toolName}"。`);
      return capOutput(redact(JSON.stringify(formatTool(meta), null, 2)), "工具 schema 过长已截断。");
    }
    return capOutput(redact(JSON.stringify({
      server: serverName,
      version: session.serverVersion ?? null,
      tools: [...session.tools.values()].map(formatTool)
    }, null, 2)), "请传入 tool 指定单个工具查看完整 schema。");
  }

  async callTool(
    config: BridgeConfig,
    mode: "read" | "write",
    serverName: string,
    toolName: string,
    argumentsJson?: string,
    includeImages = true,
    checkWrite?: () => void
  ): Promise<{ content: ToolContentBlock[]; auditExtra: Record<string, string | number | boolean> }> {
    const initialSettings = mcpGatewaySettings(config);
    const deadlineAt = performance.now() + initialSettings.call_timeout_ms;
    this.requireServer(config, serverName);
    if (mode === "write") {
      checkWrite?.();
      if (!initialSettings.allow_actions) {
        throw new BridgeError("MCP_ACT_DISABLED", "外部 MCP 写通道当前已关闭；请在 config.yaml 设置 mcp_gateway.allow_actions: true。");
      }
    }
    const args = parseJsonArgs(argumentsJson);
    const session = await this.ensureSession(config, serverName, deadlineAt);
    await this.refreshToolsIfNeeded(session, deadlineAt, mode === "read" && !session.freshFromConnect);
    // 最后一次异步等待后复核权限和清单，校验与发起调用之间不再让出执行权。
    if (mode === "write") checkWrite?.();
    const latestConfig = this.getConfig();
    const settings = mcpGatewaySettings(latestConfig);
    const srv = this.requireCurrentTools(latestConfig, session);
    if (mode === "write" && !settings.allow_actions) {
      throw new BridgeError("MCP_ACT_DISABLED", "外部 MCP 写通道当前已关闭；请在 config.yaml 设置 mcp_gateway.allow_actions: true。");
    }
    session.freshFromConnect = false;
    const meta = session.tools.get(toolName);
    if (!meta) {
      throw new BridgeError("MCP_TOOL_NOT_FOUND", `外部 MCP "${serverName}" 未提供工具 "${toolName}"。`);
    }
    if (mode === "read") {
      const check = isReadAllowed(srv, toolName, meta);
      if (!check.ok) throw new BridgeError("MCP_READONLY_DRIFT", check.reason!);
    } else if (!srv.allow_write.includes(toolName)) {
      throw new BridgeError("MCP_WRITE_FORBIDDEN", `工具 "${toolName}" 不在外部 MCP "${serverName}" 的 allow_write 白名单中。`);
    }
    let result: unknown;
    try {
      session.lastActivity = this.now();
      result = await withinDeadline(deadlineAt, options => session.client.callTool({ name: toolName, arguments: args }, undefined, options));
      session.lastActivity = this.now();
    } catch {
      throw new BridgeError("MCP_CALL_FAILED", `调用外部 MCP "${serverName}.${toolName}" 失败或超时。`);
    }
    const sanitized = sanitizeGhostResult(result, includeImages, settings.max_image_kb);
    return {
      content: sanitized.content,
      auditExtra: {
        mcp_server: serverName,
        mcp_tool: toolName,
        mcp_images: sanitized.auditExtra.ghost_images,
        mcp_truncated: sanitized.auditExtra.ghost_truncated
      }
    };
  }

  async stop(serverName?: string): Promise<string> {
    const names = serverName ? [serverName] : [...new Set([...this.sessions.keys(), ...this.connecting])];
    const stopped = await Promise.all(names.map(name => this.serverLocks.run(name, async () => {
      const session = this.sessions.get(name);
      if (!session) return undefined;
      await this.closeSession(session);
      return name;
    })));
    const targets = stopped.filter(name => name !== undefined);
    if (!targets.length) return serverName ? `外部 MCP "${serverName}" 当前未运行。` : "当前没有运行中的外部 MCP 会话。";
    return `已回收 ${targets.length} 个外部 MCP 会话（${targets.join("、")}）。`;
  }

  private closeSession(session: ManagedSession): Promise<void> {
    if (session.closing) return session.closing;
    const pid = session.transport.pid ?? session.pid;
    session.exited = true;
    const closing = Promise.resolve().then(async () => {
      let graceful = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            try { await session.client.close(); }
            finally { await session.transport.close(); }
            graceful = true;
          })(),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 2500); })
        ]);
      } catch {
        graceful = false;
      } finally {
        clearTimeout(timer);
      }
      if (pid && !graceful) {
        await (this.deps.killProcessTree ?? forceKillTree)(pid);
      }
    }).finally(() => {
      if (this.sessions.get(session.serverName) === session) this.sessions.delete(session.serverName);
    });
    session.closing = closing;
    return closing;
  }

  async reconcile(): Promise<void> {
    if (this.closing) return;
    await Promise.all([...this.sessions.keys()].map(name => this.serverLocks.run(name, async () => {
      const session = this.sessions.get(name);
      if (this.closing || !session) return;
      const settings = mcpGatewaySettings(this.getConfig());
      const srv = settings.servers[name];
      const invalid = !settings.enabled || !srv || !srv.enabled || serverSignature(srv) !== session.signature;
      const idle = settings.idle_shutdown_minutes > 0 && this.now() - session.lastActivity >= settings.idle_shutdown_minutes * 60_000;
      if (invalid || idle || session.exited) {
        await this.closeSession(session);
      }
    })));
  }

  async dispose(): Promise<void> {
    this.closing = true;
    clearInterval(this.interval);
    await this.stop();
  }
}
