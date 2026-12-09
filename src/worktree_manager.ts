import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentHandle, BridgeConfig, DshContext, SandboxMode } from "./types.js";
import { assertFileAllowed, assertStoreRoot, isForbiddenWorkspacePath, isWithin, normalizedPath, realPathAllowMissing, requireWorkspace, requireWritable, resolveContainedPath } from "./config_loader.js";
import { atomicJson, BridgeError, KeyedQueue, paginate } from "./common.js";
import { assertBackupBinding, finishInPlaceTask, initBackupStore, reconcilePending, reviewInPlaceTask } from "./in_place_backup.js";
import { deletePlannedNodes, prepareDelete, type DeleteResult } from "./safe_delete.js";

export function executeWorktreeDelete(task: WorktreeTask, config: BridgeConfig, filePath: string, recursive: boolean): DeleteResult {
  return deletePlannedNodes(prepareDelete(task, config, filePath, recursive));
}

export interface TaskBase {
  id: string;
  workspace: string;
  label: string;
  createdAt: number;
  state: "active" | "kept" | "discarded";
  cleanupAction?: "keep" | "discard";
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
}
export type TaskRecord = WorktreeTask | InPlaceTask;
export type ActiveTask = TaskRecord & { handle?: AgentHandle };
export interface CommandAgentEntry {
  id: string;
  workspace: string;
  mode: SandboxMode;
  createdAt: number;
  handle: AgentHandle;
}
const gitBinary = process.platform === "win32" ? "git.exe" : "git";
const safeOptions = ["-c", "core.hooksPath=NUL", "-c", "core.fsmonitor=false", "-c", "diff.external="];
export function gitExecRaw(args: readonly string[], cwd?: string): Promise<{ exitCode: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return new Promise(resolve => {
    execFile(gitBinary, [...safeOptions, ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const errno: NodeJS.ErrnoException | undefined = error ? Object.assign(new Error(error.message), { code: error.code === undefined ? undefined : String(error.code) }) : undefined;
      resolve({ exitCode: error ? typeof error.code === "number" ? error.code : null : 0, stdout, stderr, ...(errno ? { error: errno } : {}) });
    });
  });
}
export async function gitExec(args: readonly string[], cwd?: string): Promise<string> {
  const result = await gitExecRaw(args, cwd);
  if (result.exitCode !== 0) throw new BridgeError("GIT_FAILED", `Git 操作失败，请检查仓库状态、身份配置、目录权限与超时（退出状态：${String(result.exitCode ?? "未知")}）。`);
  return result.stdout;
}
export async function probeGit(dir: string): Promise<{ kind: "none" | "unborn" | "root" | "inside" | "unknown"; toplevel?: string; commonDir?: string; head?: string }> {
  const realDir = fs.realpathSync.native(dir);
  let current = realDir;
  while (!fs.existsSync(path.join(current, ".git"))) {
    const parent = path.dirname(current);
    if (parent === current) return { kind: "none" };
    current = parent;
  }
  const top = await gitExecRaw(["-C", realDir, "rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) return { kind: "unknown" };
  try {
    const toplevel = fs.realpathSync.native(top.stdout.trim());
    const atRoot = normalizedPath(toplevel) === normalizedPath(realDir);
    const head = await gitExecRaw(["-C", realDir, "rev-parse", "--verify", "HEAD"]);
    if (head.exitCode === 0 && /^[a-f0-9]{40,64}$/i.test(head.stdout.trim())) {
      if (!atRoot) return { kind: "inside", toplevel, head: head.stdout.trim() };
      const common = await gitExecRaw(["-C", realDir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (common.exitCode !== 0 || !common.stdout.trim()) return { kind: "unknown" };
      return { kind: "root", toplevel, commonDir: fs.realpathSync.native(common.stdout.trim()), head: head.stdout.trim() };
    }
    const all = await gitExecRaw(["-C", realDir, "rev-list", "-n", "1", "--all"]);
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
  constructor(private readonly ctx: DshContext, private readonly indexPath: string) {}
  list(): TaskRecord[] { return [...this.tasks.values()].map(({ handle: _handle, ...record }) => ({ ...record })); }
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
          const busy = this.ctx.jobs.list(entry.handle.agent).some(job => job.status === "running" || job.status === "stopping");
          if (!busy) {
            this.commandAgents.delete(key);
            await entry.handle.dispose();
            if (this.commandAgents.size < 16) break;
          }
        }
        if (this.commandAgents.size >= 16) throw new BridgeError("TASK_LIMIT", "无任务后台命令会话已达到 16 个上限，请先通过 dsh_job 结束已有后台命令。");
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
    if (!fs.existsSync(this.indexPath)) {
      if (fs.existsSync(config.isolation.worktree_root) && fs.readdirSync(config.isolation.worktree_root).some(name => /^(task|inplace)-/.test(name))) console.warn("发现无索引的托管目录；未擅自接管或删除，请在本机检查。");
      return;
    }
    const raw: unknown = JSON.parse(fs.readFileSync(this.indexPath, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(raw)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引格式损坏，禁止自动清理目录。");
    const directories = fs.existsSync(config.isolation.worktree_root) ? new Set(fs.readdirSync(config.isolation.worktree_root).filter(name => /^(task|inplace)-[a-f0-9-]+$/.test(name))) : new Set<string>();
    for (const value of raw) {
      if (!value || typeof value !== "object") throw new BridgeError("TASK_INDEX_INVALID", "任务索引包含无效记录。");
      const record = { ...value, mode: "mode" in value ? value.mode : "worktree" } as TaskRecord;
      if (typeof record.id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(record.id) || !["active", "kept", "discarded"].includes(record.state) || !["worktree", "in-place"].includes(record.mode) || typeof record.workspace !== "string" || !path.isAbsolute(record.workspace) || typeof record.label !== "string" || !Number.isFinite(record.createdAt) || record.cleanupAction !== undefined && !["keep", "discard"].includes(record.cleanupAction)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引缺少有效标识、模式、目录或状态。");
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
  }
  async create(config: BridgeConfig, workspace: string, label = "修改任务"): Promise<ActiveTask> {
    const root = requireWorkspace(config, workspace);
    requireWritable(config, root);
    const git = await probeGit(root);
    // 并发创建不同工作区任务时此上限为软上限；放在此处可保证原地模式检查与 tasks.set 之间无 await。
    if (this.list().filter(task => task.state === "active").length >= 32) throw new BridgeError("TASK_LIMIT", "活跃编辑任务已达到 32 个，请先收尾已有任务。");
    if (git.kind === "inside") throw new BridgeError("GIT_ROOT_REQUIRED", "编辑工作区属于 Git 仓库子目录；请传入该 Git 仓库根目录以启用隔离副本，不可绕过隔离原地修改。");
    if (git.kind === "unknown") throw new BridgeError("GIT_STATE_UNKNOWN", "无法安全识别该目录的 Git 仓库状态（仓库元数据可能损坏或受限），已拒绝创建编辑任务。");
    if (git.kind === "none" || git.kind === "unborn") {
      for (const existing of this.tasks.values()) {
        if (existing.state === "active" && existing.mode === "in-place" && (isWithin(existing.workspace, root) || isWithin(root, existing.workspace))) throw new BridgeError("TASK_CONFLICT", `该目录或其父/子目录已存在活跃原地编辑任务（task_id: ${existing.id}），请复用该 task_id 或先调用 dsh_finish 收尾。`);
      }
      const storeRoot = assertStoreRoot(config), id = randomUUID(), backupDir = path.join(storeRoot, `inplace-${id}`);
      initBackupStore(backupDir, id, root);
      const task: ActiveTask = { mode: "in-place", id, workspace: root, storeRoot, backupDir, label, createdAt: Date.now(), state: "active" };
      this.tasks.set(id, task); this.persist();
      task.handle = await createAgent(this.ctx, task);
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
    task.handle = await createAgent(this.ctx, task);
    return task;
  }
  get(taskId: string, config: BridgeConfig): ActiveTask {
    const task = this.tasks.get(taskId);
    if (!task || task.state !== "active") throw new BridgeError("TASK_NOT_ACTIVE", "任务不存在或已结束。");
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
    if (!task.handle) task.handle = await createAgent(this.ctx, task);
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
    if (task.mode === "in-place") return reviewInPlaceTask(task, config, filePath, page);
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
    const summary = `任务 ${task.id}；变更 ${selected.length} 个路径，其中新增 ${selected.filter(item => item.status === "??").length} 个、删除 ${selected.filter(item => item.status.includes("D")).length} 个（删除正文仅展示状态与统计）。\n${selected.map(item => `${item.status} ${item.file}`).join("\n")}\n${stat}`;
    return paginate(summary + tracked + untracked, page, `继续调用 dsh_review(task_id="${taskId}", page=${page + 1})`);
  }
  private async disposeHandle(task: ActiveTask): Promise<void> {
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
    if (task.mode === "in-place") return finishInPlaceTask(task, config, action, () => this.persist(), () => this.disposeHandle(task), commitMessage);
    let committed = action === "keep" && Boolean(task.snapshotCommit);
    if (action === "keep" && !task.cleanupAction) {
      const currentCommit = (await runSafeHostGit(task, ["rev-parse", "HEAD"])).trim();
      if (currentCommit !== task.initialCommit) { task.snapshotCommit = currentCommit; committed = true; }
      await this.safeChanges(task, config);
      await runSafeHostGit(task, ["add", "-A", "--", "."]);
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
    return committed ? `已提交快照并清理隔离目录；保留分支 ${task.branch}。主工作区未合并。\n本机查看：git log ${task.branch}\n本机比较：git diff HEAD...${task.branch}\n确认后自行合并：git merge ${task.branch}` : action === "keep" ? "任务没有文件改动，已清理空 Worktree 与空分支。" : "已释放 Agent、取消关联后台任务并清理隔离目录与分支。";
  }
  async dispose(): Promise<void> {
    const failures: unknown[] = [];
    for (const task of this.tasks.values()) { try { await this.disposeHandle(task); } catch (error) { failures.push(error); } }
    for (const entry of this.commandAgents.values()) { try { await entry.handle.dispose(); } catch (error) { failures.push(error); } }
    this.commandAgents.clear();
    if (failures.length) throw new AggregateError(failures, "部分任务 Agent 释放失败。");
  }
}
