import fs from "node:fs";
import path from "node:path";
import type { BridgeConfig } from "./types.js";
import {
  assertFileAllowed,
  gitSettings,
  isBlockedFilePath,
  isForbiddenWorkspacePath,
  isWithin,
  normalizedPath,
  requireWorkspace,
  requireWritable
} from "./config_loader.js";
import { BridgeError, capOutput, KeyedQueue, redact } from "./common.js";
import { runFileProcess, type ProcessResult } from "./process_runner.js";
import { parseStatusZ, probeGit, type ActiveTask } from "./worktree_manager.js";

const GIT_BINARY = process.platform === "win32" ? "git.exe" : "git";
const REPO_LOCK_WAIT_MS = 8_000;
const repoLocks = new KeyedQueue();
const REMOTE_NAME_REGEX = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SAFE_BRANCH_REGEX = /^(?!-)(?!.*\.\.)(?!.*[\x00-\x20~^:?*\[\\])[^\x00-\x20]{1,200}$/;

const STRIPPED_ENV_KEYS = new Set([
  "ADMIN_APPROVAL_SECRET",
  "OAUTH_CLIENT_SECRET",
  "OAUTH_CLIENT_ID",
  "STATIC_BEARER_TOKEN",
  "AUTH_MODE",
  "PUBLIC_BASE_URL",
  "BRIDGE_HOST",
  "BRIDGE_PORT"
]);

const INLINE_SAFE_GIT_ARGS = [
  "-c", "core.hooksPath=NUL",
  "-c", "core.fsmonitor=false",
  "-c", "core.quotepath=false",
  "-c", "diff.external=",
  "-c", "protocol.ext.allow=never",
  "-c", "commit.gpgSign=false",
  "-c", "tag.gpgSign=false"
];

const FORBIDDEN_LOCAL_CONFIG_KEYS = new Set([
  "core.sshcommand",
  "core.gitproxy",
  "core.askpass",
  "core.hookspath",
  "core.fsmonitor",
  "diff.external",
  "protocol.ext.allow"
]);

export type ControlledGitAction = "status" | "commit" | "pull" | "push";

export interface ControlledGitRequest {
  readonly config: BridgeConfig;
  readonly workspaceRoot: string;
  readonly task?: ActiveTask;
  readonly action: ControlledGitAction;
  readonly files?: readonly string[];
  readonly stageAllTracked?: boolean;
  readonly commitMessage?: string;
  readonly remote?: string;
  readonly pushAfterCommit?: boolean;
  readonly hasLiveJobs: () => boolean;
  readonly signal?: AbortSignal;
}

function buildSafeGitEnv(allowLocalProtocol: boolean): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_ENV_KEYS.has(upper)) continue;
    if (upper.startsWith("DSH_") || upper.startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  if (!allowLocalProtocol) {
    env.GIT_ALLOW_PROTOCOL = "https:ssh";
  }
  return env;
}

async function execControlledGit(
  repoRoot: string,
  args: readonly string[],
  options: { timeoutMs: number; allowLocalProtocol?: boolean; signal?: AbortSignal }
): Promise<ProcessResult> {
  const protocolGuards = options.allowLocalProtocol ? [] : ["-c", "protocol.file.allow=never"];
  return runFileProcess(
    GIT_BINARY,
    [...INLINE_SAFE_GIT_ARGS, ...protocolGuards, "-C", repoRoot, ...args],
    {
      cwd: repoRoot,
      env: buildSafeGitEnv(Boolean(options.allowLocalProtocol)),
      timeoutMs: options.timeoutMs,
      signal: options.signal
    }
  );
}

