import fs from "node:fs";
import path from "node:path";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { BridgeConfig, BuildProfileConfig, BuildStepName } from "./types.js";
import { assertFileAllowed, buildSettings, isWithin, normalizedPath, requireWritable, validateExternalBinaryPath } from "./config_loader.js";
import { BridgeError, errorCode, errorText, redact } from "./common.js";
import { isBuildControlFile, summarizeBuildOutput } from "./build_diagnostics.js";

const MAX_RING_BYTES = 512 * 1024;
const MAX_KEPT_LOGS = 20;
const TARGET_REGEX = /^[A-Za-z0-9_.:/-]{1,128}$/;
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

export interface BuildJobView {
  readonly id: string;
  readonly kind: "build";
  readonly profile: string;
  readonly step: BuildStepName;
  readonly label: string;
  readonly workspace: string;
  readonly taskId?: string;
  readonly status: "running" | "stopping" | "completed" | "killed" | "failed";
  readonly exitCode?: number | null;
  readonly detail?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly logPath: string;
}

export interface SandboxCommandOutcome {
  readonly detached: boolean;
  readonly jobId: string;
  readonly status: BuildJobView["status"];
  readonly exitCode: number | null;
  readonly text: string;
  readonly detail?: string;
}

export interface BuildRunRequest {
  readonly config: BridgeConfig;
  readonly workspaceRoot: string;
  readonly workdirBase: string;
  readonly taskId?: string;
  readonly profile: string;
  readonly step: BuildStepName;
  readonly target?: string;
  readonly foregroundMs?: number;
  readonly modifiedBuildFiles?: readonly string[];
  readonly onStarted?: (outputs: readonly string[]) => void;
  readonly onSettled?: (result: { status: BuildJobView["status"]; exitCode: number | null }) => void;
  readonly runSandboxCommand?: (command: string, description: string, workdirRel: string, timeoutMs: number) => Promise<SandboxCommandOutcome>;
}

export interface BuildRunOutcome {
  readonly detached: boolean;
  readonly jobId: string;
  readonly status: BuildJobView["status"];
  readonly exitCode?: number | null;
  readonly text: string;
}

interface InternalBuildJob {
  id: string;
  profile: string;
  step: BuildStepName;
  label: string;
  workspace: string;
  workdir: string;
  taskId?: string;
  status: BuildJobView["status"];
  exitCode: number | null;
  detail?: string;
  startedAt: number;
  finishedAt?: number;
  logPath: string;
  modifiedBuildFiles: readonly string[];
  chunks: string[];
  ringBytes: number;
  lossy: boolean;
  child?: ChildProcess;
  logStream?: fs.WriteStream;
  done: Promise<void>;
  markDone: () => void;
  killRequested: boolean;
  onSettled?: BuildRunRequest["onSettled"];
}

function formatSandboxStatusSuffix(status: BuildJobView["status"], exitCode: number | null, detail?: string): string {
  let label: string;
  if (status === "killed") label = "已终止";
  else if (status === "failed" && exitCode === null) label = "执行失败";
  else if (status === "completed" && exitCode === null) label = "退出码未知";
  else return "";
  const reason = detail ? `（${redact(detail)}）` : "";
  return `\n[构建状态：${label}${reason}]`;
}

export function formatVerificationSummary(status: BuildJobView["status"], exitCode?: number | null): string {
  if (status === "completed" && exitCode === 0) return "构建通过";
  if (status === "killed") return "构建已终止";
  if (exitCode == null) return "退出码未知";
  return `退出码 ${exitCode}`;
}

function recordStarted(request: BuildRunRequest, outputs: readonly string[]): string {
  try { request.onStarted?.(outputs); }
  catch (error) { return redact(`\n登记构建输出失败（${errorCode(error)}）：${errorText(error)}\n`); }
  return "";
}

function stripBridgeSecrets(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase())) continue;
    if (key.toUpperCase().startsWith("DSH_")) continue;
    result[key] = value;
  }
  return result;
}

