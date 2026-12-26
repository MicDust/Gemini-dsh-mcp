import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { BridgeConfig } from "./types.js";
import type { InPlaceTask } from "./worktree_manager.js";
import { gitExecRaw, newFileHunk } from "./worktree_manager.js";
import { assertFileAllowed, assertStoreRoot, isForbiddenWorkspacePath, isWithin, normalizedPath, PROJECT_ROOT, realPathAllowMissing, requireWritable, resolveContainedPath } from "./config_loader.js";
import { atomicJson, BridgeError, paginate } from "./common.js";
import { assertDeletePath, deletePlannedNodes, MAX_REMOVED_DIRS, MAX_TASK_BACKUP_BYTES, prepareDelete, type DeleteResult } from "./safe_delete.js";
import { assertRepoMatchesTask } from "./git_snapshot.js";
export { MAX_DELETE_NODES, MAX_DELETE_DEPTH, MAX_TASK_BACKUP_BYTES, MAX_REMOVED_DIRS } from "./safe_delete.js";

export interface BackupEntry {
  path: string;
  original: { sha256: string; size: number; blob: string } | null;
  createdDirs: string[];
  current: string | null;
  pending: boolean;
  pendingDelete?: boolean;
  tainted: boolean;
}
export interface BackupManifest {
  version: 1;
  taskId: string;
  workspace: string;
  nextBlobSeq: number;
  entries: BackupEntry[];
  removedDirs?: string[];
}
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const relativeSchema = z.string().min(1).refine(value => !path.isAbsolute(value) && !value.includes("\\") && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !part.includes(":")), "备份路径必须为安全相对路径");
const manifestSchema = z.object({
  version: z.literal(1), taskId: z.string().uuid(), workspace: z.string().min(1), nextBlobSeq: z.number().int().safe().positive(),
  entries: z.array(z.object({ path: relativeSchema, original: z.object({ sha256: hashSchema, size: z.number().int().nonnegative().max(32 * 1024 * 1024), blob: z.string().regex(/^blobs\/[0-9]{4,}\.bin$/) }).strict().nullable(), createdDirs: z.array(relativeSchema), current: hashSchema.nullable(), pending: z.boolean(), pendingDelete: z.boolean().optional(), tainted: z.boolean() }).strict()),
  removedDirs: z.array(relativeSchema).max(MAX_REMOVED_DIRS).optional()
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
    if (manifest.removedDirs && (new Set(manifest.removedDirs.map(key)).size !== manifest.removedDirs.length || manifest.removedDirs.some(dir => !isWithin(task.workspace, path.resolve(task.workspace, dir)) || normalizedPath(path.resolve(task.workspace, dir)) === normalizedPath(task.workspace)))) throw new Error("原目录记录不一致");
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
  const rel = relative(task.workspace, file);
  const activeRemovedDirs = (manifest.removedDirs ?? []).filter(dir => !lstat(path.resolve(task.workspace, dir)));
  const deletedOrigFiles = manifest.entries.filter(entry => entry.original !== null && entry.current === null);
  if (activeRemovedDirs.some(dir => key(dir) === key(rel) || key(dir).startsWith(key(rel) + "/")) || deletedOrigFiles.some(entry => key(rel).startsWith(key(entry.path) + "/") || key(entry.path).startsWith(key(rel) + "/"))) throw new BridgeError("PATH_TYPE_SWAP", "目标路径与本任务已删除的文件或目录发生文件/目录类型互换，请先收尾当前任务。");
  let nearest = path.dirname(file);
  while (!fs.existsSync(nearest) && normalizedPath(nearest) !== normalizedPath(task.workspace)) nearest = path.dirname(nearest);
  await assertRepoMatchesTask(task, nearest);
  // Git 探测会让出执行权，读取备份前重新检查路径，避免使用过期的链接检查结果。
  assertSafeInPlaceTarget(task.workspace, filePath, config, { allowMissing: true, checkWritable: true });
  let entry = manifest.entries.find(item => key(item.path) === key(rel));
  const first = !entry;
  if (!entry) {
    const stat = lstat(file), createdDirs = missingParents(task.workspace, file);
    if (stat && stat.size > 32 * 1024 * 1024) throw new BridgeError("BACKUP_TOO_LARGE", "原文件超过 32 MiB 备份上限，已拒绝原地修改。");
    if (manifest.entries.reduce((sum, item) => sum + (item.original?.size ?? 0), 0) + (stat?.size ?? 0) > MAX_TASK_BACKUP_BYTES) throw new BridgeError("BACKUP_TOO_LARGE", "本任务原始备份总量超过 64 MiB，已拒绝原地修改。");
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
export async function executeInPlaceDelete(task: InPlaceTask, config: BridgeConfig, filePath: string, recursive: boolean, checkJobs: () => void = () => {}, beforeDeleteCheck: () => void = () => {}): Promise<DeleteResult> {
  const logical = path.resolve(task.workspace, filePath);
  if (normalizedPath(logical) === normalizedPath(task.workspace)) throw new BridgeError("DELETE_ROOT_FORBIDDEN", "禁止删除工作区或任务根目录本身。");
  assertDeletePath(task.workspace, logical, fs.lstatSync(task.workspace));
  let nearest = path.dirname(logical);
  while (!lstat(nearest) && normalizedPath(nearest) !== normalizedPath(task.workspace)) nearest = path.dirname(nearest);
  await assertRepoMatchesTask(task, nearest);
  // 从最后一次 Git 探测返回后不再让出执行权，确保预检、备份、删除及对账顺序连续。
  checkJobs();
  beforeDeleteCheck();
  assertBackupBinding(task, config);
  const plan = prepareDelete(task, config, filePath, recursive), manifest = readManifest(task);
  const involved: BackupEntry[] = [], added: BackupEntry[] = [];
  let totalBytes = manifest.entries.reduce((sum, entry) => sum + (entry.original?.size ?? 0), 0);
  for (const node of plan.files) {
    if (node.stat.nlink !== 1) throw new BridgeError("HARDLINK_NOT_ALLOWED", "目标文件存在多个硬链接，为避免意外破坏关联文件，已拒绝原地删除。");
    const entry = manifest.entries.find(item => key(item.path) === key(node.rel));
    if (entry) {
      if (entry.tainted || diskHash(node.file) !== entry.current) throw new BridgeError("EXTERNAL_CHANGE", `文件存在未备份的外部改动（${node.rel}），已拒绝删除；请先审阅确认或收尾当前任务。`);
      involved.push(entry);
    } else {
      if (node.stat.size > 32 * 1024 * 1024 || (totalBytes += node.stat.size) > MAX_TASK_BACKUP_BYTES) throw new BridgeError("BACKUP_TOO_LARGE", "原文件超过 32 MiB 或本任务原始备份总量超过 64 MiB，已拒绝删除。");
    }
  }
  const allCreated = new Set(manifest.entries.flatMap(entry => entry.createdDirs.map(key)));
  const existingRemoved = new Set((manifest.removedDirs ?? []).map(key));
  const nextRemovedDirs = [...(manifest.removedDirs ?? [])];
  for (const node of plan.dirs) {
    if (!existingRemoved.has(key(node.rel)) && !allCreated.has(key(node.rel))) { nextRemovedDirs.push(node.rel); existingRemoved.add(key(node.rel)); }
  }
  if (nextRemovedDirs.length > MAX_REMOVED_DIRS) throw new BridgeError("DELETE_TOO_MANY_ITEMS", `本任务最多记录 ${MAX_REMOVED_DIRS} 个原有目录。`);
  const newlyRemoved = nextRemovedDirs.filter(dir => !(manifest.removedDirs ?? []).some(old => key(old) === key(dir)));
  const newBlobs: string[] = [];
  try {
    for (const node of plan.files.filter(node => !involved.some(entry => key(entry.path) === key(node.rel)))) {
      assertDeletePath(plan.root, node.file, plan.rootStat);
      const stat = fs.lstatSync(node.file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== node.stat.ino || stat.size !== node.stat.size) throw new BridgeError("EXTERNAL_CHANGE", "备份前目标文件发生外部变化，已拒绝删除。");
      const bytes = fs.readFileSync(node.file), blob = `blobs/${String(manifest.nextBlobSeq++).padStart(4, "0")}.bin`;
      if (bytes.length !== node.stat.size) throw new BridgeError("EXTERNAL_CHANGE", "备份期间目标文件大小发生变化，已拒绝删除。");
      const blobFile = storeFile(task, blob);
      atomicBytes(blobFile, bytes); newBlobs.push(blobFile);
      const entry: BackupEntry = { path: node.rel, original: { sha256: sha256(bytes), size: bytes.length, blob }, createdDirs: [], current: sha256(bytes), pending: false, tainted: false };
      added.push(entry);
    }
  } catch (error) {
    for (const blob of newBlobs) fs.unlinkSync(blob);
    throw error;
  }
  manifest.entries.push(...added); involved.push(...added);
  for (const entry of involved) { entry.pending = true; entry.pendingDelete = true; }
  manifest.removedDirs = nextRemovedDirs;
  try { saveManifest(task, manifest); }
  catch (error) { for (const blob of newBlobs) fs.unlinkSync(blob); throw error; }
  try { return deletePlannedNodes(plan); }
  finally {
    const unusedBlobs: string[] = [];
    for (const entry of involved) {
      try {
        const file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
        const afterHash = diskHash(file);
        if (afterHash === null) entry.current = null;
        else if (afterHash === entry.current) {
          if (added.includes(entry)) { manifest.entries = manifest.entries.filter(item => item !== entry); unusedBlobs.push(storeFile(task, entry.original!.blob)); }
        } else { entry.current = afterHash; entry.tainted = true; }
      } catch { entry.tainted = true; }
      entry.pending = false; delete entry.pendingDelete;
    }
    manifest.removedDirs = manifest.removedDirs.filter(dir => {
      if (!newlyRemoved.includes(dir)) return true;
      try { const file = path.resolve(task.workspace, dir); assertDeletePath(plan.root, file, plan.rootStat); return !lstat(file)?.isDirectory(); }
      catch { return true; }
    });
    // 先撤销清单引用，再清除未使用的 blob，避免中断后留下缺失引用。
    saveManifest(task, manifest);
    for (const blob of unusedBlobs) fs.unlinkSync(blob);
  }
}
export function reconcilePending(task: InPlaceTask, config?: BridgeConfig): void {
  const manifest = readManifest(task);
  let changed = false;
  for (const entry of manifest.entries.filter(item => item.pending)) {
    try {
      const file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
      const nowHash = diskHash(file);
      if (entry.pendingDelete) {
        if (nowHash === null) entry.current = null;
        else if (nowHash !== entry.current) { entry.current = nowHash; entry.tainted = true; }
      } else if (nowHash !== entry.current) entry.tainted = true;
    } catch { entry.tainted = true; }
    entry.pending = false; delete entry.pendingDelete; changed = true;
  }
  if (manifest.removedDirs?.length) {
    const allCreated = new Set(manifest.entries.flatMap(entry => entry.createdDirs.map(key)));
    const kept = manifest.removedDirs.filter(dir => {
      try { const file = path.resolve(task.workspace, dir); assertNoLinks(task.workspace, file); return !lstat(file)?.isDirectory() || allCreated.has(key(dir)); }
      catch { return true; }
    });
    if (kept.length !== manifest.removedDirs.length) { manifest.removedDirs = kept; changed = true; }
  }
  if (changed) saveManifest(task, manifest);
}
export function deletedFileHunk(relPath: string, blobFile: string, expectedSha: string): string {
  if (!fs.existsSync(blobFile) || diskHash(blobFile) !== expectedSha) throw new BridgeError("BACKUP_CORRUPTED", "原始备份摘要不一致，无法审阅删除差异。");
  const size = fs.statSync(blobFile).size;
  if (size > 4 * 1024 * 1024) return `\n大文件已删除：${relPath}（${size} 字节，差异仅提供摘要，请在本机审阅）\n`;
  const bytes = fs.readFileSync(blobFile);
  if (bytes.includes(0)) return `\n二进制文件已删除：${relPath}（${bytes.length} 字节）\n`;
  if (bytes.length > 256 * 1024) return `\n文本文件已删除：${relPath}（${bytes.length} 字节，体积较大仅提供摘要）\n`;
  const text = bytes.toString("utf8"), lines = text ? text.split("\n") : [];
  if (text.endsWith("\n")) lines.pop();
  const hunk = lines.length ? `--- a/${relPath}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map(line => "-" + line).join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}` : "";
  return `\ndiff --git a/${relPath} b/${relPath}\ndeleted file mode 100644\n${hunk}`;
}
export async function reviewInPlaceTask(task: InPlaceTask, config: BridgeConfig, filePath?: string, page = 1, extra?: (excluded: readonly string[]) => Promise<string>): Promise<string> {
  assertBackupBinding(task, config);
  const manifest = readManifest(task);
  const filter = filePath ? relative(task.workspace, assertFileAllowed(task.workspace, filePath, config)) : undefined;
  const lines = [`任务 ${task.id}；模式：${task.snap ? "原地修改（Git 私有快照 + 逐文件备份）" : "文件与目录备份原地修改"}。`];
  for (const entry of manifest.entries.filter(item => !filter || key(item.path) === key(filter) || key(item.path).startsWith(key(filter) + "/"))) {
    let file: string, current: string | null;
    try { file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true }); current = diskHash(file); }
    catch { lines.push(`${entry.path}：已隐藏内容（敏感规则、链接或路径安全检查未通过）。`); continue; }
    const originalSha = entry.original?.sha256 ?? null;
    if (current === null) {
      if (entry.current !== null) lines.push(`D（任务之外被删除） ${entry.path} ⚠ 外部改动`, "文件已在任务之外被删除，请检查后收尾。");
      else {
        lines.push(`${originalSha === null ? "无变化" : "D"} ${entry.path}${entry.tainted ? " ⚠ 外部改动" : ""}`);
        if (originalSha !== null && !entry.tainted) lines.push(deletedFileHunk(entry.path, storeFile(task, entry.original!.blob), originalSha));
      }
      continue;
    }
    const status = current === originalSha ? "无变化" : entry.original ? "M" : "A";
    lines.push(`${status} ${entry.path}${entry.tainted || current !== entry.current ? " ⚠ 外部改动" : ""}`);
    if (current === originalSha) continue;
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
  for (const dir of manifest.removedDirs ?? []) {
    if (filter && key(dir) !== key(filter) && !key(dir).startsWith(key(filter) + "/")) continue;
    try {
      const file = path.resolve(task.workspace, dir);
      assertNoLinks(task.workspace, file); assertFileAllowed(task.workspace, dir, config);
      if (!lstat(file)) lines.push(`D ${dir}/（已删除目录）`);
    } catch { lines.push(`${dir}/：已隐藏内容（敏感规则、链接或路径安全检查未通过）。`); }
  }
  if (extra) {
    try { const text = await extra(manifest.entries.map(entry => entry.path)); if (text) lines.push("", text); }
    catch { lines.push("私有快照的其他变化审阅未能完成（仓库状态、权限或处理时限），上方逐文件审阅仍有效。"); }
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
export async function finishInPlaceTask(task: InPlaceTask, config: BridgeConfig, action: "keep" | "discard", persist: () => void, release: () => Promise<void>, commitMessage?: string, releaseSnapshot: () => Promise<void> = async () => {}): Promise<string> {
  assertBackupBinding(task, config);
  if (action === "keep") {
    task.cleanupAction = "keep"; persist(); await release(); await releaseSnapshot(); removeStore(task, config);
    task.state = "kept"; persist();
    return "原地改动已保留，备份与私有快照已清理。" + (commitMessage ? "原地模式不创建提交，已忽略 commit_message。" : "");
  }
  if (task.cleanupAction === "discard" && !fs.existsSync(storeFile(task, "manifest.json"))) {
    await release(); await releaseSnapshot(); removeStore(task, config); task.state = "discarded"; persist();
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
  for (const dirRel of manifest.removedDirs ?? []) {
    try {
      const dir = path.resolve(task.workspace, dirRel);
      assertNoLinks(task.workspace, dir);
      if (isForbiddenWorkspacePath(dir, config.projectRoot)) throw new Error("原目录位于禁入路径");
      let current = task.workspace;
      for (const part of path.relative(task.workspace, dir).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        const st = lstat(current);
        if (st && (!st.isDirectory() || st.isSymbolicLink())) { conflicts.push(`${dirRel}/（原目录或其父路径已被外部非目录对象占用）`); break; }
      }
    } catch { conflicts.push(`${dirRel}/（原目录路径安全检查未通过）`); }
  }
  if (conflicts.length) throw new BridgeError("DISCARD_CONFLICT", `检测到外部改动或不安全路径，未修改任何文件：\n${conflicts.join("\n")}\n请手工处理后重试 discard，或用 keep 保留当前文件。${task.snap ? `可对照 ${task.snap.ref} 手工恢复。` : ""}`);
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
  const protectedDirs = new Set<string>();
  for (const dir of manifest.removedDirs ?? []) {
    let current = dir;
    while (current !== ".") { protectedDirs.add(key(current)); current = path.posix.dirname(current); }
  }
  cleanCreatedDirs(task, manifest.entries.flatMap(entry => entry.createdDirs).filter(dir => !protectedDirs.has(key(dir))));
  for (const dirRel of [...(manifest.removedDirs ?? [])].sort((a, b) => a.split("/").length - b.split("/").length)) {
    const dir = path.resolve(task.workspace, dirRel);
    assertNoLinks(task.workspace, dir);
    const stat = lstat(dir);
    if (!stat) fs.mkdirSync(dir, { recursive: true });
    else if (!stat.isDirectory()) throw new BridgeError("RESTORE_FAILED", `原目录恢复失败：${dirRel}，请保留备份并处理占用后重试 discard。`);
  }
  await releaseSnapshot(); removeStore(task, config); task.state = "discarded"; persist();
  return "已逐字节还原原文件并恢复原有空目录，删除任务新建文件并清理新建空目录与备份。";
}
export interface InPlaceRecoverySummary {
  manifest_status: "ok" | "missing" | "corrupted";
  tracked_files: number;
  removed_dirs: number;
  tainted_files: number;
  conflict_count: number;
  recovery_state: "ready" | "conflict" | "finishing_keep" | "finishing_discard" | "backup_missing" | "backup_corrupted";
  recovery_hint?: string;
}
export function inspectInPlaceRecovery(task: InPlaceTask, config: BridgeConfig): InPlaceRecoverySummary {
  const finishing = task.cleanupAction === "keep"
    ? { recovery_state: "finishing_keep" as const, recovery_hint: "上次 keep 收尾中断，请重试 dsh_finish(action=\"keep\") 完成清理。" }
    : task.cleanupAction === "discard"
      ? { recovery_state: "finishing_discard" as const, recovery_hint: "上次 discard 回滚中断，请重试 dsh_finish(action=\"discard\") 完成恢复与清理。" }
      : undefined;
  let manifest: BackupManifest;
  try {
    assertBackupBinding(task, config);
    manifest = readManifest(task);
  } catch (error) {
    const missing = error instanceof BridgeError && error.code === "BACKUP_MISSING";
    return {
      manifest_status: missing ? "missing" : "corrupted",
      tracked_files: 0,
      removed_dirs: 0,
      tainted_files: 0,
      conflict_count: 0,
      ...(finishing ?? (missing
        ? { recovery_state: "backup_missing" as const, recovery_hint: "任务备份清单缺失，无法安全回滚；请调用 dsh_finish(action=\"keep\") 释放任务。" }
        : { recovery_state: "backup_corrupted" as const, recovery_hint: "备份清单或绑定校验异常，请保留备份目录并在本机人工核对。" }))
    };
  }
  let tainted = 0, conflicts = 0;
  for (const entry of manifest.entries) {
    if (entry.tainted) tainted++;
    try {
      const file = assertSafeInPlaceTarget(task.workspace, entry.path, config, { allowMissing: true, checkSensitive: false });
      const disk = diskHash(file);
      if (disk !== (entry.original?.sha256 ?? null) && (entry.tainted || disk !== entry.current)) conflicts++;
    } catch { conflicts++; }
  }
  for (const dirRel of manifest.removedDirs ?? []) {
    try {
      const dir = path.resolve(task.workspace, dirRel);
      assertNoLinks(task.workspace, dir);
      if (isForbiddenWorkspacePath(dir, config.projectRoot)) { conflicts++; continue; }
      let current = task.workspace;
      for (const part of path.relative(task.workspace, dir).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        const st = lstat(current);
        if (st && (!st.isDirectory() || st.isSymbolicLink())) { conflicts++; break; }
      }
    } catch { conflicts++; }
  }
  const base = {
    manifest_status: "ok" as const,
    tracked_files: manifest.entries.length,
    removed_dirs: (manifest.removedDirs ?? []).length,
    tainted_files: tainted,
    conflict_count: conflicts
  };
  if (finishing) return { ...base, ...finishing };
  if (conflicts > 0) {
    return {
      ...base,
      recovery_state: "conflict",
      recovery_hint: task.snap
        ? "检测到外部改动或路径冲突，discard 将零写入拦截；请先调用 dsh_review 审阅，或对照备份目录与私有快照人工处理后再重试，也可用 keep 保留当前内容。"
        : "检测到外部改动或路径冲突，discard 将零写入拦截；请先调用 dsh_review 审阅，或对照备份目录人工处理后再重试，也可用 keep 保留当前内容。"
    };
  }
  return { ...base, recovery_state: "ready" };
}
