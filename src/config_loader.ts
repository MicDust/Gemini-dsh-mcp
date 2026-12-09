import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import type { BridgeConfig } from "./types.js";
import { BridgeError, redact } from "./common.js";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REQUIRED_BLOCKS = ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*.pfx", "**/.credentials.yaml", "**/*secret*", "**/.git/**"];
const schema = z.object({
  server: z.object({ host: z.enum(["127.0.0.1", "::1"]), port: z.number().int().min(1).max(65535), public_base_url: z.string() }),
  allowed_workspaces: z.array(z.string().min(1)),
  security: z.object({ blocked_file_patterns: z.array(z.string()), history_scope: z.enum(["allowed_only", "all"]), enable_pwsh: z.boolean() }),
  isolation: z.object({ worktree_root: z.string().min(1), branch_prefix: z.string().regex(/^task\/[A-Za-z0-9_-]+$/) }),
  oauth: z.object({ allow_dynamic_registration: z.boolean(), access_token_ttl_hours: z.number().positive().max(8760), allowed_redirect_uris: z.array(z.string().url()) })
}).strict();
export function parseEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}
export function expandPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = value.replace(/^~(?=$|[\\/])/, env.USERPROFILE ?? os.homedir()).replace(/%([^%]+)%/g, (_, name: string) => {
    const item = env[name];
    if (!item) throw new BridgeError("ENV_MISSING", `缺少路径环境变量：${name}`);
    return item;
  });
  return path.resolve(expanded);
}
export function normalizedPath(value: string): string {
  let result = value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  result = path.normalize(result);
  if (process.platform === "win32") result = result.toLowerCase();
  return result.length > path.parse(result).root.length ? result.replace(/[\\/]+$/, "") : result;
}
export function isWithin(root: string, target: string): boolean {
  const a = normalizedPath(root), b = normalizedPath(target);
  return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}
function validateSegments(value: string): void {
  if (!value || value.includes("\0") || /^(?:\\\\\?\\|\\\\\.\\)/.test(value)) throw new BridgeError("PATH_INVALID", "路径为空或使用了禁用的设备路径。");
  const relative = value.replace(/^[A-Za-z]:[\\/]/, "");
  for (const segment of relative.split(/[\\/]/)) {
    if (segment === ".." || /[:]/.test(segment) || /[. ]$/.test(segment) && segment !== "." || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)) {
      throw new BridgeError("PATH_INVALID", "路径含上级跳转、备用数据流、尾随空格或保留设备名。");
    }
  }
}
export function realPathAllowMissing(value: string): string {
  validateSegments(value);
  let current = path.resolve(value);
  const remaining: string[] = [];
  while (true) {
    try { return path.resolve(fs.realpathSync.native(current), ...remaining.reverse()); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 悬空链接不能按普通不存在文件处理，否则会在后续创建时跟随外部目标。
      if (code !== "ENOENT" || fs.existsSync(current) || (() => { try { fs.lstatSync(current); return true; } catch { return false; } })()) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      remaining.push(path.basename(current)); current = parent;
    }
  }
}
export function resolveContainedPath(rootDir: string, targetPath: string, options: { mustExist?: boolean } = {}): string {
  validateSegments(targetPath);
  const root = fs.realpathSync.native(rootDir);
  const candidate = path.resolve(root, targetPath);
  if (!isWithin(root, candidate)) throw new BridgeError("PATH_ESCAPE", "目标路径超出工作区。");
  const physical = options.mustExist ? fs.realpathSync.native(candidate) : realPathAllowMissing(candidate);
  if (!isWithin(root, physical)) throw new BridgeError("PATH_ESCAPE", "软链接或目录联接指向工作区外部，已拒绝。");
  return physical;
}
export function isForbiddenWorkspacePath(value: string, projectRoot = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env, allowManagedWorktree = false): boolean {
  try {
    if (/^[A-Za-z]:[\\/]?$/.test(value)) return true;
    const logical = path.resolve(value), physical = realPathAllowMissing(logical);
    const home = env.USERPROFILE ?? os.homedir();
    const restricted = [projectRoot, path.join(home, ".dsh"), path.join(home, ".ssh"), path.join(home, ".claude"), path.join(home, ".codex"), path.join(home, ".gemini"), env.APPDATA, env.SystemRoot ?? env.SYSTEMROOT, env.ProgramFiles, env["ProgramFiles(x86)"], !allowManagedWorktree && env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "gemini-dsh-bridge")].filter((item): item is string => typeof item === "string" && Boolean(item));
    if (normalizedPath(physical) === normalizedPath(path.parse(physical).root) || normalizedPath(logical) === normalizedPath(home) || normalizedPath(physical) === normalizedPath(realPathAllowMissing(home))) return true;
    return restricted.some(item => [logical, physical].some(candidate => isWithin(item, candidate) || isWithin(realPathAllowMissing(item), candidate)));
  } catch { return true; }
}
export function globRegex(pattern: string): RegExp {
  const input = pattern.replace(/\\/g, "/");
  let source = "";
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === "*" && input[i + 1] === "*") {
      i++;
      if (input[i + 1] === "/") { source += "(?:.*/)?"; i++; } else source += ".*";
    } else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i");
}
export function isBlockedFilePath(filePath: string, patterns: readonly string[]): boolean {
  const candidate = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (candidate.split("/").some(segment => segment.toLowerCase() === ".git")) return true;
  const parts = candidate.split("/");
  return [...REQUIRED_BLOCKS, ...patterns].some(pattern => {
    const regex = globRegex(pattern);
    return parts.some((_, index) => regex.test(parts.slice(0, index + 1).join("/")));
  });
}
export function assertFileAllowed(root: string, filePath: string, config: BridgeConfig, mustExist = false): string {
  const physical = resolveContainedPath(root, filePath, { mustExist });
  const managed = isWithin(config.isolation.worktree_root, root);
  if (isForbiddenWorkspacePath(physical, config.projectRoot, process.env, managed)) throw new BridgeError("PATH_FORBIDDEN", "目标路径属于硬性禁入目录，父目录白名单也不能绕过。");
  if (isBlockedFilePath(filePath, config.security.blocked_file_patterns) || isBlockedFilePath(path.relative(root, physical), config.security.blocked_file_patterns)) throw new BridgeError("FILE_BLOCKED", "该文件命中敏感文件规则，已拒绝访问。");
  return physical;
}
export function stripSpill(text: string): string {
  return text.replace(/^.*(?:Full .* result stored at:|\[output truncated; full output:).*$/gmi, "[结果已截断；请缩小 pattern/include 范围或用 read 的 offset 分页，禁止读取本机临时输出文件。]");
}
export function sanitizeSearchOutput(text: string, root: string, patterns: readonly string[], projectRoot = PROJECT_ROOT, managed = false): string {
  return stripSpill(text).split(/\r?\n/).filter(line => {
    if (!line.trim() || line.startsWith("[结果已截断")) return true;
    const file = line.replace(/:\d+(?::\d+)?:.*$/, "").trim();
    try {
      const real = resolveContainedPath(root, file, { mustExist: true });
      return !isForbiddenWorkspacePath(real, projectRoot, process.env, managed) && !isBlockedFilePath(file, patterns) && !isBlockedFilePath(path.relative(root, real), patterns);
    } catch { return false; }
  }).join("\n");
}
export function requireWorkspace(config: BridgeConfig, requested: string): string {
  const physical = realPathAllowMissing(expandPath(requested));
  if (isForbiddenWorkspacePath(physical, config.projectRoot)) throw new BridgeError("WORKSPACE_FORBIDDEN", "该目录属于硬性禁入目录。");
  if (!config.allowed_workspaces.some(root => isWithin(root, physical))) throw new BridgeError("WORKSPACE_DENIED", "该工作区尚未加入 config.yaml 的 allowed_workspaces。");
  return fs.realpathSync.native(physical);
}
export class ConfigLoader {
  private signature = "";
  private snapshot?: BridgeConfig;
  constructor(private readonly root = PROJECT_ROOT, private readonly warn: (message: string) => void = console.warn) {}
  getConfigSnapshot = (): BridgeConfig => {
    try {
      const yamlPath = path.join(this.root, "config.yaml"), envPath = path.join(this.root, ".env");
      const signature = [yamlPath, envPath].map(file => { const s = fs.statSync(file); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; }).join("/");
      if (signature === this.signature && this.snapshot) return this.snapshot;
      const raw = schema.parse(parse(fs.readFileSync(yamlPath, "utf8").replace(/^\uFEFF/, "")));
      const env = parseEnv(fs.readFileSync(envPath, "utf8"));
      if (Object.keys(env).some(key => key.toUpperCase().startsWith("DSH_"))) throw new BridgeError("ENV_FORBIDDEN_KEY", "dsh 启动器禁止在 .env 中声明 DSH_ 前缀变量；只读历史目录覆盖请改用 SESSIONS_HOME，或通过系统环境变量设置 DSH_HOME。");
      const host = env.BRIDGE_HOST || raw.server.host;
      const port = Number(env.BRIDGE_PORT || raw.server.port);
      if (!["127.0.0.1", "::1"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new BridgeError("SERVER_INVALID", "绑定地址只允许回环地址，端口必须有效。");
      const base = env.PUBLIC_BASE_URL || raw.server.public_base_url;
      if (base && (new URL(base).protocol !== "https:" || new URL(base).username || new URL(base).password || new URL(base).pathname !== "/" || new URL(base).search || new URL(base).hash)) throw new BridgeError("BASE_URL_INVALID", "公网地址必须为无路径、无凭据的 HTTPS 源站地址。");
      const mode = env.AUTH_MODE || "oauth";
      if (mode !== "oauth" && mode !== "bearer") throw new BridgeError("AUTH_INVALID", "AUTH_MODE 只允许 oauth 或 bearer。");
      for (const key of ["ADMIN_APPROVAL_SECRET", "OAUTH_CLIENT_SECRET", "STATIC_BEARER_TOKEN"]) if (!/^[a-fA-F0-9]{64}$/.test(env[key] ?? "")) throw new BridgeError("SECRET_INVALID", `请运行 init_env.ps1 初始化 ${key}，必须为 32 字节随机十六进制值。`);
      if (!env.OAUTH_CLIENT_ID) throw new BridgeError("CLIENT_INVALID", "缺少 OAUTH_CLIENT_ID，请初始化环境。");
      const roots = raw.allowed_workspaces.map(item => {
        const expanded = expandPath(item);
        if (isForbiddenWorkspacePath(expanded, this.root)) throw new BridgeError("WORKSPACE_FORBIDDEN", "白名单包含硬性禁入目录，请修正配置。");
        if (!fs.statSync(expanded).isDirectory()) throw new BridgeError("WORKSPACE_INVALID", "白名单条目必须为存在的目录。");
        return fs.realpathSync.native(expanded);
      });
      const worktreeRoot = realPathAllowMissing(expandPath(raw.isolation.worktree_root));
      if (isForbiddenWorkspacePath(worktreeRoot, this.root, process.env, true)) throw new BridgeError("WORKTREE_INVALID", "Worktree 托管区不能使用系统、凭据、自身项目或磁盘根目录。");
      if (isWithin(this.root, worktreeRoot) || roots.some(root => isWithin(root, worktreeRoot) || isWithin(worktreeRoot, root))) throw new BridgeError("WORKTREE_INVALID", "Worktree 托管区必须位于桥接项目及所有白名单项目之外。");
      for (const uri of raw.oauth.allowed_redirect_uris) {
        const url = new URL(uri);
        if (url.protocol !== "https:" || url.hash || url.username || url.password || uri.includes("*")) throw new BridgeError("REDIRECT_INVALID", "回调地址必须是无通配符、无片段、无凭据的精确 HTTPS 地址。");
      }
      const snapshot: BridgeConfig = {
        projectRoot: this.root, configPath: yamlPath,
        server: Object.freeze({ host, port, public_base_url: base.replace(/\/$/, "") }),
        allowed_workspaces: Object.freeze(roots),
        security: Object.freeze({ ...raw.security, blocked_file_patterns: Object.freeze([...new Set([...REQUIRED_BLOCKS, ...raw.security.blocked_file_patterns])]) }),
        isolation: Object.freeze({ ...raw.isolation, worktree_root: worktreeRoot }),
        oauth: Object.freeze({ ...raw.oauth, allowed_redirect_uris: Object.freeze(raw.oauth.allowed_redirect_uris) }),
        env: Object.freeze({ authMode: mode, adminSecret: env.ADMIN_APPROVAL_SECRET, clientId: env.OAUTH_CLIENT_ID, clientSecret: env.OAUTH_CLIENT_SECRET, staticToken: env.STATIC_BEARER_TOKEN, dshHome: expandPath(env.SESSIONS_HOME || process.env.DSH_HOME || path.join(process.env.USERPROFILE ?? os.homedir(), ".dsh")) })
      };
      this.snapshot = Object.freeze(snapshot); this.signature = signature;
      return this.snapshot;
    } catch (error) {
      if (!this.snapshot) throw error;
      this.warn(`配置热加载失败，继续使用上一次合法快照：${redact(error instanceof BridgeError ? error.message : "文件不可读或配置格式不合法")}`);
      return this.snapshot;
    }
  };
}
