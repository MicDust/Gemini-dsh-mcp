import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import type { BridgeConfig, BuildProfileConfig, BuildSettings, BuildStepName, GhostSettings, GitSettings, IsolationSettings, McpGatewaySettings, McpServerConfig, MissingWorkspaceEntry, PwshAccess, PwshSandboxPolicy, SkillSettings, WorkspaceAccess } from "./types.js";
import { BridgeError, redact } from "./common.js";
import { DEFAULT_REDIRECT_URI_PATTERNS, validateRedirectPattern } from "../scripts/oauth_core.mjs";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REQUIRED_BLOCKS = ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*.pfx", "**/.credentials.yaml", "**/*secret*", "**/.git/**"];
const workspaceGroupSchema = z.union([
  z.array(z.string().min(1)),
  z.object({
    enable_pwsh: z.boolean().default(false),
    sandbox: z.enum(["restricted", "full_access"]).optional(),
    paths: z.array(z.string().min(1)).nullish()
  }).strict()
]).nullish();
const ghostDefaults = {
  enabled: false, allow_actions: false, binary: "~/.agents/tools/ghost/ghost-mcp.exe",
  call_timeout_ms: 25000, idle_shutdown_minutes: 10, max_image_kb: 1536
} satisfies GhostSettings;
const buildDefaults: BuildSettings = Object.freeze({
  enabled: false,
  default_foreground_ms: 25000,
  max_concurrent: 2,
  profiles: Object.freeze({}),
  workspace_profiles: Object.freeze({})
});
const gitDefaults: GitSettings = Object.freeze({
  enabled: false,
  allow_push: false,
  allow_local_remotes: false,
  timeout_ms: 30000
});
const mcpGatewayDefaults: McpGatewaySettings = Object.freeze({
  enabled: false,
  allow_actions: false,
  call_timeout_ms: 25000,
  idle_shutdown_minutes: 10,
  max_image_kb: 1536,
  servers: Object.freeze({})
});
const PROFILE_NAME_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FORBIDDEN_BUILD_ENV_KEYS = new Set([
  "COMSPEC", "SYSTEMROOT", "WINDIR", "PATHEXT",
  "ADMIN_APPROVAL_SECRET", "OAUTH_CLIENT_SECRET", "OAUTH_CLIENT_ID",
  "STATIC_BEARER_TOKEN", "AUTH_MODE", "PUBLIC_BASE_URL", "BRIDGE_HOST", "BRIDGE_PORT"
]);
const buildProfileSchema = z.object({
  trust: z.enum(["host", "sandbox"]).default("host"),
  description: z.string().max(240).optional(),
  workdir_rel: z.string().max(512).default("."),
  msvc_arch: z.enum(["x64", "x86", "arm64"]).optional(),
  env_script: z.string().min(1).max(1024).optional(),
  env: z.record(z.string().min(1).max(128), z.string().max(4096)).default({}),
  outputs: z.array(z.string().min(1).max(256)).default(["build"]),
  allow_target: z.boolean().default(false),
  steps: z.object({
    configure: z.array(z.string().min(1).max(1024)).min(1).max(64).optional(),
    build: z.array(z.string().min(1).max(1024)).min(1).max(64).optional(),
    test: z.array(z.string().min(1).max(1024)).min(1).max(64).optional(),
    clean: z.array(z.string().min(1).max(1024)).min(1).max(64).optional()
  }).strict()
}).strict();
const mcpServerSchema = z.object({
  enabled: z.boolean().default(true),
  transport: z.enum(["stdio", "streamable-http"]),
  description: z.string().max(240).optional(),
  command: z.string().min(1).max(1024).optional(),
  args: z.array(z.string().max(2048)).max(64).default([]),
  env_from: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128)).max(32).default([]),
  url: z.string().url().max(1024).optional(),
  allow_remote_http: z.boolean().default(false),
  allow_read: z.array(z.string().min(1).max(128)).max(128).default([]),
  allow_write: z.array(z.string().min(1).max(128)).max(128).default([])
}).strict();
const schema = z.object({
  build: z.object({
    enabled: z.boolean().default(buildDefaults.enabled),
    default_foreground_ms: z.number().int().min(1000).max(35000).default(buildDefaults.default_foreground_ms),
    max_concurrent: z.number().int().min(1).max(8).default(buildDefaults.max_concurrent),
    profiles: z.record(z.string().regex(PROFILE_NAME_REGEX).max(64), buildProfileSchema).default({}),
    workspace_profiles: z.record(z.string().min(1).max(1024), z.array(z.string().regex(PROFILE_NAME_REGEX).max(64)).max(32)).default({})
  }).strict().nullish(),
  git: z.object({
    enabled: z.boolean().default(gitDefaults.enabled),
    allow_push: z.boolean().default(gitDefaults.allow_push),
    allow_local_remotes: z.boolean().default(gitDefaults.allow_local_remotes),
    timeout_ms: z.number().int().min(1000).max(40000).default(gitDefaults.timeout_ms)
  }).strict().nullish(),
  mcp_gateway: z.object({
    enabled: z.boolean().default(mcpGatewayDefaults.enabled),
    allow_actions: z.boolean().default(mcpGatewayDefaults.allow_actions),
    call_timeout_ms: z.number().int().min(1000).max(40000).default(mcpGatewayDefaults.call_timeout_ms),
    idle_shutdown_minutes: z.number().int().min(0).max(1440).default(mcpGatewayDefaults.idle_shutdown_minutes),
    max_image_kb: z.number().int().min(64).max(4096).default(mcpGatewayDefaults.max_image_kb),
    servers: z.record(z.string().regex(PROFILE_NAME_REGEX).max(64), mcpServerSchema).default({})
  }).strict().nullish(),
  ghost: z.object({
    enabled: z.boolean().default(ghostDefaults.enabled),
    allow_actions: z.boolean().default(ghostDefaults.allow_actions),
    binary: z.string().min(1).default(ghostDefaults.binary),
    call_timeout_ms: z.number().int().min(1000).max(40000).default(ghostDefaults.call_timeout_ms),
    idle_shutdown_minutes: z.number().int().min(0).max(1440).default(ghostDefaults.idle_shutdown_minutes),
    max_image_kb: z.number().int().min(64).max(4096).default(ghostDefaults.max_image_kb)
  }).strict().nullish(),
  skills: z.object({
    enabled: z.boolean().default(true),
    user_dir: z.string().min(1).optional(),
    workspace_skills: z.boolean().default(true)
  }).strict().nullish(),
  server: z.object({ host: z.enum(["127.0.0.1", "::1"]), port: z.number().int().min(1).max(65535), public_base_url: z.string() }),
  allowed_workspaces: z.union([z.array(z.string().min(1)), z.object({ read_write: workspaceGroupSchema, read_only: workspaceGroupSchema }).strict()]),
  default_workspace: z.string().nullish(),
  security: z.object({ blocked_file_patterns: z.array(z.string()), history_scope: z.enum(["allowed_only", "all"]), enable_pwsh: z.boolean().optional() }),
  isolation: z.object({
    worktree_root: z.string().min(1), branch_prefix: z.string().regex(/^task\/[A-Za-z0-9_-]+$/),
    git_mode: z.enum(["in_place", "worktree"]).optional(),
    worktree_workspaces: z.array(z.string().min(1)).optional(),
    implicit_task_ttl_hours: z.number().positive().max(8760).optional(),
    max_backup_total_mb: z.number().int().min(1).max(65536).optional(),
    max_git_snapshots_per_repo: z.number().int().min(1).max(100).optional()
  }).strict(),
  oauth: z.object({
    allow_dynamic_registration: z.boolean().default(true),
    lock_registration_after_bind: z.boolean().default(true),
    unactivated_client_ttl_minutes: z.number().int().min(1).max(1440).default(15),
    access_token_ttl_hours: z.number().positive().max(8760).default(4),
    refresh_token_ttl_days: z.number().int().min(1).max(365).default(30),
    allowed_redirect_uris: z.array(z.string().url()).default([]),
    allowed_redirect_uri_patterns: z.array(z.string().min(1).max(512)).optional()
  }).strict()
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
function substitutePath(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/^~(?=$|[\\/])/, env.USERPROFILE ?? os.homedir()).replace(/%([^%]+)%/g, (_, name: string) => {
    const item = env[name];
    if (!item) throw new BridgeError("ENV_MISSING", `缺少路径环境变量：${name}`);
    return item;
  });
}
export function expandPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(substitutePath(value, env));
}
export function ghostSettings(config: BridgeConfig, env: NodeJS.ProcessEnv = process.env): GhostSettings {
  return config.ghost ?? Object.freeze({ ...ghostDefaults, binary: expandPath(ghostDefaults.binary, env) });
}
export function buildSettings(config: BridgeConfig): BuildSettings {
  return config.build ?? buildDefaults;
}
export function gitSettings(config: BridgeConfig): GitSettings {
  return config.git ?? gitDefaults;
}
export function mcpGatewaySettings(config: BridgeConfig): McpGatewaySettings {
  return config.mcp_gateway ?? mcpGatewayDefaults;
}
export function skillSettings(config: BridgeConfig, env: NodeJS.ProcessEnv = process.env): SkillSettings {
  if (config.skills) return config.skills;
  return Object.freeze({
    enabled: true,
    user_dir: expandPath("~/.agents/skills", env),
    workspace_skills: true
  });
}
export function isolationSettings(config: BridgeConfig): IsolationSettings {
  return Object.freeze({ git_mode: config.isolation.git_mode ?? "in_place", worktree_workspaces: config.isolation.worktree_workspaces ?? [], implicit_task_ttl_hours: config.isolation.implicit_task_ttl_hours ?? 48, max_backup_total_mb: config.isolation.max_backup_total_mb ?? 256, max_git_snapshots_per_repo: config.isolation.max_git_snapshots_per_repo ?? 10 });
}
export function useWorktree(config: BridgeConfig, root: string): boolean {
  const settings = isolationSettings(config);
  return settings.git_mode === "worktree" || settings.worktree_workspaces.some(item => isWithin(item, root));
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
export function validateExternalBinaryPath(
  rawBinary: string,
  context: { projectRoot: string; allowedWorkspaces: readonly string[]; worktreeRoot: string },
  extensions: readonly string[],
  errorPrefix: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  let physical: string, home: string, roots: string[];
  const drivePath = /^[A-Za-z]:[\\/]/;
  const normalizedExts = extensions.map(ext => ext.toLowerCase());
  try {
    if (!drivePath.test(rawBinary) && !/^(?:~[\\/]|%[^%\\/]+%)/.test(rawBinary)) throw new Error();
    const expanded = substitutePath(rawBinary, env);
    if (!drivePath.test(expanded) || !normalizedExts.includes(path.win32.extname(expanded).toLowerCase())) throw new Error();
    validateSegments(expanded);
    if (/[<>"|?*\x00-\x1f]/.test(expanded)
      || expanded.split(/[\\/]/).some(segment => /^(?:CONIN\$|CONOUT\$|COM[¹²³]|LPT[¹²³])(?:\.|$)/i.test(segment))) throw new Error();
    physical = realPathAllowMissing(expandPath(rawBinary, env));
    validateSegments(physical);
    if (!drivePath.test(physical) || !normalizedExts.includes(path.win32.extname(physical).toLowerCase())) throw new Error();
    home = realPathAllowMissing(env.USERPROFILE ?? os.homedir());
    roots = [context.projectRoot, context.worktreeRoot, ...context.allowedWorkspaces].map(realPathAllowMissing);
  } catch {
    throw new BridgeError(`${errorPrefix}_BINARY_INVALID`, `${label} 路径必须指向本机盘符下的 ${normalizedExts.join("/")} 文件，且不得包含上级跳转、设备路径或无效链接。`);
  }
  const parent = path.dirname(physical);
  if (normalizedPath(parent) === normalizedPath(path.parse(physical).root) || normalizedPath(parent) === normalizedPath(home)
    || roots.some(root => isWithin(root, physical) || isWithin(parent, root))) {
    throw new BridgeError(`${errorPrefix}_BINARY_FORBIDDEN`, `${label} 可执行文件不得位于桥接目录、托管区或任何白名单工作区内，防止通过工作区修改替换二进制绕过沙盒。`);
  }
  return physical;
}
export function validateGhostBinaryPath(
  rawBinary: string,
  context: { projectRoot: string; allowedWorkspaces: readonly string[]; worktreeRoot: string },
  env: NodeJS.ProcessEnv = process.env
): string {
  return validateExternalBinaryPath(rawBinary, context, [".exe"], "GHOST", "Ghost", env);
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
function restrictedWorkspacePaths(projectRoot: string, env: NodeJS.ProcessEnv, allowManagedWorktree: boolean): string[] {
  const home = env.USERPROFILE ?? os.homedir();
  return [
    projectRoot,
    path.join(home, ".dsh"),
    path.join(home, ".ssh"),
    path.join(home, ".claude"),
    path.join(home, ".codex"),
    path.join(home, ".gemini"),
    env.APPDATA,
    env.SystemRoot ?? env.SYSTEMROOT,
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    !allowManagedWorktree && env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "gemini-dsh-bridge")
  ].filter((item): item is string => typeof item === "string" && Boolean(item));
}
function tryRealPathAllowMissing(value: string): string | undefined {
  try { return realPathAllowMissing(value); } catch { return undefined; }
}
function isMissingPathError(error: unknown, targetPath: string): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  if (process.platform === "win32" && code === "UNKNOWN") {
    const driveRoot = path.parse(targetPath).root;
    if (driveRoot && !fs.existsSync(driveRoot)) return true;
  }
  return false;
}
// 不依赖目标盘符存在的逻辑禁入检查：用于区分未挂载盘符上的失效项目与硬性禁入目录。
function isLogicallyForbiddenWorkspacePath(value: string, projectRoot = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env, allowManagedWorktree = false): boolean {
  try {
    if (/^[A-Za-z]:[\\/]?$/.test(value)) return true;
    const logical = path.resolve(value);
    validateSegments(logical);
    const home = env.USERPROFILE ?? os.homedir();
    const homePhysical = tryRealPathAllowMissing(home);
    if (normalizedPath(logical) === normalizedPath(path.parse(logical).root)
      || normalizedPath(logical) === normalizedPath(home)
      || (homePhysical && normalizedPath(logical) === normalizedPath(homePhysical))) return true;
    const restricted = restrictedWorkspacePaths(projectRoot, env, allowManagedWorktree);
    return restricted.some(item => {
      if (isWithin(item, logical)) return true;
      const realItem = tryRealPathAllowMissing(item);
      return Boolean(realItem && isWithin(realItem, logical));
    });
  } catch { return true; }
}
type ResolvedWorkspaceEntry =
  | { readonly exists: true; readonly physical: string }
  | { readonly exists: false; readonly logical: string };
function resolveWorkspaceEntry(rawPath: string, projectRoot: string, env: NodeJS.ProcessEnv = process.env): ResolvedWorkspaceEntry {
  const expanded = expandPath(rawPath, env);
  if (isLogicallyForbiddenWorkspacePath(expanded, projectRoot, env)) {
    throw new BridgeError("WORKSPACE_FORBIDDEN", "白名单包含硬性禁入目录，请修正配置。");
  }
  try {
    const stat = fs.statSync(expanded);
    if (!stat.isDirectory()) throw new BridgeError("WORKSPACE_INVALID", "白名单条目必须为存在的目录。");
    if (isForbiddenWorkspacePath(expanded, projectRoot, env)) {
      throw new BridgeError("WORKSPACE_FORBIDDEN", "白名单包含硬性禁入目录，请修正配置。");
    }
    const physical = fs.realpathSync.native(expanded);
    if (isForbiddenWorkspacePath(physical, projectRoot, env)) {
      throw new BridgeError("WORKSPACE_FORBIDDEN", "白名单包含硬性禁入目录，请修正配置。");
    }
    return { exists: true, physical };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (isMissingPathError(error, expanded)) {
      // 若盘符存在且路径经过指向禁入区的软链接，仍须拦截。
      let logical = expanded;
      try {
        const resolved = realPathAllowMissing(expanded);
        if (isForbiddenWorkspacePath(resolved, projectRoot, env)) {
          throw new BridgeError("WORKSPACE_FORBIDDEN", "白名单包含硬性禁入目录，请修正配置。");
        }
        logical = resolved;
      } catch (inner) {
        if (inner instanceof BridgeError) throw inner;
      }
      return { exists: false, logical };
    }
    throw error;
  }
}
export function isForbiddenWorkspacePath(value: string, projectRoot = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env, allowManagedWorktree = false): boolean {
  try {
    if (/^[A-Za-z]:[\\/]?$/.test(value)) return true;
    const logical = path.resolve(value), physical = realPathAllowMissing(logical);
    const home = env.USERPROFILE ?? os.homedir();
    const restricted = restrictedWorkspacePaths(projectRoot, env, allowManagedWorktree);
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
  return text.replace(/^.*(?:Full .* result stored at:|\[output truncated; full output:|some output was dropped from memory; full output:).*$/gmi, "[结果已截断；请缩小 pattern/include 范围或用 read 的 offset 分页，禁止读取本机临时输出文件。]");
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
  let real: string;
  try {
    real = fs.realpathSync.native(physical);
    if (!fs.statSync(real).isDirectory()) throw new BridgeError("WORKSPACE_INVALID", "工作区路径必须为已存在的目录。");
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new BridgeError("WORKSPACE_INVALID", "工作区目录不存在或不是目录，请检查本机路径。");
    throw error;
  }
  return real;
}
export function resolveWorkspace(config: BridgeConfig, requested?: string): { root: string; usedDefault: boolean } {
  if (requested !== undefined) {
    if (!requested.trim()) throw new BridgeError("WORKSPACE_INVALID", "workspace 不能为空白字符串；如需使用默认工作空间请省略 workspace 参数。");
    return { root: requireWorkspace(config, requested), usedDefault: false };
  }
  if (!config.default_workspace) {
    throw new BridgeError("ARGUMENT_REQUIRED", "未提供 workspace（或 task_id）且尚未在 config.yaml 配置 default_workspace；请先调用 workspace_list 选择工作区，或在 config.yaml 中配置 default_workspace。");
  }
  return { root: requireWorkspace(config, config.default_workspace), usedDefault: true };
}
// 目录权限按显式条目的最长路径匹配；同长度只读优先。
export function workspaceAccess(config: Pick<BridgeConfig, "allowed_workspaces" | "writable_workspaces" | "readonly_workspaces">, physicalPath: string): WorkspaceAccess | undefined {
  const target = normalizedPath(physicalPath);
  const writable = config.writable_workspaces ?? [];
  const readonly = config.readonly_workspaces ?? config.allowed_workspaces.filter(root => !writable.some(item => normalizedPath(item) === normalizedPath(root)));
  let length = -1, access: WorkspaceAccess | undefined;
  for (const [roots, mode] of [[writable, "read-write"], [readonly, "read-only"]] as const) {
    for (const root of roots) {
      const normalized = normalizedPath(root);
      if (isWithin(normalized, target) && (normalized.length > length || normalized.length === length && mode === "read-only")) {
        length = normalized.length; access = mode;
      }
    }
  }
  return access;
}
// 支持尚未存在的文件；目录入口仍先调用 requireWorkspace 确认目录存在。
export function requireWritable(config: BridgeConfig, requestedOrPhysical: string): string {
  const physical = realPathAllowMissing(expandPath(requestedOrPhysical));
  if (isForbiddenWorkspacePath(physical, config.projectRoot)) throw new BridgeError("WORKSPACE_FORBIDDEN", "该目录属于硬性禁入目录。");
  if (!config.allowed_workspaces.some(root => isWithin(root, physical))) throw new BridgeError("WORKSPACE_DENIED", "该工作区尚未加入 config.yaml 的 allowed_workspaces。");
  if (workspaceAccess(config, physical) !== "read-write") throw new BridgeError("WORKSPACE_READ_ONLY", "该目录在 config.yaml 中为只读不改；需要修改请移到 allowed_workspaces.read_write。");
  return physical;
}
export function pwshAccess(config: BridgeConfig): PwshAccess {
  return config.pwsh_access ?? { read_write: config.security.enable_pwsh, read_only: false };
}
export function pwshRwSandbox(config: BridgeConfig): PwshSandboxPolicy {
  return config.pwsh_rw_sandbox ?? "restricted";
}
export function workspacePwshEnabled(config: BridgeConfig, requestedOrPhysical: string): boolean {
  try {
    const physical = realPathAllowMissing(expandPath(requestedOrPhysical));
    if (isForbiddenWorkspacePath(physical, config.projectRoot)) return false;
    const access = workspaceAccess(config, physical);
    if (!access) return false;
    const flags = pwshAccess(config);
    return access === "read-write" ? flags.read_write : flags.read_only;
  } catch { return false; }
}
export function assertStoreRoot(config: Pick<BridgeConfig, "projectRoot" | "allowed_workspaces"> & { isolation: { readonly worktree_root: string } }, storeRoot = config.isolation.worktree_root): string {
  try {
    const physical = realPathAllowMissing(expandPath(storeRoot));
    if (!isForbiddenWorkspacePath(physical, config.projectRoot, process.env, true) && !isWithin(config.projectRoot, physical) && !config.allowed_workspaces.some(root => isWithin(root, physical) || isWithin(physical, root))) return physical;
  } catch { /* 统一把无效路径、缺失环境变量和目录校验失败作为托管区错误。 */ }
  throw new BridgeError("WORKTREE_INVALID", "托管区必须位于桥接项目及所有白名单之外，且不能使用系统、凭据或磁盘根目录。");
}
export class ConfigLoader {
  private signature = "";
  private failedSignature?: string;
  private loadError?: string;
  private snapshot?: BridgeConfig;
  private warnedMissingGhost?: string;
  private warnedMissingWorkspaces = "";
  lastError = (): string | undefined => this.loadError;
  constructor(private readonly root = PROJECT_ROOT, private readonly warn: (message: string) => void = console.warn) {}
  getConfigSnapshot = (): BridgeConfig => {
    let attemptedSignature = "unreadable";
    try {
      const yamlPath = path.join(this.root, "config.yaml"), envPath = path.join(this.root, ".env");
      const signature = [yamlPath, envPath].map(file => { const s = fs.statSync(file); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; }).join("/");
      attemptedSignature = signature;
      if (signature === this.failedSignature && this.snapshot) return this.snapshot;
      if (signature === this.signature && this.snapshot && !this.loadError) return this.snapshot;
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
      const legacy = Array.isArray(raw.allowed_workspaces);
      const parseTier = (tier: z.infer<typeof workspaceGroupSchema>, fallbackPwsh: boolean): { paths: readonly string[]; enablePwsh: boolean; sandbox?: PwshSandboxPolicy; explicitObject: boolean } => {
        if (!tier) return { paths: [], enablePwsh: fallbackPwsh, explicitObject: false };
        if (Array.isArray(tier)) return { paths: tier, enablePwsh: fallbackPwsh, explicitObject: false };
        return { paths: tier.paths ?? [], enablePwsh: tier.enable_pwsh, ...(tier.sandbox ? { sandbox: tier.sandbox } : {}), explicitObject: true };
      };
      const legacyPwsh = raw.security.enable_pwsh ?? false;
      const roGroup = Array.isArray(raw.allowed_workspaces) ? { paths: raw.allowed_workspaces, enablePwsh: false, explicitObject: false } : parseTier(raw.allowed_workspaces.read_only, false);
      if (roGroup.sandbox === "full_access") {
        throw new BridgeError("PWSH_SANDBOX_FORBIDDEN", "allowed_workspaces.read_only 只读档禁止设置 sandbox: \"full_access\"（只读档命令始终强制 read-only 沙盒）。");
      }
      const rwGroup = Array.isArray(raw.allowed_workspaces) ? { paths: [] as string[], enablePwsh: false, explicitObject: false } : parseTier(raw.allowed_workspaces.read_write, legacyPwsh);
      const redundantGlobalPwsh = (roGroup.explicitObject || rwGroup.explicitObject) && raw.security.enable_pwsh !== undefined;
      const collectRoots = (items: readonly string[]): { existing: string[]; missing: string[] } => {
        const existing = new Map<string, string>();
        const missing = new Map<string, string>();
        for (const item of items) {
          const resolved = resolveWorkspaceEntry(item, this.root);
          if (resolved.exists) existing.set(normalizedPath(resolved.physical), resolved.physical);
          else missing.set(normalizedPath(resolved.logical), resolved.logical);
        }
        return { existing: [...existing.values()], missing: [...missing.values()] };
      };
      const roResult = collectRoots(roGroup.paths);
      const rwResult = collectRoots(rwGroup.paths);
      const readonlyRoots = roResult.existing;
      const readonlyKeys = new Set(readonlyRoots.map(normalizedPath));
      const requestedWritable = rwResult.existing;
      const overlap = requestedWritable.some(root => readonlyKeys.has(normalizedPath(root)));
      const writableRoots = requestedWritable.filter(root => !readonlyKeys.has(normalizedPath(root)));
      const roots = [...new Map([...readonlyRoots, ...writableRoots].map(root => [normalizedPath(root), root])).values()];
      const existingKeys = new Set(roots.map(normalizedPath));
      const missingMap = new Map<string, MissingWorkspaceEntry>();
      for (const [tier, items] of [["read_only", roResult.missing], ["read_write", rwResult.missing]] as const) {
        for (const item of items) {
          const key = normalizedPath(item);
          if (!existingKeys.has(key) && !missingMap.has(key)) missingMap.set(key, Object.freeze({ path: item, tier }));
        }
      }
      const missingWorkspaces = [...missingMap.values()];
      // 若缺失的只读条目落在有效可写目录内，仍保留在 readonly_workspaces 中维持最长匹配只读防线。
      const readonlyProtectionRoots = roResult.missing.filter(item => !existingKeys.has(normalizedPath(item)) && writableRoots.some(root => isWithin(root, item)));
      const effectiveReadonlyRoots = [...readonlyRoots, ...readonlyProtectionRoots];
      const isMissingConfigured = (candidate: string): boolean => missingWorkspaces.some(entry => isWithin(entry.path, candidate));
      const guardedWorkspaces = [...roots, ...missingWorkspaces.map(entry => tryRealPathAllowMissing(entry.path)).filter((item): item is string => Boolean(item))];

      let defaultWorkspace: string | undefined;
      let missingDefaultWorkspace: string | undefined;
      const rawDefaultWorkspace = raw.default_workspace?.trim();
      if (rawDefaultWorkspace) {
        const expandedDefault = expandPath(rawDefaultWorkspace);
        if (isLogicallyForbiddenWorkspacePath(expandedDefault, this.root)) throw new BridgeError("DEFAULT_WORKSPACE_FORBIDDEN", "default_workspace 属于硬性禁入目录，请修正配置。");
        let defaultStat: fs.Stats | undefined;
        try {
          defaultStat = fs.statSync(expandedDefault);
        } catch (error) {
          if (!isMissingPathError(error, expandedDefault)) throw error;
          let logicalDefault = expandedDefault;
          try {
            const resolvedDefault = realPathAllowMissing(expandedDefault);
            if (isForbiddenWorkspacePath(resolvedDefault, this.root)) throw new BridgeError("DEFAULT_WORKSPACE_FORBIDDEN", "default_workspace 指向硬性禁入目录，请修正配置。");
            logicalDefault = resolvedDefault;
          } catch (inner) {
            if (inner instanceof BridgeError) throw inner;
          }
          if (isMissingConfigured(logicalDefault)) {
            missingDefaultWorkspace = logicalDefault;
          } else {
            throw new BridgeError("DEFAULT_WORKSPACE_INVALID", "default_workspace 必须为已存在的目录。");
          }
        }
        if (defaultStat) {
          if (!defaultStat.isDirectory()) throw new BridgeError("DEFAULT_WORKSPACE_INVALID", "default_workspace 必须为已存在的目录。");
          if (isForbiddenWorkspacePath(expandedDefault, this.root)) throw new BridgeError("DEFAULT_WORKSPACE_FORBIDDEN", "default_workspace 属于硬性禁入目录，请修正配置。");
          const physicalDefault = fs.realpathSync.native(expandedDefault);
          if (isForbiddenWorkspacePath(physicalDefault, this.root)) throw new BridgeError("DEFAULT_WORKSPACE_FORBIDDEN", "default_workspace 指向硬性禁入目录，请修正配置。");
          if (!roots.some(root => isWithin(root, physicalDefault))) throw new BridgeError("DEFAULT_WORKSPACE_NOT_ALLOWED", "default_workspace 必须位于 allowed_workspaces（read_write 或 read_only）白名单内。");
          defaultWorkspace = physicalDefault;
        }
      }
      const worktreeRoot = assertStoreRoot({ projectRoot: this.root, allowed_workspaces: guardedWorkspaces, isolation: { worktree_root: raw.isolation.worktree_root } });
      const worktreeResult = collectRoots(raw.isolation.worktree_workspaces ?? []);
      const worktreeWorkspaces = worktreeResult.existing;
      const missingRwRoots = missingWorkspaces.filter(entry => entry.tier === "read_write").map(entry => entry.path);
      const allRoGuards = [...effectiveReadonlyRoots, ...roResult.missing];
      const isMissingWritableConfigured = (candidate: string): boolean =>
        missingRwRoots.some(rwPath => isWithin(rwPath, candidate))
        && !allRoGuards.some(roPath => isWithin(roPath, candidate) && normalizedPath(roPath).length >= Math.max(...missingRwRoots.filter(rwPath => isWithin(rwPath, candidate)).map(rwPath => normalizedPath(rwPath).length)));
      if (worktreeResult.missing.some(item => !isMissingWritableConfigured(item))) {
        throw new BridgeError("WORKTREE_WORKSPACE_INVALID", "强制 Worktree 的目录必须已存在且位于可读可改白名单内（仅当所属 read_write 白名单目录整体不存在时才随之跳过）。");
      }
      const missingWorktreeWorkspaces = worktreeResult.missing;
      if (worktreeWorkspaces.some(item => !writableRoots.some(root => isWithin(root, item)) || workspaceAccess({ allowed_workspaces: roots, writable_workspaces: writableRoots, readonly_workspaces: effectiveReadonlyRoots }, item) !== "read-write")) throw new BridgeError("WORKTREE_WORKSPACE_INVALID", "强制 Worktree 的目录必须位于可读可改白名单内，且不能属于只读档。");
      for (const uri of raw.oauth.allowed_redirect_uris) {
        const url = new URL(uri);
        if (url.protocol !== "https:" || url.hash || url.username || url.password || uri.includes("*")) throw new BridgeError("REDIRECT_INVALID", "回调地址必须是无通配符、无片段、无凭据的精确 HTTPS 地址。");
      }
      const redirectPatterns = raw.oauth.allowed_redirect_uri_patterns ?? [...DEFAULT_REDIRECT_URI_PATTERNS];
      for (const pattern of redirectPatterns) {
        try {
          validateRedirectPattern(pattern);
        } catch (error) {
          throw new BridgeError("REDIRECT_PATTERN_INVALID", error instanceof Error ? error.message : "回调地址正则配置不合法。");
        }
      }
      const longAccessTtl = raw.oauth.access_token_ttl_hours > 24;
      const tierPwsh: PwshAccess = Object.freeze({ read_write: rwGroup.enablePwsh, read_only: roGroup.enablePwsh });
      const enabled = raw.skills?.enabled ?? true, workspace_skills = raw.skills?.workspace_skills ?? true;
      const userDir = expandPath(raw.skills?.user_dir ?? "~/.agents/skills");
      if (enabled && isForbiddenWorkspacePath(userDir, this.root)) throw new BridgeError("SKILLS_DIR_FORBIDDEN", "技能目录不允许指向硬性禁入目录（仅允许 ~/.agents/skills 等安全目录）。");
      const ghostRaw = raw.ghost ?? ghostDefaults;
      let missingGhost: string | undefined;
      if (ghostRaw.enabled) {
        const physical = validateGhostBinaryPath(ghostRaw.binary, { projectRoot: this.root, allowedWorkspaces: guardedWorkspaces, worktreeRoot });
        if (!fs.existsSync(physical)) missingGhost = physical;
        else if (!fs.statSync(physical).isFile()) throw new BridgeError("GHOST_BINARY_INVALID", "Ghost 路径必须指向普通可执行文件。");
      }
      const buildRaw = raw.build ?? buildDefaults;
      const validatedProfiles: Record<string, BuildProfileConfig> = {};
      for (const [profileName, profile] of Object.entries(buildRaw.profiles)) {
        if (profile.msvc_arch && profile.env_script) {
          throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 不能同时设置 msvc_arch 与 env_script。`);
        }
        const stepEntries = Object.entries(profile.steps).filter(([, argv]) => Array.isArray(argv) && argv.length > 0);
        if (stepEntries.length === 0) {
          throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 至少需要定义一个 steps 命令数组。`);
        }
        for (const [, argv] of stepEntries) {
          if (argv.some(item => item.includes("\0") || /[\r\n]/.test(item))) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 的步骤参数不得包含空字符或换行符。`);
          }
        }
        const relCheck = profile.workdir_rel.replace(/\\/g, "/");
        if (path.isAbsolute(profile.workdir_rel) || relCheck.split("/").includes("..") || relCheck.includes(":")) {
          throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 的 workdir_rel 必须为工作区内的安全相对路径。`);
        }
        for (const out of profile.outputs) {
          const outNorm = out.replace(/\\/g, "/");
          if (path.isAbsolute(out) || outNorm.split("/").includes("..") || outNorm.includes(":") || outNorm === "." || outNorm.replace(/\/+$/, "") === "") {
            throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 的 outputs 项（${out}）必须为工作区内安全的相对子目录。`);
          }
          try {
            validateSegments(out);
          } catch {
            throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 的 outputs 项（${out}）包含非法路径段或设备名。`);
          }
        }
        for (const key of Object.keys(profile.env)) {
          const upper = key.toUpperCase();
          if (FORBIDDEN_BUILD_ENV_KEYS.has(upper) || upper.startsWith("DSH_")) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `构建配方 ${profileName} 不允许覆盖受保护环境变量：${key}。`);
          }
        }
        let envScript: string | undefined;
        if (profile.env_script) {
          envScript = validateExternalBinaryPath(
            profile.env_script,
            { projectRoot: this.root, allowedWorkspaces: guardedWorkspaces, worktreeRoot },
            [".bat", ".cmd"],
            "BUILD_ENV_SCRIPT",
            `构建环境脚本(${profileName})`
          );
        }
        const frozenSteps: Partial<Record<BuildStepName, readonly string[]>> = {};
        for (const [stepName, argv] of stepEntries) {
          frozenSteps[stepName as BuildStepName] = Object.freeze([...argv]);
        }
        validatedProfiles[profileName] = Object.freeze({
          trust: profile.trust,
          ...(profile.description ? { description: profile.description } : {}),
          workdir_rel: profile.workdir_rel,
          ...(profile.msvc_arch ? { msvc_arch: profile.msvc_arch } : {}),
          ...(envScript ? { env_script: envScript } : {}),
          env: Object.freeze({ ...profile.env }),
          outputs: Object.freeze([...profile.outputs]),
          allow_target: profile.allow_target,
          steps: Object.freeze(frozenSteps)
        });
      }
      const validatedWorkspaceProfiles: Record<string, readonly string[]> = {};
      const missingBuildWorkspaces: string[] = [];
      for (const [rawWs, profileList] of Object.entries(buildRaw.workspace_profiles)) {
        const expandedWs = expandPath(rawWs);
        if (isLogicallyForbiddenWorkspacePath(expandedWs, this.root)) {
          throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 包含禁入目录：${rawWs}`);
        }
        for (const name of profileList) {
          if (!Object.hasOwn(validatedProfiles, name)) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 引用了未定义的配方：${name}`);
          }
        }
        if (fs.existsSync(expandedWs)) {
          if (isForbiddenWorkspacePath(expandedWs, this.root)) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 包含禁入目录：${rawWs}`);
          }
          const physicalWs = fs.realpathSync.native(expandedWs);
          if (isForbiddenWorkspacePath(physicalWs, this.root)) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 包含禁入目录：${rawWs}`);
          }
          if (!roots.some(root => isWithin(root, physicalWs))) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 路径必须位于 allowed_workspaces 内：${rawWs}`);
          }
          validatedWorkspaceProfiles[physicalWs] = Object.freeze([...new Set(profileList)]);
        } else {
          const resolvedWs = tryRealPathAllowMissing(expandedWs);
          if (resolvedWs && isForbiddenWorkspacePath(resolvedWs, this.root)) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 包含禁入目录：${rawWs}`);
          }
          const candidateWs = resolvedWs ?? expandedWs;
          if (isMissingConfigured(candidateWs)) {
            missingBuildWorkspaces.push(candidateWs);
            continue;
          }
          if (!roots.some(root => isWithin(root, candidateWs))) {
            throw new BridgeError("BUILD_CONFIG_INVALID", `build.workspace_profiles 路径必须位于 allowed_workspaces 内：${rawWs}`);
          }
          validatedWorkspaceProfiles[candidateWs] = Object.freeze([...new Set(profileList)]);
        }
      }
      const buildSnapshot: BuildSettings = Object.freeze({
        enabled: buildRaw.enabled,
        default_foreground_ms: buildRaw.default_foreground_ms,
        max_concurrent: buildRaw.max_concurrent,
        profiles: Object.freeze(validatedProfiles),
        workspace_profiles: Object.freeze(validatedWorkspaceProfiles)
      });

      const mcpRaw = raw.mcp_gateway ?? mcpGatewayDefaults;
      const validatedServers: Record<string, McpServerConfig> = {};
      for (const [serverName, srv] of Object.entries(mcpRaw.servers)) {
        if (srv.transport === "stdio") {
          if (!srv.command) throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName}（stdio）必须配置 command。`);
          if (srv.enabled) {
            validateExternalBinaryPath(
              srv.command,
              { projectRoot: this.root, allowedWorkspaces: guardedWorkspaces, worktreeRoot },
              [".exe"],
              "MCP",
              `外部 MCP(${serverName})`
            );
          }
          const rootNorm = this.root.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
          for (const arg of srv.args) {
            if (arg.includes("\0") || /[\r\n]/.test(arg)) throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 参数不得含空字符或换行。`);
            const norm = arg.replace(/\\/g, "/").toLowerCase();
            if (/(?:^|[\\/=\s])\.env(?:\.|$)/i.test(norm) || norm.includes(`${rootNorm}/data/`) || norm.includes(`${rootNorm}/.env`)) {
              throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 参数不允许引用敏感凭据文件。`);
            }
          }
        } else {
          if (!srv.url) throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName}（streamable-http）必须配置 url。`);
          const parsedUrl = new URL(srv.url);
          if (parsedUrl.username || parsedUrl.password) {
            throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 的 URL 不允许内嵌明文凭据。`);
          }
          const hostLower = parsedUrl.hostname.toLowerCase();
          const isLoopback = hostLower === "127.0.0.1" || hostLower === "localhost" || hostLower === "::1" || hostLower === "[::1]";
          if (!isLoopback) {
            if (!srv.allow_remote_http || parsedUrl.protocol !== "https:") {
              throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 的非本机 URL 必须显式设置 allow_remote_http: true 且使用 HTTPS。`);
            }
          } else if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
            throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 仅支持 http/https 协议。`);
          }
        }
        if (srv.allow_write.includes("*")) {
          throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 的 allow_write 不允许使用通配符 *，请逐个列出可写工具。`);
        }
        const readSet = new Set(srv.allow_read.filter(item => item !== "*"));
        const overlapped = srv.allow_write.find(item => readSet.has(item));
        if (overlapped) {
          throw new BridgeError("MCP_CONFIG_INVALID", `外部 MCP 服务 ${serverName} 的 allow_read 与 allow_write 不允许包含同名工具：${overlapped}。`);
        }
        validatedServers[serverName] = Object.freeze({
          enabled: srv.enabled,
          transport: srv.transport,
          ...(srv.description ? { description: srv.description } : {}),
          ...(srv.command ? { command: expandPath(srv.command) } : {}),
          args: Object.freeze([...srv.args]),
          env_from: Object.freeze([...srv.env_from]),
          ...(srv.url ? { url: srv.url } : {}),
          allow_remote_http: srv.allow_remote_http,
          allow_read: Object.freeze([...srv.allow_read]),
          allow_write: Object.freeze([...srv.allow_write])
        });
      }
      const mcpSnapshot: McpGatewaySettings = Object.freeze({
        enabled: mcpRaw.enabled,
        allow_actions: mcpRaw.allow_actions,
        call_timeout_ms: mcpRaw.call_timeout_ms,
        idle_shutdown_minutes: mcpRaw.idle_shutdown_minutes,
        max_image_kb: mcpRaw.max_image_kb,
        servers: Object.freeze(validatedServers)
      });

      const snapshot: BridgeConfig = {
        projectRoot: this.root, configPath: yamlPath,
        server: Object.freeze({ host, port, public_base_url: base.replace(/\/$/, "") }),
        allowed_workspaces: Object.freeze(roots),
        writable_workspaces: Object.freeze(writableRoots),
        readonly_workspaces: Object.freeze(effectiveReadonlyRoots),
        ...(missingWorkspaces.length ? { missing_workspaces: Object.freeze(missingWorkspaces) } : {}),
        ...(defaultWorkspace ? { default_workspace: defaultWorkspace } : {}),
        pwsh_access: tierPwsh,
        ...(rwGroup.sandbox === "full_access" ? { pwsh_rw_sandbox: "full_access" as const } : {}),
        skills: Object.freeze({ enabled, user_dir: userDir, workspace_skills }),
        build: buildSnapshot,
        git: Object.freeze({ ...(raw.git ?? gitDefaults) }),
        mcp_gateway: mcpSnapshot,
        // 保留逻辑路径，子进程每次启动时都要重新检查目录联接和软链接的实际目标。
        ghost: Object.freeze({ ...ghostRaw, binary: expandPath(ghostRaw.binary) }),
        security: Object.freeze({ blocked_file_patterns: Object.freeze([...new Set([...REQUIRED_BLOCKS, ...raw.security.blocked_file_patterns])]), history_scope: raw.security.history_scope, enable_pwsh: Boolean(tierPwsh.read_write || tierPwsh.read_only) }),
        isolation: Object.freeze({ ...raw.isolation, worktree_root: worktreeRoot, worktree_workspaces: Object.freeze(worktreeWorkspaces) }),
        oauth: Object.freeze({
          allow_dynamic_registration: raw.oauth.allow_dynamic_registration,
          lock_registration_after_bind: raw.oauth.lock_registration_after_bind,
          unactivated_client_ttl_minutes: raw.oauth.unactivated_client_ttl_minutes,
          access_token_ttl_hours: raw.oauth.access_token_ttl_hours,
          refresh_token_ttl_days: raw.oauth.refresh_token_ttl_days,
          allowed_redirect_uris: Object.freeze([...raw.oauth.allowed_redirect_uris]),
          allowed_redirect_uri_patterns: Object.freeze([...redirectPatterns])
        }),
        env: Object.freeze({ authMode: mode, adminSecret: env.ADMIN_APPROVAL_SECRET, clientId: env.OAUTH_CLIENT_ID, clientSecret: env.OAUTH_CLIENT_SECRET, staticToken: env.STATIC_BEARER_TOKEN, dshHome: expandPath(env.SESSIONS_HOME || process.env.DSH_HOME || path.join(process.env.USERPROFILE ?? os.homedir(), ".dsh")) })
      };
      this.snapshot = Object.freeze(snapshot); this.signature = signature;
      this.loadError = undefined; this.failedSignature = undefined;
      if (missingGhost && missingGhost !== this.warnedMissingGhost) this.warn("本机未找到 Ghost MCP 可执行文件，首次调用前请检查 config.yaml 的 ghost.binary 路径。");
      this.warnedMissingGhost = missingGhost;
      const missingSummaryParts: string[] = [];
      if (missingWorkspaces.length) missingSummaryParts.push(`allowed_workspaces: ${missingWorkspaces.map(item => `${item.path}(${item.tier})`).join(", ")}`);
      if (missingDefaultWorkspace) missingSummaryParts.push(`default_workspace: ${missingDefaultWorkspace}（已降级为未设置）`);
      if (missingWorktreeWorkspaces.length) missingSummaryParts.push(`worktree_workspaces: ${missingWorktreeWorkspaces.join(", ")}`);
      if (missingBuildWorkspaces.length) missingSummaryParts.push(`build.workspace_profiles: ${missingBuildWorkspaces.join(", ")}`);
      const missingWarningKey = missingSummaryParts.join(" | ");
      if (missingWarningKey && missingWarningKey !== this.warnedMissingWorkspaces) {
        this.warn(`已自动跳过不存在的工作区目录，服务继续运行（请按需清理 config.yaml）：${missingWarningKey}`);
      }
      this.warnedMissingWorkspaces = missingWarningKey;
      if (legacy) this.warn("allowed_workspaces 旧数组格式已按只读加载；请迁移到 read_write / read_only 两档配置。");
      if (overlap) this.warn("同一物理工作区同时出现在两档配置中，已按只读优先移出 read_write。");
      if (redundantGlobalPwsh) this.warn("已按 allowed_workspaces 各档 enable_pwsh 生效；建议移除旧的 security.enable_pwsh。");
      if (longAccessTtl) this.warn("oauth.access_token_ttl_hours 超过 24 小时，建议缩短至 1~24 小时以降低令牌泄露窗口；已绑定客户端可通过 refresh_token 自动续期。");
      return this.snapshot;
    } catch (error) {
      this.loadError = redact(error instanceof BridgeError ? error.message : "文件不可读或配置格式不合法");
      if (!this.snapshot) throw error;
      if (this.failedSignature !== attemptedSignature) this.warn(`配置热加载失败，继续使用上一次合法快照，写操作已暂停：${this.loadError}`);
      this.failedSignature = attemptedSignature;
      return this.snapshot;
    }
  };
}