function summarizeGitFailure(prefix: string, result: ProcessResult): BridgeError {
  if (result.error?.code === "ETIMEDOUT" || result.error?.name === "AbortError") {
    return new BridgeError("GIT_TIMEOUT", `${prefix}超时，请检查本机网络连接、SSH/HTTPS 凭据状态或适当调大 config.yaml 的 git.timeout_ms。`);
  }
  const detail = redact((result.stderr || result.stdout || "").trim()).slice(0, 1200);
  return new BridgeError(
    "GIT_COMMAND_FAILED",
    detail
      ? `${prefix}失败（退出码 ${String(result.exitCode ?? "未知")}）：\n${detail}`
      : `${prefix}失败（退出码 ${String(result.exitCode ?? "未知")}），请在本机检查仓库状态与远端权限。`
  );
}

async function assertSafeLocalRepoConfig(repoRoot: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const localCfg = await execControlledGit(repoRoot, ["config", "--local", "--list", "-z"], {
    timeoutMs,
    allowLocalProtocol: true,
    signal
  });
  if (localCfg.exitCode !== 0) return;
  for (const rawEntry of localCfg.stdout.split("\0")) {
    if (!rawEntry) continue;
    const nl = rawEntry.indexOf("\n");
    const key = (nl >= 0 ? rawEntry.slice(0, nl) : rawEntry).trim().toLowerCase();
    const value = (nl >= 0 ? rawEntry.slice(nl + 1) : "").trim();
    if (FORBIDDEN_LOCAL_CONFIG_KEYS.has(key)) {
      throw new BridgeError("GIT_UNSAFE_LOCAL_CONFIG", `仓库本地 .git/config 含有受限可执行配置项（${key}），为防命令注入已拒绝执行；请在本机核查清理。`);
    }
    if (key.endsWith(".credential.helper") || key === "credential.helper") {
      if (value.startsWith("!") || /[\\/]/.test(value)) {
        throw new BridgeError("GIT_UNSAFE_LOCAL_CONFIG", "仓库本地 .git/config 自定义了脚本型 credential.helper，已拒绝执行；请改用全局 Git 凭据管理器。");
      }
    }
    if (/^remote\.[^.]+\.(?:vcs|proxy|uploadpack|receivepack)$/.test(key)) {
      throw new BridgeError("GIT_UNSAFE_LOCAL_CONFIG", `仓库本地 .git/config 含有受限远端传输配置（${key}），已拒绝执行。`);
    }
    if (/^filter\.[^.]+\.(?:clean|smudge|process)$/.test(key)) {
      if (value && !/^git-lfs\s+(?:clean|smudge|filter-process)\b/i.test(value)) {
        throw new BridgeError("GIT_UNSAFE_LOCAL_CONFIG", `仓库本地 .git/config 含有非标准过滤器命令（${key}），为防代码执行已拒绝操作。`);
      }
    }
  }
}

export function validateRemoteUrl(rawUrl: string, allowLocalRemotes: boolean): void {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed) || trimmed.startsWith("-")) {
    throw new BridgeError("GIT_REMOTE_INVALID", "远端仓库地址为空或格式非法。");
  }
  if (/^[a-z][a-z0-9+.-]*::/i.test(trimmed)) {
    throw new BridgeError("GIT_REMOTE_FORBIDDEN", "禁止使用 Git helper 伪协议（如 ext::）远端地址。");
  }
  // 标准 SCP 风格 SSH 地址（如 git@github.com:owner/repo.git），排除单字母 Windows 盘符（如 G:\repo）。
  const scpMatch = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]{2,}):(?!\/\/)(\S+)$/.exec(trimmed);
  if (scpMatch) {
    const host = scpMatch[2];
    if (host.startsWith("-") || host.includes("/") || host.includes("\\")) {
      throw new BridgeError("GIT_REMOTE_INVALID", "SSH 远端主机名格式非法。");
    }
    return;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new BridgeError("GIT_REMOTE_INVALID", "远端 URL 解析失败。");
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "https:" || protocol === "ssh:") {
      if (parsed.password) {
        throw new BridgeError("GIT_REMOTE_FORBIDDEN", "远端 URL 内嵌了明文密码，请改用 SSH 密钥或本机 Git Credential Manager。");
      }
      if (!parsed.hostname || parsed.hostname.startsWith("-")) {
        throw new BridgeError("GIT_REMOTE_INVALID", "远端 URL 主机名非法。");
      }
      return;
    }
    if (protocol === "file:" && allowLocalRemotes) return;
    throw new BridgeError("GIT_REMOTE_FORBIDDEN", `远端协议不受允许（${protocol.replace(/:$/, "")}），仅支持 HTTPS 与 SSH。`);
  }
  if (allowLocalRemotes && path.isAbsolute(trimmed) && fs.existsSync(trimmed)) {
    return;
  }
  throw new BridgeError("GIT_REMOTE_FORBIDDEN", "远端仓库地址仅支持 HTTPS 或 SSH 协议。");
}

