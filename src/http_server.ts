import http from "node:http";
import os from "node:os";
import path from "node:path";
import { timingSafeEqual, createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ZodRawShape } from "zod";
import type { ConfigProvider } from "./types.js";
import type { OAuthCore } from "../scripts/oauth_core.mjs";
import { AuditLogger } from "./audit_logger.js";
import { bearerExposureDenied, buildBearerChallenge, createOAuth, requestOriginAllowed } from "./oauth.js";
import type { HttpInput, HttpOutput } from "./oauth.js";
import { BRIDGE_MCP_INSTRUCTIONS, ToolBridge, descriptions, toolAnnotations, toolShapes } from "./tool_bridge.js";
import { assertMcpSdkCompatibility, assertNodeCompatibility } from "./compat_check.js";

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpOutput => ({ status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }, body: JSON.stringify(body) });
export class HttpGateway {
  readonly oauth: OAuthCore;
  private readonly audit: AuditLogger;
  constructor(readonly getConfig: ConfigProvider, private readonly securityWarning: (message: string) => void = console.warn) {
    this.audit = new AuditLogger(path.join(getConfig().projectRoot, "logs", "audit.jsonl"));
    this.oauth = createOAuth(getConfig, event => {
      this.audit.record("oauth_token", {}, 0, event.code, { grant_type: event.grant_type, http_status: event.status });
    });
  }
  async route(input: HttpInput, mcp: () => Promise<HttpOutput>): Promise<HttpOutput> {
    input = { ...input, headers: Object.fromEntries(Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value])) };
    const config = this.getConfig();
    const pathname = new URL(input.url, "http://localhost").pathname;
    if (config.env.authMode === "bearer" && bearerExposureDenied(input.headers)) {
      this.securityWarning("安全告警：静态令牌模式检测到反向代理或非本机 Host，已拒绝请求。");
      return json(403, { error: "静态令牌只允许本机直连。" });
    }
    if (!requestOriginAllowed(input.headers, config.env.authMode, config.server.public_base_url, input.method, pathname)) return json(403, { error: "请求来源不被允许。" });
    if (pathname !== "/mcp") return config.env.authMode === "oauth" ? this.oauth.handle(input) : json(404, { error: "接口不存在。" });
    let authorized: boolean;
    if (config.env.authMode === "oauth") authorized = this.oauth.authorizeBearer(input.headers.authorization);
    else {
      const token = /^Bearer (.+)$/i.exec(input.headers.authorization || "")?.[1] || "";
      authorized = timingSafeEqual(createHash("sha256").update(token).digest(), createHash("sha256").update(config.env.staticToken).digest());
    }
    if (!authorized) return json(401, { error: "请先完成授权。" }, { "www-authenticate": buildBearerChallenge(config.server.public_base_url, input.headers.authorization) });
    if (input.method !== "POST") return json(405, { error: "此无状态端点仅接受 POST。" }, { allow: "POST" });
    return mcp();
  }
  dispose(): void { this.oauth.dispose(); }
}
export async function readHttpBody(request: http.IncomingMessage, limit = 2 * 1024 * 1024, allowArray = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let length = 0;
  if (Number(request.headers["content-length"] || 0) > limit) throw new RangeError("请求正文超过 2MB。");
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > limit) throw new RangeError("请求正文超过 2MB。");
    chunks.push(bytes);
  }
  const raw = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
  const contentType = (request.headers["content-type"] || "").toLowerCase();
  if (contentType.startsWith("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(raw);
    for (const key of form.keys()) if (form.getAll(key).length > 1) throw new SyntaxError("表单字段不可重复。");
    return Object.fromEntries(form);
  }
  if (!contentType.startsWith("application/json")) throw new SyntaxError("请求正文必须为 JSON 或表单。");
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || (!allowArray && Array.isArray(value))) throw new SyntaxError("请求正文必须为单个 JSON 对象。");
  return value as Record<string, unknown>;
}
// 内存注入只替换传输层；鉴权、热配置、参数校验与业务入口仍走同一套实现。
export function memoryMcpDispatch(bridge: ToolBridge, body: Record<string, unknown>): Promise<HttpOutput> {
  const id = body.id ?? null;
  if (body.method === "initialize") return Promise.resolve(json(200, { jsonrpc: "2.0", id, result: { instructions: BRIDGE_MCP_INSTRUCTIONS } }));
  if (body.method === "tools/list") return Promise.resolve(json(200, { jsonrpc: "2.0", id, result: { tools: bridge.toolNames().map(name => ({ name, description: descriptions[name], annotations: toolAnnotations[name] })) } }));
  if (body.method === "tools/call") {
    const params = body.params as Record<string, unknown> | undefined;
    return bridge.call(String(params?.name), (params?.arguments ?? {}) as Record<string, unknown>).then(result => json(200, { jsonrpc: "2.0", id, result }));
  }
  return Promise.resolve(json(200, { jsonrpc: "2.0", id, result: {} }));
}
// 无状态请求不依赖历史会话标识；@modelcontextprotocol/sdk@1.32.2 对 Accept 头执行大小写敏感校验，此处统一将缺失、*/* 或非小写双值的 Accept 规范化（对应 AGENTS.md 坑 10）。
export function normalizeStatelessMcpHeaders(request: {
  headers: {
    accept?: string | string[] | undefined;
    "mcp-session-id"?: string | string[] | undefined;
  };
}): void {
  delete request.headers["mcp-session-id"];
  const rawAccept = request.headers.accept;
  const accept = Array.isArray(rawAccept) ? rawAccept.join(",") : String(rawAccept || "");
  if (!accept || accept.includes("*/*") || !accept.includes("application/json") || !accept.includes("text/event-stream")) {
    request.headers.accept = "application/json, text/event-stream";
  }
}
export interface McpServerNameInput {
  hostname?: string;
  publicBaseUrl?: string;
  platform?: string;
  arch?: string;
}

