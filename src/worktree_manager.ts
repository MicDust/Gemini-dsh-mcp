import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentHandle, BridgeConfig, DshContext, SandboxMode, TaskVerificationState } from "./types.js";
import { assertFileAllowed, assertStoreRoot, isolationSettings, useWorktree, isForbiddenWorkspacePath, isWithin, normalizedPath, realPathAllowMissing, requireWorkspace, requireWritable, resolveContainedPath } from "./config_loader.js";
import { atomicJson, BridgeError, KeyedQueue, paginate } from "./common.js";
import { assertBackupBinding, finishInPlaceTask, initBackupStore, reconcilePending, reviewInPlaceTask } from "./in_place_backup.js";
import { deletePlannedNodes, prepareDelete, type DeleteResult } from "./safe_delete.js";
import { assertRepoMatchesTask, GitSnapshot, type SnapshotPort } from "./git_snapshot.js";
import { runFileProcess } from "./process_runner.js";

export function executeWorktreeDelete(task: WorktreeTask, config: BridgeConfig, filePath: string, recursive: boolean): DeleteResult {
  return deletePlannedNodes(prepareDelete(task, config, filePath, recursive));
}

export interface TaskBase {
  id: string;
  workspace: string;
  label: string;
  createdAt: number;
  lastActiveAt?: number;
  state: "active" | "kept" | "discarded";
  cleanupAction?: "keep" | "discard";
  verification?: TaskVerificationState;
  editedFiles?: string[];
  executedBuildOutputs?: string[];
}
export interface WorktreeTask extends TaskBase {
  mode: "worktree";
  worktreeDir: string;
  worktreeRoot: string;
  branch: string;
  mainGitCommonDir: string;
  realWorktreeGitDir: string;
  initialCommit: string;
  snapshotCommit?: string;
}
export interface InPlaceTask extends TaskBase {
  mode: "in-place";
  storeRoot: string;
  backupDir: string;
  git?: { toplevel: string; commonDir: string; pathspec: string };
  snap?: { ref: string; commit: string; head: string; takenAt: number; files: number; skipped: number };
}
export type TaskRecord = WorktreeTask | InPlaceTask;
export type ActiveTask = TaskRecord & { handle?: AgentHandle; handlePromise?: Promise<AgentHandle>; notice?: string; lastPersistedAt?: number };
export interface CommandAgentEntry {
  id: string;
  workspace: string;
  mode: SandboxMode;
  createdAt: number;
  handle: AgentHandle;
}
const gitBinary = process.platform === "win32" ? "git.exe" : "git";
const safeOptions = ["-c", "core.hooksPath=NUL", "-c", "core.fsmonitor=false", "-c", "diff.external="];
export function gitExecRaw(args: readonly string[], cwd?: string, options: { env?: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number } = {}): Promise<{ exitCode: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return runFileProcess(gitBinary, [...safeOptions, ...args], { ...options, cwd, env: { ...env, ...options.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });
}
export async function gitExec(args: readonly string[], cwd?: string): Promise<string> {
  const result = await gitExecRaw(args, cwd);
  if (result.exitCode !== 0) throw new BridgeError("GIT_FAILED", `Git 操作失败，请检查仓库状态、身份配置、目录权限与超时（退出状态：${String(result.exitCode ?? "未知")}）。`);
  return result.stdout;
}
export async function probeGit(dir: string, timeoutMs = 30_000): Promise<{ kind: "none" | "unborn" | "root" | "inside" | "unknown"; toplevel?: string; commonDir?: string; head?: string }> {
  const deadline = Date.now() + timeoutMs;
  const run = (args: string[]) => gitExecRaw(args, undefined, { timeoutMs: Math.max(1, deadline - Date.now()) });
  const realDir = fs.realpathSync.native(dir);
  let current = realDir;
  while (!fs.existsSync(path.join(current, ".git"))) {
    const parent = path.dirname(current);
    if (parent === current) return { kind: "none" };
    current = parent;
  }
  const top = await run(["-C", realDir, "rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) return { kind: "unknown" };
  try {
    const toplevel = fs.realpathSync.native(top.stdout.trim());
    const atRoot = normalizedPath(toplevel) === normalizedPath(realDir);
    const head = await run(["-C", realDir, "rev-parse", "--verify", "HEAD"]);
    if (head.exitCode === 0 && /^[a-f0-9]{40,64}$/i.test(head.stdout.trim())) {
      const common = await run(["-C", realDir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (common.exitCode !== 0 || !common.stdout.trim()) return { kind: "unknown" };
      return { kind: atRoot ? "root" : "inside", toplevel, commonDir: fs.realpathSync.native(common.stdout.trim()), head: head.stdout.trim() };
    }
    const all = await run(["-C", realDir, "rev-list", "-n", "1", "--all"]);
    if (all.exitCode !== 0) return { kind: "unknown" };
    return all.stdout.trim() ? { kind: atRoot ? "unknown" : "inside", toplevel } : { kind: "unborn", toplevel };
  } catch { return { kind: "unknown" }; }
}
export function runSafeHostGit(task: WorktreeTask, gitArgs: readonly string[]): Promise<string> {
  return gitExec(["--git-dir", task.realWorktreeGitDir, "--work-tree", task.worktreeDir, ...gitArgs], task.worktreeDir);
}
export function parseStatusZ(text: string): Array<{ status: string; file: string }> {
  const fields = text.split("\0"), result: Array<{ status: string; file: string }> = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (!field) continue;
    const status = field.slice(0, 2);
    result.push({ status, file: field.slice(3) });
    if (/[RC]/.test(status)) {
      const origin = fields[++index];
      if (origin) result.push({ status: "原路径", file: origin });
    }
  }
  return result;
}
function createAgent(ctx: DshContext, task: TaskRecord): Promise<AgentHandle> {
  return ctx.agents.create({ sessionId: `gemini-bridge-${task.id}`, meta: { cwd: task.mode === "worktree" ? task.worktreeDir : task.workspace }, setup: (_agentCtx, agent) => { agent.session.append("sandbox/mode", { mode: "workspace-write" }); } });
}
export function newFileHunk(relPath: string, physicalFile: string, symbolic = false): string {
  const size = fs.statSync(physicalFile).size;
  if (!symbolic && size > 4 * 1024 * 1024) return `\n大文件新增：${relPath}（${size} 字节，请在本机审阅完整内容）\n`;
  const content = symbolic ? Buffer.from(fs.readlinkSync(physicalFile)) : fs.readFileSync(physicalFile);
  if (content.includes(0)) return `\n二进制文件新增：${relPath}（${content.length} 字节）\n`;
  const text = content.toString("utf8"), lines = text ? text.split("\n") : [];
  if (text.endsWith("\n")) lines.pop();
  const hunk = lines.length ? `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => "+" + line).join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}` : "";
  return `\ndiff --git a/${relPath} b/${relPath}\nnew file mode ${symbolic ? "120000" : "100644"}\n${hunk}`;
}
export class WorktreeManager {
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly commandAgents = new Map<string, CommandAgentEntry>();
  private readonly poolLock = new KeyedQueue();
  private indexReady = true;
  private extraLiveJobsCheck: (workspace: string, taskId?: string) => boolean = () => false;
  constructor(private readonly ctx: DshContext, private readonly indexPath: string, private readonly snapshots: SnapshotPort = new GitSnapshot()) {}
  setExtraLiveJobsCheck(check: (workspace: string, taskId?: string) => boolean): void {
    this.extraLiveJobsCheck = check;
  }
  setVerification(task: ActiveTask, state: TaskVerificationState): void {
    task.verification = state;
    this.persist();
  }
  private normalizeTaskRelPath(value: string): string | undefined {
    const posix = value.replace(/\\/g, "/");
    const clean = path.posix.normalize(posix).replace(/\/+$/, "");
    if (!clean || clean === "." || clean.startsWith("/") || posix.includes(":") || posix.includes("\0") || posix.split("/").includes("..")) {
      return undefined;
    }
    return clean;
  }
  recordEditedFiles(task: ActiveTask, relPaths: readonly string[]): void {
    if (!relPaths.length) return;
    const compareKey = (item: string) => process.platform === "win32" ? item.toLowerCase() : item;
    const current = new Map((task.editedFiles ?? []).map(item => [compareKey(item), item]));
    let changed = false;
    for (const raw of relPaths) {
      const clean = this.normalizeTaskRelPath(raw);
      if (!clean) throw new BridgeError("TASK_PATH_INVALID", `无法登记编辑文件，任务相对路径无效：${raw}`);
      const key = compareKey(clean);
      if (!current.has(key)) {
        current.set(key, clean);
        changed = true;
      }
    }
    if (changed) {
      task.editedFiles = [...current.values()];
      this.persist();
    }
  }
  recordBuildOutputs(task: ActiveTask, outputs: readonly string[]): void {
    if (!outputs.length) return;
    const compareKey = (item: string) => process.platform === "win32" ? item.toLowerCase() : item;
    const current = new Map((task.executedBuildOutputs ?? []).map(item => [compareKey(item), item]));
    let changed = false;
    for (const raw of outputs) {
      const clean = this.normalizeTaskRelPath(raw);
      if (!clean) throw new BridgeError("TASK_PATH_INVALID", `无法登记构建输出，任务相对路径无效：${raw}`);
      const key = compareKey(clean);
      if (!current.has(key)) {
        current.set(key, clean);
        changed = true;
      }
    }
    if (changed) {
      task.executedBuildOutputs = [...current.values()];
      this.persist();
    }
  }
  list(): TaskRecord[] { return [...this.tasks.values()].map(({ handle: _handle, handlePromise: _promise, notice: _notice, lastPersistedAt: _persisted, ...record }) => ({ ...record })); }
  reusable(root: string): (ActiveTask & InPlaceTask) | undefined {
    return [...this.tasks.values()].find((task): task is ActiveTask & InPlaceTask => task.state === "active" && task.mode === "in-place" && normalizedPath(task.workspace) === normalizedPath(root));
  }
  activeWorktreesFor(root: string): Array<ActiveTask & WorktreeTask> {
    return [...this.tasks.values()].filter((task): task is ActiveTask & WorktreeTask => task.state === "active" && task.mode === "worktree" && normalizedPath(task.workspace) === normalizedPath(root));
  }
  hasLiveJobs(workspace: string, taskId?: string): boolean {
    if (this.extraLiveJobsCheck(workspace, taskId)) return true;
    return this.activeJobSources()
      .filter(source => (taskId && source.taskId === taskId) || isWithin(workspace, source.workspace) || isWithin(source.workspace, workspace))
      .some(source => this.ctx.jobs.list(source.handle.agent.id).some(job => job.status === "running" || job.status === "stopping"));
  }
  touch(task: ActiveTask, now = Date.now()): void {
    task.lastActiveAt = now;
    if (now - (task.lastPersistedAt ?? 0) >= 60_000) { this.persist(); task.lastPersistedAt = now; }
  }
  async acquire(config: BridgeConfig, root: string, label?: string): Promise<ActiveTask> {
    const task = this.reusable(root);
    if (!task) return this.create(config, root, label);
    if (task.cleanupAction) throw new BridgeError("TASK_CONFLICT", `任务正在收尾（task_id: ${task.id}），请完成相同的收尾操作后重试。`);
    this.get(task.id, config); requireWritable(config, root); this.touch(task);
    return task;
  }
  activeHandles(): Array<{ task: TaskRecord; handle: AgentHandle }> {
    return [...this.tasks.values()].flatMap(task => task.state === "active" && task.handle ? [{ task, handle: task.handle }] : []);
  }
  activeJobSources(): Array<{ taskId?: string; workspace: string; handle: AgentHandle }> {
    return [
      ...this.activeHandles().map(({ task, handle }) => ({ taskId: task.id, workspace: task.workspace, handle })),
      ...[...this.commandAgents.values()].map(entry => ({ workspace: entry.workspace, handle: entry.handle }))
    ];
  }
  async createCommandAgent(cwd: string, workspace: string, mode: SandboxMode, reserveBackgroundSlot = false): Promise<CommandAgentEntry> {
    return this.poolLock.run("command-pool", async () => {
      if (reserveBackgroundSlot && this.commandAgents.size >= 16) {
        for (const [key, entry] of this.commandAgents) {
          const busy = this.ctx.jobs.list(entry.handle.agent.id).some(job => job.status === "running" || job.status === "stopping");
          if (!busy) {
            this.commandAgents.delete(key);
            await entry.handle.dispose();
            if (this.commandAgents.size < 16) break;
          }
        }
        if (this.commandAgents.size >= 16) throw new BridgeError("TASK_LIMIT", "无任务后台命令会话已达到 16 个上限，请先通过 dsh_job_kill 结束已有后台命令。");
      }
      const id = randomUUID();
      const handle = await this.ctx.agents.create({
        sessionId: `gemini-bridge-cmd-${id}`,
        meta: { cwd },
        setup: (_agentCtx, agent) => { agent.session.append("sandbox/mode", { mode }); }
      });
      return { id, workspace, mode, createdAt: Date.now(), handle };
    });
  }
  retainCommandAgent(entry: CommandAgentEntry): void {
    this.commandAgents.set(entry.id, entry);
  }
  private persist(): void { atomicJson(this.indexPath, this.list()); }
  async recover(config: BridgeConfig): Promise<void> {
    this.indexReady = false;
    if (!fs.existsSync(this.indexPath)) {
      if (fs.existsSync(config.isolation.worktree_root) && fs.readdirSync(config.isolation.worktree_root).some(name => /^(task|inplace)-/.test(name))) console.warn("发现无索引的托管目录；未擅自接管或删除，请在本机检查。");
      this.indexReady = true; return;
    }
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(this.indexPath, "utf8").replace(/^\uFEFF/, "")); }
    catch { throw new BridgeError("TASK_INDEX_INVALID", "任务索引无法读取或格式损坏，禁止自动清理目录。"); }
    if (!Array.isArray(raw)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引格式损坏，禁止自动清理目录。");
    const directories = fs.existsSync(config.isolation.worktree_root) ? new Set(fs.readdirSync(config.isolation.worktree_root).filter(name => /^(task|inplace)-[a-f0-9-]+$/.test(name))) : new Set<string>();
    for (const value of raw) {
      if (!value || typeof value !== "object") throw new BridgeError("TASK_INDEX_INVALID", "任务索引包含无效记录。");
      const record = { ...value, mode: "mode" in value ? value.mode : "worktree" } as TaskRecord;
      if (typeof record.id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(record.id) || !["active", "kept", "discarded"].includes(record.state) || !["worktree", "in-place"].includes(record.mode) || typeof record.workspace !== "string" || !path.isAbsolute(record.workspace) || typeof record.label !== "string" || !Number.isFinite(record.createdAt) || record.lastActiveAt !== undefined && !Number.isFinite(record.lastActiveAt) || record.cleanupAction !== undefined && !["keep", "discard"].includes(record.cleanupAction)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引缺少有效标识、模式、目录或状态。");
      if (record.verification !== undefined) {
        const v = record.verification as Partial<TaskVerificationState>;
        if (!v || typeof v !== "object" || !["unverified", "verified", "failed"].includes(String(v.status)) || !Number.isFinite(v.updatedAt) || (v.profile !== undefined && typeof v.profile !== "string") || (v.step !== undefined && typeof v.step !== "string") || (v.summary !== undefined && typeof v.summary !== "string")) {
          throw new BridgeError("TASK_INDEX_INVALID", "任务索引中的验证状态格式无效。");
        }
      }
      if (record.editedFiles !== undefined && (!Array.isArray(record.editedFiles) || record.editedFiles.some(item => typeof item !== "string" || !this.normalizeTaskRelPath(item)))) {
        throw new BridgeError("TASK_INDEX_INVALID", "任务索引中的 editedFiles 格式无效。");
      }
      if (record.executedBuildOutputs !== undefined && (!Array.isArray(record.executedBuildOutputs) || record.executedBuildOutputs.some(item => typeof item !== "string" || !this.normalizeTaskRelPath(item)))) {
        throw new BridgeError("TASK_INDEX_INVALID", "任务索引中的 executedBuildOutputs 格式无效。");
      }
      if (record.mode === "in-place") this.validateSnapshotRecord(record, config);
      if (record.mode === "worktree" && !/^[a-f0-9]{40,64}$/.test(record.initialCommit ?? "")) throw new BridgeError("TASK_INDEX_INVALID", "任务索引缺少有效初始提交。");
      const managedPaths = record.mode === "worktree" ? [record.worktreeDir, record.worktreeRoot, record.mainGitCommonDir, record.realWorktreeGitDir] : [record.storeRoot, record.backupDir];
      if (managedPaths.some(item => typeof item !== "string" || !path.isAbsolute(item)) || record.mode === "worktree" && (typeof record.branch !== "string" || record.snapshotCommit !== undefined && !/^[a-f0-9]{40,64}$/.test(record.snapshotCommit))) throw new BridgeError("TASK_INDEX_INVALID", "任务索引中的托管路径、分支或提交格式无效。");
      if (this.tasks.has(record.id)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引包含重复标识，已停止接管。");
      if (record.state !== "active") { this.tasks.set(record.id, { ...record }); continue; }
      assertStoreRoot(config);
      if (isForbiddenWorkspacePath(record.workspace, config.projectRoot) || normalizedPath(fs.realpathSync.native(record.workspace)) !== normalizedPath(record.workspace)) throw new BridgeError("TASK_RECOVERY_FAILED", "任务工作区物理位置已改变或位于禁入目录。");
      const allowed = config.allowed_workspaces.some(root => isWithin(root, record.workspace));
      if (record.mode === "in-place") {
        assertBackupBinding(record, config);
        if (record.git) await assertRepoMatchesTask(record, record.workspace);
        if (record.snap && !await this.snapshots.verify(record)) { delete record.snap; console.warn("任务私有快照引用缺失或改变，已降级为逐文件备份。"); }
        if (fs.existsSync(path.join(record.backupDir, "manifest.json"))) reconcilePending(record, config);
        this.tasks.set(record.id, { ...record });
        continue;
      }
      if (typeof record.id !== "string" || !/^[a-f0-9-]{36}$/.test(record.id) || !directories.has(`task-${record.id}`) && !record.cleanupAction) throw new BridgeError("TASK_RECOVERY_FAILED", "活跃任务目录缺失，保留索引以便人工处理。");
      const expected = path.join(config.isolation.worktree_root, `task-${record.id}`);
      if (normalizedPath(record.worktreeRoot) !== normalizedPath(config.isolation.worktree_root) || normalizedPath(expected) !== normalizedPath(record.worktreeDir) || normalizedPath(realPathAllowMissing(expected)) !== normalizedPath(expected) || record.branch !== config.isolation.branch_prefix + record.id) throw new BridgeError("TASK_RECOVERY_FAILED", "任务托管区或分支配置已改变，禁止接管不明目录。");
      const common = fs.realpathSync.native((await gitExec(["-C", record.workspace, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
      if (isForbiddenWorkspacePath(common, config.projectRoot, process.env, true)) throw new BridgeError("GITDIR_FORBIDDEN", "主仓库元数据指向硬性禁入目录，禁止恢复任务。");
      const gitdir = record.cleanupAction ? realPathAllowMissing(record.realWorktreeGitDir) : fs.realpathSync.native(record.realWorktreeGitDir);
      if (normalizedPath(common) !== normalizedPath(record.mainGitCommonDir) || !isWithin(path.join(common, "worktrees"), gitdir) || normalizedPath(path.dirname(gitdir)) !== normalizedPath(path.join(common, "worktrees"))) throw new BridgeError("TASK_RECOVERY_FAILED", "任务 gitdir 不属于当前主仓库。");
      if (fs.existsSync(gitdir)) {
        const binding = fs.readFileSync(path.join(gitdir, "gitdir"), "utf8").trim();
        if (normalizedPath(binding) !== normalizedPath(path.join(expected, ".git"))) throw new BridgeError("TASK_RECOVERY_FAILED", "主仓库中的任务绑定不一致。");
      }
      const recovered: ActiveTask = { ...record, realWorktreeGitDir: gitdir };
      if (allowed && !record.cleanupAction) recovered.handle = await createAgent(this.ctx, recovered);
      this.tasks.set(record.id, recovered);
    }
    const tracked = new Set(this.list().filter(task => task.state === "active").map(task => path.basename(task.mode === "worktree" ? task.worktreeDir : task.backupDir)));
    if ([...directories].some(name => !tracked.has(name))) console.warn("发现无索引的托管目录；未擅自删除，请在本机检查遗留任务。");
    this.indexReady = true; this.persist();
  }
  private validateSnapshotRecord(task: InPlaceTask, config: BridgeConfig): void {
    const git = task.git, snap = task.snap, hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    if (git !== undefined && (!git || typeof git !== "object" || typeof git.toplevel !== "string" || !path.isAbsolute(git.toplevel) || typeof git.commonDir !== "string" || !path.isAbsolute(git.commonDir) || isForbiddenWorkspacePath(git.commonDir, config.projectRoot, process.env, true) || typeof git.pathspec !== "string" || git.pathspec !== (path.relative(git.toplevel, task.workspace).replace(/\\/g, "/") || ".") || !isWithin(git.toplevel, task.workspace))) throw new BridgeError("TASK_INDEX_INVALID", "任务仓库绑定或快照路径无效。");
    if (snap !== undefined && (!git || !snap || typeof snap !== "object" || snap.ref !== `refs/gemini/snap/${task.id}` || !hash.test(snap.commit) || !hash.test(snap.head) || !Number.isFinite(snap.takenAt) || !Number.isSafeInteger(snap.files) || snap.files < 0 || !Number.isSafeInteger(snap.skipped) || snap.skipped < 0)) throw new BridgeError("TASK_INDEX_INVALID", "任务私有快照引用、提交或统计无效。");
  }
  async create(config: BridgeConfig, workspace: string, label = "修改任务"): Promise<ActiveTask> {
    const root = requireWorkspace(config, workspace);
    requireWritable(config, root);
    const git = await probeGit(root);
    // 并发创建不同工作区任务时此上限为软上限；放在此处可保证原地模式检查与 tasks.set 之间无 await。
    if (this.list().filter(task => task.state === "active").length >= 32) throw new BridgeError("TASK_LIMIT", "活跃编辑任务已达到 32 个，请先收尾已有任务。");
    if (git.kind === "unknown") throw new BridgeError("GIT_STATE_UNKNOWN", "无法安全识别该目录的 Git 仓库状态（仓库元数据可能损坏或受限），已拒绝创建编辑任务。");
    for (const existing of this.tasks.values()) {
      if (existing.state === "active" && existing.mode === "in-place" && (isWithin(existing.workspace, root) || isWithin(root, existing.workspace))) throw new BridgeError("TASK_CONFLICT", `该目录或其父/子目录已存在活跃原地编辑任务（task_id: ${existing.id}），请复用该 task_id 或先调用 dsh_finish 收尾。`);
    }
    if (git.kind === "inside" && (useWorktree(config, root) || !git.head || !git.commonDir)) throw new BridgeError("GIT_ROOT_REQUIRED", "Worktree 模式必须使用有提交的 Git 仓库根目录，请授权并传入仓库根目录。");
    if (git.commonDir && isForbiddenWorkspacePath(git.commonDir, config.projectRoot, process.env, true)) throw new BridgeError("GITDIR_FORBIDDEN", "主仓库元数据指向系统、凭据或桥接自身目录，禁止创建任务。");
    if (git.kind === "none" || git.kind === "unborn" || !useWorktree(config, root)) {
      const storeRoot = assertStoreRoot(config), id = randomUUID(), backupDir = path.join(storeRoot, `inplace-${id}`);
      initBackupStore(backupDir, id, root);
      const task: ActiveTask & InPlaceTask = { mode: "in-place", id, workspace: root, storeRoot, backupDir, label, createdAt: Date.now(), lastActiveAt: Date.now(), state: "active", ...(git.head && git.commonDir ? { git: { toplevel: git.toplevel!, commonDir: git.commonDir, pathspec: path.relative(git.toplevel!, root).replace(/\\/g, "/") || "." } } : {}) };
      this.tasks.set(id, task); this.persist();
      if (task.git) {
        try { task.snap = await this.snapshots.create(task); this.persist(); }
        catch (error) { task.notice = `Git 私有快照未能建立，已降级为逐文件备份（${error instanceof BridgeError ? error.code + "：" + error.message : "请在本机检查仓库状态与权限"}）；仍可用 discard 回滚经 dsh_edit 修改的文件。`; }
      }
      await this.ensureHandle(task);
      return task;
    }
    const common = git.commonDir!;
    if (isForbiddenWorkspacePath(common, config.projectRoot, process.env, true)) throw new BridgeError("GITDIR_FORBIDDEN", "主仓库元数据指向系统、凭据或桥接自身目录，禁止创建任务。");
    const id = randomUUID(), worktreeRoot = assertStoreRoot(config);
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const worktreeDir = path.join(worktreeRoot, `task-${id}`), branch = config.isolation.branch_prefix + id;
    await gitExec(["--git-dir", common, "worktree", "add", "-b", branch, worktreeDir, "HEAD"]);
    const adminRoot = path.join(common, "worktrees");
    const candidates = fs.readdirSync(adminRoot).map(item => path.join(adminRoot, item)).filter(item => {
      const binding = path.join(item, "gitdir");
      return fs.existsSync(binding) && normalizedPath(fs.readFileSync(binding, "utf8").trim()) === normalizedPath(path.join(worktreeDir, ".git"));
    });
    if (candidates.length !== 1) throw new BridgeError("GITDIR_UNRESOLVED", "隔离目录已创建，但未能唯一锁定真实 gitdir；请保留现场人工处理。");
    const realWorktreeGitDir = fs.realpathSync.native(candidates[0]);
    const initialCommit = (await gitExec(["--git-dir", realWorktreeGitDir, "rev-parse", "HEAD"])).trim();
    const task: ActiveTask = { mode: "worktree", id, workspace: root, worktreeDir: fs.realpathSync.native(worktreeDir), worktreeRoot, branch, mainGitCommonDir: common, realWorktreeGitDir, initialCommit, label, createdAt: Date.now(), state: "active" };
    this.tasks.set(id, task); this.persist();
    // 先持久化可恢复信息，再创建 Agent，初始化失败也不丢失隔离目录。
    await this.ensureHandle(task);
    return task;
  }
  get(taskId: string, config: BridgeConfig): ActiveTask {
    const task = this.tasks.get(taskId);
    if (!task || task.state !== "active") throw new BridgeError("TASK_NOT_ACTIVE", "任务不存在或已结束，可能已因闲置被自动收尾，省略 task_id 即可重新开启。");
    requireWorkspace(config, task.workspace);
    if (task.mode === "in-place") {
      if (normalizedPath(fs.realpathSync.native(task.workspace)) !== normalizedPath(task.workspace)) throw new BridgeError("TASK_PATH_CHANGED", "任务工作区物理位置已改变。");
      assertBackupBinding(task, config);
      return task;
    }
    const resolve = (input: string) => task.cleanupAction ? realPathAllowMissing(input) : fs.realpathSync.native(input);
    if (normalizedPath(resolve(task.worktreeDir)) !== normalizedPath(task.worktreeDir) || !isWithin(task.worktreeRoot, task.worktreeDir)) throw new BridgeError("TASK_PATH_CHANGED", "任务目录物理位置已改变。");
    if (normalizedPath(resolve(task.realWorktreeGitDir)) !== normalizedPath(task.realWorktreeGitDir)) throw new BridgeError("TASK_GITDIR_CHANGED", "任务 gitdir 已被替换。");
    return task;
  }
  peek(taskId: string): { mode: TaskRecord["mode"]; workspace: string } | undefined {
    const task = this.tasks.get(taskId);
    return task ? { mode: task.mode, workspace: task.workspace } : undefined;
  }
  async ensureHandle(task: ActiveTask): Promise<AgentHandle> {
    if (task.cleanupAction) throw new BridgeError("TASK_FINISHING", "任务正在收尾，仅可重试相同的 dsh_finish 操作。");
    if (task.mode === "in-place" && !fs.existsSync(path.join(task.backupDir, "manifest.json"))) throw new BridgeError("BACKUP_MISSING", "任务备份清单缺失，请用 dsh_finish(action=\"keep\") 释放任务。");
    if (!task.handle) {
      task.handlePromise ??= createAgent(this.ctx, task);
      const pending = task.handlePromise;
      try { task.handle = await pending; }
      finally { if (task.handlePromise === pending) task.handlePromise = undefined; }
    }
    return task.handle;
  }
  private async safeChanges(task: WorktreeTask, config: BridgeConfig): Promise<Array<{ status: string; file: string }>> {
    const changes = parseStatusZ(await runSafeHostGit(task, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
    for (const item of changes) {
      assertFileAllowed(task.worktreeDir, item.file, config);
      // 目录联接可能藏在新增目录中；递归展开的 status 路径仍逐条做物理校验。
      const logical = path.resolve(task.worktreeDir, item.file);
      try {
        if (fs.lstatSync(logical).isSymbolicLink()) resolveContainedPath(task.worktreeDir, logical, { mustExist: true });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return changes;
  }
  async reviewTask(config: BridgeConfig, taskId: string, filePath?: string, page = 1): Promise<string> {
    const task = this.get(taskId, config);
    this.touch(task);
    if (task.mode === "in-place") {
      const reviewed = await reviewInPlaceTask(task, config, filePath, page, async excluded => task.snap ? this.snapshots.externalChanges(task, config, excluded, filePath) : "");
      return task.verification ? `验证状态：${task.verification.status}${task.verification.profile ? `（${task.verification.profile}:${task.verification.step ?? "build"}）` : ""}\n${reviewed}` : reviewed;
    }
    const changes = await this.safeChanges(task, config);
    // Git porcelain 恒输出正斜杠路径；Windows 下需将 path.relative 的反斜杠归一化后再比对。
    const relative = filePath ? path.relative(task.worktreeDir, assertFileAllowed(task.worktreeDir, filePath, config)).replace(/\\/g, "/") : undefined;
    const compareKey = (item: string) => process.platform === "win32" ? item.toLowerCase() : item;
    const selected = changes.filter(item => !relative || compareKey(item.file) === compareKey(relative));
    const tracked = await runSafeHostGit(task, ["diff", "--no-ext-diff", "--no-textconv", "--diff-filter=d", "HEAD", "--", ...(relative ? [relative] : [])]);
    const stat = await runSafeHostGit(task, ["diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD", "--", ...(relative ? [relative] : [])]);
    let untracked = "";
    for (const entry of selected.filter(item => item.status === "??")) {
      const physical = assertFileAllowed(task.worktreeDir, entry.file, config, true);
      const logical = path.resolve(task.worktreeDir, entry.file), symbolic = fs.lstatSync(logical).isSymbolicLink();
      untracked += newFileHunk(entry.file, symbolic ? logical : physical, symbolic);
    }
    const summary = `任务 ${task.id}；变更 ${selected.length} 个路径，其中新增 ${selected.filter(item => item.status === "??").length} 个、删除 ${selected.filter(item => item.status.includes("D")).length} 个（删除正文仅展示状态与统计）。${task.verification ? `\n验证状态：${task.verification.status}${task.verification.profile ? `（${task.verification.profile}:${task.verification.step ?? "build"}）` : ""}` : ""}\n${selected.map(item => `${item.status} ${item.file}`).join("\n")}\n${stat}`;
    return paginate(summary + tracked + untracked, page, `继续调用 dsh_review(task_id="${taskId}", page=${page + 1})`);
  }
  private async disposeHandle(task: ActiveTask): Promise<void> {
    if (task.handlePromise) { try { task.handle = await task.handlePromise; } finally { task.handlePromise = undefined; } }
    if (task.handle) { await task.handle.dispose(); task.handle = undefined; }
  }
  private async removeWorktree(task: WorktreeTask): Promise<void> {
    const expected = path.join(task.worktreeRoot, `task-${task.id}`);
    if (normalizedPath(expected) !== normalizedPath(task.worktreeDir) || !isWithin(task.mainGitCommonDir, task.realWorktreeGitDir)) throw new BridgeError("CLEANUP_DENIED", "清理目标校验失败。");
    if (!fs.existsSync(task.worktreeDir) && !fs.existsSync(task.realWorktreeGitDir)) return;
    try { await gitExec(["--git-dir", task.mainGitCommonDir, "worktree", "remove", "--force", task.worktreeDir]); }
    catch (error) {
      // .git 引导文件被篡改时，Git 可能拒绝清理；只清除已锁定的本任务目录与管理项。
      if (fs.existsSync(task.worktreeDir) && normalizedPath(fs.realpathSync.native(task.worktreeDir)) !== normalizedPath(expected)) throw error;
      fs.rmSync(task.worktreeDir, { recursive: true, force: true });
      if (normalizedPath(path.dirname(task.realWorktreeGitDir)) !== normalizedPath(path.join(task.mainGitCommonDir, "worktrees"))) throw error;
      fs.rmSync(task.realWorktreeGitDir, { recursive: true, force: true });
      console.warn("Git 未能直接移除任务，已按锁定路径清理该任务的目录及管理项。");
    }
  }
  async finishTask(config: BridgeConfig, taskId: string, action: "keep" | "discard", commitMessage?: string): Promise<string> {
    const task = this.get(taskId, config);
    if (task.cleanupAction && task.cleanupAction !== action) throw new BridgeError("TASK_FINISHING", "收尾已开始，请重试原来的 action，避免误删已验收的快照。");
    if (!task.cleanupAction && this.hasLiveJobs(task.workspace, task.id)) {
      throw new BridgeError("JOBS_RUNNING", "当前工作区或任务仍存在运行中/停止中的后台命令或构建，已拒绝收尾；请先等待完成或通过 dsh_job_kill 停止。");
    }
    if (task.mode === "in-place") {
      const verificationNote = task.verification ? `\n验证状态：${task.verification.status}${task.verification.profile ? `（${task.verification.profile}:${task.verification.step ?? "build"}）` : ""}` : "";
      const out = await finishInPlaceTask(task, config, action, () => this.persist(), () => this.disposeHandle(task), commitMessage, () => this.releaseSnapshot(task));
      return action === "keep" ? out + verificationNote : out;
    }
    let committed = action === "keep" && Boolean(task.snapshotCommit);
    const excludedOutputs: string[] = [];
    if (action === "keep" && !task.cleanupAction) {
      const currentCommit = (await runSafeHostGit(task, ["rev-parse", "HEAD"])).trim();
      if (currentCommit !== task.initialCommit) { task.snapshotCommit = currentCommit; committed = true; }
      await this.safeChanges(task, config);
      await runSafeHostGit(task, ["add", "-A", "--", "."]);
      // 仅排除本任务实际执行过的构建配方所声明、且初始提交未跟踪、且未经 dsh_edit 写入的产物文件。
      const compareKey = (item: string) => process.platform === "win32" ? item.toLowerCase() : item;
      const editedSet = new Set((task.editedFiles ?? []).map(item => compareKey(this.normalizeTaskRelPath(item) ?? item)));
      const buildOutputs = [...new Set((task.executedBuildOutputs ?? []).map(item => this.normalizeTaskRelPath(item)).filter((item): item is string => Boolean(item)))];
      for (const cleanOut of buildOutputs) {
        const trackedBefore = await gitExecRaw(["--git-dir", task.realWorktreeGitDir, "ls-tree", "--name-only", task.initialCommit, "--", cleanOut], task.worktreeDir);
        if (trackedBefore.exitCode !== 0) {
          throw new BridgeError("GIT_FAILED", `检查初始提交构建目录失败（${cleanOut}），已保留 Worktree 以便人工核对。`);
        }
        if (trackedBefore.stdout.trim() !== "") continue;
        const stagedInOut = await gitExecRaw(["--git-dir", task.realWorktreeGitDir, "--work-tree", task.worktreeDir, "diff", "--cached", "--name-only", "-z", "--", cleanOut], task.worktreeDir);
        if (stagedInOut.exitCode !== 0) {
          throw new BridgeError("GIT_FAILED", `读取已暂存构建产物列表失败（${cleanOut}），已保留 Worktree 以便人工核对。`);
        }
        const toReset = stagedInOut.stdout.split("\0").filter(Boolean).filter(file => !editedSet.has(compareKey(file)));
        if (!toReset.length) continue;
        const reset = await gitExecRaw(["--git-dir", task.realWorktreeGitDir, "--work-tree", task.worktreeDir, "reset", "-q", "HEAD", "--", ...toReset], task.worktreeDir);
        if (reset.exitCode !== 0) {
          throw new BridgeError("GIT_FAILED", `取消暂存构建产物失败（${cleanOut}），已保留 Worktree 以便人工核对。`);
        }
        excludedOutputs.push(...toReset);
      }
      const staged = await runSafeHostGit(task, ["diff", "--cached", "--name-only", "-z"]);
      if (staged) {
        for (const file of staged.split("\0").filter(Boolean)) assertFileAllowed(task.worktreeDir, file, config);
        // 优先沿用仓库或全局已配置的 Git 身份；若本机尚未配置全局身份则提供桥接兜底署名，避免快照提交失败。
        const configuredName = await runSafeHostGit(task, ["config", "--get", "user.name"]).then(v => v.trim(), () => "");
        const configuredEmail = await runSafeHostGit(task, ["config", "--get", "user.email"]).then(v => v.trim(), () => "");
        const identityArgs = [
          ...(configuredName ? [] : ["-c", "user.name=Gemini DSH Bridge"]),
          ...(configuredEmail ? [] : ["-c", "user.email=gemini-bridge@localhost"])
        ];
        await runSafeHostGit(task, [...identityArgs, "-c", "commit.gpgSign=false", "commit", "--no-verify", "-m", commitMessage || `保存隔离任务 ${task.id}`]);
        task.snapshotCommit = (await runSafeHostGit(task, ["rev-parse", "HEAD"])).trim();
        committed = true;
      }
    }
    task.cleanupAction = action; this.persist();
    await this.disposeHandle(task);
    await this.removeWorktree(task);
    if (!committed && (await gitExec(["--git-dir", task.mainGitCommonDir, "branch", "--list", task.branch])).trim()) await gitExec(["--git-dir", task.mainGitCommonDir, "branch", "-D", task.branch]);
    task.state = action === "keep" && committed ? "kept" : "discarded";
    this.persist();
    const excludeNote = excludedOutputs.length
      ? `\n已排除构建产物 ${excludedOutputs.length} 个：${excludedOutputs.slice(0, 10).join("、")}${excludedOutputs.length > 10 ? " 等" : ""}`
      : "";
    return committed ? `已提交快照并清理隔离目录；保留分支 ${task.branch}。主工作区未合并。${excludeNote}\n本机查看：git log ${task.branch}\n本机比较：git diff HEAD...${task.branch}\n确认后自行合并：git merge ${task.branch}` : action === "keep" ? `任务没有文件改动，已清理空 Worktree 与空分支。${excludeNote}` : "已释放 Agent、取消关联后台任务并清理隔离目录与分支。";
  }
  private async releaseSnapshot(task: InPlaceTask): Promise<void> {
    if (!task.snap) return;
    try { await this.snapshots.remove(task); delete task.snap; this.persist(); }
    catch { console.warn("私有快照引用清理失败，已保留记录供回收器重试；文件备份收尾继续进行。"); }
  }
  backupBytes(task: InPlaceTask, config: BridgeConfig): number {
    assertBackupBinding(task, config);
    let total = 0;
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name), stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) throw new BridgeError("TASK_PATH_CHANGED", "备份目录存在链接，已暂停自动回收。");
        if (stat.isDirectory()) walk(file); else if (stat.isFile()) total += stat.size;
      }
    };
    if (fs.existsSync(task.backupDir)) walk(task.backupDir);
    return total;
  }
  listUntrackedManagedDirs(config: BridgeConfig): string[] {
    try {
      const root = config.isolation.worktree_root;
      if (!fs.existsSync(root)) return [];
      const tracked = new Set(this.list().filter(task => task.state === "active").map(task => path.basename(task.mode === "worktree" ? task.worktreeDir : task.backupDir).toLowerCase()));
      return fs.readdirSync(root).filter(name => /^(task|inplace)-[a-f0-9-]+$/i.test(name) && !tracked.has(name.toLowerCase())).sort();
    } catch { return []; }
  }
  async pruneSnapshots(config: BridgeConfig, now: number, locked: (task: InPlaceTask, action: () => Promise<void>) => Promise<void>): Promise<void> {
    const repos = new Map<string, InPlaceTask>();
    for (const task of this.tasks.values()) {
      if (task.mode === "in-place" && task.git && config.allowed_workspaces.some(root => isWithin(root, task.workspace))) repos.set(normalizedPath(task.git.commonDir), task);
    }
    for (const task of repos.values()) {
      try {
        await assertRepoMatchesTask(task, task.git!.toplevel);
        let refs = await this.snapshots.listRefs(task);
        const activeRefs = new Set([...this.tasks.values()].flatMap(item => item.state === "active" && item.mode === "in-place" && item.git && normalizedPath(item.git.commonDir) === normalizedPath(task.git!.commonDir) ? [`refs/gemini/snap/${item.id}`] : []));
        for (const ref of refs.filter(ref => !activeRefs.has(ref.ref) && now - ref.takenAt > 3_600_000)) {
          await this.snapshots.remove({ ...task, snap: { ...ref, head: ref.commit, files: 0, skipped: 0 } });
          refs = refs.filter(item => item.ref !== ref.ref);
        }
        const maximum = isolationSettings(config).max_git_snapshots_per_repo;
        const times = new Map([...this.tasks.values()].flatMap(item => item.state === "active" && item.mode === "in-place" && item.snap ? [[item.snap.ref, item.snap.takenAt] as const] : []));
        for (const ref of refs.sort((a, b) => (times.get(a.ref) ?? a.takenAt) - (times.get(b.ref) ?? b.takenAt) || a.ref.localeCompare(b.ref))) {
          if (refs.length <= maximum) break;
          const owner = [...this.tasks.values()].find(item => item.mode === "in-place" && item.state === "active" && item.git && normalizedPath(item.git.commonDir) === normalizedPath(task.git!.commonDir) && item.snap?.ref === ref.ref);
          if (!owner || owner.mode !== "in-place" || owner.cleanupAction || !config.allowed_workspaces.some(root => isWithin(root, owner.workspace))) continue;
          await locked(owner, async () => {
            if (owner.state !== "active" || owner.cleanupAction || owner.snap?.ref !== ref.ref) return;
            await this.snapshots.remove(owner); delete owner.snap; this.persist();
            owner.notice = "该任务的 Git 私有快照已因数量上限自动清理；逐文件备份仍可用于 discard。";
            refs = refs.filter(item => item.ref !== ref.ref);
          });
        }
      } catch { console.warn("Git 私有快照巡检失败，已保留引用供下次重试，不阻断其他仓库与服务启动。"); }
    }
  }
  async dispose(): Promise<void> {
    const failures: unknown[] = [];
    // 恢复未完成时禁止写回部分索引，否则启动失败后的退出清理会丢失未接管记录。
    if (this.indexReady) { try { this.persist(); } catch (error) { failures.push(error); } }
    for (const task of this.tasks.values()) { try { await this.disposeHandle(task); } catch (error) { failures.push(error); } }
    for (const entry of this.commandAgents.values()) { try { await entry.handle.dispose(); } catch (error) { failures.push(error); } }
    this.commandAgents.clear();
    if (failures.length) throw new AggregateError(failures, "部分任务 Agent 释放失败。");
  }
}