async function verifyRemoteTarget(
  repoRoot: string,
  remote: string,
  allowLocalRemotes: boolean,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  if (!REMOTE_NAME_REGEX.test(remote)) {
    throw new BridgeError("ARGUMENT_INVALID", "remote 名称不合法（仅允许字母、数字、点、下划线与短横线，且不得以短横线开头）。");
  }
  const fetchUrlRes = await execControlledGit(repoRoot, ["remote", "get-url", "--", remote], {
    timeoutMs,
    allowLocalProtocol: true,
    signal
  });
  if (fetchUrlRes.exitCode !== 0 || !fetchUrlRes.stdout.trim()) {
    throw new BridgeError("GIT_REMOTE_NOT_FOUND", `未找到名为 ${remote} 的 Git 远端，请先在本机检查 git remote -v。`);
  }
  validateRemoteUrl(fetchUrlRes.stdout, allowLocalRemotes);
  const pushUrlRes = await execControlledGit(repoRoot, ["remote", "get-url", "--push", "--", remote], {
    timeoutMs,
    allowLocalProtocol: true,
    signal
  });
  if (pushUrlRes.exitCode === 0 && pushUrlRes.stdout.trim()) {
    validateRemoteUrl(pushUrlRes.stdout, allowLocalRemotes);
  }
}

async function readCheckedOutBranch(repoRoot: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const sym = await execControlledGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    timeoutMs,
    allowLocalProtocol: true,
    signal
  });
  const branch = sym.stdout.trim();
  if (sym.exitCode !== 0 || !branch) {
    throw new BridgeError("GIT_DETACHED_HEAD", "当前仓库处于分离头指针（detached HEAD）状态，为防止提交丢失或推错引用已拒绝操作；请先在本机切回明确分支。");
  }
  if (!SAFE_BRANCH_REGEX.test(branch) || branch.endsWith(".lock") || branch.startsWith("/") || branch.endsWith("/")) {
    throw new BridgeError("GIT_BRANCH_INVALID", "当前分支名称包含非法字符。");
  }
  return branch;
}

function toRepoRelativePosix(repoRoot: string, targetPath: string): string {
  const rel = path.relative(repoRoot, targetPath).replace(/\\/g, "/");
  if (!rel || rel === "." || rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) {
    throw new BridgeError("PATH_ESCAPE", "目标文件路径超出 Git 仓库根目录。");
  }
  return rel;
}

async function unstageFiles(
  repoRoot: string,
  repoRelFiles: readonly string[],
  hasHeadCommit: boolean,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  if (!repoRelFiles.length) return;
  const args = hasHeadCommit
    ? ["reset", "-q", "HEAD", "--", ...repoRelFiles]
    : ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...repoRelFiles];
  await execControlledGit(repoRoot, args, { timeoutMs, allowLocalProtocol: true, signal });
}

