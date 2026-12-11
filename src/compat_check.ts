import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { zstdDecompressSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { DshContext } from "./types.js";
import { BridgeError } from "./common.js";

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

export interface McpSdkCompatOptions {
  readSdkVersion?: () => string;
  McpServerCtor?: unknown;
  TransportCtor?: unknown;
  ClientCtor?: unknown;
  StdioClientTransportCtor?: unknown;
}

export interface DshCompatOptions {
  readDshVersion?: () => string | undefined;
  warn?: (message: string) => void;
  strict?: boolean;
}

export interface RuntimeCompatOptions extends McpSdkCompatOptions, DshCompatOptions {
  nodeVersion?: string;
  zstdFn?: unknown;
}

export function parseSemver(version: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version || "").trim());
  if (!match) return undefined;
  return Object.freeze({
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {})
  });
}

function findPackageVersionUpward(startFile: string, expectedName: string, maxLevels = 6): string | undefined {
  let current = path.dirname(path.resolve(startFile));
  for (let level = 0; level < maxLevels; level++) {
    const candidate = path.join(current, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, "")) as { name?: unknown; version?: unknown };
        if (parsed.name === expectedName && typeof parsed.version === "string" && parsed.version.trim()) {
          return parsed.version.trim();
        }
      } catch {
        // 忽略不可读的中间目录 package.json，继续向上查找。
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function defaultReadSdkVersion(): string {
  const require = createRequire(import.meta.url);
  // SDK 的 exports 未直接暴露 ./package.json，先解析已导出入口再向上定位包根目录更稳妥。
  const entry = require.resolve("@modelcontextprotocol/sdk/server/mcp.js");
  const version = findPackageVersionUpward(entry, "@modelcontextprotocol/sdk", 6);
  if (!version) {
    throw new BridgeError("COMPAT_SDK_UNSUPPORTED", "无法定位 @modelcontextprotocol/sdk 的版本信息，请运行 npm ci 恢复依赖。");
  }
  return version;
}

function defaultReadDshVersion(): string | undefined {
  if (process.argv[1]) {
    const fromArgv = findPackageVersionUpward(process.argv[1], "@deepseek-ai/dsh", 5);
    if (fromArgv) return fromArgv;
  }
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@deepseek-ai/dsh");
    return findPackageVersionUpward(entry, "@deepseek-ai/dsh", 5);
  } catch {
    return undefined;
  }
}

export function assertNodeCompatibility(nodeVersion: string = process.versions.node, zstdFn: unknown = zstdDecompressSync): void {
  const parsed = parseSemver(nodeVersion);
  if (!parsed || parsed.major < 24 || typeof zstdFn !== "function") {
    throw new BridgeError(
      "COMPAT_NODE_UNSUPPORTED",
      `当前 Node.js 环境不满足要求（检测到 ${nodeVersion || "未知版本"}），桥接需要 Node.js >= 24.0.0 且支持内置 zlib.zstdDecompressSync。`
    );
  }
}

