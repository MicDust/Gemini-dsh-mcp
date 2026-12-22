import path from "node:path";
import { redact, takeUtf8 } from "./common.js";

const ANSI_ESCAPE = /\x1b\[[0-9;]*[A-Za-z]/g;
const MAX_ERRORS = 25;
const MAX_WARNINGS = 10;
const MAX_DIAG_LINE_CHARS = 320;
const DEFAULT_TAIL_LINES = 80;
const MAX_SUMMARY_BYTES = 64 * 1024;

export const BUILD_CONTROL_FILE_PATTERNS = [
  /(?:^|\/)CMakeLists\.txt$/i,
  /\.cmake$/i,
  /\.vcxproj(?:\.filters)?$/i,
  /\.csproj$/i,
  /\.sln$/i,
  /(?:^|\/)Makefile$/i,
  /(?:^|\/)package\.json$/i,
  /(?:^|\/)Cargo\.toml$/i,
  /(?:^|\/)pyproject\.toml$/i,
  /(?:^|\/)sdkconfig(?:\.defaults)?$/i,
  /(?:^|\/)idf_component\.yml$/i,
  /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/i
] as const;

export function isBuildControlFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return BUILD_CONTROL_FILE_PATTERNS.some(pattern => pattern.test(normalized));
}

export interface BuildSummaryOptions {
  readonly workspaceRoot: string;
  readonly exitCode: number | null;
  readonly elapsedMs: number;
  readonly profile: string;
  readonly step: string;
  readonly modifiedBuildFiles?: readonly string[];
  readonly tailLines?: number;
}

interface ParsedDiagnostic {
  readonly kind: "error" | "warning";
  readonly line: string;
}

function relativizePaths(text: string, workspaceRoot: string): string {
  const rootForward = path.resolve(workspaceRoot).replace(/\\/g, "/").replace(/\/+$/, "");
  const rootBack = path.resolve(workspaceRoot).replace(/\//g, "\\").replace(/\\+$/, "");
  let result = text;
  if (rootForward) {
    const escapedForward = rootForward.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`${escapedForward}/?`, "gi"), "");
  }
  if (rootBack) {
    const escapedBack = rootBack.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`${escapedBack}\\\\?`, "gi"), "");
  }
  return result;
}

function normalizeDiagLine(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length <= MAX_DIAG_LINE_CHARS) return trimmed;
  return trimmed.slice(0, MAX_DIAG_LINE_CHARS) + "...";
}

function classifyLine(line: string): ParsedDiagnostic | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;

  // MSVC / Linker: file.cpp(12,5): error C2065: ... / LINK : fatal error LNK1104: ...
  const msvc = /^(.+?)(?:\((\d+)(?:,(\d+))?\))?\s*:\s*(fatal error|error|warning)\s+([A-Z]+\d+)\s*:\s*(.+)$/i.exec(trimmed);
  if (msvc) {
    const isWarning = msvc[4].toLowerCase() === "warning";
    const loc = msvc[2] ? `${msvc[1].trim().replace(/\\/g, "/")}(${msvc[2]}${msvc[3] ? "," + msvc[3] : ""})` : msvc[1].trim().replace(/\\/g, "/");
    return {
      kind: isWarning ? "warning" : "error",
      line: normalizeDiagLine(`${loc}: ${msvc[4].toLowerCase()} ${msvc[5]}: ${msvc[6]}`)
    };
  }

  // TypeScript tsc: src/a.ts(10,3): error TS2322: ...
  const tsc = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/i.exec(trimmed);
  if (tsc) {
    return {
      kind: tsc[4].toLowerCase() === "warning" ? "warning" : "error",
      line: normalizeDiagLine(`${tsc[1].trim().replace(/\\/g, "/")}(${tsc[2]},${tsc[3]}): ${tsc[4].toLowerCase()} ${tsc[5]}: ${tsc[6]}`)
    };
  }

  // GCC / Clang / Rustc / ESP-IDF: file.c:12:5: error: ...
  const gcc = /^(.+?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning):\s*(.+)$/i.exec(trimmed);
  if (gcc) {
    const isWarning = gcc[4].toLowerCase() === "warning";
    const loc = `${gcc[1].trim().replace(/\\/g, "/")}:${gcc[2]}${gcc[3] ? ":" + gcc[3] : ""}`;
    return {
      kind: isWarning ? "warning" : "error",
      line: normalizeDiagLine(`${loc}: ${gcc[4].toLowerCase()}: ${gcc[5]}`)
    };
  }

  // Rust / generic structured error line
  const rustErr = /^error(?:\[[A-Z0-9]+\])?:\s*(.+)$/i.exec(trimmed);
  if (rustErr) {
    return { kind: "error", line: normalizeDiagLine(trimmed) };
  }

  // CMake / Ninja
  if (/^CMake Error\b/i.test(trimmed) || /^ninja:\s*error:/i.test(trimmed) || /^FAILED:\s+/.test(trimmed)) {
    return { kind: "error", line: normalizeDiagLine(trimmed) };
  }
  if (/^CMake Warning\b/i.test(trimmed)) {
    return { kind: "warning", line: normalizeDiagLine(trimmed) };
  }

  // Python / Pytest
  if (/^FAILED\s+\S+/.test(trimmed) || /^\s*File "(.+?)", line (\d+)/.test(line) || /^(?:AssertionError|SyntaxError|ImportError|ModuleNotFoundError|TypeError|ValueError|RuntimeError):/.test(trimmed)) {
    return { kind: "error", line: normalizeDiagLine(trimmed) };
  }

  // Node test runner failure lines
  if (/^✖\s+/.test(trimmed) || /^not ok\s+\d+/i.test(trimmed)) {
    return { kind: "error", line: normalizeDiagLine(trimmed) };
  }

  return undefined;
}

