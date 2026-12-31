import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const random = () => randomBytes(32).toString("base64url");
export const hashToken = value => createHash("sha256").update(value).digest("hex");
export const pkceChallenge = value => createHash("sha256").update(value).digest("base64url");
export function constantSecretEqual(actual, expected) {
  const valid = /^[a-f0-9]{64}$/i.test(actual) && /^[a-f0-9]{64}$/i.test(expected);
  const a = /^[a-f0-9]{64}$/i.test(actual) ? Buffer.from(actual, "hex") : Buffer.alloc(32);
  const b = /^[a-f0-9]{64}$/i.test(expected) ? Buffer.from(expected, "hex") : Buffer.alloc(32);
  return timingSafeEqual(a, b) && valid;
}
export function bearerExposureDenied(headers) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  if (["tailscale-user-login", "tailscale-user-name", "tailscale-headers-info", "x-forwarded-for", "x-forwarded-host", "forwarded"].some(key => Object.hasOwn(lower, key))) return true;
  return !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(lower.host || "");
}
// 按 RFC 6750 §3.1：未携带凭据的首次发现请求不附带 error；携带了过期或无效 Bearer 令牌时明确返回 invalid_token 以触发客户端自动 refresh_token。
export function buildBearerChallenge(baseUrl, authorization) {
  const metadata = `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`;
  if (typeof authorization === "string" && authorization.trim().length > 0) {
    return `Bearer error="invalid_token", error_description="The access token expired or is invalid", ${metadata}`;
  }
  return `Bearer ${metadata}`;
}
export function validateAuthorization(params, client, settings, probe = false) {
  if (!client || params.client_id !== client.client_id) return "客户端不存在。";
  if (params.response_type !== "code") return "仅支持授权码流程。";
  if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge || "")) return "必须使用 PKCE S256。";
  if (!params.state || params.state.length > 2048) return "缺少或超长的 OAuth state。";
  if ((!client.redirect_uris.includes(params.redirect_uri) && !(probe && client.preconfigured)) || !redirectAllowed(params.redirect_uri, settings, probe)) return "回调地址未精确注册或不在白名单。";
  if (params.resource && params.resource !== settings.baseUrl + "/mcp") return "资源地址与当前 MCP 不一致。";
  return undefined;
}
export const DEFAULT_REDIRECT_URI_PATTERNS = Object.freeze([
  "^https://oauth-redirect(?:-(?:sandbox|test))?\\.googleusercontent\\.com/(?:r|a)/user_bound_custom-mcp-[a-f0-9]{16,64}$"
]);
const MAX_TOTAL_CLIENTS = 32;
const MAX_PENDING_CLIENTS = 8;
const DEFAULT_ACCESS_TOKEN_TTL_HOURS = 4;
const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 30;
const DEFAULT_UNACTIVATED_CLIENT_TTL_MINUTES = 15;

function invalidRedirectPattern(reason) {
  const error = new Error(reason);
  error.code = "REDIRECT_PATTERN_INVALID";
  return error;
}

