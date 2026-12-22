import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { BridgeError, capOutput, redact } from "./common.js";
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
};

interface ManagedSession {
  readonly serverName: string;
  readonly signature: string;
  readonly client: McpClientLike;
  readonly transport: McpTransport;
  readonly tools: Map<string, GhostToolMetadata>;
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
  const explicit = srv.allow_read.includes(toolName);
  const wildcard = srv.allow_read.includes("*");
  if (!explicit && !wildcard) {
    return { ok: false, reason: `工具 "${toolName}" 不在 allow_read 白名单中；若为写工具请改用 dsh_mcp_act。` };
  }
  if (wildcard && !explicit && meta.annotations?.readOnlyHint !== true) {
    return { ok: false, reason: `工具 "${toolName}" 未声明 readOnlyHint: true，通配 allow_read 拒绝静默执行。` };
  }
  if (explicit && meta.annotations?.readOnlyHint === false) {
    return { ok: false, reason: `检测到工具 "${toolName}" 的只读契约发生漂移（上游声明 readOnlyHint: false），已拒绝静默执行。` };
  }
  return { ok: true };
}

export class McpGateway {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly connecting = new Map<string, Promise<ManagedSession>>();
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

  private async ensureSession(config: BridgeConfig, serverName: string): Promise<ManagedSession> {
    if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "桥接服务正在关闭。");
    const srv = this.requireServer(config, serverName);
    const sig = serverSignature(srv);
    const existing = this.sessions.get(serverName);
    if (existing && !existing.exited && existing.signature === sig) {
      existing.lastActivity = this.now();
      return existing;
    }
    if (existing) {
      await this.closeSession(existing);
    }
    const inflight = this.connecting.get(serverName);
    if (inflight) return inflight;

    const settings = mcpGatewaySettings(config);
    const task = (async (): Promise<ManagedSession> => {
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
      const client = this.deps.createClient?.() ?? new Client({ name: "gemini-dsh-bridge-gateway", version: "0.2.0" });
      const owned: ManagedSession = {
        serverName,
        signature: sig,
        client,
        transport,
        tools: new Map(),
        lastActivity: this.now(),
        exited: false
      };
      client.onclose = () => {
        owned.exited = true;
        if (this.sessions.get(serverName) === owned) this.sessions.delete(serverName);
      };
      client.onerror = () => { /* 各调用自行返回清洗后的错误 */ };
      const signal = AbortSignal.timeout(settings.call_timeout_ms);
      try {
        await client.connect(transport, { signal, timeout: settings.call_timeout_ms });
        owned.pid = transport.pid ?? undefined;
        let cursor: string | undefined;
        let pages = 0;
        const seen = new Set<string>();
        do {
          if (++pages > 10) break;
          const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: settings.call_timeout_ms });
          for (const tool of page.tools) owned.tools.set(tool.name, tool);
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) break;
          if (cursor) seen.add(cursor);
        } while (cursor);
        const version = client.getServerVersion()?.version;
        if (version && /^[0-9A-Za-z.+-]{1,64}$/.test(version)) owned.serverVersion = version;
        owned.lastActivity = this.now();
        this.sessions.set(serverName, owned);
        return owned;
      } catch (error) {
        await this.closeSession(owned);
        if (error instanceof BridgeError) throw error;
        throw new BridgeError("MCP_CONNECT_FAILED", `无法连接外部 MCP 服务 "${serverName}"，请检查本机配置与进程状态。`);
      }
    })();
    this.connecting.set(serverName, task);
    try { return await task; }
    finally { if (this.connecting.get(serverName) === task) this.connecting.delete(serverName); }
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
    const srv = this.requireServer(config, serverName);
    const session = await this.ensureSession(config, serverName);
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

  async callTool(config: BridgeConfig, mode: "read" | "write", serverName: string, toolName: string, argumentsJson?: string, includeImages = true): Promise<{ content: ToolContentBlock[]; auditExtra: Record<string, string | number | boolean> }> {
    const settings = mcpGatewaySettings(config);
    const srv = this.requireServer(config, serverName);
    if (mode === "write" && !settings.allow_actions) {
      throw new BridgeError("MCP_ACT_DISABLED", "外部 MCP 写通道当前已关闭；请在 config.yaml 设置 mcp_gateway.allow_actions: true。");
    }
    const args = parseJsonArgs(argumentsJson);
    const session = await this.ensureSession(config, serverName);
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
    const signal = AbortSignal.timeout(settings.call_timeout_ms);
    let result: unknown;
    try {
      session.lastActivity = this.now();
      result = await session.client.callTool({ name: toolName, arguments: args }, undefined, { signal, timeout: settings.call_timeout_ms });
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
    const targets = serverName
      ? (this.sessions.has(serverName) ? [this.sessions.get(serverName)!] : [])
      : [...this.sessions.values()];
    if (!targets.length) return serverName ? `外部 MCP "${serverName}" 当前未运行。` : "当前没有运行中的外部 MCP 会话。";
    await Promise.allSettled(targets.map(session => this.closeSession(session)));
    return `已回收 ${targets.length} 个外部 MCP 会话（${targets.map(s => s.serverName).join("、")}）。`;
  }

  private closeSession(session: ManagedSession): Promise<void> {
    if (session.closing) return session.closing;
    if (this.sessions.get(session.serverName) === session) this.sessions.delete(session.serverName);
    const pid = session.transport.pid ?? session.pid;
    const closing = (async () => {
      session.exited = true;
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
    })();
    session.closing = closing;
    return closing;
  }

  async reconcile(): Promise<void> {
    if (this.closing) return;
    const config = this.getConfig();
    const settings = mcpGatewaySettings(config);
    const now = this.now();
    for (const session of [...this.sessions.values()]) {
      const srv = settings.servers[session.serverName];
      const invalid = !settings.enabled || !srv || !srv.enabled || serverSignature(srv) !== session.signature;
      const idle = settings.idle_shutdown_minutes > 0 && now - session.lastActivity >= settings.idle_shutdown_minutes * 60_000;
      if (invalid || idle || session.exited) {
        await this.closeSession(session);
      }
    }
  }

  async dispose(): Promise<void> {
    this.closing = true;
    clearInterval(this.interval);
    await Promise.allSettled([...this.sessions.values()].map(session => this.closeSession(session)));
  }
}
