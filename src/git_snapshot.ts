import fs from "node:fs";
import path from "node:path";
import type { BridgeConfig } from "./types.js";
import type { InPlaceTask } from "./worktree_manager.js";
import { gitExecRaw, probeGit } from "./worktree_manager.js";
import { assertFileAllowed, isForbiddenWorkspacePath, isWithin, normalizedPath } from "./config_loader.js";
import { BridgeError } from "./common.js";

export const MAX_SNAPSHOT_FILES = 50_000;
export const MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
export const MAX_SNAPSHOT_FILE_BYTES = 32 * 1024 * 1024;
export interface SnapshotRef { ref: string; commit: string; takenAt: number }
export interface SnapshotPort {
  create(task: InPlaceTask): Promise<NonNullable<InPlaceTask["snap"]>>;
  remove(task: InPlaceTask): Promise<void>;
  verify(task: InPlaceTask): Promise<boolean>;
  externalChanges(task: InPlaceTask, config: BridgeConfig, excluded: readonly string[], filePath?: string): Promise<string>;
  listRefs(task: InPlaceTask): Promise<SnapshotRef[]>;
}
type DiskFile = { path: string; mode: string; hash: string };
const relative = (root: string, file: string) => path.relative(root, file).replace(/\\/g, "/");
const key = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// 原地任务绑定到创建时的仓库；不能把工作区内嵌套的其他仓库混入同一备份任务。
export async function assertRepoMatchesTask(task: InPlaceTask, directory: string, deadline?: number): Promise<void> {
  const git = await probeGit(directory, deadline === undefined ? undefined : Math.max(1, deadline - Date.now()));
  if (git.kind === "unknown") throw new BridgeError("GIT_STATE_UNKNOWN", "无法安全识别目标目录的 Git 状态，已拒绝原地操作。");
  if (git.kind === "none" || git.kind === "unborn") {
    if (!task.git) return;
  } else if (task.git && git.toplevel && git.commonDir && normalizedPath(git.toplevel) === normalizedPath(task.git.toplevel) && normalizedPath(git.commonDir) === normalizedPath(task.git.commonDir)) return;
  throw new BridgeError("GIT_ROOT_REQUIRED", "目标不属于创建任务时绑定的仓库，禁止通过原地任务修改嵌套仓库或已替换的仓库。");
}