function hasEscapedTrailingDollar(pattern) {
  let backslashes = 0;
  for (let i = pattern.length - 2; i >= 0 && pattern[i] === "\\"; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function validateHostPatternSegment(hostPart) {
  // 禁止在主机段出现未转义 `.`、字面量 `?`（`\?`）、`\s`、`@`、端口 `:`、以及字符类内的越界符号（`.`、`?`、`/`、`@`、`:`、`\`、`^`）。
  let inCharClass = false;
  for (let i = 0; i < hostPart.length; i++) {
    const ch = hostPart[i];
    if (ch === "\\") {
      const next = hostPart[i + 1];
      if (!next) throw invalidRedirectPattern("回调地址正则主机段存在悬挂反斜杠。");
      if (next === "?" || next === "s" || next === "S" || next === "@" || next === ":" || next === "/") {
        throw invalidRedirectPattern("回调地址正则主机段禁止匹配查询符、空白、凭据或路径分隔符。");
      }
      if (inCharClass) {
        throw invalidRedirectPattern("回调地址正则主机段字符类内禁止使用转义字符。");
      }
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        continue;
      }
      if (ch === "." || ch === "?" || ch === "/" || ch === "@" || ch === ":" || ch === "^") {
        throw invalidRedirectPattern("回调地址正则主机段字符类禁止包含越界字符（. ? / @ : ^）。");
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === ".") {
      throw invalidRedirectPattern("回调地址正则主机段禁止使用未转义通配点 .，请使用 \\. 匹配字面域名分隔符。");
    }
    if (ch === "@") {
      throw invalidRedirectPattern("回调地址正则主机段禁止包含 @。");
    }
    if (ch === ":") {
      const isNonCapturing = i >= 2 && hostPart[i - 2] === "(" && hostPart[i - 1] === "?";
      if (!isNonCapturing) {
        throw invalidRedirectPattern("回调地址正则主机段禁止匹配端口号冒号。");
      }
    }
  }
  if (!/(?:\\\.[a-z0-9-]+){2,}$/i.test(hostPart)) {
    throw invalidRedirectPattern("回调地址正则主机段必须以明确的静态多级域名后缀结尾（例如 \\.googleusercontent\\.com）。");
  }
  try {
    return new RegExp(`^${hostPart}$`);
  } catch {
    throw invalidRedirectPattern("回调地址正则主机段语法无效，无法编译。");
  }
}

function compileRedirectPatternParts(pattern) {
  if (typeof pattern !== "string" || pattern.length < 1 || pattern.length > 512 || /[\0\r\n]/.test(pattern)) {
    throw invalidRedirectPattern("回调地址正则必须为 1~512 字符的单行字符串。");
  }
  if (!pattern.startsWith("^https://") || !pattern.endsWith("$") || hasEscapedTrailingDollar(pattern)) {
    throw invalidRedirectPattern("回调地址正则必须以 ^https:// 开头并以未转义的 $ 结尾。");
  }
  const hostStart = "^https://".length;
  const slashIdx = pattern.indexOf("/", hostStart);
  if (slashIdx <= hostStart) {
    throw invalidRedirectPattern("回调地址正则必须显式限定主机名后的路径段（包含 /）。");
  }
  let depth = 0;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth < 0) throw invalidRedirectPattern("回调地址正则存在未配对的右括号。");
      continue;
    }
    if (depth === 0 && ch === "|") {
      throw invalidRedirectPattern("回调地址正则禁止出现顶层选择分支 |，请拆分为多条独立规则。");
    }
  }
  if (depth !== 0 || inCharClass) {
    throw invalidRedirectPattern("回调地址正则存在未闭合的分组或字符类。");
  }
  const hostPart = pattern.slice(hostStart, slashIdx);
  const hostRegex = validateHostPatternSegment(hostPart);
  try {
    return { fullRegex: new RegExp(pattern), hostRegex };
  } catch {
    throw invalidRedirectPattern("回调地址正则语法无效，无法编译。");
  }
}

// 仅允许锚定且限定静态多级域名与路径段的 HTTPS 正则，防止误配成开放重定向或顶层分支旁路。
export function validateRedirectPattern(pattern) {
  return compileRedirectPatternParts(pattern).fullRegex;
}

function redirectAllowed(uri, settings, probe) {
  try {
    const url = new URL(uri);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port) return false;
    if (settings.allowedRedirectUris.includes(uri)) return true;
    const patterns = settings.allowedRedirectUriPatterns ?? DEFAULT_REDIRECT_URI_PATTERNS;
    for (const pattern of patterns) {
      try {
        const { fullRegex, hostRegex } = compileRedirectPatternParts(pattern);
        // 双重校验：先强制主机段仅匹配解析后的 url.hostname，再校验完整 URI，封死跨 authority 边界旁路。
        if (hostRegex.test(url.hostname) && fullRegex.test(uri)) return true;
      } catch {
        // 运行期遇到非法模式直接拒绝，不因单条异常放行或中断整个校验。
      }
    }
    if (!probe) return false;
    return ["googleusercontent.com", "google.com", "googleapis.com"].some(domain => url.hostname === domain || url.hostname.endsWith("." + domain));
  } catch { return false; }
}