export function extractBuildDiagnostics(rawText: string, workspaceRoot: string): { errors: string[]; warnings: string[]; cleanedLines: string[] } {
  const cleaned = redact(relativizePaths(rawText.replace(ANSI_ESCAPE, "").replace(/\0/g, ""), workspaceRoot));
  const cleanedLines = cleaned.split(/\r?\n/);
  const seenErrors = new Set<string>();
  const seenWarnings = new Set<string>();
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const line of cleanedLines) {
    const item = classifyLine(line);
    if (!item) continue;
    if (item.kind === "error") {
      if (!seenErrors.has(item.line)) {
        seenErrors.add(item.line);
        errors.push(item.line);
      }
    } else {
      if (!seenWarnings.has(item.line)) {
        seenWarnings.add(item.line);
        warnings.push(item.line);
      }
    }
  }
  return { errors, warnings, cleanedLines };
}

export function summarizeBuildOutput(rawText: string, options: BuildSummaryOptions): string {
  const { errors, warnings, cleanedLines } = extractBuildDiagnostics(rawText, options.workspaceRoot);
  const tailCount = Math.max(10, Math.min(500, options.tailLines ?? DEFAULT_TAIL_LINES));
  const parts: string[] = [];

  if (options.modifiedBuildFiles?.length) {
    parts.push(`[构建脚本变更提示] 当前任务修改过以下构建控制文件：${options.modifiedBuildFiles.slice(0, 12).join("、")}${options.modifiedBuildFiles.length > 12 ? " 等" : ""}`);
  }

  const statusText = options.exitCode === 0 ? "成功" : "失败";
  parts.push(
    `[构建结果] profile=${options.profile} step=${options.step} 状态=${statusText} 退出码=${options.exitCode ?? "未知"} 耗时=${(options.elapsedMs / 1000).toFixed(1)}s（提炼错误 ${errors.length} 条，警告 ${warnings.length} 条）`
  );

  if (errors.length > 0) {
    parts.push("", `--- 关键错误（前 ${Math.min(errors.length, MAX_ERRORS)} / ${errors.length} 条） ---`);
    for (const err of errors.slice(0, MAX_ERRORS)) parts.push(`- ${err}`);
    if (errors.length > MAX_ERRORS) parts.push(`…其余 ${errors.length - MAX_ERRORS} 条错误已省略`);
  }

  if (warnings.length > 0) {
    parts.push("", `--- 关键警告（前 ${Math.min(warnings.length, MAX_WARNINGS)} / ${warnings.length} 条） ---`);
    for (const warn of warnings.slice(0, MAX_WARNINGS)) parts.push(`- ${warn}`);
    if (warnings.length > MAX_WARNINGS) parts.push(`…其余 ${warnings.length - MAX_WARNINGS} 条警告已省略`);
  }

  // 保留原始输出末尾，避免链接错误、pytest traceback 或构建摘要被头部截断。
  const nonEmptyTail = cleanedLines.slice(-tailCount);
  while (nonEmptyTail.length > 1 && nonEmptyTail[0].trim() === "") nonEmptyTail.shift();
  const tailText = nonEmptyTail.join("\n").trim();
  if (tailText) {
    parts.push("", `--- 输出尾部（最后 ${Math.min(cleanedLines.length, tailCount)} 行） ---`, tailText);
  } else {
    parts.push("", "（无控制台输出）");
  }

  const combined = parts.join("\n");
  if (Buffer.byteLength(combined) <= MAX_SUMMARY_BYTES) return combined;
  return takeUtf8(combined, MAX_SUMMARY_BYTES - 128) + "\n[构建摘要已达长度上限；如需查看尾部请用 dsh_job 指定更小 tail_lines]";
}