function killTree(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try { process.kill(pid, "SIGKILL"); } catch { /* 进程可能已退出 */ }
    return Promise.resolve();
  }
  return new Promise(resolve => {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }, () => resolve());
  });
}

function pruneOldLogs(logDir: string): void {
  try {
    if (!fs.existsSync(logDir)) return;
    const files = fs.readdirSync(logDir)
      .filter(name => /^build-[a-f0-9]+\.log$/i.test(name))
      .map(name => {
        const full = path.join(logDir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_KEPT_LOGS)) {
      fs.rmSync(stale.full, { force: true });
    }
  } catch {
    // 日志轮转失败不阻断构建执行。
  }
}

function parseCapturedEnv(stdout: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx);
    if (key.startsWith("=")) continue;
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase()) || key.toUpperCase().startsWith("DSH_")) continue;
    env[key] = line.slice(idx + 1);
  }
  return env;
}

function captureBatchEnv(scriptPath: string, args: readonly string[]): Promise<Record<string, string>> {
  if (/[&|<>^%\r\n"]/.test(scriptPath)) {
    return Promise.reject(new BridgeError("BUILD_ENV_FAILED", "构建环境脚本路径包含非法特殊字符。"));
  }
  return new Promise((resolve, reject) => {
    const comspec = process.env.ComSpec || "cmd.exe";
    const quotedScript = `"${scriptPath}"`;
    const argPart = args.length ? " " + args.join(" ") : "";
    const command = `${quotedScript}${argPart} >nul && set`;
    execFile(comspec, ["/d", "/s", "/c", `"${command}"`], {
      env: stripBridgeSecrets(process.env),
      windowsHide: true,
      windowsVerbatimArguments: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30_000
    }, (error, stdout) => {
      if (error) {
        reject(new BridgeError("BUILD_ENV_FAILED", "捕获构建工具链环境变量失败，请检查 MSVC Build Tools 或 env_script 配置。"));
        return;
      }
      resolve(parseCapturedEnv(stdout));
    });
  });
}

function locateVsVarsAll(): string | undefined {
  if (process.platform !== "win32") return undefined;
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const vswhere = path.join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!fs.existsSync(vswhere)) return undefined;
  // 异步版本在 resolveMsvcEnv 中调用；此处仅用于静态路径判断。
  return vswhere;
}

function findVsInstallPath(vswhere: string): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], {
      windowsHide: true,
      timeout: 10_000
    }, (error, stdout) => {
      if (error) { resolve(undefined); return; }
      const install = stdout.trim().split(/\r?\n/)[0]?.trim();
      resolve(install || undefined);
    });
  });
}

export function detectModifiedBuildFiles(filePaths: readonly string[]): string[] {
  return [...new Set(filePaths.filter(isBuildControlFile))];
}

function escapePwshLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// Windows 无 Shell 模式下直接 spawn npm/npx 会失败；优先映射为 node 运行 npm-cli.js/npx-cli.js。
function resolveSpawnArgv(finalArgv: readonly string[]): readonly string[] {
  if (process.platform !== "win32" || finalArgv.length === 0) return finalArgv;
  const [exe, ...args] = finalArgv;
  const base = path.win32.basename(exe).toLowerCase();
  const isNpm = base === "npm" || base === "npm.cmd";
  const isNpx = base === "npx" || base === "npx.cmd";
  if (!isNpm && !isNpx) return finalArgv;
  const cliJs = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", isNpx ? "npx-cli.js" : "npm-cli.js");
  if (fs.existsSync(cliJs)) return [process.execPath, cliJs, ...args];
  return finalArgv;
}

function assertNoLinksAlong(root: string, target: string, errorCode: string, message: string): void {
  if (!isWithin(root, target)) throw new BridgeError(errorCode, message);
  let current = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new BridgeError(errorCode, message);
    }
  }
}

