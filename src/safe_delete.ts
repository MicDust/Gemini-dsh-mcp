import fs from "node:fs";
import path from "node:path";
import type { BridgeConfig } from "./types.js";
import type { TaskRecord } from "./worktree_manager.js";
import { assertFileAllowed, isWithin, normalizedPath, requireWritable, resolveContainedPath } from "./config_loader.js";
import { BridgeError } from "./common.js";

export const MAX_DELETE_NODES = 512;
export const MAX_DELETE_DEPTH = 32;
export const MAX_TASK_BACKUP_BYTES = 64 * 1024 * 1024;
export const MAX_REMOVED_DIRS = 1024;
export interface DeleteNode { file: string; rel: string; stat: fs.Stats }
export interface DeletePlan { root: string; rootStat: fs.Stats; kind: "file" | "directory"; files: DeleteNode[]; dirs: DeleteNode[] }
export interface DeleteResult { kind: "file" | "directory"; deletedFiles: number; deletedDirs: number }
// 每次使用前重走逻辑路径，不能让 realpath 抹去区内链接或卷挂载的证据。
export function assertDeletePath(root: string, target: string, rootStat: fs.Stats): void {
  if (!isWithin(root, target)) throw new BridgeError("PATH_ESCAPE", "目标路径超出工作区。");
  const currentRoot = fs.lstatSync(root);
  if (currentRoot.isSymbolicLink() || !currentRoot.isDirectory() || currentRoot.dev !== rootStat.dev || currentRoot.ino !== rootStat.ino || normalizedPath(fs.realpathSync.native(root)) !== normalizedPath(root)) throw new BridgeError("TASK_PATH_CHANGED", "任务工作区物理位置已改变。");
  let current = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
    if (stat.isSymbolicLink()) throw new BridgeError("LINK_NOT_ALLOWED", "不允许穿过或删除符号链接与目录联接。");
    if (stat.dev !== rootStat.dev) throw new BridgeError("LINK_NOT_ALLOWED", "不允许跨越卷挂载点删除。");
  }
}
export function prepareDelete(task: TaskRecord, config: BridgeConfig, filePath: string, recursive: boolean): DeletePlan {
  const root = task.mode === "worktree" ? task.worktreeDir : task.workspace;
  const rootStat = fs.lstatSync(root), logical = path.resolve(root, filePath);
  if (!isWithin(root, logical)) throw new BridgeError("PATH_ESCAPE", "目标路径超出工作区。");
  if (normalizedPath(logical) === normalizedPath(root)) throw new BridgeError("DELETE_ROOT_FORBIDDEN", "禁止删除工作区或任务根目录本身。");
  assertDeletePath(root, logical, rootStat);
  let targetStat: fs.Stats;
  try { targetStat = fs.lstatSync(logical); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new BridgeError("FS_NOT_FOUND", "待删除的目标文件或目录不存在。"); throw error; }
  const target = resolveContainedPath(root, filePath, { mustExist: true });
  if (normalizedPath(target) === normalizedPath(root)) throw new BridgeError("DELETE_ROOT_FORBIDDEN", "禁止删除工作区或任务根目录本身。");
  if (!targetStat.isFile() && !targetStat.isDirectory()) throw new BridgeError("FILE_NOT_REGULAR", "目标包含非常规特殊文件，已拒绝删除。");
  if (targetStat.isDirectory() && fs.readdirSync(target).length && !recursive) throw new BridgeError("DIR_NOT_EMPTY", "目标目录非空；如需递归删除目录及其全部内容，请显式传入 recursive: true。");
  const plan: DeletePlan = { root, rootStat, kind: targetStat.isFile() ? "file" : "directory", files: [], dirs: [] };
  const stack = [{ file: target, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const { file, depth } = stack.pop()!;
    if (++count > MAX_DELETE_NODES) throw new BridgeError("DELETE_TOO_MANY_ITEMS", `单次删除最多允许 ${MAX_DELETE_NODES} 个文件与目录节点。`);
    if (depth > MAX_DELETE_DEPTH) throw new BridgeError("DELETE_TOO_DEEP", `删除子树嵌套深度不能超过 ${MAX_DELETE_DEPTH} 层。`);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new BridgeError("LINK_NOT_ALLOWED", "不允许穿过或删除符号链接与目录联接。");
    if (stat.dev !== rootStat.dev) throw new BridgeError("LINK_NOT_ALLOWED", "不允许跨越卷挂载点删除。");
    if (!stat.isFile() && !stat.isDirectory()) throw new BridgeError("FILE_NOT_REGULAR", "目标包含非常规特殊文件，已拒绝删除。");
    const rel = path.relative(root, file).replace(/\\/g, "/");
    assertFileAllowed(root, rel, config, true);
    requireWritable(config, task.mode === "worktree" ? path.resolve(task.workspace, rel) : file);
    const node = { file, rel, stat };
    if (stat.isFile()) plan.files.push(node);
    else {
      plan.dirs.push(node);
      const names = fs.readdirSync(file);
      if (count + stack.length + names.length > MAX_DELETE_NODES) throw new BridgeError("DELETE_TOO_MANY_ITEMS", `单次删除最多允许 ${MAX_DELETE_NODES} 个文件与目录节点。`);
      for (const name of names) stack.push({ file: path.join(file, name), depth: depth + 1 });
    }
  }
  return plan;
}
export function deletePlannedNodes(plan: DeletePlan): DeleteResult {
  const result: DeleteResult = { kind: plan.kind, deletedFiles: 0, deletedDirs: 0 };
  const remove = (node: DeleteNode, isDir: boolean): void => {
    const check = () => {
      assertDeletePath(plan.root, node.file, plan.rootStat);
      const stat = fs.lstatSync(node.file);
      if (stat.isSymbolicLink() || (isDir ? !stat.isDirectory() : !stat.isFile()) || stat.dev !== node.stat.dev || stat.ino !== node.stat.ino || !isDir && stat.nlink !== node.stat.nlink) throw new BridgeError("PATH_TYPE_SWAP", "待删除节点类型或物理对象已变化，已停止删除。");
    };
    const unlink = () => { if (isDir) fs.rmdirSync(node.file); else fs.unlinkSync(node.file); };
    check();
    try { unlink(); }
    catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      check(); fs.chmodSync(node.file, isDir ? 0o777 : 0o666); unlink();
    }
    if (isDir) result.deletedDirs++; else result.deletedFiles++;
  };
  for (const node of plan.files) remove(node, false);
  for (const node of [...plan.dirs].sort((a, b) => b.rel.split("/").length - a.rel.split("/").length)) remove(node, true);
  return result;
}
