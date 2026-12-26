import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { BridgeConfig } from "./types.js";
import { assertFileAllowed, normalizedPath, requireWritable } from "./config_loader.js";
import { assertSafeInPlaceTarget } from "./in_place_backup.js";
import { assertDeletePath } from "./safe_delete.js";
import { BridgeError } from "./common.js";

export interface PatchHunk {
  readonly lineNumber: number;
  readonly context?: string;
  readonly oldLines: string[];
  readonly newLines: string[];
  readonly isEndOfFile: boolean;
}

export type PatchOperation =
  | { kind: "add"; path: string; lineNumber: number; content: string }
  | { kind: "delete"; path: string; lineNumber: number }
  | { kind: "update"; path: string; lineNumber: number; moveTo?: string; hunks: PatchHunk[] };

export interface FileSnapshotGuard {
  readonly existed: boolean;
  readonly sha256: string | null;
  readonly size: number | null;
}

export interface PlannedPatchWrite {
  readonly kind: "write";
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly content: string;
  readonly existed: boolean;
  readonly beforeLines: number;
  readonly afterLines: number;
  readonly expectedTarget: FileSnapshotGuard;
}

export interface PlannedPatchMove {
  readonly kind: "move";
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly content: string;
  readonly existed: boolean;
  readonly beforeLines: number;
  readonly afterLines: number;
  readonly expectedSource: FileSnapshotGuard;
  readonly expectedTarget: FileSnapshotGuard;
}

export interface PlannedPatchDelete {
  readonly kind: "delete";
  readonly targetPath: string;
  readonly expectedTarget: FileSnapshotGuard;
}

export type PlannedPatchAction = PlannedPatchWrite | PlannedPatchMove | PlannedPatchDelete;

const MISSING_SNAPSHOT: FileSnapshotGuard = Object.freeze({ existed: false, sha256: null, size: null });