// 依据本机主机名与公网域名动态生成稳定的电脑识别码，避免同账号关联多台电脑时 MCP 服务重名。
export function buildMcpServerName(input: McpServerNameInput = {}): string {
  const rawHost = (input.hostname ?? os.hostname() ?? "").trim();
  const normalizedHost = rawHost.toLowerCase();
  const hostSlug = normalizedHost.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/g, "");
  let publicHost = "";
  if (input.publicBaseUrl) {
    try { publicHost = new URL(input.publicBaseUrl).hostname.toLowerCase(); }
    catch { publicHost = input.publicBaseUrl.trim().toLowerCase(); }
  }
  const fingerprint = createHash("sha256")
    .update(`${normalizedHost}\0${publicHost}\0${input.platform ?? process.platform}\0${input.arch ?? process.arch}`)
    .digest("hex")
    .slice(0, 6);
  return hostSlug ? `gemini-dsh-bridge-${hostSlug}-${fingerprint}` : `gemini-dsh-bridge-${fingerprint}`;
}

export async function startHttpServer(getConfig: ConfigProvider, bridge: ToolBridge): Promise<{ server: http.Server; close(): Promise<void> }> {
  assertNodeCompatibility();
  assertMcpSdkCompatibility();
  const initial = getConfig();
  if (!["127.0.0.1", "::1"].includes(initial.server.host)) throw new Error("服务仅允许绑定本机回环地址。");
  if (initial.env.authMode === "oauth" && !initial.server.public_base_url) throw new Error("OAuth 模式必须配置 PUBLIC_BASE_URL 后再启动正式服务。");
  const gateway = new HttpGateway(getConfig);
  const inFlight = new Set<Promise<void>>();
  const transports = new Set<{ server: McpServer; transport: StreamableHTTPServerTransport }>();
  let closing = false;
  const server = http.createServer((request, response) => {
    const operation = async () => {
      try {
        if (closing) { response.writeHead(503); response.end("服务正在关闭。"); return; }
        if (inFlight.size >= 64) { response.writeHead(503); response.end("并发请求达到限额，请稍后重试。"); return; }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers)) if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(",") : value;
        const input: HttpInput = { method: request.method || "GET", url: request.url || "/", headers };
        // 未认证 MCP 先返回发现头，不提前接收攻击者的正文。
        if (input.method === "POST" && !input.url.startsWith("/mcp")) input.body = await readHttpBody(request);
        const output = await gateway.route(input, async () => {
          const body = await readHttpBody(request, 2 * 1024 * 1024, true);
          const snapshot = getConfig();
          const mcp = new McpServer(
            { name: buildMcpServerName({ publicBaseUrl: snapshot.server.public_base_url }), version: "0.2.0" },
            { instructions: BRIDGE_MCP_INSTRUCTIONS }
          );
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
          const owned = { server: mcp, transport }; transports.add(owned);
          const aborted = () => { void transport.close().catch(() => console.warn("客户端断开时关闭传输失败。")); };
          request.once("aborted", aborted);
          let completeResponse: () => void = () => undefined;
          const responseDone = new Promise<void>(resolve => { completeResponse = resolve; });
          response.once("finish", completeResponse); response.once("close", completeResponse);
          const responseTimeout = setTimeout(() => { if (!response.writableEnded) { response.destroy(); } }, 45_000);
          try {
            for (const name of bridge.toolNames(snapshot)) {
              const shape: ZodRawShape = toolShapes[name];
              mcp.registerTool(name, { description: descriptions[name], inputSchema: shape, annotations: toolAnnotations[name] }, async args => {
                const { content, isError } = await bridge.call(name, args as Record<string, unknown>);
                return { content, isError };
              });
            }
            await mcp.connect(transport);
            normalizeStatelessMcpHeaders(request);
            await transport.handleRequest(request, response, body);
            if (response.statusCode === 406) {
              console.warn("MCP 无状态请求返回 406 Not Acceptable；请检查 @modelcontextprotocol/sdk 版本升级或请求 Accept 头兼容性。");
            }
            // SDK 分发回调后即返回；必须等真正的响应完成后才能释放传输。
            if (!response.writableFinished && !response.destroyed) await responseDone;
          } finally {
            clearTimeout(responseTimeout);
            response.off("finish", completeResponse); response.off("close", completeResponse);
            request.off("aborted", aborted);
            try { await mcp.close(); } finally { try { await transport.close(); } finally { transports.delete(owned); } }
          }
          return { status: 0, headers: {}, body: "" };
        });
        if (output.status && !response.headersSent) { response.writeHead(output.status, output.headers); response.end(output.body); }
      } catch (error) {
        console.warn("HTTP 请求处理失败；未记录请求正文、密码或令牌。");
        if (!response.headersSent) { response.writeHead(error instanceof RangeError ? 413 : error instanceof SyntaxError ? 400 : 500, { "content-type": "application/json; charset=utf-8" }); response.end(JSON.stringify({ error: "请求无效或服务暂时不可用，请检查本机配置。" })); }
        else if (!response.writableEnded) response.end();
      }
    };
    const promise = operation(); inFlight.add(promise);
    void promise.then(() => inFlight.delete(promise), () => { inFlight.delete(promise); console.warn("HTTP 错误响应未能正常写出，连接可能已断开。"); });
  });
  server.requestTimeout = 45_000; server.headersTimeout = 10_000;
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(initial.server.port, initial.server.host, () => { server.off("error", reject); resolve(); }); });
  } catch (error) { gateway.dispose(); throw error; }
  return { server, close: async () => {
    closing = true; gateway.dispose();
    const closed = new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
    server.closeIdleConnections();
    const timeout = setTimeout(() => server.closeAllConnections(), 5000);
    try {
      const results = await Promise.allSettled([...transports].map(item => item.server.close()));
      await closed;
      const operations = await Promise.allSettled([...inFlight]);
      const errors = [...results, ...operations].filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (errors.length) throw new AggregateError(errors.map(result => result.reason), "部分 HTTP 资源释放失败。");
    }
    finally { clearTimeout(timeout); }
  } };
}