function assertBuildOutputsSafe(
  workdirBase: string,
  workspaceRoot: string,
  outputs: readonly string[],
  config: BridgeConfig,
  requireWritableOutputs: boolean
): void {
  const realBase = fs.realpathSync.native(workdirBase);
  for (const outRel of outputs) {
    const cleanRel = outRel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
    if (!cleanRel || cleanRel === "." || cleanRel.split("/").includes("..") || cleanRel.includes(":")) {
      throw new BridgeError("BUILD_OUTPUT_INVALID", `构建输出目录配置无效：${outRel}`);
    }
    const logical = path.resolve(realBase, cleanRel);
    assertNoLinksAlong(realBase, logical, "BUILD_OUTPUT_INVALID", `构建输出目录（${outRel}）包含符号链接或目录联接，已拒绝启动。`);
    let physical: string;
    try {
      physical = assertFileAllowed(realBase, cleanRel, config, false);
    } catch {
      throw new BridgeError("BUILD_OUTPUT_INVALID", `构建输出目录（${outRel}）越界、指向禁入位置或命中敏感规则，已拒绝启动。`);
    }
    if (normalizedPath(physical) === normalizedPath(realBase)) {
      throw new BridgeError("BUILD_OUTPUT_INVALID", `构建输出目录（${outRel}）不得指向工作区根目录本身。`);
    }
    if (requireWritableOutputs) {
      const policyOut = normalizedPath(realBase) === normalizedPath(workspaceRoot)
        ? physical
        : path.resolve(workspaceRoot, path.relative(realBase, physical));
      try {
        requireWritable(config, policyOut);
      } catch {
        throw new BridgeError("BUILD_HOST_READONLY_DENIED", `构建输出目录（${outRel}）位于只读或未授权目录内，已拒绝以宿主权限构建。`);
      }
    }
  }
}

export class BuildRunner {
  private readonly jobs = new Map<string, InternalBuildJob>();
  private readonly envCache = new Map<string, { mtimeMs: number; env: Record<string, string> }>();
  private readonly logDir: string;
  private closing = false;

  constructor(projectRoot: string) {
    this.logDir = path.join(projectRoot, "logs", "build");
  }

  private async resolveToolEnv(config: BridgeConfig, profile: BuildProfileConfig): Promise<Record<string, string>> {
    let base: Record<string, string>;
    if (profile.msvc_arch) {
      const vswhere = locateVsVarsAll();
      if (!vswhere) {
        throw new BridgeError("BUILD_ENV_FAILED", "本机未找到 vswhere.exe，无法自动初始化 MSVC 编译环境。");
      }
      const install = await findVsInstallPath(vswhere);
      if (!install) {
        throw new BridgeError("BUILD_ENV_FAILED", "本机未检测到已安装的 Visual Studio C++ 构建工具（VC.Tools）。");
      }
      const vcvars = path.join(install, "VC", "Auxiliary", "Build", "vcvarsall.bat");
      if (!fs.existsSync(vcvars)) {
        throw new BridgeError("BUILD_ENV_FAILED", "Visual Studio 安装目录缺少 vcvarsall.bat。");
      }
      const mtimeMs = fs.statSync(vcvars).mtimeMs;
      const cacheKey = `msvc:${profile.msvc_arch}:${vcvars}`;
      const cached = this.envCache.get(cacheKey);
      if (cached && cached.mtimeMs === mtimeMs) {
        base = { ...cached.env };
      } else {
        const captured = await captureBatchEnv(vcvars, [profile.msvc_arch]);
        this.envCache.set(cacheKey, { mtimeMs, env: captured });
        base = { ...captured };
      }
    } else if (profile.env_script) {
      const physical = validateExternalBinaryPath(
        profile.env_script,
        { projectRoot: config.projectRoot, allowedWorkspaces: config.allowed_workspaces, worktreeRoot: config.isolation.worktree_root },
        [".bat", ".cmd"],
        "BUILD_ENV_SCRIPT",
        "构建环境脚本"
      );
      if (!fs.existsSync(physical) || !fs.statSync(physical).isFile()) {
        throw new BridgeError("BUILD_ENV_FAILED", `构建环境脚本不存在：${profile.env_script}`);
      }
      const mtimeMs = fs.statSync(physical).mtimeMs;
      const cacheKey = `script:${physical}`;
      const cached = this.envCache.get(cacheKey);
      if (cached && cached.mtimeMs === mtimeMs) {
        base = { ...cached.env };
      } else {
        const captured = await captureBatchEnv(physical, []);
        this.envCache.set(cacheKey, { mtimeMs, env: captured });
        base = { ...captured };
      }
    } else {
      base = stripBridgeSecrets(process.env);
    }
    return {
      ...base,
      ...profile.env,
      CI: "1",
      NO_COLOR: "1",
      CMAKE_COLOR_DIAGNOSTICS: "OFF"
    };
  }