export async function runControlledGit(request: ControlledGitRequest): Promise<string> {
  const { config, action, task, signal } = request;
  const settings = gitSettings(config);
  if (!settings.enabled) {
    throw new BridgeError("GIT_OPS_DISABLED", "受控 Git 工具当前未启用；请在 config.yaml 中将 git.enabled 设为 true。");
  }
  const workspaceRoot = requireWorkspace(config, request.workspaceRoot);
  if (action !== "status") {
    requireWritable(config, workspaceRoot);
  }
  if (task && task.mode === "worktree" && action !== "status") {
    throw new BridgeError(
      "GIT_WORKTREE_USE_FINISH",
      `当前任务（${task.id}）为 Worktree 隔离副本，请使用 dsh_finish(action="keep", commit_message=...) 生成快照分支；如需操作主工作区，请省略 task_id。`
    );
  }
  if (action !== "status" && request.hasLiveJobs()) {
    throw new BridgeError("JOBS_RUNNING", "当前工作区存在运行中的后台命令或构建任务，为防损坏 Git 索引锁已拒绝执行；请等待完成或先停止后台任务。");
  }

  const timeoutMs = settings.timeout_ms;
  const probed = await probeGit(workspaceRoot, timeoutMs);
  if (probed.kind === "none" || !probed.toplevel) {
    throw new BridgeError("GIT_NOT_REPO", "目标工作区不是 Git 仓库。");
  }
  if (probed.kind === "unknown") {
    throw new BridgeError("GIT_STATE_UNKNOWN", "无法安全识别该目录的 Git 仓库状态（元数据可能损坏或受限），已拒绝操作。");
  }
  const repoRoot = probed.toplevel;
  if (probed.commonDir && isForbiddenWorkspacePath(probed.commonDir, config.projectRoot, process.env, true)) {
    throw new BridgeError("GITDIR_FORBIDDEN", "仓库 Git 元数据指向受保护的系统、凭据或桥接自身目录，已拒绝操作。");
  }
  const repoLockKey = `gitrepo:${normalizedPath(probed.commonDir ?? repoRoot)}`;
  return repoLocks.run(repoLockKey, async () => {
    if (action !== "status" && request.hasLiveJobs()) {
      throw new BridgeError("JOBS_RUNNING", "当前工作区存在运行中的后台命令或构建任务，为防损坏 Git 索引锁已拒绝执行；请等待完成或先停止后台任务。");
    }
    await assertSafeLocalRepoConfig(repoRoot, timeoutMs, signal);

    if (action === "status") {
      const scopeSpec = normalizedPath(repoRoot) === normalizedPath(workspaceRoot)
        ? "."
        : path.relative(repoRoot, workspaceRoot).replace(/\\/g, "/");
      const statusRes = await execControlledGit(repoRoot, ["status", "--porcelain=v1", "-b", "--", scopeSpec], {
        timeoutMs,
        allowLocalProtocol: true,
        signal
      });
      if (statusRes.exitCode !== 0) throw summarizeGitFailure("读取 Git 状态", statusRes);
      const cleanedLines = statusRes.stdout.split(/\r?\n/).filter(Boolean).map(line => {
        if (line.startsWith("## ")) return line;
        const rawFile = line.slice(3).split(" -> ").pop()?.trim().replace(/^"|"$/g, "") ?? "";
        if (rawFile && isBlockedFilePath(rawFile, config.security.blocked_file_patterns)) {
          return `${line.slice(0, 2)} [受保护敏感文件已隐藏]`;
        }
        return line;
      });
      const logRes = probed.kind === "unborn"
        ? { exitCode: 0, stdout: "(尚无历史提交)", stderr: "" }
        : await execControlledGit(repoRoot, ["log", "-n", "3", "--oneline", "--", scopeSpec], {
          timeoutMs,
          allowLocalProtocol: true,
          signal
        });
      return capOutput(redact([
        `仓库根目录：${repoRoot}`,
        ...(scopeSpec !== "." ? [`授权子目录范围：${scopeSpec}`] : []),
        "状态摘要：",
        cleanedLines.join("\n") || "(干净)",
        "最近提交：",
        logRes.stdout.trim() || "(无)"
      ].join("\n")));
    }

    const branch = await readCheckedOutBranch(repoRoot, timeoutMs, signal);
    const remote = request.remote ?? "origin";

    if (action === "pull") {
      if (probed.kind === "unborn") {
        throw new BridgeError("GIT_UNBORN_PULL", "当前仓库尚无初始提交，暂不支持受控 pull。");
      }
      await verifyRemoteTarget(repoRoot, remote, settings.allow_local_remotes, timeoutMs, signal);
      const pullRes = await execControlledGit(
        repoRoot,
        ["pull", "--ff-only", "--no-rebase", "--no-tags", "--", remote, branch],
        { timeoutMs, allowLocalProtocol: settings.allow_local_remotes, signal }
      );
      if (pullRes.exitCode !== 0) {
        throw summarizeGitFailure(`快进拉取 ${remote}/${branch} `, pullRes);
      }
      const headRes = await execControlledGit(repoRoot, ["rev-parse", "--short", "HEAD"], {
        timeoutMs,
        allowLocalProtocol: true,
        signal
      });
      const out = (pullRes.stdout + "\n" + pullRes.stderr).trim();
      return capOutput(redact(`已从 ${remote}/${branch} 快进更新（当前 HEAD: ${headRes.stdout.trim() || "未知"}）。${out ? `\n${out}` : ""}`));
    }

    if (action === "push") {
      if (!settings.allow_push) {
        throw new BridgeError("GIT_PUSH_DISABLED", "远端推送当前未启用；请在 config.yaml 中将 git.allow_push 设为 true。");
      }
      if (probed.kind === "unborn") {
        throw new BridgeError("GIT_UNBORN_PUSH", "当前仓库尚无提交，请先执行 commit 后再推送。");
      }
      await verifyRemoteTarget(repoRoot, remote, settings.allow_local_remotes, timeoutMs, signal);
      const pushRes = await execControlledGit(
        repoRoot,
        ["push", "--porcelain", "--", remote, `refs/heads/${branch}:refs/heads/${branch}`],
        { timeoutMs, allowLocalProtocol: settings.allow_local_remotes, signal }
      );
      if (pushRes.exitCode !== 0) {
        throw summarizeGitFailure(`推送分支 ${branch} 至 ${remote} `, pushRes);
      }
      const out = (pushRes.stdout + "\n" + pushRes.stderr).trim();
      return capOutput(redact(`已安全推送分支 ${branch} 至 ${remote}（禁止强推保护已生效）。${out ? `\n${out}` : ""}`));
    }

    // action === "commit"
    const message = request.commitMessage?.trim() ?? "";
    if (!message) {
      throw new BridgeError("ARGUMENT_REQUIRED", "commit 操作必须提供非空的 commit_message。");
    }
    const hasExplicitFiles = Array.isArray(request.files) && request.files.length > 0;
    const stageAllTracked = Boolean(request.stageAllTracked);
    if (!hasExplicitFiles && !stageAllTracked) {
      throw new BridgeError("ARGUMENT_REQUIRED", "commit 操作必须通过 files 指定待提交文件列表，或显式设置 stage_all_tracked: true。");
    }
    if (stageAllTracked && probed.kind === "unborn") {
      throw new BridgeError("ARGUMENT_INVALID", "尚未创建初始提交的仓库无已跟踪文件，请通过 files 显式指定要提交的文件。");
    }
    if (request.pushAfterCommit) {
      if (!settings.allow_push) {
        throw new BridgeError("GIT_PUSH_DISABLED", "push_after_commit 需要先在 config.yaml 开启 git.allow_push: true。");
      }
      await verifyRemoteTarget(repoRoot, remote, settings.allow_local_remotes, timeoutMs, signal);
    }

    // 全量零副作用预检所有显式 files 与已跟踪变更，通过后再执行任何 git add。
    let uniqueExplicitRepoRel: string[] = [];
    if (hasExplicitFiles) {
      const repoRelFiles: string[] = [];
      for (const rawFile of request.files!) {
        const trimmed = rawFile.trim();
        if (!trimmed || trimmed.startsWith("-")) {
          throw new BridgeError("ARGUMENT_INVALID", "files 中存在空路径或以短横线开头的非法路径。");
        }
        const checkedAbs = assertFileAllowed(workspaceRoot, trimmed, config);
        requireWritable(config, checkedAbs);
        const logicalInWs = path.resolve(workspaceRoot, trimmed);
        try {
          if (fs.lstatSync(logicalInWs).isSymbolicLink()) {
            throw new BridgeError("SYMLINK_FORBIDDEN", `拒绝暂存软链接或目录联接路径：${redact(trimmed)}`);
          }
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        repoRelFiles.push(toRepoRelativePosix(repoRoot, checkedAbs));
      }
      uniqueExplicitRepoRel = [...new Set(repoRelFiles)];
    }

    const scopeSpec = normalizedPath(repoRoot) === normalizedPath(workspaceRoot)
      ? "."
      : path.relative(repoRoot, workspaceRoot).replace(/\\/g, "/");
    let trackedCandidatesCount = 0;
    if (stageAllTracked) {
      const statusZ = await execControlledGit(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--", scopeSpec], {
        timeoutMs,
        allowLocalProtocol: true,
        signal
      });
      if (statusZ.exitCode !== 0) throw summarizeGitFailure("扫描已跟踪变更", statusZ);
      for (const item of parseStatusZ(statusZ.stdout)) {
        if (item.status === "原路径") continue;
        const abs = assertFileAllowed(repoRoot, item.file, config);
        if (!isWithin(workspaceRoot, abs)) {
          throw new BridgeError("PATH_ESCAPE", `变更文件超出当前授权目录范围：${redact(item.file)}`);
        }
        requireWritable(config, abs);
        trackedCandidatesCount++;
      }
    }

    const hasHeadCommit = probed.kind !== "unborn";
    const beforeStagedRes = await execControlledGit(repoRoot, ["diff", "--cached", "--name-only", "-z"], {
      timeoutMs,
      allowLocalProtocol: true,
      signal
    });
    const preExistingStaged = new Set(beforeStagedRes.stdout.split("\0").filter(Boolean));

    if (stageAllTracked && trackedCandidatesCount > 0) {
      const addTracked = await execControlledGit(repoRoot, ["add", "-u", "--", scopeSpec], {
        timeoutMs,
        allowLocalProtocol: true,
        signal
      });
      if (addTracked.exitCode !== 0) throw summarizeGitFailure("暂存已跟踪修改", addTracked);
    }
    if (uniqueExplicitRepoRel.length > 0) {
      const addRes = await execControlledGit(repoRoot, ["add", "-A", "--", ...uniqueExplicitRepoRel], {
        timeoutMs,
        allowLocalProtocol: true,
        signal
      });
      if (addRes.exitCode !== 0) {
        throw summarizeGitFailure("暂存指定文件", addRes);
      }
    }

    // 提交前全量核验整个暂存区（防止外部事先 git add -f 暂存了 .env、越界目录或软链后被一并带入历史）。
    const stagedRes = await execControlledGit(repoRoot, ["diff", "--cached", "--name-only", "-z"], {
      timeoutMs,
      allowLocalProtocol: true,
      signal
    });
    if (stagedRes.exitCode !== 0) throw summarizeGitFailure("校验暂存区清单", stagedRes);
    const allStaged = stagedRes.stdout.split("\0").filter(Boolean);
    if (!allStaged.length) {
      throw new BridgeError("GIT_NOTHING_TO_COMMIT", "暂存后没有可提交的变更（目标文件可能未发生内容变化）。");
    }
    const toRollbackOnViolation = allStaged.filter(item => !preExistingStaged.has(item));
    for (const stagedRel of allStaged) {
      let allowedAbs: string;
      try {
        allowedAbs = assertFileAllowed(repoRoot, stagedRel, config);
        if (!isWithin(workspaceRoot, allowedAbs)) {
          throw new BridgeError("GIT_STAGED_OUTSIDE_WORKSPACE", `暂存区存在超出当前授权子目录的文件（${redact(stagedRel)}），已拦截提交。`);
        }
        requireWritable(config, allowedAbs);
        const logical = path.resolve(repoRoot, stagedRel);
        try {
          if (fs.lstatSync(logical).isSymbolicLink()) {
            throw new BridgeError("SYMLINK_FORBIDDEN", `暂存区包含软链接路径（${redact(stagedRel)}），已拦截提交。`);
          }
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      } catch (error) {
        await unstageFiles(repoRoot, toRollbackOnViolation, hasHeadCommit, timeoutMs, signal);
        if (error instanceof BridgeError && (error.code === "GIT_STAGED_OUTSIDE_WORKSPACE" || error.code === "SYMLINK_FORBIDDEN")) {
          throw error;
        }
        throw new BridgeError(
          "GIT_STAGED_BLOCKED",
          `暂存区包含受保护敏感文件或只读路径（${redact(stagedRel)}），已拦截提交并撤销本次新增暂存；如系外部预先暂存请先在本机执行 git reset。`
        );
      }
    }

    const nameRes = await execControlledGit(repoRoot, ["config", "--get", "user.name"], {
      timeoutMs,
      allowLocalProtocol: true,
      signal
    });
    const emailRes = await execControlledGit(repoRoot, ["config", "--get", "user.email"], {
      timeoutMs,
      allowLocalProtocol: true,
      signal
    });
    const identityArgs = [
      ...(nameRes.exitCode === 0 && nameRes.stdout.trim() ? [] : ["-c", "user.name=Gemini DSH Bridge"]),
      ...(emailRes.exitCode === 0 && emailRes.stdout.trim() ? [] : ["-c", "user.email=gemini-bridge@localhost"])
    ];

    const commitRes = await execControlledGit(
      repoRoot,
      [...identityArgs, "commit", "--no-verify", "-m", message],
      { timeoutMs, allowLocalProtocol: true, signal }
    );
    if (commitRes.exitCode !== 0) {
      throw summarizeGitFailure("创建 Git 提交", commitRes);
    }
    const summaryRes = await execControlledGit(repoRoot, ["show", "--stat", "--oneline", "-n", "1", "HEAD"], {
      timeoutMs,
      allowLocalProtocol: true,
      signal
    });
    const lines = [
      `已在分支 ${branch} 完成提交（共 ${allStaged.length} 个文件）：`,
      summaryRes.stdout.trim() || commitRes.stdout.trim()
    ];
    if (task && task.mode === "in-place") {
      lines.push(`提示：当前工作区存在活跃原地编辑任务（task_id: ${task.id}）；若本次改动已确认完结无需再用逐文件备份回滚，可调用 dsh_finish(task_id="${task.id}", action="keep") 释放备份。`);
    }

    if (request.pushAfterCommit) {
      const pushRes = await execControlledGit(
        repoRoot,
        ["push", "--porcelain", "--", remote, `refs/heads/${branch}:refs/heads/${branch}`],
        { timeoutMs, allowLocalProtocol: settings.allow_local_remotes, signal }
      );
      if (pushRes.exitCode !== 0) {
        const pushErr = summarizeGitFailure(`推送分支 ${branch} 至 ${remote} `, pushRes);
        lines.push(`警告：本地提交已成功，但自动推送未完成（${pushErr.code}）：${pushErr.message}\n修复网络或远端分叉后可单独调用 dsh_git(action="push") 重试。`);
      } else {
        const pushOut = (pushRes.stdout + "\n" + pushRes.stderr).trim();
        lines.push(`已同步推送至 ${remote}/${branch}。${pushOut ? `\n${pushOut}` : ""}`);
      }
    }

    return capOutput(redact(lines.join("\n")));
  }, REPO_LOCK_WAIT_MS);
}
