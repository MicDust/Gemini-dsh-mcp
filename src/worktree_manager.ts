import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentHandle, BridgeConfig, DshContext } from "./types.js";
import { assertFileAllowed, isForbiddenWorkspacePath, isWithin, normalizedPath, realPathAllowMissing, requireWorkspace, resolveContainedPath } from "./config_loader.js";
import { atomicJson, BridgeError, paginate, SerialQueue } from "./common.js";

export interface TaskRecord {
  id: string;
  workspace: string;
  worktreeDir: string;
  worktreeRoot: string;
  branch: string;
  mainGitCommonDir: string;
  realWorktreeGitDir: string;
  label: string;
  createdAt: number;
  initialCommit: string;
  state: "active" | "kept" | "discarded";
  snapshotCommit?: string;
  cleanupAction?: "keep" | "discard";
}
export interface ActiveTask extends TaskRecord { handle?: AgentHandle }
const gitBinary = process.platform === "win32" ? "git.exe" : "git";
const safeOptions = ["-c", "core.hooksPath=NUL", "-c", "core.fsmonitor=false", "-c", "diff.external="];
export function gitExec(args: readonly string[], cwd?: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return new Promise((resolve, reject) => {
    execFile(gitBinary, [...safeOptions, ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new BridgeError("GIT_FAILED", `Git 操作失败，请检查仓库状态、身份配置、目录权限与超时（退出状态：${String(error.code ?? "未知")}）。`));
      else resolve(stdout);
    });
  });
}
export function runSafeHostGit(task: TaskRecord, gitArgs: readonly string[]): Promise<string> {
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
  return ctx.agents.create({ sessionId: `gemini-bridge-${task.id}`, meta: { cwd: task.worktreeDir }, setup: (_agentCtx, agent) => { agent.session.append("sandbox/mode", { mode: "workspace-write" }); } });
}
export class WorktreeManager {
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly queue = new SerialQueue();
  constructor(private readonly ctx: DshContext, private readonly indexPath: string) {}
  list(): TaskRecord[] { return [...this.tasks.values()].map(({ handle: _handle, ...record }) => ({ ...record })); }
  private persist(): void { atomicJson(this.indexPath, this.list()); }
  async recover(config: BridgeConfig): Promise<void> {
    if (!fs.existsSync(this.indexPath)) {
      if (fs.existsSync(config.isolation.worktree_root) && fs.readdirSync(config.isolation.worktree_root).some(name => name.startsWith("task-"))) console.warn("发现无索引的隔离目录；未擅自接管或删除，请在本机检查。");
      return;
    }
    const raw: unknown = JSON.parse(fs.readFileSync(this.indexPath, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(raw)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引格式损坏，禁止自动清理目录。");
    const directories = fs.existsSync(config.isolation.worktree_root) ? new Set(fs.readdirSync(config.isolation.worktree_root).filter(name => /^task-[a-f0-9-]+$/.test(name))) : new Set<string>();
    for (const value of raw) {
      if (!value || typeof value !== "object") throw new BridgeError("TASK_INDEX_INVALID", "任务索引包含无效记录。");
      const record = value as TaskRecord;
      if (typeof record.id !== "string" || !["active", "kept", "discarded"].includes(record.state) || !/^[a-f0-9]{40,64}$/.test(record.initialCommit ?? "")) throw new BridgeError("TASK_INDEX_INVALID", "任务索引缺少有效标识、状态或初始提交。");
      if (this.tasks.has(record.id)) throw new BridgeError("TASK_INDEX_INVALID", "任务索引包含重复标识，已停止接管。");
      if (record.state !== "active") { this.tasks.set(record.id, { ...record }); continue; }
      if (typeof record.id !== "string" || !/^[a-f0-9-]{36}$/.test(record.id) || !directories.has(`task-${record.id}`) && !record.cleanupAction) throw new BridgeError("TASK_RECOVERY_FAILED", "活跃任务目录缺失，保留索引以便人工处理。");
      requireWorkspace(config, record.workspace);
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
      if (!record.cleanupAction) recovered.handle = await createAgent(this.ctx, recovered);
      this.tasks.set(record.id, recovered);
    }
    const tracked = new Set(this.list().filter(task => task.state === "active").map(task => path.basename(task.worktreeDir)));
    if ([...directories].some(name => !tracked.has(name))) console.warn("发现无索引的隔离目录；未擅自删除，请在本机检查遗留任务。");
  }
  async create(config: BridgeConfig, workspace: string, label = "隔离修改任务"): Promise<ActiveTask> {
    if (this.list().filter(task => task.state === "active").length >= 32) throw new BridgeError("TASK_LIMIT", "活跃隔离任务已达到 32 个，请先收尾已有任务。");
    const root = requireWorkspace(config, workspace);
    const top = fs.realpathSync.native((await gitExec(["-C", root, "rev-parse", "--show-toplevel"])).trim());
    if (normalizedPath(top) !== normalizedPath(root)) throw new BridgeError("GIT_ROOT_REQUIRED", "编辑工作区必须填写 Git 仓库根目录。");
    const common = fs.realpathSync.native((await gitExec(["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
    if (isForbiddenWorkspacePath(common, config.projectRoot, process.env, true)) throw new BridgeError("GITDIR_FORBIDDEN", "主仓库元数据指向系统、凭据或桥接自身目录，禁止创建任务。");
    const id = randomUUID(), worktreeRoot = realPathAllowMissing(config.isolation.worktree_root);
    if (isForbiddenWorkspacePath(worktreeRoot, config.projectRoot, process.env, true)) throw new BridgeError("WORKTREE_INVALID", "隔离目录不能使用系统、凭据、自身项目或磁盘根目录。");
    if (isWithin(config.projectRoot, worktreeRoot) || config.allowed_workspaces.some(item => isWithin(item, worktreeRoot) || isWithin(worktreeRoot, item))) throw new BridgeError("WORKTREE_INVALID", "隔离目录必须位于项目之外。");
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
    const task: ActiveTask = { id, workspace: root, worktreeDir: fs.realpathSync.native(worktreeDir), worktreeRoot, branch, mainGitCommonDir: common, realWorktreeGitDir, initialCommit, label, createdAt: Date.now(), state: "active" };
    this.tasks.set(id, task); this.persist();
    // 先持久化可恢复信息，再创建 Agent，初始化失败也不丢失隔离目录。
    task.handle = await createAgent(this.ctx, task);
    return task;
  }
  get(taskId: string, config: BridgeConfig): ActiveTask {
    const task = this.tasks.get(taskId);
    if (!task || task.state !== "active") throw new BridgeError("TASK_NOT_ACTIVE", "任务不存在或已结束。");
    requireWorkspace(config, task.workspace);
    const resolve = (input: string) => task.cleanupAction ? realPathAllowMissing(input) : fs.realpathSync.native(input);
    if (normalizedPath(resolve(task.worktreeDir)) !== normalizedPath(task.worktreeDir) || !isWithin(task.worktreeRoot, task.worktreeDir)) throw new BridgeError("TASK_PATH_CHANGED", "任务目录物理位置已改变。");
    if (normalizedPath(resolve(task.realWorktreeGitDir)) !== normalizedPath(task.realWorktreeGitDir)) throw new BridgeError("TASK_GITDIR_CHANGED", "任务 gitdir 已被替换。");
    return task;
  }
  async ensureHandle(task: ActiveTask): Promise<AgentHandle> {
    if (task.cleanupAction) throw new BridgeError("TASK_FINISHING", "任务正在收尾，仅可重试相同的 dsh_finish 操作。");
    if (!task.handle) task.handle = await createAgent(this.ctx, task);
    return task.handle;
  }
  exclusive<T>(action: () => Promise<T>): Promise<T> { return this.queue.run(action); }
  private async safeChanges(task: ActiveTask, config: BridgeConfig): Promise<Array<{ status: string; file: string }>> {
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
    const changes = await this.safeChanges(task, config);
    // Git porcelain 恒输出正斜杠路径；Windows 下需将 path.relative 的反斜杠归一化后再比对。
    const relative = filePath ? path.relative(task.worktreeDir, assertFileAllowed(task.worktreeDir, filePath, config)).replace(/\\/g, "/") : undefined;
    const compareKey = (item: string) => process.platform === "win32" ? item.toLowerCase() : item;
    const selected = changes.filter(item => !relative || compareKey(item.file) === compareKey(relative));
    const tracked = await runSafeHostGit(task, ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...(relative ? [relative] : [])]);
    const stat = await runSafeHostGit(task, ["diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD", "--", ...(relative ? [relative] : [])]);
    let untracked = "";
    for (const entry of selected.filter(item => item.status === "??")) {
      const physical = assertFileAllowed(task.worktreeDir, entry.file, config, true);
      const logical = path.resolve(task.worktreeDir, entry.file), symbolic = fs.lstatSync(logical).isSymbolicLink();
      const size = fs.statSync(physical).size;
      if (!symbolic && size > 4 * 1024 * 1024) { untracked += `\n大文件新增：${entry.file}（${size} 字节，请在本机审阅完整内容）\n`; continue; }
      const content = symbolic ? Buffer.from(fs.readlinkSync(logical)) : fs.readFileSync(physical);
      if (content.includes(0)) { untracked += `\n二进制文件新增：${entry.file}（${content.length} 字节）\n`; continue; }
      const text = content.toString("utf8"), lines = text ? text.split("\n") : [];
      if (text.endsWith("\n")) lines.pop();
      const hunk = lines.length ? `--- /dev/null\n+++ b/${entry.file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => "+" + line).join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}` : "";
      untracked += `\ndiff --git a/${entry.file} b/${entry.file}\nnew file mode ${symbolic ? "120000" : "100644"}\n${hunk}`;
    }
    const summary = `任务 ${task.id}；变更 ${selected.length} 个路径，其中新增 ${selected.filter(item => item.status === "??").length} 个。\n${selected.map(item => `${item.status} ${item.file}`).join("\n")}\n${stat}`;
    return paginate(summary + tracked + untracked, page, `继续调用 dsh_review(task_id="${taskId}", page=${page + 1})`);
  }
  private async disposeHandle(task: ActiveTask): Promise<void> {
    if (task.handle) { await task.handle.dispose(); task.handle = undefined; }
  }
  private async removeWorktree(task: ActiveTask): Promise<void> {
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
    if (failures.length) throw new AggregateError(failures, "部分任务 Agent 释放失败。");
  }
}
