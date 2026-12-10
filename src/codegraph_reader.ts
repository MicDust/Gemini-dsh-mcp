import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import type { BridgeConfig } from "./types.js";
import { BridgeError } from "./common.js";
import { isBlockedFilePath, isForbiddenWorkspacePath, isWithin, requireWorkspace, resolveContainedPath } from "./config_loader.js";

const MAX_CODEGRAPH_BUFFER = 2 * 1024 * 1024;
const ANSI_ESCAPE = /\x1b\[[0-9;]*[A-Za-z]/g;

export interface CodegraphInvocation {
  file: string;
  prefixArgs: string[];
}

// 仅在白名单工作区边界内向上查找 .codegraph 索引目录，防止子目录授权越界读取父目录索引。
export function findCodegraphIndexRoot(workspace: string, config: BridgeConfig): string {
  let current = requireWorkspace(config, workspace);
  while (true) {
    if (isForbiddenWorkspacePath(current, config.projectRoot)) break;
    if (!config.allowed_workspaces.some(root => isWithin(root, current))) break;
    const candidate = path.join(current, ".codegraph");
    if (fs.existsSync(candidate)) {
      try {
        const real = fs.realpathSync.native(candidate);
        if (fs.statSync(real).isDirectory()
          && !isForbiddenWorkspacePath(real, config.projectRoot)
          && config.allowed_workspaces.some(root => isWithin(root, real))) {
          return current;
        }
      } catch {
        // 索引目录不可读或损坏时继续向上检查，最终统一报未建立索引。
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new BridgeError("CODEGRAPH_NOT_INDEXED", "当前工作区（及白名单范围内上级目录）未找到 .codegraph 索引目录；请先在本机项目根目录运行 codegraph init，或改用 dsh_inspect 检索代码。");
}

// 优先解析 npm-shim.js 并由 Node 直接拉起，避免经过 cmd.exe / shell 引发参数注入。
export function resolveCodegraphInvocation(env: NodeJS.ProcessEnv = process.env): CodegraphInvocation {
  const custom = env.CODEGRAPH_BIN?.trim();
  if (custom) {
    if (/\.(?:c|m)?js$/i.test(custom)) return { file: process.execPath, prefixArgs: [custom] };
    return { file: custom, prefixArgs: [] };
  }
  const searchDirs = new Set<string>();
  for (const entry of (env.PATH || env.Path || "").split(path.delimiter)) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, "$1");
    if (trimmed) searchDirs.add(trimmed);
  }
  if (process.platform === "win32" && env.APPDATA) searchDirs.add(path.join(env.APPDATA, "npm"));
  for (const dir of searchDirs) {
    if (process.platform === "win32") {
      const shim = path.join(dir, "node_modules", "@colbymchenry", "codegraph", "npm-shim.js");
      if (fs.existsSync(shim)) return { file: process.execPath, prefixArgs: [shim] };
      const exe = path.join(dir, "codegraph.exe");
      if (fs.existsSync(exe)) return { file: exe, prefixArgs: [] };
    } else {
      const bin = path.join(dir, "codegraph");
      if (fs.existsSync(bin)) return { file: bin, prefixArgs: [] };
    }
  }
  throw new BridgeError("CODEGRAPH_NOT_INSTALLED", "本机未找到 codegraph 命令；请先全局安装 @colbymchenry/codegraph，或通过环境变量 CODEGRAPH_BIN 指定可执行路径。");
}

// 从 CodeGraph 输出的文件段落头提取相对文件路径；非路径型标题行返回 undefined。
function extractSectionFile(line: string): string | undefined {
  const match = /^(?:===|---|##)\s+(.+?)(?:\s+(?:===|---))?\s*$/.exec(line.trim())
    ?? /^File:\s+(.+?)\s*$/i.exec(line.trim());
  if (!match) return undefined;
  const candidate = match[1].trim().replace(/^`|`$/g, "").replace(/:\d+(?:-\d+)?$/, "");
  if (!candidate || /\s{2,}/.test(candidate)) return undefined;
  if (!/[\\/.]/.test(candidate)) return undefined;
  return candidate;
}

function isSensitiveCodegraphPath(rawPath: string, indexRoot: string, config: BridgeConfig): boolean {
  if (isBlockedFilePath(rawPath, config.security.blocked_file_patterns)) return true;
  try {
    const resolved = resolveContainedPath(indexRoot, rawPath, { mustExist: false });
    if (isForbiddenWorkspacePath(resolved, config.projectRoot)) return true;
    return isBlockedFilePath(path.relative(indexRoot, resolved), config.security.blocked_file_patterns);
  } catch {
    return true;
  }
}

// 过滤索引中可能意外收录的敏感文件片段，并清理 ANSI 颜色转义符。
export function filterCodegraphOutput(text: string, indexRoot: string, config: BridgeConfig): string {
  const cleaned = text.replace(ANSI_ESCAPE, "");
  const out: string[] = [];
  let skipping = false;
  for (const line of cleaned.split(/\r?\n/)) {
    const sectionFile = extractSectionFile(line);
    if (sectionFile) {
      if (isSensitiveCodegraphPath(sectionFile, indexRoot, config)) {
        skipping = true;
        out.push("[已屏蔽敏感文件片段]");
        continue;
      }
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").trim();
}

export async function exploreCodegraph(
  config: BridgeConfig,
  workspace: string,
  query: string,
  maxFiles: number,
  signal?: AbortSignal
): Promise<string> {
  const indexRoot = findCodegraphIndexRoot(workspace, config);
  const invocation = resolveCodegraphInvocation(process.env);
  const args = [...invocation.prefixArgs, "--no-color", "explore", "-p", indexRoot, "--max-files", String(maxFiles), "--", query];
  const output = await new Promise<string>((resolve, reject) => {
    execFile(invocation.file, args, {
      cwd: indexRoot,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: MAX_CODEGRAPH_BUFFER,
      signal,
      env: { ...process.env, NO_COLOR: "1" }
    }, (error, stdout, stderr) => {
      if (error) {
        const err = error as NodeJS.ErrnoException & { killed?: boolean };
        if (signal?.aborted || err.name === "AbortError" || err.killed) {
          reject(new BridgeError("CODEGRAPH_TIMEOUT", "CodeGraph 查询超时或已取消，请缩小查询关键词或降低 max_files 后重试。"));
          return;
        }
        if (err.code === "ENOENT") {
          reject(new BridgeError("CODEGRAPH_NOT_INSTALLED", "本机未找到 codegraph 可执行文件，请检查安装状态或 CODEGRAPH_BIN 配置。"));
          return;
        }
        const hint = (stderr || stdout || "").replace(ANSI_ESCAPE, "").trim().split(/\r?\n/)[0]?.slice(0, 160);
        const safeHint = hint && !/[A-Za-z]:\\|\/Users\/|\/home\//.test(hint) ? `：${hint}` : "";
        reject(new BridgeError("CODEGRAPH_FAILED", `CodeGraph 查询失败${safeHint}；请确认项目索引状态或改用 dsh_inspect 检索。`));
        return;
      }
      resolve(stdout || "");
    });
  });
  const filtered = filterCodegraphOutput(output, indexRoot, config);
  if (!filtered) return "CodeGraph 未找到匹配的代码符号，请换用更具体的符号名、文件名，或改用 dsh_inspect 搜索。";
  return filtered;
}