export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function captureFileSnapshot(physicalPath: string): FileSnapshotGuard {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(physicalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return MISSING_SNAPSHOT;
    throw error;
  }
  if (!stat.isFile()) {
    throw new BridgeError("PATCH_CONFLICT", "目标路径已不再是普通文件，已拒绝补丁写入。");
  }
  const digest = createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  const fd = fs.openSync(physicalPath, "r");
  try {
    let count: number;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { existed: true, sha256: digest.digest("hex"), size: stat.size };
}

export function assertFileSnapshotUnchanged(physicalPath: string, expected: FileSnapshotGuard, relPath: string): void {
  const actual = captureFileSnapshot(physicalPath);
  if (actual.existed !== expected.existed || actual.size !== expected.size || actual.sha256 !== expected.sha256) {
    throw new BridgeError("PATCH_CONFLICT", `补丁预检后文件已被外部修改（${relPath}），已拒绝覆盖；请先用 dsh_inspect 重新读取最新内容后再提交补丁。`);
  }
}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const EOF = "*** End of File";
const MOVE = "*** Move to: ";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const WHITE_SPACE = /\p{White_Space}/u;
const MAX_PATCH_OPS = 32;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

function trim(value: string): string {
  let start = 0;
  while (start < value.length && WHITE_SPACE.test(value.charAt(start))) start++;
  return trimEnd(value.slice(start));
}

function trimEnd(value: string): string {
  let end = value.length;
  while (end > 0 && WHITE_SPACE.test(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}

function trimWhitespace(value: string, leading: boolean): string {
  let start = 0;
  let end = value.length;
  if (leading) {
    while (start < end && WHITE_SPACE.test(value.charAt(start))) start++;
  }
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

function normalizePunctuation(value: string): string {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, " ");
}

const MATCH_PASSES: ReadonlyArray<(value: string) => string> = [
  value => value,
  value => trimWhitespace(value, false),
  value => trimWhitespace(value, true),
  normalizePunctuation
];

function seekSequence(lines: readonly string[], pattern: readonly string[], start: number, eof: boolean): number | undefined {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return undefined;
  const last = lines.length - pattern.length;
  const first = eof ? last : start;
  for (const normalize of MATCH_PASSES) {
    const expected = pattern.map(normalize);
    for (let index = first; index <= last; index++) {
      if (expected.every((line, offset) => normalize(lines[index + offset]) === line)) return index;
    }
  }
  return undefined;
}

function emptyHunk(hunk: PatchHunk): boolean {
  return hunk.oldLines.length === 0 && hunk.newLines.length === 0;
}

function parseError(lineNumber: number, reason: string): BridgeError {
  return new BridgeError("PATCH_PARSE_FAILED", `补丁第 ${lineNumber} 行语法错误：${reason}`);
}

export function parsePatch(rawPatch: string): PatchOperation[] {
  const leading = rawPatch.slice(0, rawPatch.length - rawPatch.replace(/^\p{White_Space}+/u, "").length);
  const offset = leading.split("\n").length - 1;
  let lines = trim(rawPatch).split(/\r?\n/u).map((text, index) => ({ text, number: offset + index + 1 }));
  if (lines.length < 2) throw parseError(1, `缺少 '${BEGIN}' 或 '${END}'`);
  if (["<<EOF", "<<'EOF'", '<<"EOF"'].includes(lines[0].text) && lines[lines.length - 1].text.endsWith("EOF") && lines.length >= 4) {
    lines = lines.slice(1, -1);
  }
  if (trim(lines[0].text) !== BEGIN) throw parseError(lines[0].number, `首行必须为 '${BEGIN}'`);
  if (trim(lines[lines.length - 1].text) !== END) throw parseError(lines[lines.length - 1].number, `末行必须为 '${END}'`);

  const operations: PatchOperation[] = [];
  let ended = false;

  const ensureUpdate = (op: PatchOperation | undefined, lineNumber: number) => {
    if (op?.kind !== "update") return;
    const last = op.hunks.at(-1);
    if (!last) throw parseError(op.lineNumber, `Update '${op.path}' 至少需要一个变更块`);
    if (emptyHunk(last)) throw parseError(lineNumber, "变更块不能为空");
  };

  for (const line of lines.slice(1)) {
    const isLast = line === lines[lines.length - 1];
    const current = operations.at(-1);
    const header = current?.kind === "update" && !isLast ? trimEnd(line.text) : trim(line.text);
    if (ended && !isLast) {
      if (trim(line.text) !== "") throw parseError(line.number, `'${END}' 后存在多余内容`);
      continue;
    }
    if (header === END) {
      ensureUpdate(current, line.number);
      ended = true;
    } else if (header.startsWith(ADD)) {
      ensureUpdate(current, line.number);
      operations.push({ kind: "add", path: header.slice(ADD.length), lineNumber: line.number, content: "" });
    } else if (header.startsWith(DELETE)) {
      ensureUpdate(current, line.number);
      operations.push({ kind: "delete", path: header.slice(DELETE.length), lineNumber: line.number });
    } else if (header.startsWith(UPDATE)) {
      ensureUpdate(current, line.number);
      operations.push({ kind: "update", path: header.slice(UPDATE.length), lineNumber: line.number, hunks: [] });
    } else if (operations.length === 0 && header.startsWith("*** Environment ID:")) {
      throw parseError(line.number, "不支持 Environment ID 头");
    } else if (current?.kind === "add" && line.text.startsWith("+")) {
      current.content += `${line.text.slice(1)}\n`;
    } else if (current?.kind === "update") {
      const text = trimEnd(line.text);
      const previous = current.hunks.at(-1);
      const isMarker = text === "@@" || text.startsWith("@@ ");
      if (previous?.isEndOfFile) {
        if (text === "") continue;
        if (!isMarker) throw parseError(line.number, `'${EOF}' 后必须出现 '@@' 或下一个文件头`);
      }
      if (!previous && current.moveTo === undefined && text.startsWith(MOVE)) {
        const dest = text.slice(MOVE.length).trim();
        if (!dest) throw parseError(line.number, "Move to 目标路径不能为空");
        (current as { moveTo?: string }).moveTo = dest;
        continue;
      }
      if (isMarker) {
        if (previous && emptyHunk(previous)) throw parseError(line.number, "变更块不能为空");
        current.hunks.push({
          lineNumber: line.number,
          ...(text.startsWith("@@ ") ? { context: text.slice(3) } : {}),
          oldLines: [],
          newLines: [],
          isEndOfFile: false
        });
        continue;
      }
      if (text === EOF) {
        if (previous) {
          if (emptyHunk(previous)) throw parseError(line.number, "变更块不能为空");
          (previous as { isEndOfFile: boolean }).isEndOfFile = true;
        }
        continue;
      }
      const prefix = line.text[0];
      if (line.text !== "" && prefix !== " " && prefix !== "+" && prefix !== "-") {
        throw parseError(line.number, "Update 行必须以 ' '、'+'、'-' 或 '@@' 开头");
      }
      let hunk = previous;
      if (!hunk) {
        hunk = { lineNumber: line.number, oldLines: [], newLines: [], isEndOfFile: false };
        current.hunks.push(hunk);
      }
      const body = line.text.slice(1);
      if (prefix === "+") hunk.newLines.push(body);
      else if (prefix === "-") hunk.oldLines.push(body);
      else {
        hunk.oldLines.push(body);
        hunk.newLines.push(body);
      }
    } else {
      throw parseError(line.number, "预期 '*** Add File:'、'*** Delete File:' 或 '*** Update File:'；Add 内容必须以 '+' 开头");
    }
  }
  if (operations.length > MAX_PATCH_OPS) {
    throw new BridgeError("PATCH_TOO_LARGE", `单次补丁最多支持 ${MAX_PATCH_OPS} 个文件操作。`);
  }
  return operations;
}

export function applyHunksLf(beforeLf: string, hunks: readonly PatchHunk[]): { ok: true; afterLf: string } | { ok: false; lineNumber: number; stage: "context" | "oldLines"; pattern: string[] } {
  const original = beforeLf.split("\n");
  if (original.at(-1) === "") original.pop();
  const replacements: Array<{ start: number; oldLength: number; newLines: readonly string[] }> = [];
  let lineIndex = 0;

  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const pattern = [hunk.context];
      const found = seekSequence(original, pattern, lineIndex, false);
      if (found === undefined) {
        return { ok: false, lineNumber: hunk.lineNumber, stage: "context", pattern };
      }
      lineIndex = found + 1;
    }
    if (hunk.oldLines.length === 0) {
      const start = original.at(-1) === "" ? original.length - 1 : original.length;
      replacements.push({ start, oldLength: 0, newLines: hunk.newLines });
      continue;
    }
    let pattern = hunk.oldLines;
    let newLines = hunk.newLines;
    let found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
    if (found === undefined && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1);
      if (newLines.at(-1) === "") newLines = newLines.slice(0, -1);
      found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
    }
    if (found === undefined) {
      return { ok: false, lineNumber: hunk.lineNumber, stage: "oldLines", pattern: [...hunk.oldLines] };
    }
    replacements.push({ start: found, oldLength: pattern.length, newLines });
    lineIndex = found + pattern.length;
  }

  replacements.sort((left, right) => left.start - right.start);
  let lines = original;
  for (const replacement of replacements.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength)
    ];
  }
  if (lines.length > 0 && lines.at(-1) !== "") lines.push("");
  return { ok: true, afterLf: lines.join("\n") };
}