function isPendingUnactivated(client) {
  return Object.hasOwn(client, "activated_at") && (client.activated_at === null || client.activated_at === undefined);
}

function isActivatedClient(client, activeTokenClientIds) {
  if (Object.hasOwn(client, "activated_at")) {
    return client.activated_at !== null && client.activated_at !== undefined;
  }
  // 兼容老版 clients.json（无 activated_at 键）：只要仍有活跃刷新令牌即视为已绑定。
  return activeTokenClientIds.has(client.client_id);
}
export function requestOriginAllowed(headers, authMode, baseUrl, method, pathname) {
  const origin = headers.origin;
  if (!origin) return true;
  const isLocal = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin);
  if (authMode === "bearer") return isLocal;
  // GET 发现与授权页跳转无副作用，允许来自 Gemini 网页端的跨站导航。
  if (method === "GET" && (pathname === "/oauth/authorize" || pathname.startsWith("/.well-known/"))) return true;
  // 表单提交由 SameSite=Lax Cookie、一次性 CSRF 与 256 位审批密钥三重保护；兼容浏览器在隐私策略下发送的 Origin: null，拦截显式跨站域名。
  if (pathname === "/oauth/authorize") return origin === baseUrl || isLocal || origin === "null";
  return origin === baseUrl || isLocal || origin === "https://gemini.google.com";
}
const htmlEscape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
function reply(status, body, headers = {}) {
  return { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) };
}
function failure(status, error, description) {
  console.warn(`[OAuth ${status}] ${error}: ${description}`);
  return reply(status, { error, error_description: description });
}
function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try { fs.writeFileSync(temporary, "\uFEFF" + JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" }); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function readList(file) {
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!Array.isArray(parsed)) throw new Error("凭据索引格式无效，已拒绝鉴权。");
  return parsed;
}
// OAuth 状态由单个实例持有；同步原子落盘使轮换消费与签发之间没有异步竞态。
export class OAuthCore {
  constructor(options) {
    this.options = options;
    this.pending = new Map();
    this.codes = new Map();
    this.approvalBusy = false;
    this.failureCount = 0;
    this.closed = false;
    this.tokenSignature = "";
    this.tokens = [];
    this.waiters = new Set();
  }
  settings() {
    const settings = this.options.getSettings();
    if (!/^[a-f0-9]{64}$/i.test(settings.adminSecret) || !settings.baseUrl || new URL(settings.baseUrl).protocol !== "https:") throw new Error("OAuth 必须配置 HTTPS 公网地址与 32 字节审批密钥。");
    return settings;
  }
  get tokenFile() { return path.join(this.options.dataDir, "tokens.json"); }
  get clientFile() { return path.join(this.options.dataDir, "clients.json"); }
  now() { return this.options.now ? this.options.now() : Date.now(); }
  pruneClients(settings, now = this.now()) {
    const dynamic = readList(this.clientFile);
    const pendingTtlMs = Math.max(1, Number(settings.unactivatedClientTtlMinutes ?? DEFAULT_UNACTIVATED_CLIENT_TTL_MINUTES)) * 60_000;
    const kept = dynamic.filter(client => {
      // 仅清理带 activated_at: null 且超时的新版未激活客户端，老版无该键的记录绝不误删。
      if (!isPendingUnactivated(client)) return true;
      return now - Number(client.created_at || 0) <= pendingTtlMs;
    });
    if (kept.length !== dynamic.length) {
      atomic(this.clientFile, kept);
    }
    return kept;
  }
  clients(settings, prune = false) {
    const dynamic = prune ? this.pruneClients(settings) : readList(this.clientFile);
    if (!settings.clientId) return dynamic;
    return [...dynamic, { client_id: settings.clientId, client_secret_hash: hashToken(settings.clientSecret), redirect_uris: settings.allowedRedirectUris, token_endpoint_auth_method: "client_secret", preconfigured: true, client_name: "预配置客户端" }];
  }
  touchDynamicClient(clientId, now, grantType) {
    if (!fs.existsSync(this.clientFile)) return;
    const dynamic = readList(this.clientFile);
    const entry = dynamic.find(item => item.client_id === clientId);
    if (!entry) return;
    if (grantType === "authorization_code") {
      if (!Object.hasOwn(entry, "activated_at") || entry.activated_at === null || entry.activated_at === undefined) {
        entry.activated_at = now;
      }
      entry.last_used_at = now;
    } else if (grantType === "refresh_token") {
      if (!Object.hasOwn(entry, "activated_at")) {
        entry.activated_at = Number(entry.created_at || now);
      }
      entry.last_used_at = now;
    }
    atomic(this.clientFile, dynamic);
  }
  refreshTokens() {
    try {
      const stat = fs.statSync(this.tokenFile);
      const signature = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
      if (signature !== this.tokenSignature) { this.tokens = readList(this.tokenFile); this.tokenSignature = signature; }
    } catch (error) {
      this.tokens = []; this.tokenSignature = "";
      if (error.code !== "ENOENT") throw error;
    }
  }
  persistTokens(records) {
    atomic(this.tokenFile, records); this.tokenSignature = ""; this.refreshTokens();
  }
  authorizeBearer(authorization) {
    if (this.closed || !/^Bearer [A-Za-z0-9._~+/=-]+$/i.test(authorization || "")) return false;
    this.refreshTokens();
    const hash = hashToken(authorization.slice(7));
    return this.tokens.some(token => token.access_hash === hash && token.access_expires_at > this.now());
  }
  prune() {
    const now = this.now();
    for (const [key, value] of this.pending) if (value.expiresAt <= now) this.pending.delete(key);
    for (const [key, value] of this.codes) if (value.expiresAt <= now) this.codes.delete(key);
  }
  async delay(milliseconds) {
    if (this.options.sleep) return this.options.sleep(milliseconds);
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, milliseconds);
      this.waiters.add(done);
    });
  }
  issueForm(params, clientName, errorBanner = "") {
    const csrf = random(), cookie = random(), key = hashToken(csrf), cookieName = "bridge_approval_" + key.slice(0, 16);
    this.pending.set(key, { params, clientName, cookieName, cookieHash: hashToken(cookie), expiresAt: this.now() + 300_000 });
    const notice = errorBanner ? `<p style="color:#b91c1c;background:#fef2f2;padding:10px 12px;border-radius:6px;border:1px solid #fecaca;"><strong>${htmlEscape(errorBanner)}</strong></p>` : "";
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权本机桥接</title><body style="font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;line-height:1.6;"><main><h1>允许 Gemini 访问本机桥接？</h1>${notice}<p>客户端：${htmlEscape(clientName)}</p><p>精确回调地址：<strong style="word-break:break-all;">${htmlEscape(params.redirect_uri)}</strong></p><p>请输入本机 <code>.env</code> 中 <code>ADMIN_APPROVAL_SECRET=</code> 后的 64 位字符（首尾空格会自动忽略）。不要把该密钥发给客户端或写入聊天。</p><form method="post" action="/oauth/authorize"><input type="hidden" name="csrf" value="${csrf}"><label>审批密钥 <input name="approval_secret" type="password" autocomplete="off" maxlength="96" required style="width:100%;padding:8px;margin:8px 0 14px;"></label><button type="submit" style="padding:8px 18px;cursor:pointer;">确认授权</button></form></main></body></html>`;
    return { html, cookieHeader: `${cookieName}=${cookie}; Path=/oauth/authorize; HttpOnly; Secure; SameSite=Lax; Max-Age=300` };
  }
  htmlReply(status, html, extraHeaders = {}) {
    return reply(status, html, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", "referrer-policy": "same-origin", ...extraHeaders });
  }
  issue(clientId, previous, requestedScope, grantType = previous ? "refresh_token" : "authorization_code") {
    const settings = this.settings();
    this.refreshTokens();
    if (previous && !this.tokens.some(token => token.refresh_hash === previous.refresh_hash && token.client_id === clientId)) return failure(400, "invalid_grant", "刷新令牌已被吊销，请重新授权。");
    const now = this.now();
    const records = this.tokens.filter(token => token.refresh_expires_at > now && token.refresh_hash !== previous?.refresh_hash);
    if (records.length >= 128) return failure(429, "temporarily_unavailable", "有效连接数量达到上限，请先吊销不用的连接。");
    const accessToken = random(), refreshToken = random();
    const accessTtlHours = Number(settings.accessTokenTtlHours ?? DEFAULT_ACCESS_TOKEN_TTL_HOURS);
    const refreshTtlDays = Number(settings.refreshTokenTtlDays ?? DEFAULT_REFRESH_TOKEN_TTL_DAYS);
    const expiresIn = Math.max(1, Math.floor(accessTtlHours * 3600));
    const scope = typeof requestedScope === "string" && requestedScope.trim() ? requestedScope.trim() : "mcp:tools";
    records.push({
      access_hash: hashToken(accessToken),
      refresh_hash: hashToken(refreshToken),
      access_expires_at: now + expiresIn * 1000,
      refresh_expires_at: now + refreshTtlDays * 24 * 3600 * 1000,
      client_id: clientId,
      scope,
      created_at: now
    });
    this.persistTokens(records);
    this.touchDynamicClient(clientId, now, grantType);
    return reply(200, { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: expiresIn, scope });
  }
  async handle(request) {
    if (this.closed) return failure(503, "temporarily_unavailable", "授权服务正在关闭。");
    this.prune();
    const settings = this.settings(), url = new URL(request.url, settings.baseUrl), route = url.pathname;
    if (request.method === "GET" && ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"].includes(route)) return reply(200, { resource: settings.baseUrl + "/mcp", authorization_servers: [settings.baseUrl], bearer_methods_supported: ["header"], scopes_supported: ["mcp:tools"] });
    if (request.method === "GET" && route === "/.well-known/oauth-authorization-server") return reply(200, { issuer: settings.baseUrl, authorization_endpoint: settings.baseUrl + "/oauth/authorize", token_endpoint: settings.baseUrl + "/oauth/token", registration_endpoint: settings.baseUrl + "/oauth/register", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"], scopes_supported: ["mcp:tools"] });
    if (request.method === "POST" && route === "/oauth/register") {
      if (!settings.allowDynamicRegistration) return failure(403, "registration_disabled", "动态注册已关闭。");
      const now = this.now();
      const clients = this.pruneClients(settings, now);
      this.refreshTokens();
      const activeTokenClientIds = new Set(this.tokens.filter(token => token.refresh_expires_at > now).map(token => token.client_id));
      const lockAfterBind = settings.lockRegistrationAfterBind ?? true;
      if (lockAfterBind && clients.some(client => isActivatedClient(client, activeTokenClientIds))) {
        return failure(
          403,
          "registration_disabled",
          "已完成首次授权绑定，动态客户端注册已自动收紧；如需新增或重新绑定，请运行 npm run clients:revoke 吊销旧客户端，或临时将 config.yaml 中 oauth.lock_registration_after_bind 设为 false。"
        );
      }
      const body = request.body || {};
      if (!Array.isArray(body.redirect_uris) || !body.redirect_uris.length || body.redirect_uris.length > 8 || !body.redirect_uris.every(uri => typeof uri === "string" && redirectAllowed(uri, settings, this.options.probe))) return failure(400, "invalid_redirect_uri", "必须提供白名单内的精确 HTTPS 回调地址；探针只接受 Google 域名后缀。");
      const method = body.token_endpoint_auth_method || "none";
      if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return failure(400, "invalid_client_metadata", "不支持该客户端认证方式。");
      const pendingCount = clients.filter(isPendingUnactivated).length;
      if (pendingCount >= MAX_PENDING_CLIENTS) {
        return failure(429, "registration_limit", "未激活动态客户端数量达到 8 个上限，请等待 15 分钟自动清理或运行 npm run clients:prune。");
      }
      if (clients.length >= MAX_TOTAL_CLIENTS) {
        return failure(429, "registration_limit", "动态客户端已达到 32 个上限，请运行 npm run clients:list 查看并吊销不再使用的客户端。");
      }
      const secret = random(), id = random();
      const name = typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "未命名客户端";
      clients.push({
        client_id: id,
        client_secret_hash: method === "none" ? undefined : hashToken(secret),
        redirect_uris: body.redirect_uris,
        client_name: name,
        token_endpoint_auth_method: method,
        created_at: now,
        activated_at: null,
        last_used_at: null
      });
      atomic(this.clientFile, clients);
      this.options.onRegistration?.({ redirect_uris: body.redirect_uris, client_name: name });
      return reply(201, { client_id: id, ...(method === "none" ? {} : { client_secret: secret, client_secret_expires_at: 0 }), client_name: name, redirect_uris: body.redirect_uris, token_endpoint_auth_method: method, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    }
    if (request.method === "GET" && route === "/oauth/authorize") {
      const params = Object.fromEntries(url.searchParams);
      if ([...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length > 1)) return failure(400, "invalid_request", "授权参数不可重复。");
      const client = this.clients(settings, true).find(item => item.client_id === params.client_id);
      const invalid = validateAuthorization(params, client, settings, this.options.probe);
      if (invalid) return failure(400, "invalid_request", invalid);
      if (this.pending.size >= 128 || [...this.pending.values()].filter(item => item.params.client_id === params.client_id).length >= 16) return failure(429, "temporarily_unavailable", "待审批表单数量达到限额，请稍后重试。");
      this.options.onRedirect?.(params.redirect_uri);
      const issued = this.issueForm(params, client.client_name);
      return this.htmlReply(200, issued.html, { "set-cookie": issued.cookieHeader });
    }
    if (request.method === "POST" && route === "/oauth/authorize") {
      const body = request.body || {}, key = hashToken(String(body.csrf || "").trim()), pending = this.pending.get(key);
      if (!pending || pending.expiresAt <= this.now()) {
        return this.htmlReply(400, "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>表单已过期</title><body style=\"font-family:system-ui,sans-serif;max-width:540px;margin:40px auto;padding:0 16px;line-height:1.6;\"><h1>该授权页面已使用或已过期</h1><p>在已提交过的页面直接刷新不会生成新的授权请求。请关闭此标签页，回到 <strong>Gemini 桌面端 → 自定义 → 关联应用 → 创建自定义应用</strong> 重新点击一次关联即可。</p></body></html>");
      }
      const cookieMatch = new RegExp(`(?:^|;\\s*)${pending.cookieName}=([^;]+)`).exec(request.headers.cookie || "");
      if (cookieMatch && hashToken(cookieMatch[1]) !== pending.cookieHash) {
        return this.htmlReply(400, "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>校验不匹配</title><body style=\"font-family:system-ui,sans-serif;max-width:540px;margin:40px auto;padding:0 16px;line-height:1.6;\"><h1>浏览器会话校验不匹配</h1><p>请关闭此标签页，回到 Gemini 桌面端重新发起一次关联。</p></body></html>");
      }
      if (this.approvalBusy) return failure(429, "temporarily_unavailable", "另一项审批正在处理，请稍后重新提交。");
      this.pending.delete(key); this.approvalBusy = true;
      try {
        if (!constantSecretEqual(String(body.approval_secret || "").trim(), settings.adminSecret)) {
          this.failureCount++;
          await this.delay(Math.min(15_000, 1000 * 2 ** Math.min(this.failureCount - 1, 4)));
          if (!this.closed && this.pending.size < 128) {
            const retry = this.issueForm(pending.params, pending.clientName, "审批密钥不正确，请重新复制 .env 中 ADMIN_APPROVAL_SECRET= 后的 64 位十六进制字符重试。");
            return this.htmlReply(403, retry.html, { "set-cookie": retry.cookieHeader });
          }
          return failure(403, "access_denied", "审批密钥错误，请重新打开授权页面后重试；账号不会被永久锁定。");
        }
        if (this.closed) return failure(503, "temporarily_unavailable", "授权服务正在关闭。");
        this.failureCount = 0;
        const latestSettings = this.settings();
        // 表单提交本身受 300 秒过期与本机审批密钥保护，此处不再按 15 分钟未激活 TTL 清理，避免用户在审批页输入密钥时被意外清除。
        const client = this.clients(latestSettings, false).find(item => item.client_id === pending.params.client_id);
        const invalid = validateAuthorization(pending.params, client, latestSettings, this.options.probe);
        if (invalid) return failure(400, "invalid_request", invalid);
        const code = random();
        if (this.codes.size >= 128) return failure(429, "temporarily_unavailable", "待兑换授权码达到限额，请稍后重试。");
        this.codes.set(hashToken(code), { ...pending.params, expiresAt: this.now() + 300_000 });
        const redirect = new URL(pending.params.redirect_uri);
        redirect.searchParams.set("code", code); redirect.searchParams.set("state", pending.params.state);
        return reply(302, "", { location: redirect.toString(), "set-cookie": `${pending.cookieName}=; Path=/oauth/authorize; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
      } finally { this.approvalBusy = false; }
    }
    if (request.method === "POST" && route === "/oauth/token") {
      const body = request.body || {};
      const grantLabel = typeof body.grant_type === "string" && /^[a-z0-9_.:-]{1,40}$/i.test(body.grant_type) ? body.grant_type : "unknown";
      const reportToken = (response, code) => {
        try { this.options.onTokenEvent?.({ grant_type: grantLabel, status: response.status, code }); } catch {}
        return response;
      };
      let clientId = body.client_id, secret = body.client_secret;
      let basic = false;
      if (/^Basic /i.test(request.headers.authorization || "")) {
        basic = true;
        const decoded = Buffer.from(request.headers.authorization.slice(6), "base64").toString("utf8"), split = decoded.indexOf(":");
        if (split < 0) return reportToken(failure(401, "invalid_client", "客户端凭据格式无效。"), "invalid_client");
        try { clientId = decodeURIComponent(decoded.slice(0, split)); secret = decodeURIComponent(decoded.slice(split + 1)); }
        catch { return reportToken(failure(401, "invalid_client", "客户端凭据编码无效。"), "invalid_client"); }
      }
      const client = this.clients(settings).find(item => item.client_id === clientId);
      if (!client) return reportToken(failure(401, "invalid_client", "客户端不存在。"), "invalid_client");
      const method = client.token_endpoint_auth_method;
      // Google DCR 注册时声明 client_secret_post，实际换票可能改发 Authorization: Basic；对所有机密客户端同时兼容两种标准传参并恒定时间核对哈希。
      if (method !== "none" && (!client.client_secret_hash || !secret || !constantSecretEqual(hashToken(String(secret)), String(client.client_secret_hash)))) return reportToken(failure(401, "invalid_client", "客户端凭据无效。"), "invalid_client");
      if (body.grant_type === "authorization_code") {
        const key = hashToken(String(body.code || "")), code = this.codes.get(key);
        if (!code || code.expiresAt <= this.now() || code.client_id !== clientId || code.redirect_uri !== body.redirect_uri || !redirectAllowed(code.redirect_uri, settings, this.options.probe) || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier || "") || pkceChallenge(body.code_verifier) !== code.code_challenge) return reportToken(failure(400, "invalid_grant", "授权码、回调地址或 PKCE 校验无效。"), "invalid_grant");
        this.codes.delete(key);
        const issued = this.issue(clientId, undefined, code.scope, "authorization_code");
        return reportToken(issued, issued.status === 200 ? "OK" : "issue_rejected");
      }
      if (body.grant_type === "refresh_token") {
        this.refreshTokens();
        const previous = this.tokens.find(token => token.refresh_hash === hashToken(String(body.refresh_token || "")) && token.client_id === clientId && token.refresh_expires_at > this.now());
        if (!previous) return reportToken(failure(400, "invalid_grant", "刷新令牌无效、已过期或已轮换。"), "invalid_grant");
        const issued = this.issue(clientId, previous, previous.scope, "refresh_token");
        return reportToken(issued, issued.status === 200 ? "OK" : "issue_rejected");
      }
      return reportToken(failure(400, "unsupported_grant_type", "仅支持授权码与刷新令牌。"), "unsupported_grant_type");
    }
    return failure(404, "not_found", "接口不存在或请求方法不支持。");
  }
  dispose() {
    this.closed = true; this.pending.clear(); this.codes.clear(); this.tokens = [];
    for (const done of [...this.waiters]) done();
  }
}