  private appendChunk(job: InternalBuildJob, chunk: string): void {
    if (!chunk) return;
    try { job.logStream?.write(chunk); } catch { /* 磁盘日志写入失败不影响内存缓冲 */ }
    const bytes = Buffer.byteLength(chunk);
    job.chunks.push(chunk);
    job.ringBytes += bytes;
    while (job.ringBytes > MAX_RING_BYTES && job.chunks.length > 1) {
      const dropped = job.chunks.shift()!;
      job.ringBytes -= Buffer.byteLength(dropped);
      job.lossy = true;
    }
    if (job.ringBytes > MAX_RING_BYTES && job.chunks.length === 1) {
      const buf = Buffer.from(job.chunks[0]);
      job.chunks[0] = buf.subarray(Math.max(0, buf.length - MAX_RING_BYTES)).toString("utf8");
      job.ringBytes = Buffer.byteLength(job.chunks[0]);
      job.lossy = true;
    }
  }

  private viewOf(job: InternalBuildJob): BuildJobView {
    return {
      id: job.id,
      kind: "build",
      profile: job.profile,
      step: job.step,
      label: job.label,
      workspace: job.workspace,
      ...(job.taskId ? { taskId: job.taskId } : {}),
      status: job.status,
      ...(job.finishedAt !== undefined ? { exitCode: job.exitCode, finishedAt: job.finishedAt } : {}),
      ...(job.detail ? { detail: job.detail } : {}),
      startedAt: job.startedAt,
      logPath: job.logPath
    };
  }

  listJobs(config: BridgeConfig, includeRemovedWorkspaces = false): BuildJobView[] {
    return [...this.jobs.values()]
      .filter(job => includeRemovedWorkspaces || config.allowed_workspaces.some(root => isWithin(root, job.workspace)))
      .map(job => this.viewOf(job));
  }

  hasLiveJobs(workspace: string, taskId?: string): boolean {
    for (const job of this.jobs.values()) {
      if ((job.status === "running" || job.status === "stopping")
        && ((taskId && job.taskId === taskId) || isWithin(workspace, job.workspace) || isWithin(job.workspace, workspace))) {
        return true;
      }
    }
    return false;
  }

  owns(jobId: string): boolean {
    return this.jobs.has(jobId);
  }