function countLines(text: string): number {
  if (!text) return 0;
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").length;
}

function detectFormat(bytes: Buffer): { hasBom: boolean; usesCrlf: boolean; textLf: string } {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const raw = (hasBom ? bytes.subarray(3) : bytes).toString("utf8");
  const crlfCount = (raw.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (raw.replace(/\r\n/g, "").match(/\n/g) ?? []).length;
  const usesCrlf = crlfCount > 0 && crlfCount >= lfOnlyCount;
  return { hasBom, usesCrlf, textLf: raw.replace(/\r\n/g, "\n") };
}

function restoreFormat(textLf: string, format: { hasBom: boolean; usesCrlf: boolean }): string {
  const normalized = format.usesCrlf ? textLf.replace(/\n/g, "\r\n") : textLf;
  return format.hasBom ? "\uFEFF" + normalized : normalized;
}

// 全量零写入预检：所有路径检查、文件读取与 4 级模糊匹配在内存中一次完成，失败绝不留半成品。
export function preflightPatch(
  rawPatch: string,
  targetRoot: string,
  workspaceRoot: string,
  config: BridgeConfig,
  mode: "in-place" | "worktree"
): PlannedPatchAction[] {
  const operations = parsePatch(rawPatch);
  if (operations.length === 0) {
    throw new BridgeError("PATCH_EMPTY", "补丁不包含任何文件变更操作。");
  }
  const actions: PlannedPatchAction[] = [];
  const touchedTargets = new Set<string>();
  const deletedSources = new Set<string>();

  const validatePath = (relPath: string, allowMissing: boolean): string => {
    if (!relPath || !relPath.trim()) throw new BridgeError("PATCH_PREFLIGHT_FAILED", "补丁中包含空文件路径。");
    const physical = mode === "in-place"
      ? assertSafeInPlaceTarget(targetRoot, relPath, config, { allowMissing, checkWritable: true })
      : assertFileAllowed(targetRoot, relPath, config, !allowMissing);
    if (mode === "worktree") {
      requireWritable(config, path.resolve(workspaceRoot, path.relative(targetRoot, physical)));
    }
    return physical;
  };

  for (const op of operations) {
    if (op.kind === "add") {
      const targetPhysical = validatePath(op.path, true);
      const targetKey = normalizedPath(targetPhysical);
      const existsNow = fs.existsSync(targetPhysical);
      if (touchedTargets.has(targetKey)) {
        throw new BridgeError("PATCH_PREFLIGHT_FAILED", `补丁中目标路径重复：${op.path}`);
      }
      if (existsNow && !deletedSources.has(targetKey)) {
        throw new BridgeError("PATCH_PREFLIGHT_FAILED", `Add File 目标已存在：${op.path}（如需修改请改用 '*** Update File:'）`);
      }
      touchedTargets.add(targetKey);
      actions.push({
        kind: "write",
        sourcePath: op.path,
        targetPath: op.path,
        content: op.content,
        existed: existsNow && !deletedSources.has(targetKey),
        beforeLines: 0,
        afterLines: countLines(op.content),
        expectedTarget: MISSING_SNAPSHOT
      });
      continue;
    }

    if (op.kind === "delete") {
      assertDeletePath(targetRoot, path.resolve(targetRoot, op.path), fs.lstatSync(targetRoot));
      const physical = validatePath(op.path, false);
      if (normalizedPath(physical) === normalizedPath(targetRoot)) {
        throw new BridgeError("DELETE_ROOT_FORBIDDEN", "禁止删除工作区或任务根目录本身。");
      }
      const stat = fs.lstatSync(physical);
      if (!stat.isFile()) {
        throw new BridgeError("PATCH_PREFLIGHT_FAILED", `Delete File 仅支持普通文件：${op.path}（删除目录请改用 dsh_edit 的 ops delete）`);
      }
      const key = normalizedPath(physical);
      if (touchedTargets.has(key) || deletedSources.has(key)) {
        throw new BridgeError("PATCH_PREFLIGHT_FAILED", `补丁中删除路径冲突或重复：${op.path}`);
      }
      deletedSources.add(key);
      actions.push({ kind: "delete", targetPath: op.path, expectedTarget: captureFileSnapshot(physical) });
      continue;
    }

    // update (with optional moveTo)
    const srcPhysical = validatePath(op.path, false);
    const stat = fs.lstatSync(srcPhysical);
    if (!stat.isFile()) throw new BridgeError("PATCH_PREFLIGHT_FAILED", `目标不是普通文件：${op.path}`);
    if (stat.size > MAX_TEXT_BYTES) throw new BridgeError("PATCH_PREFLIGHT_FAILED", `目标文件超过 4 MiB 补丁上限：${op.path}`);
    const bytes = fs.readFileSync(srcPhysical);
    if (bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0)) {
      throw new BridgeError("PATCH_PREFLIGHT_FAILED", `目标文件为二进制文件，不支持文本补丁：${op.path}`);
    }
    const sourceSnapshot: FileSnapshotGuard = { existed: true, sha256: sha256Bytes(bytes), size: bytes.length };
    const format = detectFormat(bytes);
    const applied = applyHunksLf(format.textLf, op.hunks);
    if (!applied.ok) {
      const preview = applied.pattern.slice(0, 3).map(l => l.trim().slice(0, 80)).join(" | ");
      throw new BridgeError(
        "PATCH_PREFLIGHT_FAILED",
        `补丁预检未通过（未修改任何文件）：${op.path} 第 ${applied.lineNumber} 行 ${applied.stage === "context" ? "上下文锚点" : "待替换内容"}未匹配（${preview}）。请先用 dsh_inspect 读取最新内容后重试。`
      );
    }
    const finalContent = restoreFormat(applied.afterLf, format);
    const destRel = op.moveTo ?? op.path;
    const destPhysical = validatePath(destRel, true);
    const srcKey = normalizedPath(srcPhysical);
    const destKey = normalizedPath(destPhysical);
    if (touchedTargets.has(destKey)) {
      throw new BridgeError("PATCH_PREFLIGHT_FAILED", `补丁中目标路径重复：${destRel}`);
    }
    if (op.moveTo && destKey !== srcKey) {
      assertDeletePath(targetRoot, path.resolve(targetRoot, op.path), fs.lstatSync(targetRoot));
      if (normalizedPath(srcPhysical) === normalizedPath(targetRoot)) {
        throw new BridgeError("DELETE_ROOT_FORBIDDEN", "禁止移动并删除工作区或任务根目录本身。");
      }
      const destExistsNow = fs.existsSync(destPhysical);
      if (destExistsNow && !deletedSources.has(destKey)) {
        throw new BridgeError("PATCH_PREFLIGHT_FAILED", `Move to 目标已存在：${destRel}`);
      }
      if (deletedSources.has(srcKey)) {
        throw new BridgeError("PATCH_PREFLIGHT_FAILED", `补丁中源路径冲突：${op.path}`);
      }
      deletedSources.add(srcKey);
      touchedTargets.add(destKey);
      actions.push({
        kind: "move",
        sourcePath: op.path,
        targetPath: destRel,
        content: finalContent,
        existed: destExistsNow && !deletedSources.has(destKey),
        beforeLines: countLines(format.textLf),
        afterLines: countLines(applied.afterLf),
        expectedSource: sourceSnapshot,
        expectedTarget: MISSING_SNAPSHOT
      });
    } else {
      touchedTargets.add(destKey);
      actions.push({
        kind: "write",
        sourcePath: op.path,
        targetPath: destRel,
        content: finalContent,
        existed: true,
        beforeLines: countLines(format.textLf),
        afterLines: countLines(applied.afterLf),
        expectedTarget: sourceSnapshot
      });
    }
  }
  return actions;
}
