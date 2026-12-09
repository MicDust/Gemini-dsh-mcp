import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { BridgeConfig } from "./types.js";
import type { InPlaceTask } from "./worktree_manager.js";
import { gitExecRaw, newFileHunk, probeGit } from "./worktree_manager.js";
import { assertFileAllowed, assertStoreRoot, isForbiddenWorkspacePath, isWithin, normalizedPath, PROJECT_ROOT, realPathAllowMissing, requireWritable, resolveContainedPath } from "./config_loader.js";
import { atomicJson, BridgeError, paginate } from "./common.js";

export interface BackupEntry {
  path: string;
  original: { sha256: string; size: number; blob: string } | null;
  createdDirs: string[];
  current: string | null;
  pending: boolean;
  tainted: boolean;
}
export interface BackupManifest {
  version: 1;
  taskId: string;
  workspace: string;
  nextBlobSeq: number;
  entries: BackupEntry[];
}
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const relativeSchema = z.string().min(1).refine(value => !path.isAbsolute(value) && !value.includes("\\") && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !part.includes(":")), "备份路径必须为安全相对路径");
const manifestSchema = z.object({
  version: z.literal(1), taskId: z.string().uuid(), workspace: z.string().min(1), nextBlobSeq: z.number().int().safe().positive(),
  entries: z.array(z.object({ path: relativeSchema, original: z.object({ sha256: hashSchema, size: z.number().int().nonnegative().max(32 * 1024 * 1024), blob: z.string().regex(/^blobs\/[0-9]{4,}\.bin$/) }).strict().nullable(), createdDirs: z.array(relativeSchema), current: hashSchema.nullable(), pending: z.boolean(), tainted: z.boolean() }).strict())
}).strict();
const key = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
const relative = (root: string, file: string): string => path.relative(root, file).replace(/\\/g, "/");
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
function lstat(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function assertNoLinks(root: string, target: string): void {
  if (!isWithin(root, target)) throw new BridgeError("PATH_ESCAPE", "目标路径超出工作区。");
  let current = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = lstat(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new BridgeError("LINK_NOT_ALLOWED", "原地编辑不允许穿过或修改符号链接与目录联接。");
  }
}
export function assertSafeInPlaceTarget(workspaceRoot: string, filePath: string, config: BridgeConfig | undefined, options: { allowMissing?: boolean; checkSensitive?: boolean; checkWritable?: boolean } = {}): string {
  if (normalizedPath(fs.realpathSync.native(workspaceRoot)) !== normalizedPath(workspaceRoot)) throw new BridgeError("TASK_PATH_CHANGED", "任务工作区物理位置已改变。");
  // 先检查逻辑路径，避免 realpath 消除指向区内的链接后失去证据。
  const logical = path.resolve(workspaceRoot, filePath);
  assertNoLinks(workspaceRoot, logical);
  const physical = resolveContainedPath(workspaceRoot, filePath, { mustExist: !options.allowMissing });
  if (isForbiddenWorkspacePath(physical, config?.projectRoot ?? PROJECT_ROOT)) throw new BridgeError("WORKSPACE_FORBIDDEN", "该目录属于硬性禁入目录。");
  if (options.checkSensitive !== false && config) assertFileAllowed(workspaceRoot, filePath, config, !options.allowMissing);
  if (options.checkWritable && config) requireWritable(config, physical);
  const stat = lstat(physical);
  if (stat && !stat.isFile()) throw new BridgeError("FILE_NOT_REGULAR", "目标不是普通文件，已拒绝原地操作。");
  if (stat && stat.nlink > 1) throw new BridgeError("HARDLINK_NOT_ALLOWED", "目标文件存在多个硬链接，为避免意外破坏关联文件，已拒绝原地修改。");
  return physical;
}
// 摘要分块读取，外部将文件替换成大文件时也不需要整份载入内存。
function diskHash(file: string): string | null {
  if (!lstat(file)) return null;
  const digest = createHash("sha256"), buffer = Buffer.alloc(64 * 1024), fd = fs.openSync(file, "r");
  try { let count: number; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, count)); }
  finally { fs.closeSync(fd); }
  return digest.digest("hex");
}
function atomicBytes(file: string, bytes: Buffer): void {
  const temporary = path.join(path.dirname(file), `.bridge-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (lstat(temporary)) fs.unlinkSync(temporary);
  }
}
export function assertBackupBinding(task: InPlaceTask, config?: BridgeConfig): void {
  const storeRoot = config ? assertStoreRoot(config) : realPathAllowMissing(task.storeRoot);
  const expected = path.join(storeRoot, `inplace-${task.id}`);
  if (normalizedPath(storeRoot) !== normalizedPath(task.storeRoot) || normalizedPath(realPathAllowMissing(task.storeRoot)) !== normalizedPath(task.storeRoot) || normalizedPath(expected) !== normalizedPath(task.backupDir) || normalizedPath(realPathAllowMissing(task.backupDir)) !== normalizedPath(expected)) throw new BridgeError("TASK_PATH_CHANGED", "任务备份托管区绑定或物理位置已改变。");
  if ([storeRoot, task.backupDir].some(dir => { const stat = lstat(dir); return stat && !stat.isDirectory(); })) throw new BridgeError("TASK_PATH_CHANGED", "任务备份目录已被替换为非目录对象。");
  assertNoLinks(storeRoot, task.backupDir);
}
function storeFile(task: InPlaceTask, rel: string): string {
  assertBackupBinding(task);
  const file = path.resolve(task.backupDir, rel);
  assertNoLinks(task.backupDir, file);
  const stat = lstat(file);
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new BridgeError("BACKUP_CORRUPTED", "备份文件不是独立普通文件，已拒绝使用。");
  return file;
}
function readManifest(task: InPlaceTask): BackupManifest {
  const file = storeFile(task, "manifest.json");
  if (!fs.existsSync(file)) throw new BridgeError("BACKUP_MISSING", "任务备份清单缺失，无法安全回滚；如需释放任务请改用 dsh_finish(action=\"keep\")。");
  try {
    const manifest = manifestSchema.parse(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    const paths = new Set(manifest.entries.map(entry => key(entry.path)));
    const blobs = manifest.entries.flatMap(entry => entry.original ? [entry.original.blob] : []);
    if (manifest.taskId !== task.id || normalizedPath(manifest.workspace) !== normalizedPath(task.workspace) || paths.size !== manifest.entries.length || new Set(blobs).size !== blobs.length || blobs.some(blob => Number(path.basename(blob, ".bin")) >= manifest.nextBlobSeq) || manifest.entries.some(entry => entry.createdDirs.some(dir => !isWithin(path.resolve(task.workspace, dir), path.dirname(path.resolve(task.workspace, entry.path)))))) throw new Error("备份绑定不一致");
    return manifest;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("BACKUP_CORRUPTED", "备份清单格式或任务绑定损坏，已拒绝操作。");
  }
}
function saveManifest(task: InPlaceTask, manifest: BackupManifest): void { atomicJson(storeFile(task, "manifest.json"), manifest); }
export function initBackupStore(backupDir: string, taskId: string, workspace: string): void {
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(path.join(backupDir, "blobs"));
  atomicJson(path.join(backupDir, "manifest.json"), { version: 1, taskId, workspace, nextBlobSeq: 1, entries: [] } satisfies BackupManifest);
}
function missingParents(root: string, file: string): string[] {
  const result: string[] = [];
  let current = path.dirname(file);
  while (normalizedPath(current) !== normalizedPath(root) && !lstat(current)) { result.push(relative(root, current)); current = path.dirname(current); }
  return result.reverse();
}
function cleanCreatedDirs(task: InPlaceTask, dirs: string[]): void {
  const sorted = [...new Set(dirs)].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const rel of sorted) {
    const dir = path.resolve(task.workspace, rel);
    if (!isWithin(task.workspace, dir) || normalizedPath(dir) === normalizedPath(task.workspace)) continue;
    try {
      assertNoLinks(task.workspace, dir);
      const stat = lstat(dir);
      if (stat?.isDirectory() && !stat.isSymbolicLink()) fs.rmdirSync(dir);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}
export async function prepareInPlaceWrite(task: InPlaceTask, config: BridgeConfig, filePath: string): Promise<{ file: string; settle(ok: boolean): void }> {
  assertBackupBinding(task, config);
  const manifest = readManifest(task);
  const file = assertSafeInPlaceTarget(task.workspace, filePath, config, { allowMissing: true, checkWritable: true });
  let nearest = path.dirname(file);
  while (!fs.existsSync(nearest) && normalizedPath(nearest) !== normalizedPath(task.workspace)) nearest = path.dirname(nearest);
  const git = await probeGit(nearest);
  if (["root", "inside", "unknown"].includes(git.kind)) throw new BridgeError("GIT_ROOT_REQUIRED", "目标文件位于已提交的 Git 仓库或状态异常的 Git 目录内，禁止绕过 Git 隔离原地修改。");
  // Git 探测会让出执行权，读取备份前重新检查路径，避免使用过期的链接检查结果。
  assertSafeInPlaceTarget(task.workspace, filePath, config, { allowMissing: true, checkWritable: true });
  const rel = relative(task.workspace, file);
  let entry = manifest.entries.find(item => key(item.path) === key(rel));
  const first = !entry;
  if (!entry) {
    const stat = lstat(file), createdDirs = missingParents(task.workspace, file);
    if (stat && stat.size > 32 * 1024 * 1024) throw new BridgeError("BACKUP_TOO_LARGE", "原文件超过 32 MiB 备份上限，已拒绝原地修改。");
    let original: BackupEntry["original"] = null;
    if (stat) {
      const bytes = fs.readFileSync(file), blob = `blobs/${String(manifest.nextBlobSeq++).padStart(4, "0")}.bin`;
      original = { sha256: sha256(bytes), size: bytes.length, blob };
      atomicBytes(storeFile(task, blob), bytes);
    }
    entry = { path: rel, original, createdDirs, current: original?.sha256 ?? null, pending: true, tainted: false };
    manifest.entries.push(entry);
  } else {
    if (diskHash(file) !== entry.current) entry.tainted = true;
    entry.pending = true;
  }
  saveManifest(task, manifest);
  const selected = entry;
  let settled = false;
  return { file, settle(ok) {
    if (settled) return;
    const safe = assertSafeInPlaceTarget(task.workspace, filePath, config, { allowMissing: true, checkSensitive: false });
    const current = diskHash(safe);
    if (ok) { selected.current = current; selected.pending = false; }
    else if (first && current === (selected.original?.sha256 ?? null)) {
      manifest.entries = manifest.entries.filter(item => item !== selected);
      // 先让清单不再引用 blob，崩溃最多留下孤立备份，不会产生缺失引用。
      saveManifest(task, manifest);
      if (selected.original) fs.unlinkSync(storeFile(task, selected.original.blob));
      cleanCreatedDirs(task, selected.createdDirs);
      settled = true; return;
    } else {
      if (current !== selected.current) { selected.tainted = true; selected.current = current; }
      selected.pending = false;
    }
    saveManifest(task, manifest); settled = true;
  } };
}
export function reconcilePending(task: InPlaceTask, config?: BridgeConfig): void {
  const manifest = readManifest(task);
  let changed = false;
  for (const entry of manifest.entries.filter(item => item.pending)) {
    try {
      const file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
      if (diskHash(file) !== entry.current) entry.tainted = true;
    } catch { entry.tainted = true; }
    entry.pending = false; changed = true;
  }
  if (changed) saveManifest(task, manifest);
}
export async function reviewInPlaceTask(task: InPlaceTask, config: BridgeConfig, filePath?: string, page = 1): Promise<string> {
  assertBackupBinding(task, config);
  const manifest = readManifest(task);
  const filter = filePath ? relative(task.workspace, assertFileAllowed(task.workspace, filePath, config)) : undefined;
  const lines = [`任务 ${task.id}；模式：单文件备份原地修改。`];
  for (const entry of manifest.entries.filter(item => !filter || key(item.path) === key(filter))) {
    let file: string, current: string | null;
    try { file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true }); current = diskHash(file); }
    catch { lines.push(`${entry.path}：已隐藏内容（敏感规则、链接或路径安全检查未通过）。`); continue; }
    const originalSha = entry.original?.sha256 ?? null;
    const deleted = current === null && entry.current !== null;
    const status = deleted ? "D（任务之外被删除）" : current === originalSha ? "无变化" : current === null ? "D（任务之外被删除）" : entry.original ? "M" : "A";
    lines.push(`${status} ${entry.path}${entry.tainted || current !== entry.current ? " ⚠ 外部改动" : ""}`);
    if (deleted || current === null && current !== originalSha) { lines.push("文件已在任务之外被删除，请检查后收尾。"); continue; }
    if (current === originalSha || current === null) continue;
    if (!entry.original) { lines.push(newFileHunk(entry.path, file)); continue; }
    const blob = storeFile(task, entry.original.blob);
    if (!fs.existsSync(blob) || diskHash(blob) !== entry.original.sha256) throw new BridgeError("BACKUP_CORRUPTED", "原始备份摘要不一致，无法审阅。");
    if (fs.statSync(blob).size > 4 * 1024 * 1024 || fs.statSync(file).size > 4 * 1024 * 1024) { lines.push("大文件差异仅提供摘要，请在本机审阅。"); continue; }
    if (fs.readFileSync(blob).includes(0) || fs.readFileSync(file).includes(0)) { lines.push("二进制文件差异仅提供摘要，请在本机审阅。"); continue; }
    const diff = await gitExecRaw(["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", blob, file]);
    if (diff.exitCode !== 0 && diff.exitCode !== 1) throw new BridgeError("GIT_FAILED", "生成单文件差异失败，请在本机审阅。");
    // 仅重建 Git 元数据行；不向调用方返回 stderr 或包含物理路径的 diff 头。
    let inHunk = false;
    lines.push(diff.stdout.split("\n").map(line => {
      if (line.startsWith("@@ ")) inHunk = true;
      if (!inHunk && line.startsWith("diff --git ")) return `diff --git a/${entry.path} b/${entry.path}`;
      if (!inHunk && line.startsWith("--- ")) return `--- a/${entry.path}`;
      if (!inHunk && line.startsWith("+++ ")) return `+++ b/${entry.path}`;
      return line;
    }).join("\n"));
  }
  return paginate(lines.join("\n"), page, `继续调用 dsh_review(task_id="${task.id}", page=${page + 1})`);
}
function verifiedBlob(task: InPlaceTask, entry: BackupEntry): Buffer | undefined {
  if (!entry.original) return undefined;
  const blob = storeFile(task, entry.original.blob);
  if (!fs.existsSync(blob) || fs.statSync(blob).size !== entry.original.size || diskHash(blob) !== entry.original.sha256) throw new BridgeError("BACKUP_CORRUPTED", `原始备份损坏：${entry.path}，请保留备份并在本机检查。`);
  return fs.readFileSync(blob);
}
function removeStore(task: InPlaceTask, config: BridgeConfig): void {
  assertBackupBinding(task, config);
  fs.rmSync(task.backupDir, { recursive: true, force: true });
}
export async function finishInPlaceTask(task: InPlaceTask, config: BridgeConfig, action: "keep" | "discard", persist: () => void, release: () => Promise<void>, commitMessage?: string): Promise<string> {
  assertBackupBinding(task, config);
  if (action === "keep") {
    task.cleanupAction = "keep"; persist(); await release(); removeStore(task, config);
    task.state = "kept"; persist();
    return "原地改动已保留，备份已清理。" + (commitMessage ? "原地备份模式不涉及 Git 提交，已忽略 commit_message。" : "");
  }
  if (task.cleanupAction === "discard" && !fs.existsSync(storeFile(task, "manifest.json"))) {
    await release(); removeStore(task, config); task.state = "discarded"; persist();
    return "原地任务已完成回滚并清理残留备份。";
  }
  const manifest = readManifest(task), conflicts: string[] = [], restore: BackupEntry[] = [];
  const inspect = (entry: BackupEntry): "skip" | "restore" | "conflict" => {
    try {
      const file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
      const disk = diskHash(file);
      if (disk === (entry.original?.sha256 ?? null)) return "skip";
      return !entry.tainted && disk === entry.current ? "restore" : "conflict";
    } catch { return "conflict"; }
  };
  // 全量零写入预检：确认每份原始备份与全部目标，任何冲突都不开始收尾。
  for (const entry of manifest.entries) {
    verifiedBlob(task, entry);
    const state = inspect(entry);
    if (state === "conflict") conflicts.push(`${entry.path}（备份：${task.backupDir}；${entry.original?.blob ?? "任务新建，无原始 blob"}）`);
    else if (state === "restore") restore.push(entry);
  }
  if (conflicts.length) throw new BridgeError("DISCARD_CONFLICT", `检测到外部改动或不安全路径，未修改任何文件：\n${conflicts.join("\n")}\n请手工处理后重试 discard，或用 keep 保留当前文件。`);
  task.cleanupAction = "discard"; persist(); await release();
  for (const entry of restore) {
    try {
      const state = inspect(entry);
      if (state === "conflict") throw new Error("恢复前检测到外部改动");
      if (state === "skip") continue;
      const file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
      if (entry.original) {
        const bytes = verifiedBlob(task, entry)!;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
        atomicBytes(file, bytes);
      } else if (lstat(file)) fs.unlinkSync(file);
    } catch { throw new BridgeError("RESTORE_FAILED", `恢复失败：${entry.path}；已保留备份，请检查外部改动与权限后重试相同 discard。`); }
  }
  cleanCreatedDirs(task, manifest.entries.flatMap(entry => entry.createdDirs));
  removeStore(task, config); task.state = "discarded"; persist();
  return "已逐字节还原原文件、删除任务新建文件并清理空目录与备份。";
}
