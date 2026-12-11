import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { DEFAULT_REDIRECT_URI_PATTERNS, OAuthCore, bearerExposureDenied, requestOriginAllowed } from "./oauth_core.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(projectRoot, ".env");
function loadEnv() {
  if (!fs.existsSync(envPath)) throw new Error("未发现 .env，请先运行 scripts/init_env.ps1 生成强随机密钥。");
  const env = {};
  for (const line of fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}
const env = loadEnv(), host = env.BRIDGE_HOST || "127.0.0.1", port = Number(env.BRIDGE_PORT || 8787);
if (!["127.0.0.1", "::1"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("探针仅允许绑定 127.0.0.1 或 ::1，且端口必须有效。");
for (const key of ["ADMIN_APPROVAL_SECRET", "OAUTH_CLIENT_SECRET", "STATIC_BEARER_TOKEN"]) if (!/^[a-f0-9]{64}$/i.test(env[key] || "")) throw new Error(`缺少强随机 ${key}，请先运行 init_env.ps1。`);
const authMode = env.AUTH_MODE || "oauth";
if (!["oauth", "bearer"].includes(authMode)) throw new Error("AUTH_MODE 只允许 oauth 或 bearer。");
const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
if (authMode === "oauth") {
  if (!baseUrl) throw new Error("请先开启 Tailscale Funnel，并把 HTTPS 源站地址填入 .env 的 PUBLIC_BASE_URL。");
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" || base.pathname !== "/" || base.username || base.password || base.search || base.hash) throw new Error("PUBLIC_BASE_URL 必须为无路径、无凭据的 HTTPS 源站。");
}
const logPath = path.join(projectRoot, "logs", "phase0_probe.jsonl");
function log(event, metadata = {}) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const scrub = value => value.replace(/sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "[REDACTED]").replace(/\b(api[_-]?key|secret|token|password)\s*[:=]\s*["']?[^\s"',]{8,}/gi, "$1=[REDACTED]");
  fs.appendFileSync(logPath, JSON.stringify({ time: new Date().toISOString(), event, ...metadata }, (_key, value) => typeof value === "string" ? scrub(value) : value) + "\n", { mode: 0o600 });
}
const oauth = new OAuthCore({
  dataDir: path.join(projectRoot, "data", "phase0"), probe: true,
  getSettings: () => ({
    baseUrl,
    adminSecret: env.ADMIN_APPROVAL_SECRET,
    clientId: env.OAUTH_CLIENT_ID,
    clientSecret: env.OAUTH_CLIENT_SECRET,
    allowedRedirectUris: ["https://oauth-redirect.googleusercontent.com/r/gemini", "https://vertexaisearch.cloud.google.com/oauth-redirect"],
    allowedRedirectUriPatterns: DEFAULT_REDIRECT_URI_PATTERNS,
    allowDynamicRegistration: true,
    lockRegistrationAfterBind: false,
    unactivatedClientTtlMinutes: 15,
    accessTokenTtlHours: 4,
    refreshTokenTtlDays: 30
  }),
  onRegistration: metadata => log("动态客户端注册", metadata),
  onRedirect: uri => { console.info(`\n【Google 精确 redirect_uri】\n${uri}\n请将这个完整地址复制到 config.yaml 的 oauth.allowed_redirect_uris。\n`); log("发现精确回调", { redirect_uri: uri }); }
});
function send(response, status, body, headers = {}) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}
async function bodyOf(request) {
  if (Number(request.headers["content-length"] || 0) > 2 * 1024 * 1024) throw new RangeError("请求正文过大。");
  const chunks = []; let bytes = 0;
  for await (const chunk of request) { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) throw new RangeError("请求正文过大。"); chunks.push(chunk); }
  const raw = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
  if ((request.headers["content-type"] || "").startsWith("application/x-www-form-urlencoded")) {
    const values = new URLSearchParams(raw);
    for (const key of values.keys()) if (values.getAll(key).length > 1) throw new SyntaxError("表单字段重复。");
    return Object.fromEntries(values);
  }
  if (!(request.headers["content-type"] || "").startsWith("application/json")) throw new SyntaxError("请求正文必须为 JSON 或表单。");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SyntaxError("正文必须为单个对象。");
  return value;
}
function dshVersion() {
  return new Promise(resolve => {
    const command = process.platform === "win32" ? "powershell.exe" : "dsh";
    const args = process.platform === "win32" ? ["-NoProfile", "-NonInteractive", "-Command", "& dsh --version; if ($LASTEXITCODE -ne 0) { exit 1 }"] : ["--version"];
    execFile(command, args, { windowsHide: true, timeout: 5000, maxBuffer: 8192 }, (error, stdout) => resolve(error ? "无法获取版本，请检查本机 dsh 命令。" : stdout.trim().slice(0, 512)));
  });
}
const pendingDelays = new Map(), sessions = new Map();
let closing = false, activeRequests = 0;
const server = http.createServer(async (request, response) => {
  activeRequests++;
  try {
    if (closing || activeRequests > 64) { send(response, 503, { error: "探针正忙或正在退出。" }); return; }
    const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(",") : value || ""]));
    if (authMode === "bearer" && bearerExposureDenied(headers)) { log("安全告警：静态令牌模式误暴露已拦截"); send(response, 403, { error: "静态令牌模式只允许本机直连。" }); return; }
    const url = new URL(request.url || "/", "http://localhost");
    log("收到请求", { method: request.method || "GET", pathname: url.pathname });
    const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (!requestOriginAllowed(lowerHeaders, authMode, baseUrl, request.method || "GET", url.pathname)) { send(response, 403, { error: "请求来源不被允许。" }); return; }
    if (url.pathname !== "/mcp") {
      if (authMode !== "oauth") { send(response, 404, { error: "接口不存在。" }); return; }
      const output = await oauth.handle({ method: request.method || "GET", url: request.url || "/", headers, ...(request.method === "POST" ? { body: await bodyOf(request) } : {}) });
      send(response, output.status, output.body, output.headers); return;
    }
    const bearer = /^Bearer (.+)$/i.exec(headers.authorization || "")?.[1] || "";
    const valid = authMode === "oauth" ? oauth.authorizeBearer(headers.authorization) : timingSafeEqual(createHash("sha256").update(bearer).digest(), createHash("sha256").update(env.STATIC_BEARER_TOKEN).digest());
    if (!valid) { send(response, 401, { error: "请先完成授权。" }, { "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"` }); return; }
    if (request.method !== "POST") { send(response, 405, { error: "探针仅接受 POST。" }, { allow: "POST" }); return; }
    const body = await bodyOf(request), id = body.id ?? null;
    const result = value => send(response, 200, { jsonrpc: "2.0", id, result: value });
    const rpcError = (code, message) => send(response, 200, { jsonrpc: "2.0", id, error: { code, message } });
    if (body.jsonrpc !== "2.0" || typeof body.method !== "string") { rpcError(-32600, "JSON-RPC 请求格式无效。"); return; }
    if (body.id !== undefined && body.id !== null && typeof body.id !== "string" && !(typeof body.id === "number" && Number.isFinite(body.id)) || body.params !== undefined && (!body.params || typeof body.params !== "object" || Array.isArray(body.params))) { rpcError(-32600, "请求标识或参数格式无效。"); return; }
    if (!Object.hasOwn(body, "id")) { send(response, 202, ""); return; }
    for (const [key, value] of sessions) if (value.expiresAt < Date.now()) sessions.delete(key);
    if (body.method === "initialize") {
      const protocol = body.params?.protocolVersion;
      const versions = ["2025-06-18", "2025-03-26", "2024-11-05"];
      const selected = versions.includes(protocol) ? protocol : "2025-03-26";
      if (sessions.size >= 128) { send(response, 429, { error: "探针会话数量达到限额。" }); return; }
      const session = randomUUID(); sessions.set(session, { expiresAt: Date.now() + 3600_000 });
      send(response, 200, { jsonrpc: "2.0", id, result: { protocolVersion: selected, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "gemini-dsh-phase0", version: "0.1.0" } } }, { "Mcp-Session-Id": session }); return;
    }
    if (body.method.startsWith("notifications/")) { send(response, 202, ""); return; }
    if (body.method === "ping") { result({}); return; }
    if (body.method === "tools/list") { result({ tools: [{ name: "ping_dsh_bridge", description: "只读探测连通性与云端超时；可设置最多 120 秒延迟，不访问工作区文件。", inputSchema: { type: "object", properties: { delay_ms: { type: "integer", minimum: 0, maximum: 120000, default: 0 } }, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }] }); return; }
    if (body.method === "tools/call") {
      if (body.params?.name !== "ping_dsh_bridge") { rpcError(-32602, "工具不存在。"); return; }
      const args = body.params.arguments ?? {}, delay = Object.hasOwn(args, "delay_ms") ? args.delay_ms : 0;
      if (typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => key !== "delay_ms") || !Number.isInteger(delay) || delay < 0 || delay > 120000) { rpcError(-32602, "delay_ms 必须为 0 至 120000 的整数。"); return; }
      const start = performance.now();
      await new Promise(resolve => {
        const finish = () => { clearTimeout(timer); pendingDelays.delete(finish); resolve(); };
        const timer = setTimeout(finish, delay); pendingDelays.set(finish, timer);
        response.once("close", finish);
      });
      if (closing || response.destroyed) return;
      const version = await dshVersion(), elapsed = Math.round(performance.now() - start);
      log("只读探针完成", { delay_ms: delay, elapsed_ms: elapsed });
      result({ content: [{ type: "text", text: `本机时间：${new Date().toISOString()}\nNode 版本：${process.version}\nDSH 版本：${version}\n实际耗时：${elapsed} 毫秒` }] }); return;
    }
    rpcError(-32601, "不支持此 JSON-RPC 方法。");
  } catch (error) {
    try { log("请求失败", { kind: error instanceof RangeError ? "正文过大" : "格式或内部错误" }); }
    catch { console.error("探针日志写入失败，请检查本机磁盘权限与空间。"); }
    if (!response.headersSent) send(response, error instanceof RangeError ? 413 : error instanceof SyntaxError ? 400 : 500, { error: "请求格式错误或探针暂时不可用，请检查本机配置。" });
  } finally { activeRequests--; }
});
server.requestTimeout = 135000; server.headersTimeout = 10000;
server.on("error", () => { console.error("探针监听失败，请检查回环端口是否被占用。"); oauth.dispose(); process.exitCode = 1; });
server.listen(port, host, () => console.info(`Phase 0 探针已绑定本机 ${host}:${port}。请在 Gemini Custom apps 填写 ${baseUrl}/mcp；停止探针后再启动正式桥接。`));
function shutdown() {
  if (closing) return;
  closing = true; oauth.dispose(); sessions.clear();
  for (const finish of pendingDelays.keys()) finish();
  server.close(); server.closeAllConnections();
}
process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