  async readJob(config: BridgeConfig, jobId: string, waitMs: number, options: { diagnose?: boolean; tailLines?: number } = {}): Promise<string> {
    const job = this.jobs.get(jobId);
    if (!job || !config.allowed_workspaces.some(root => isWithin(root, job.workspace))) {
      throw new BridgeError("JOB_NOT_OWNED", "构建任务不存在或不属于当前白名单工作区。");
    }
    if (waitMs > 0 && (job.status === "running" || job.status === "stopping")) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        job.done,
        new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })
      ]);
      clearTimeout(timer);
    }
    const raw = (job.lossy ? "[早期输出已超出 512KB 内存环形缓冲上限]\n" : "") + job.chunks.join("");
    const settled = job.status !== "running" && job.status !== "stopping";
    const summary = settled && options.diagnose !== false
      ? summarizeBuildOutput(raw, {
        workspaceRoot: job.workdir,
        exitCode: job.exitCode,
        elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
        profile: job.profile,
        step: job.step,
        modifiedBuildFiles: job.modifiedBuildFiles,
        tailLines: options.tailLines
      })
      : undefined;
    return JSON.stringify({
      snapshot: this.viewOf(job),
      lossy: job.lossy,
      text: summary ?? redact(raw.slice(-16384))
    }, null, 2);
  }

  killJob(jobId: string, reason = "用户通过桥接器停止构建任务"): "already-finished" | "requested" {
    const job = this.jobs.get(jobId);
    if (!job) throw new BridgeError("JOB_NOT_OWNED", "构建任务不存在。");
    if (job.status !== "running" && job.status !== "stopping") return "already-finished";
    job.killRequested = true;
    job.status = "stopping";
    job.detail = reason;
    const pid = job.child?.pid;
    if (pid) void killTree(pid);
    else this.finalize(job, "killed", null, reason);
    return "requested";
  }

  private finalize(job: InternalBuildJob, status: BuildJobView["status"], exitCode: number | null, detail?: string): void {
    if (job.finishedAt !== undefined) return;
    job.status = status;
    job.exitCode = exitCode;
    job.detail = detail ?? job.detail;
    job.finishedAt = Date.now();
    const log = job.logStream;
    job.logStream = undefined;
    try { log?.end(); } catch { log?.destroy(); }
    job.child = undefined;
    job.markDone();
    const onSettled = job.onSettled;
    job.onSettled = undefined;
    try { onSettled?.({ status, exitCode }); } catch { /* 忽略外部状态回写异常 */ }
  }

  async run(request: BuildRunRequest): Promise<BuildRunOutcome> {
    if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "服务正在关闭，已拒绝新构建。");
    const settings = buildSettings(request.config);
    if (!settings.enabled) {
      throw new BridgeError("BUILD_DISABLED", "受控构建功能未启用；如需使用请在 config.yaml 设置 build.enabled: true。");
    }
    const profile = settings.profiles[request.profile];
    if (!profile || !Object.hasOwn(settings.profiles, request.profile)) {
      throw new BridgeError("BUILD_PROFILE_NOT_FOUND", `未找到名为 "${request.profile}" 的构建配方，请先调用 workspace_list 查看可用配方。`);
    }
    const stepArgv = profile.steps[request.step];
    if (!stepArgv?.length) {
      throw new BridgeError("BUILD_STEP_NOT_FOUND", `构建配方 "${request.profile}" 未定义步骤 "${request.step}"。`);
    }

    // 校验该工作区是否绑定了允许使用的配方（若 workspace_profiles 为空映射，则允许任意已定义配方在可写工作区使用）。
    const wsTarget = normalizedPath(request.workspaceRoot);
    const bound = Object.entries(settings.workspace_profiles)
      .filter(([root]) => normalizedPath(root) === wsTarget || isWithin(root, request.workspaceRoot))
      .flatMap(([, names]) => names);
    if (Object.keys(settings.workspace_profiles).length > 0 && !bound.includes(request.profile)) {
      throw new BridgeError("BUILD_PROFILE_NOT_BOUND", `工作区未绑定构建配方 "${request.profile}"（可在 config.yaml 的 build.workspace_profiles 添加映射）。`);
    }

    if (request.target !== undefined) {
      if (!profile.allow_target) {
        throw new BridgeError("BUILD_TARGET_FORBIDDEN", `构建配方 "${request.profile}" 未开启 allow_target，禁止追加自定义目标参数。`);
      }
      if (!TARGET_REGEX.test(request.target) || request.target.startsWith("-") || request.target.includes("..")) {
        throw new BridgeError("BUILD_TARGET_INVALID", "target 参数仅允许字母、数字及 _.:/-，且不得以 '-' 开头或包含 '..'。");
      }
    }

    const workdir = assertFileAllowed(request.workdirBase, profile.workdir_rel || ".", request.config, true);
    if (!fs.statSync(workdir).isDirectory()) {
      throw new BridgeError("WORKDIR_INVALID", "构建工作目录必须是已存在的目录。");
    }
    const realWorkdirBase = fs.realpathSync.native(request.workdirBase);
    const policyWorkdir = normalizedPath(realWorkdirBase) === normalizedPath(request.workspaceRoot)
      ? workdir
      : path.resolve(request.workspaceRoot, path.relative(realWorkdirBase, workdir));

    if (profile.trust === "host") {
      try {
        requireWritable(request.config, request.workspaceRoot);
        requireWritable(request.config, policyWorkdir);
      } catch {
        throw new BridgeError("BUILD_HOST_READONLY_DENIED", "trust: host 构建配方只允许在 read_write 可写工作区及可写子目录执行。");
      }
    }

    assertBuildOutputsSafe(request.workdirBase, request.workspaceRoot, profile.outputs, request.config, profile.trust === "host");

    const finalArgv = request.target ? [...stepArgv, request.target] : [...stepArgv];
    const foregroundMs = Math.max(0, Math.min(35_000, request.foregroundMs ?? settings.default_foreground_ms));

    if (profile.trust === "sandbox") {
      if (!request.runSandboxCommand) {
        throw new BridgeError("PWSH_DISABLED", "trust: sandbox 构建配方依赖受限 PowerShell 运行时，请启用对应档位 enable_pwsh 或将配方改为 trust: host。");
      }
      const cmdLine = `& ${finalArgv.map(escapePwshLiteral).join(" ")}`;
      const res = await request.runSandboxCommand(cmdLine, `build:${request.profile}:${request.step}`, profile.workdir_rel || ".", Math.max(1000, Math.min(30_000, foregroundMs || 30_000)));
      const jobId = res.jobId.trim();
      const warning = jobId && jobId !== "-" ? recordStarted(request, profile.outputs) : "";
      if (res.detached) {
        return {
          detached: true,
          jobId: res.jobId,
          status: res.status,
          exitCode: res.exitCode,
          text: res.text + warning
        };
      }
      const normalizedStatus: BuildJobView["status"] = res.status === "completed" || res.status === "failed" || res.status === "killed" ? res.status : "failed";
      const summary = summarizeBuildOutput(res.text, {
        workspaceRoot: workdir,
        exitCode: res.exitCode,
        elapsedMs: 0,
        profile: request.profile,
        step: request.step,
        modifiedBuildFiles: request.modifiedBuildFiles
      });
      const statusSuffix = formatSandboxStatusSuffix(normalizedStatus, res.exitCode, res.detail);
      return {
        detached: false,
        jobId: res.jobId,
        status: normalizedStatus,
        exitCode: res.exitCode,
        text: summary + statusSuffix + warning
      };
    }

    const checkCapacity = () => {
      if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "服务正在关闭，已拒绝新构建。");
      const liveCount = [...this.jobs.values()].filter(job => job.status === "running" || job.status === "stopping").length;
      if (liveCount >= settings.max_concurrent) {
        throw new BridgeError("BUILD_BUSY", `当前已有 ${liveCount} 个构建任务运行中（上限 ${settings.max_concurrent}），请先用 dsh_job 等待或 dsh_job_kill 停止。`);
      }
    };
    checkCapacity();
    const childEnv = await this.resolveToolEnv(request.config, profile);
    checkCapacity();

    const finishedJobs = [...this.jobs.values()]
      .filter(job => job.status !== "running" && job.status !== "stopping")
      .sort((a, b) => a.startedAt - b.startedAt);
    while (finishedJobs.length > MAX_KEPT_LOGS) {
      const oldest = finishedJobs.shift()!;
      this.jobs.delete(oldest.id);
    }

    const id = `build-${randomBytes(8).toString("hex")}`;
    const logPath = path.join(this.logDir, `${id}.log`);

    let markDone!: () => void;
    const done = new Promise<void>(resolve => { markDone = resolve; });
    const job: InternalBuildJob = {
      id,
      profile: request.profile,
      step: request.step,
      label: `${request.profile}:${request.step}${request.target ? " " + request.target : ""}`,
      workspace: request.workspaceRoot,
      workdir,
      ...(request.taskId ? { taskId: request.taskId } : {}),
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      logPath,
      modifiedBuildFiles: request.modifiedBuildFiles ?? [],
      chunks: [],
      ringBytes: 0,
      lossy: false,
      done,
      markDone,
      killRequested: false,
      onSettled: request.onSettled
    };
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      pruneOldLogs(this.logDir);
      const logStream = fs.createWriteStream(logPath, { flags: "wx", mode: 0o600, encoding: "utf8" });
      job.logStream = logStream;
      logStream.on("error", () => { job.logStream = undefined; logStream.destroy(); });
      this.jobs.set(id, job);
      const [exe, ...args] = resolveSpawnArgv(finalArgv);
      const child = spawn(exe, args, {
        cwd: workdir,
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      job.child = child;
      child.stdout?.on("data", (buf: Buffer) => this.appendChunk(job, buf.toString("utf8")));
      child.stderr?.on("data", (buf: Buffer) => this.appendChunk(job, buf.toString("utf8")));
      child.on("error", err => {
        if (job.finishedAt !== undefined) return;
        const code = (err as NodeJS.ErrnoException).code;
        const reason = code === "ENOENT"
          ? `未找到可执行文件 ${exe}`
          : code === "EINVAL"
            ? `Windows 无 Shell 模式不支持直接运行批处理脚本 ${exe}，请改用 .exe 或 node 脚本`
            : (code ?? "SPAWN_ERROR");
        this.appendChunk(job, `\n启动构建命令失败：${reason}\n`);
        this.finalize(job, "failed", null, code === "ENOENT" || code === "EINVAL" ? reason : "启动失败");
      });
      child.on("close", (code, signal) => {
        if (job.killRequested) this.finalize(job, "killed", code, job.detail ?? "已被终止");
        else this.finalize(job, "completed", code, signal ? `signal: ${signal}` : `exit code: ${code ?? "null"}`);
      });
      const started = new Promise<void>(resolve => {
        child.once("spawn", () => {
          if (job.finishedAt === undefined) this.appendChunk(job, recordStarted(request, profile.outputs));
          resolve();
        });
      });
      // 即使请求立即转后台，也先等待启动结果，保证产物登记仍在调用方的任务锁内。
      await Promise.race([started, job.done]);
    } catch {
      const pid = job.child?.pid;
      if (pid) void killTree(pid);
      this.appendChunk(job, "\n启动构建进程抛出异常。\n");
      this.finalize(job, "failed", null, "启动异常");
      if (!this.jobs.has(id)) throw new BridgeError("BUILD_START_FAILED", "无法打开构建日志，构建未启动。");
    }

    if (foregroundMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        job.done,
        new Promise<void>(resolve => { timer = setTimeout(resolve, foregroundMs); })
      ]);
      clearTimeout(timer);
    }

    const raw = (job.lossy ? "[早期输出已超出 512KB 内存环形缓冲上限]\n" : "") + job.chunks.join("");
    if (job.status === "running" || job.status === "stopping") {
      const tail = raw.split(/\r?\n/).slice(-25).join("\n").trim() || "(尚无输出)";
      return {
        detached: true,
        jobId: id,
        status: job.status,
        text: `构建任务已转入后台运行 job_id: ${id}\nprofile=${job.profile} step=${job.step}\n当前输出尾部：\n${redact(tail)}\n提示：请调用 dsh_job(action="output", job_id="${id}") 查看后续输出与诊断摘要，或调用 dsh_job_kill(job_id="${id}") 停止。`
      };
    }

    const text = summarizeBuildOutput(raw, {
      workspaceRoot: workdir,
      exitCode: job.exitCode,
      elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      profile: job.profile,
      step: job.step,
      modifiedBuildFiles: job.modifiedBuildFiles
    });
    return {
      detached: false,
      jobId: id,
      status: job.status,
      exitCode: job.exitCode,
      text
    };
  }

  async dispose(): Promise<void> {
    this.closing = true;
    const live = [...this.jobs.values()].filter(job => job.status === "running" || job.status === "stopping");
    if (live.length === 0) return;
    for (const job of live) {
      this.killJob(job.id, "桥接服务关闭");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(live.map(job => job.done)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