export function assertMcpSdkCompatibility(options: McpSdkCompatOptions = {}): void {
  let rawVersion: string;
  try {
    rawVersion = (options.readSdkVersion ?? defaultReadSdkVersion)();
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("COMPAT_SDK_UNSUPPORTED", "无法读取 @modelcontextprotocol/sdk 版本，请运行 npm ci 恢复锁定依赖。");
  }
  const parsed = parseSemver(rawVersion);
  if (!parsed || parsed.major !== 1 || parsed.minor < 12) {
    throw new BridgeError(
      "COMPAT_SDK_UNSUPPORTED",
      `不支持的 @modelcontextprotocol/sdk 版本（${rawVersion || "未知"}），要求 1.12.x~1.x 系列；请运行 npm ci 恢复锁定版本。`
    );
  }

  const ServerCtor: unknown = options.McpServerCtor ?? McpServer;
  const TransportCtor: unknown = options.TransportCtor ?? StreamableHTTPServerTransport;
  const ClientCtor: unknown = options.ClientCtor ?? Client;
  const StdioCtor: unknown = options.StdioClientTransportCtor ?? StdioClientTransport;
  const serverProto = typeof ServerCtor === "function" ? (ServerCtor as { prototype?: Record<string, unknown> }).prototype : undefined;
  const transportProto = typeof TransportCtor === "function" ? (TransportCtor as { prototype?: Record<string, unknown> }).prototype : undefined;
  const clientProto = typeof ClientCtor === "function" ? (ClientCtor as { prototype?: Record<string, unknown> }).prototype : undefined;
  const stdioProto = typeof StdioCtor === "function" ? (StdioCtor as { prototype?: Record<string, unknown> }).prototype : undefined;

  if (
    typeof ServerCtor !== "function"
    || typeof serverProto?.registerTool !== "function"
    || typeof serverProto?.connect !== "function"
    || typeof TransportCtor !== "function"
    || typeof transportProto?.handleRequest !== "function"
    || ["connect", "listTools", "callTool", "close"].some(method => typeof clientProto?.[method] !== "function")
    || ["start", "close"].some(method => typeof stdioProto?.[method] !== "function")
  ) {
    throw new BridgeError("COMPAT_SDK_CONTRACT", "@modelcontextprotocol/sdk 核心导出接口与当前桥接不匹配，请检查依赖版本。");
  }

  try {
    const TransportClass = TransportCtor as new (opts: { sessionIdGenerator: undefined; enableJsonResponse: true }) => { close?: () => Promise<void> | void };
    const probe = new TransportClass({ sessionIdGenerator: undefined, enableJsonResponse: true });
    if (typeof probe?.close === "function") {
      void Promise.resolve(probe.close()).catch(() => undefined);
    }
  } catch {
    throw new BridgeError("COMPAT_SDK_CONTRACT", "无法以无状态 JSON 模式初始化 StreamableHTTPServerTransport，请检查 @modelcontextprotocol/sdk 版本。");
  }
}

export function assertDshCompatibility(context: DshContext, options: DshCompatOptions = {}): void {
  const ctx = context as Partial<DshContext> | undefined;
  const contractOk = Boolean(
    ctx
    && typeof ctx.agents?.create === "function"
    && typeof ctx.tools?.execute === "function"
    && typeof ctx.jobs?.attachController === "function"
    && typeof ctx.jobs?.list === "function"
    && typeof ctx.jobs?.get === "function"
    && typeof ctx.jobs?.read === "function"
    && typeof ctx.jobs?.wait === "function"
    && typeof ctx.jobs?.kill === "function"
    && typeof ctx.effect === "function"
  );
  if (!contractOk) {
    throw new BridgeError("COMPAT_DSH_CONTRACT", "当前 dsh 宿主上下文缺少必需的 agents/tools/jobs/effect 接口，已中止启动。");
  }

  const rawVersion = (options.readDshVersion ?? defaultReadDshVersion)();
  if (!rawVersion) return;

  const parsed = parseSemver(rawVersion);
  if (!parsed) {
    throw new BridgeError("COMPAT_DSH_UNSUPPORTED", `无法解析当前 dsh 版本号（${rawVersion}），请核查 dsh 安装环境。`);
  }
  if (parsed.major === 0 && (parsed.minor < 1 || (parsed.minor === 1 && parsed.patch < 5))) {
    throw new BridgeError("COMPAT_DSH_UNSUPPORTED", `检测到过旧的 dsh 版本（${rawVersion}），桥接要求 >= 0.1.5-rc.1。`);
  }
  if (parsed.major >= 1 || (parsed.major === 0 && parsed.minor >= 2)) {
    const strict = options.strict ?? (process.env.DSH_BRIDGE_STRICT_COMPAT === "1");
    const message = `检测到高于已验证系列（0.1.x）的 dsh 版本（${rawVersion}），请确认插件接口与安全边界仍兼容；如需强制拦截请设置 DSH_BRIDGE_STRICT_COMPAT=1。`;
    if (strict) {
      throw new BridgeError("COMPAT_DSH_UNSUPPORTED", message);
    }
    (options.warn ?? console.warn)(message);
  }
}

export function assertRuntimeCompatibility(context?: DshContext, options: RuntimeCompatOptions = {}): void {
  assertNodeCompatibility(options.nodeVersion, options.zstdFn);
  assertMcpSdkCompatibility(options);
  if (context) {
    assertDshCompatibility(context, options);
  }
}