export class GitSnapshot implements SnapshotPort {
  private gitDir(task: InPlaceTask): string {
    const git = task.git!, pointer = path.join(git.toplevel, ".git"), stat = fs.lstatSync(pointer);
    if (stat.isSymbolicLink()) throw new BridgeError("GITDIR_FORBIDDEN", "仓库元数据引导路径不能是链接。");
    let dir = pointer;
    if (stat.isFile()) {
      const match = /^gitdir: (.+)\r?\n?$/.exec(fs.readFileSync(pointer, "utf8"));
      if (!match) throw new BridgeError("GITDIR_FORBIDDEN", "仓库元数据引导文件格式无效。");
      dir = path.resolve(git.toplevel, match[1].trim());
    }
    dir = fs.realpathSync.native(dir);
    if (normalizedPath(dir) === normalizedPath(git.commonDir)) return dir;
    if (normalizedPath(path.dirname(dir)) !== normalizedPath(path.join(git.commonDir, "worktrees")) || normalizedPath(fs.readFileSync(path.join(dir, "gitdir"), "utf8").trim()) !== normalizedPath(pointer)) throw new BridgeError("GITDIR_FORBIDDEN", "仓库元数据不属于本任务绑定的仓库或 Worktree。");
    return dir;
  }
  private async run(task: InPlaceTask, args: string[], deadline: number, input?: string, env?: NodeJS.ProcessEnv): Promise<string> {
    if (!task.git || Date.now() >= deadline) throw new BridgeError("SNAPSHOT_LIMIT", "私有快照超过处理时限，已停止本次快照操作。");
    if (isForbiddenWorkspacePath(task.git.commonDir, undefined, process.env, true) || normalizedPath(fs.realpathSync.native(task.git.commonDir)) !== normalizedPath(task.git.commonDir)) throw new BridgeError("GITDIR_FORBIDDEN", "快照仓库元数据路径不安全或物理位置已改变。");
    const result = await gitExecRaw(["--literal-pathspecs", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", "--git-dir", this.gitDir(task), "--work-tree", task.git.toplevel, ...args], task.git.toplevel, { input, env: { ...env, GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (result.exitCode !== 0) throw new BridgeError("SNAPSHOT_FAILED", "Git 私有快照操作失败，请在本机检查仓库权限与状态。");
    if (Date.now() >= deadline) throw new BridgeError("SNAPSHOT_LIMIT", "私有快照超过处理时限，已停止本次快照操作。");
    return result.stdout;
  }
  private safePath(task: InPlaceTask, file: string): string {
    const root = task.git!.toplevel, absolute = path.resolve(root, file);
    if (!file || file.includes("\0") || path.isAbsolute(file) || file.split("/").some(part => part === ".." || part.toLowerCase() === ".git") || !isWithin(task.workspace, absolute)) throw new BridgeError("SNAPSHOT_PATH_INVALID", "快照包含工作区之外或无效的文件路径。");
    let current = root;
    for (const part of relative(root, absolute).split("/")) {
      current = path.join(current, part);
      try { if (fs.lstatSync(current).isSymbolicLink()) throw new BridgeError("LINK_NOT_ALLOWED", "快照不读取链接或目录联接。"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; break; }
    }
    return absolute;
  }
  private async disk(task: InPlaceTask, deadline: number, write: boolean): Promise<{ files: DiskFile[]; skipped: number }> {
    await assertRepoMatchesTask(task, task.workspace, deadline);
    const names = [...new Set((await this.run(task, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", task.git!.pathspec], deadline)).split("\0").filter(Boolean))];
    if (names.length > MAX_SNAPSHOT_FILES) throw new BridgeError("SNAPSHOT_LIMIT", "快照候选文件超过五万个，已降级为逐文件备份。");
    const files: DiskFile[] = [];
    let bytes = 0, skipped = 0;
    for (const name of names) {
      if (Date.now() >= deadline) throw new BridgeError("SNAPSHOT_LIMIT", "私有快照超过处理时限。");
      if (/[\r\n]/.test(name)) { skipped++; continue; }
      try {
        const file = this.safePath(task, name), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > MAX_SNAPSHOT_FILE_BYTES) { skipped++; continue; }
        bytes += stat.size;
        if (bytes > MAX_SNAPSHOT_BYTES) throw new BridgeError("SNAPSHOT_LIMIT", "快照总量超过 1 GiB，已降级为逐文件备份。");
        files.push({ path: name, mode: process.platform !== "win32" && stat.mode & 0o111 ? "100755" : "100644", hash: "" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (error instanceof BridgeError && error.code === "LINK_NOT_ALLOWED") { skipped++; continue; }
        throw error;
      }
    }
    // Git 的 stdin-paths 使用 C 风格引号；固定 LF 与 UTF-8，绝不经过 PowerShell 管道编码。
    if (files.length) {
      const input = files.map(file => JSON.stringify(file.path)).join("\n") + "\n";
      const hashes = (await this.run(task, ["hash-object", ...(write ? ["-w"] : []), "--no-filters", "--stdin-paths"], deadline, input)).trim().split(/\r?\n/);
      if (hashes.length !== files.length || hashes.some(hash => !oid.test(hash))) throw new BridgeError("SNAPSHOT_FAILED", "快照文件摘要数量或格式不一致。");
      files.forEach((file, index) => { file.hash = hashes[index]; });
    }
    return { files, skipped };
  }
  async create(task: InPlaceTask): Promise<NonNullable<InPlaceTask["snap"]>> {
    const deadline = Date.now() + 60_000, index = path.join(task.backupDir, "snap.index");
    const env = { GIT_INDEX_FILE: index }, ref = `refs/gemini/snap/${task.id}`;
    try {
      const head = (await this.run(task, ["rev-parse", "--verify", "HEAD"], deadline)).trim();
      const disk = await this.disk(task, deadline, true);
      await this.run(task, ["read-tree", "--empty"], deadline, undefined, env);
      if (disk.files.length) await this.run(task, ["update-index", "--add", "-z", "--index-info"], deadline, disk.files.map(file => `${file.mode} ${file.hash}\t${file.path}\0`).join(""), env);
      const tree = (await this.run(task, ["write-tree"], deadline, undefined, env)).trim();
      const commit = (await this.run(task, ["commit-tree", tree, "-p", head], deadline, `原地任务编辑前快照 ${task.id}\n`, { GIT_AUTHOR_NAME: "Gemini DSH Bridge", GIT_AUTHOR_EMAIL: "gemini-bridge@localhost", GIT_COMMITTER_NAME: "Gemini DSH Bridge", GIT_COMMITTER_EMAIL: "gemini-bridge@localhost" })).trim();
      await this.run(task, ["update-ref", ref, commit, ""], deadline);
      return { ref, commit, head, takenAt: Date.now(), files: disk.files.length, skipped: disk.skipped };
    } finally {
      for (const file of [index, index + ".lock"]) fs.rmSync(file, { force: true });
    }
  }
  async remove(task: InPlaceTask): Promise<void> {
    if (!task.git || !task.snap) return;
    const current = (await this.listRefs(task)).find(item => item.ref === task.snap!.ref);
    if (!current) return;
    if (current.commit !== task.snap.commit) throw new BridgeError("SNAPSHOT_CHANGED", "私有快照引用指向已改变，保留引用供人工检查。");
    await this.run(task, ["update-ref", "-d", task.snap.ref, task.snap.commit], Date.now() + 20_000);
  }
  async verify(task: InPlaceTask, deadline = Date.now() + 20_000): Promise<boolean> {
    if (!task.git || !task.snap) return false;
    // rev-parse 缺失引用是软降级；其他 Git 执行错误仍须告警。
    try { return (await this.run(task, ["rev-parse", "--verify", task.snap.ref], deadline)).trim() === task.snap.commit; }
    catch { return false; }
  }
  async listRefs(task: InPlaceTask): Promise<SnapshotRef[]> {
    const output = await this.run(task, ["for-each-ref", "--format=%(refname) %(objectname) %(creatordate:unix)", "refs/gemini/snap/"], Date.now() + 20_000);
    return output.trim().split(/\r?\n/).flatMap(line => {
      const [ref, commit, seconds] = line.split(" ");
      return /^refs\/gemini\/snap\/[a-f0-9-]{36}$/.test(ref ?? "") && oid.test(commit ?? "") && Number.isFinite(Number(seconds)) ? [{ ref, commit, takenAt: Number(seconds) * 1000 }] : [];
    });
  }
  async externalChanges(task: InPlaceTask, config: BridgeConfig, excluded: readonly string[], filePath?: string): Promise<string> {
    const deadline = Date.now() + 20_000;
    if (!task.snap || !await this.verify(task, deadline)) return "私有快照引用已缺失或改变，本次仅审阅逐文件备份。";
    const disk = await this.disk(task, deadline, false);
    const before = new Map<string, DiskFile>();
    for (const line of (await this.run(task, ["ls-tree", "-r", "-z", task.snap.commit], deadline)).split("\0").filter(Boolean)) {
      const match = /^(\d+) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(line);
      if (match) before.set(key(match[3]), { mode: match[1], hash: match[2], path: match[3] });
    }
    const current = new Map(disk.files.map(file => [key(file.path), file]));
    const ignored = new Set(excluded.map(file => key(relative(task.git!.toplevel, path.resolve(task.workspace, file)))));
    const filter = filePath ? key(relative(task.workspace, assertFileAllowed(task.workspace, filePath, config))) : undefined;
    const lines = ["工作区相对快照的其他变化（非本任务通过 dsh_edit 产生）："];
    let hidden = 0, count = 0;
    for (const name of new Set([...before.keys(), ...current.keys()])) {
      if (Date.now() >= deadline) throw new BridgeError("SNAPSHOT_LIMIT", "工作区其他变化审阅超过二十秒时限。");
      if (ignored.has(name)) continue;
      const old = before.get(name), next = current.get(name);
      if (old?.hash === next?.hash && old?.mode === next?.mode) continue;
      const rel = relative(task.workspace, path.resolve(task.git!.toplevel, (next ?? old)!.path));
      if (filter && key(rel) !== filter && !key(rel).startsWith(filter + "/")) continue;
      try {
        const file = this.safePath(task, (next ?? old)!.path); assertFileAllowed(task.workspace, rel, config);
        if (!next && fs.existsSync(file)) continue;
      }
      catch { hidden++; continue; }
      let status = "M";
      if (!old) status = "A"; else if (!next) status = "D";
      if (count++ < 200) lines.push(`${status} ${rel}`);
    }
    if (count === 0) lines.push("没有其他可见变化。");
    if (count > 200) lines.push(`仅展示前 200 项，共 ${count} 项。`);
    if (hidden) lines.push(`已隐藏 ${hidden} 项（敏感规则、链接或路径安全检查未通过）。`);
    if (disk.skipped || task.snap.skipped) lines.push(`未纳入快照的非普通文件、大文件或特殊路径：基线 ${task.snap.skipped} 项，当前 ${disk.skipped} 项。`);
    lines.push(`人工恢复前请先核对：git show ${task.snap.ref}:<路径>（路径相对仓库根目录；discard 仅使用逐文件备份）。`);
    return lines.join("\n");
  }
}
