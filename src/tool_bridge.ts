import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentHandle, BridgeConfig, BridgeToolAnnotations, ConfigProvider, DshAgent, DshContext, DshToolResult, SandboxMode, ToolContentBlock, ToolReply } from "./types.js";
import { assertFileAllowed, ghostSettings, isolationSettings, useWorktree, isWithin, normalizedPath, pwshAccess, requireWorkspace, requireWritable, resolveWorkspace, skillSettings, workspaceAccess, workspacePwshEnabled, sanitizeSearchOutput, stripSpill } from "./config_loader.js";
import { BridgeError, capOutput, errorCode, errorText, KeyedQueue, MAX_OUTPUT_BYTES, redact } from "./common.js";
import { executeWorktreeDelete, gitExec, probeGit, WorktreeManager } from "./worktree_manager.js";
import { assertSafeInPlaceTarget, executeInPlaceDelete, inspectInPlaceRecovery, prepareInPlaceWrite } from "./in_place_backup.js";
import { HistoryReader } from "./history_reader.js";
import { AuditLogger } from "./audit_logger.js";
import { assertDeletePath } from "./safe_delete.js";
import { listSkills, loadSkill, readSkillFile } from "./skill_reader.js";
import { exploreCodegraph } from "./codegraph_reader.js";
import { assertRepoMatchesTask } from "./git_snapshot.js";
import { planReap } from "./task_reaper.js";
import { GhostClient } from "./ghost_client.js";
import { GHOST_ACT_TOOLS, GHOST_SEE_ENUM, parseGhostArguments, resolveGhostCall } from "./ghost_policy.js";

const LOCK_WAIT_MS = 8_000;
const BATCH_TIME_BUDGET_MS = 25_000;
type ExecuteResult = string | { content: ToolContentBlock[]; auditExtra?: Record<string, string | number | boolean> };
const workspace = z.string().min(1).max(4096), taskId = z.string().uuid();
const inspectOp = z.object({ kind: z.enum(["glob", "grep", "read"]), pattern: z.string().max(4096).optional(), file_path: z.string().max(4096).optional(), include: z.string().max(1024).optional(), offset: z.number().int().positive().optional(), limit: z.number().int().positive().max(10000).optional() }).strict();
const editOp = z.object({ kind: z.enum(["edit", "write", "delete"]), file_path: z.string().min(1).max(4096), old_string: z.string().optional(), new_string: z.string().optional(), content: z.string().optional(), replace_all: z.boolean().optional(), recursive: z.boolean().optional() }).strict();
export const toolShapes = {
  workspace_list: {},
  dsh_skill: {
    action: z.enum(["list", "load", "read_file"]),
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(128).optional(),
    query: z.string().max(200).optional(),
    workspace: workspace.optional(),
    file_path: z.string().min(1).max(4096).optional(),
    page: z.number().int().positive().default(1)
  },
  dsh_codegraph: {
    workspace: workspace.optional(),
    query: z.string().trim().min(1).max(1024),
    max_files: z.number().int().min(1).max(24).default(12)
  },
  dsh_inspect: { workspace: workspace.optional(), task_id: taskId.optional(), ops: z.array(inspectOp).min(1).max(16) },
  dsh_edit: { workspace: workspace.optional(), task_id: taskId.optional(), label: z.string().max(120).optional(), ops: z.array(editOp).min(1).max(16) },
  dsh_review: { task_id: taskId, file_path: z.string().max(4096).optional(), page: z.number().int().positive().default(1) },
  dsh_finish: { task_id: taskId, action: z.enum(["keep", "discard"]), commit_message: z.string().min(1).max(4096).optional() },
  dsh_history: { action: z.enum(["list", "read"]), session_id: z.string().max(512).optional(), workspace_filter: workspace.optional(), limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().nonnegative().default(0) },
  dsh_pwsh: { workspace: workspace.optional(), task_id: taskId.optional(), command: z.string().min(1).max(65536), description: z.string().min(1).max(512), workdir_rel: z.string().max(4096).optional(), timeout_ms: z.number().int().min(1).max(30000).default(30000), run_in_background: z.boolean().default(false) },
  dsh_job: { action: z.enum(["list", "output"]), job_id: z.string().max(256).optional(), wait_ms: z.number().int().min(0).max(30000).default(5000) },
  dsh_job_kill: { job_id: z.string().min(1).max(256) },
  dsh_ghost_see: {
    tool: z.enum(GHOST_SEE_ENUM),
    arguments_json: z.string().max(16384).optional(),
    include_images: z.boolean().default(true)
  },
  dsh_ghost_act: {
    tool: z.enum(GHOST_ACT_TOOLS),
    arguments_json: z.string().max(16384).optional(),
    description: z.string().min(1).max(256),
    include_images: z.boolean().default(true)
  }
} satisfies Record<string, z.ZodRawShape>;
export type ToolName = keyof typeof toolShapes;
const PWSH_TOOLS: ReadonlySet<ToolName> = new Set(["dsh_pwsh", "dsh_job", "dsh_job_kill"]);
const READ_ONLY_ANNOTATIONS: BridgeToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
});
// Gemini 自定义 MCP 连接器依赖 readOnlyHint 决定是否允许静默免弹窗执行；拆分 dsh_job 与 dsh_job_kill 避免后台轮询反复触发写操作确认。
export const toolAnnotations: Record<ToolName, BridgeToolAnnotations> = {
  workspace_list: READ_ONLY_ANNOTATIONS,
  dsh_skill: READ_ONLY_ANNOTATIONS,
  dsh_codegraph: READ_ONLY_ANNOTATIONS,
  dsh_inspect: READ_ONLY_ANNOTATIONS,
  dsh_edit: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }),
  dsh_review: READ_ONLY_ANNOTATIONS,
  dsh_finish: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }),
  dsh_history: READ_ONLY_ANNOTATIONS,
  dsh_pwsh: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
  dsh_job: READ_ONLY_ANNOTATIONS,
  dsh_job_kill: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }),
  dsh_ghost_see: READ_ONLY_ANNOTATIONS,
  dsh_ghost_act: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false })
};
export const descriptions: Record<ToolName, string> = {
  dsh_skill: "只读列出、搜索或按需加载本机 ~/.agents/skills（及指定工作区 .agents/skills）中的技能说明与附属参考文件；不修改技能库，也不直接执行脚本。",
  dsh_codegraph: "只读查询已建立 .codegraph 索引的白名单项目，一次性返回相关符号源码与调用关系链，适合在 dsh_inspect 或改代码前快速摸清代码结构。省略 workspace 时使用 default_workspace；若当前对话已选定其他项目，请显式传入该项目 workspace。",
  workspace_list: "列出工作区权限、default_workspace 默认工作区与对话选区规则、Git 状态、编辑模式、命令沙盒与安全边界、未收尾任务（含分支/快照/备份路径与恢复状态）、遗留未索引目录及自动回收设置；配置错误时提示写入暂停。",
  dsh_inspect: "批量读取、搜索或列出文件，最多十六步；带 task_id 时读取 Worktree 或原地任务目录并登记已读版本，切回只读后仍可使用。省略 workspace 时优先按 task_id 定位，否则使用 default_workspace；若当前对话已选定其他项目，请显式传入 workspace。",
  dsh_edit: "支持 edit、write、delete；删除非空目录须 recursive: true。默认原地直改立即生效，同工作区省略 task_id 自动复用；省略 workspace 时优先按 task_id 定位，否则使用 default_workspace（当前对话已选定其他项目时请显式传入 workspace）。逐文件备份是撤销依据，Git 另存私有快照用于审阅和人工恢复。无需调用 dsh_finish，默认闲置 48 小时或备份超容量自动保留改动并清理备份，之后不能再撤销；具体期限看 workspace_list。可配置 Worktree 隔离，须显式收尾；嵌套只读目录及其他仓库禁止修改。",
  dsh_review: "分页审阅任务差异、文件与目录删除及外部改动；Git 原地任务还列出相对私有快照的其他变化（仅路径，不返回正文）并给出人工恢复指引；敏感内容隐藏，切回只读仍可审阅。",
  dsh_finish: "原地模式可选：keep 保留改动并清理备份与私有快照，不创建提交；discard 只用逐文件备份，经全量冲突预检恢复原文件及原有空目录。自动回收等同 keep，之后不能撤销。Worktree 仍须收尾，keep 生成快照分支但不合并；只读档任务仍可收尾。",
  dsh_history: "只读查看本机历史会话，按白名单过滤、折叠思考并脱敏；read 的 offset 每二十递增代表下一页。",
  dsh_pwsh: "按目标档位的 enable_pwsh 执行 PowerShell（可传 task_id 或 workspace；两者均省略时使用 default_workspace，当前对话已选定其他项目时请显式传入）。Git 原地任务（含子目录）及免任务已提交 Git 目录一律用 read-only 沙盒保护 .git；Worktree 副本及无 Git/无提交可写目录用 workspace-write；只读档用 read-only。注意：Windows 沙盒仅限制写入，不限制读取当前账户其他文件与联网，且命令自行产生的非 dsh_edit 改动不由备份回滚。前台最多等 timeout_ms（≤30 秒），未结束转后台返回 job_id，用 dsh_job 查看输出或用 dsh_job_kill 停止。",
  dsh_job: "只读查看仍在白名单内的本桥接任务或无任务命令后台进程列表与增量输出；不终止进程。",
  dsh_job_kill: "停止本桥接所属的后台命令进程；即使目标工作区已移出白名单或配置热加载失败，仍可执行止损。",
  dsh_ghost_see: "只读查看本机窗口、界面元素和截图。先用 dsh_ghost_see(tool=\"ghost_schema\") 查看参数名，再通过 arguments_json 传入 JSON 对象。ghost_window 在此入口只列出窗口。若无需把截图传回 Gemini，可设 include_images=false。",
  dsh_ghost_act: "经人工确认后操作本机桌面。先用 dsh_ghost_see(tool=\"ghost_schema\") 查看参数名。ghost_window 可聚焦、锚定或修改已打开的窗口，不能启动程序。ghost_stop 可立即中断本桥接的 Ghost 操作，scope 固定为 process。"
};
// 优先按 dsh 结构化错误码翻译为清晰中文建议，仅对无结构化码的参数校验报错做受限文本兜底；严禁透传原始含路径报错。
export function mapDshToolError(error: { message: string; info?: { name?: string; code?: string } }): BridgeError {
  const code = typeof error.info?.code === "string" ? error.info.code : "";
  const message = error.message || "";

  if (code) {
    switch (code) {
      case "FS_NOT_OBSERVED":
      case "FS_STALE_VERSION":
        return new BridgeError(code, `文件尚未在本任务读取或已发生变化（${code}）；请传当前 task_id 调用 dsh_inspect 读取最新内容后再修改。`);
      case "FS_NOT_FOUND": {
        // 实测 dsh-tool-fs 的 offset 越界复用了 FS_NOT_FOUND 码，在此细分以保留精准分页提示。
        const rangeMatch = /^offset (\d+) is out of range/.exec(message);
        if (rangeMatch) {
          return new BridgeError("READ_OFFSET_OUT_OF_RANGE", `offset ${rangeMatch[1]} 超出文件总行数。`);
        }
        return new BridgeError("FS_NOT_FOUND", "目标文件或目录不存在，请先用 glob 或 grep 确认路径。");
      }
      case "READ_OFFSET_OUT_OF_RANGE": {
        const rangeMatch = /^offset (\d+) is out of range/.exec(message);
        return new BridgeError("READ_OFFSET_OUT_OF_RANGE", rangeMatch ? `offset ${rangeMatch[1]} 超出文件总行数。` : "offset 超出文件总行数。");
      }
      case "FS_EDIT_NOT_FOUND":
      case "FS_EDIT_MISMATCH":
        return new BridgeError(code, "未找到匹配的 old_string，请先用 dsh_inspect 读取最新内容并核对缩进与换行后重试。");
      case "FS_AMBIGUOUS_EDIT":
        return new BridgeError(code, "old_string 匹配到多处，请提供更长上下文或设 replace_all: true。");
      case "FS_NOT_REGULAR_FILE":
        return new BridgeError(code, "目标不是普通文件，请改用 glob 或确认路径。");
      case "FS_NOT_DIRECTORY":
        return new BridgeError(code, "目标不是目录，请检查工作区或子目录路径。");
      case "FS_NOT_TEXT":
        return new BridgeError(code, "目标文件不是可读取的文本文件（可能为二进制文件），已拒绝读取。");
      case "FS_TOO_LARGE":
        return new BridgeError(code, "目标文件或内容超出底层工具大小上限，请缩小读取范围或拆分修改。");
      case "FS_PERMISSION_DENIED":
        return new BridgeError(code, "本机文件系统拒绝访问该目标，请检查文件权限或是否被其他进程占用。");
      case "FS_SANDBOX_DENIED":
        return new BridgeError(code, "操作被底层沙盒拦截，请确认路径在允许范围内且符合只读/可写约束。");
      case "FS_IO_ERROR":
        return new BridgeError(code, "底层文件读写发生 I/O 错误，请检查磁盘状态或稍后重试。");
      case "FS_ABORTED":
      case "SEARCH_ABORTED":
      case "TOOL_ABORTED":
      case "TOOL_ABORTED_BEFORE_DISPATCH":
        return new BridgeError(code, "底层工具执行超时或被取消，请缩小范围后重试。");
      case "SEARCH_INVALID_PATTERN":
        return new BridgeError(code, "检索表达式语法无效，请检查 pattern 或 include 写法后重试。");
      case "SEARCH_TIMEOUT_MS":
        return new BridgeError(code, "检索超时，请缩小目录范围或收紧匹配模式后重试。");
      case "SEARCH_FAILED":
        return new BridgeError(code, "底层检索执行失败，请检查目录是否存在以及表达式是否合法。");
      case "UNSUPPORTED_SCHEMA":
        return new BridgeError(code, "底层工具参数结构不受当前版本支持，请检查输入字段。");
      default:
        return new BridgeError(code, `底层工具执行失败（${code}），请检查路径、输入内容和沙盒权限。`);
    }
  }

  const limitMatch = /^limit must be less than or equal to (\d+)/.exec(message);
  if (limitMatch) {
    return new BridgeError("READ_LIMIT_EXCEEDED", `read 的 limit 不能超过 ${limitMatch[1]} 行；省略 limit 即按上限读取，超出部分请用 offset 续读。`);
  }
  const positiveMatch = /^(offset|limit) must be a positive integer/.exec(message);
  if (positiveMatch) {
    return new BridgeError("ARGUMENT_INVALID", `${positiveMatch[1]} 必须是正整数。`);
  }
  const rangeMatch = /^offset (\d+) is out of range/.exec(message);
  if (rangeMatch) {
    return new BridgeError("READ_OFFSET_OUT_OF_RANGE", `offset ${rangeMatch[1]} 超出文件总行数。`);
  }
  if (/^old_string and new_string must differ/.test(message)) {
    return new BridgeError("ARGUMENT_INVALID", "old_string 与 new_string 内容完全相同，无需修改。");
  }
  if (/^file_path must be a non-empty string/.test(message)) {
    return new BridgeError("ARGUMENT_INVALID", "file_path 必须为非空字符串。");
  }
  return new BridgeError("DSH_TOOL_FAILED", "底层工具执行失败（DSH_TOOL_FAILED），请检查路径、输入内容和沙盒权限。");
}

export class ToolBridge {
  readonly history = new HistoryReader();
  private readonly audit: AuditLogger;
  private readonly locks = new KeyedQueue();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly workspaceReservations = new Map<symbol, string[]>();
  private closing = false;
  private reaping?: Promise<void>;
  private lastReapAt = 0;
  private readonly shutdownController = new AbortController();
  private readonly ghost: GhostClient;
  constructor(
    private readonly ctx: DshContext,
    readonly manager: WorktreeManager,
    private readonly getConfig: ConfigProvider,
    private readonly configError: () => string | undefined = () => undefined,
    options?: { ghost?: GhostClient }
  ) {
    this.audit = new AuditLogger(path.join(getConfig().projectRoot, "logs", "audit.jsonl"));
    this.ghost = options?.ghost ?? new GhostClient(getConfig, { onEvent: (event, { code, elapsedMs, reason, serverVersion }) => {
      this.audit.record(event, {}, elapsedMs, code, {
        ...(reason === undefined ? {} : { reason }),
        ...(serverVersion === undefined ? {} : { server_version: redact(capOutput(serverVersion)) })
      });
    } });
  }
  toolNames(config = this.getConfig()): ToolName[] {
    const pwsh = pwshAccess(config);
    const pwshAny = pwsh.read_write || pwsh.read_only;
    const ghost = ghostSettings(config);
    return (Object.keys(toolShapes) as ToolName[]).filter(name =>
      (pwshAny || !PWSH_TOOLS.has(name)) && (name !== "dsh_skill" || skillSettings(config).enabled)
      && (name !== "dsh_ghost_see" || ghost.enabled)
      && (name !== "dsh_ghost_act" || (ghost.enabled && ghost.allow_actions)));
  }
  private signal(timeoutMs: number): AbortSignal { return AbortSignal.any([this.shutdownController.signal, AbortSignal.timeout(timeoutMs)]); }
  private unwrap(result: DshToolResult): DshToolResult & { isError: false } {
    if (result.isError) {
      throw mapDshToolError(result.error);
    }
    return result;
  }
  // 原地任务锁自己的工作区；互不重叠的子目录可并行。读取不加锁，Worktree 收尾兼锁原工作区。
  private lockKeys(config: BridgeConfig, tool: ToolName, args: Record<string, unknown>, preResolvedRoot?: string | null): string[] {
    if (tool === "dsh_inspect") return [];
    const rootKey = (target: string): string => `ws:${normalizedPath(target)}`;
    if (typeof args.task_id === "string" && ["dsh_edit", "dsh_review", "dsh_finish", "dsh_pwsh"].includes(tool)) {
      const task = this.manager.peek(args.task_id);
      if (!task) return [`task:${args.task_id}`];
      if (task.mode === "in-place") return [rootKey(task.workspace)];
      return tool === "dsh_finish" ? [rootKey(task.workspace), `task:${args.task_id}`] : [`task:${args.task_id}`];
    }
    if (tool === "dsh_edit" || tool === "dsh_pwsh") {
      try {
        if (preResolvedRoot === null) return [];
        const root = preResolvedRoot ?? resolveWorkspace(config, typeof args.workspace === "string" ? args.workspace : undefined).root;
        const overlaps = this.manager.list().filter(task => task.state === "active" && task.mode === "in-place" && (isWithin(task.workspace, root) || isWithin(root, task.workspace)));
        return overlaps.length ? overlaps.map(task => rootKey(task.workspace)).sort() : [rootKey(root)];
      }
      catch { return []; }
    }
    return [];
  }
  private reserveLocks(config: BridgeConfig, tool: ToolName, args: Record<string, unknown>): { keys: string[]; lockedDefaultRoot?: string | null; release(): void } {
    let lockedDefaultRoot: string | null | undefined;
    if ((tool === "dsh_edit" || tool === "dsh_pwsh") && typeof args.task_id !== "string" && args.workspace === undefined) {
      try { lockedDefaultRoot = resolveWorkspace(config, undefined).root; }
      catch { lockedDefaultRoot = null; }
    }
    const keys = new Set(this.lockKeys(config, tool, args, lockedDefaultRoot));
    const roots = [...keys].filter(key => key.startsWith("ws:")).map(key => key.slice(3));
    // 尚未创建任务的请求也登记范围，父子工作区并发进入时不能绕过互斥。
    for (const reserved of this.workspaceReservations.values()) {
      if (roots.some(root => reserved.some(other => isWithin(root, other) || isWithin(other, root)))) for (const root of reserved) keys.add(`ws:${root}`);
    }
    const token = Symbol();
    if (roots.length) this.workspaceReservations.set(token, roots);
    return { keys: [...keys].sort((a, b) => Number(a.startsWith("task:")) - Number(b.startsWith("task:")) || a.localeCompare(b)), lockedDefaultRoot, release: () => { this.workspaceReservations.delete(token); } };
  }
  private async runPwshJob(agent: DshAgent, workdir: string, args: { command: string; description: string; timeout_ms: number; run_in_background: boolean }): Promise<{ text: string; detached: boolean }> {
    const result = this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: "pwsh", arguments: { command: args.command, description: args.description, workdir, run_in_background: true }, agent, signal: this.signal(30000) }));
    const jobId = result.value && typeof result.value === "object" ? (result.value as Record<string, unknown>).jobId : undefined;
    if (typeof jobId !== "string" || !jobId) throw new BridgeError("JOB_START_FAILED", "后台命令未返回任务编号。");
    const waitMs = args.run_in_background ? 0 : args.timeout_ms;
    const snapshot = waitMs > 0
      ? await this.ctx.jobs.wait(jobId, waitMs, agent, this.signal(waitMs + 1000))
      : this.ctx.jobs.get(jobId, agent);
    const body = stripSpill(this.ctx.jobs.read(jobId, agent).text) || "(无输出)";
    if (snapshot.status === "running" || snapshot.status === "stopping") {
      const seconds = waitMs % 1000 === 0 ? String(waitMs / 1000) : (waitMs / 1000).toFixed(1);
      const reason = args.run_in_background ? "已在后台启动。" : `命令运行超过 ${seconds} 秒，已自动转入后台继续运行（不会被自动终止）。`;
      return { detached: true, text: `后台任务 job_id: ${jobId}\n${reason}\n已有输出：\n${body}\n提示：请调用 dsh_job(action="output", job_id="${jobId}") 查看后续输出，或调用 dsh_job_kill(job_id="${jobId}") 停止。` };
    }
    let marker = "";
    if (snapshot.status === "completed") {
      const match = /^exit code:\s*(-?\d+)/i.exec(snapshot.detail || "");
      if (match && Number(match[1]) !== 0) marker = `[退出码：${match[1]}]`;
    } else if (snapshot.status === "killed") marker = `[已被终止：${snapshot.detail || "已终止"}]`;
    else if (snapshot.status === "failed") marker = `[执行失败：${snapshot.detail || "执行失败"}]`;
    return { detached: false, text: marker ? `${body}\n${marker}` : body };
  }
  private async runTemporaryPwsh(cwd: string, policyWorkspace: string, workdir: string, sandboxMode: SandboxMode, args: { command: string; description: string; timeout_ms: number; run_in_background: boolean }): Promise<string> {
    const cmdEntry = await this.manager.createCommandAgent(cwd, policyWorkspace, sandboxMode, true);
    let retained = false;
    try {
      const result = await this.runPwshJob(cmdEntry.handle.agent, workdir, args);
      if (result.detached) { this.manager.retainCommandAgent(cmdEntry); retained = true; }
      return result.text;
    } finally {
      if (!retained) await cmdEntry.handle.dispose();
    }
  }
  private assertFreshForWrite(): void {
    if (this.configError()) throw new BridgeError("CONFIG_STALE_WRITE_BLOCKED", "当前 config.yaml 热加载失败，服务正沿用旧配置快照；为防权限与预期不符，已暂停所有写入与命令操作，请修正 config.yaml 后重试。");
  }
  private resolveToolWorkspace(
    config: BridgeConfig,
    args: { workspace?: string; task_id?: string },
    options: {
      requireWritable?: boolean;
      verifyTaskWorkspaceExists?: boolean;
      lockedDefaultRoot?: string | null;
      noteAudit: (extra: Record<string, string | number | boolean>) => void;
    }
  ): { root: string; usedDefault: boolean; task?: ReturnType<WorktreeManager["get"]> } {
    if (args.workspace !== undefined) {
      const { root } = resolveWorkspace(config, args.workspace);
      if (options.requireWritable) requireWritable(config, root);
      const task = args.task_id ? this.manager.get(args.task_id, config) : undefined;
      if (task && normalizedPath(task.workspace) !== normalizedPath(root)) {
        throw new BridgeError("TASK_WORKSPACE_MISMATCH", "task_id 与 workspace 不匹配。");
      }
      return { root, usedDefault: false, task };
    }
    if (args.task_id) {
      const task = this.manager.get(args.task_id, config);
      const root = options.verifyTaskWorkspaceExists ? requireWorkspace(config, task.workspace) : task.workspace;
      if (options.requireWritable) requireWritable(config, root);
      return { root, usedDefault: false, task };
    }
    const { root, usedDefault } = resolveWorkspace(config, undefined);
    options.noteAudit({ used_default_workspace: true, resolved_workspace: redact(root) });
    // 排队期间若热更新改变了 default_workspace，拒绝无锁落盘或错锁执行，要求调用方按新配置重试。
    if (options.lockedDefaultRoot !== undefined && (options.lockedDefaultRoot === null || normalizedPath(root) !== normalizedPath(options.lockedDefaultRoot))) {
      throw new BridgeError("CONFIG_CHANGED_RETRY", "等待执行期间 config.yaml 的 default_workspace 已变更，为保障并发锁一致性本次操作未执行，请重试。");
    }
    if (options.requireWritable) requireWritable(config, root);
    return { root, usedDefault };
  }
  private async execute(
    config: BridgeConfig,
    name: ToolName,
    raw: Record<string, unknown>,
    options: { lockedDefaultRoot?: string | null; noteAudit: (extra: Record<string, string | number | boolean>) => void }
  ): Promise<ExecuteResult> {
    const { lockedDefaultRoot, noteAudit } = options;
    if (name === "dsh_edit" || name === "dsh_pwsh") this.assertFreshForWrite();
    if (name === "dsh_ghost_see" || name === "dsh_ghost_act") {
      const tool = String(raw.tool), stopping = name === "dsh_ghost_act" && tool === "ghost_stop";
      const action = name === "dsh_ghost_act" && !stopping;
      const settings = ghostSettings(config);
      if (action) this.assertFreshForWrite();
      if (!stopping && !settings.enabled) throw new BridgeError("GHOST_DISABLED", "Ghost 桌面工具当前未启用。");
      if (action && !settings.allow_actions) throw new BridgeError("GHOST_ACT_DISABLED", "Ghost 桌面交互当前未启用。");
      const call = resolveGhostCall(name, tool, parseGhostArguments(raw.arguments_json as string | undefined, tool));
      // 排队或握手期间配置可能已失效，真正发送动作之前再核对一次。
      const checkWrite = action ? () => { this.getConfig(); this.assertFreshForWrite(); } : undefined;
      return this.ghost.call(call, raw.include_images === true, checkWrite);
    }
    const pwsh = pwshAccess(config);
    if (PWSH_TOOLS.has(name) && !(pwsh.read_write || pwsh.read_only)) throw new BridgeError("PWSH_DISABLED", "远程命令执行已关闭；如需启用请在 config.yaml 对应档位将 enable_pwsh 设为 true。");
    if (name === "dsh_skill") {
      const args = z.object(toolShapes.dsh_skill).strict().parse(raw);
      if (args.action === "list") return listSkills(config, { workspace: args.workspace, query: args.query, page: args.page });
      if (args.action === "load") {
        if (!args.name) throw new BridgeError("ARGUMENT_REQUIRED", "load 必须提供技能名称 name。");
        return loadSkill(config, { name: args.name, workspace: args.workspace, page: args.page });
      }
      if (!args.name || !args.file_path) throw new BridgeError("ARGUMENT_REQUIRED", "read_file 必须同时提供技能名称 name 与相对路径 file_path。");
      return readSkillFile(config, { name: args.name, file_path: args.file_path, workspace: args.workspace, page: args.page });
    }
    if (name === "workspace_list") {
      const pwshBoundary = (sandbox: string): string | undefined => sandbox === "read-only"
        ? "只读沙盒仅限制写入，但命令仍以当前 Windows 账户读取工作区外文件并联网；请勿将只读档命令等同于隔离读取。"
        : sandbox === "workspace-write"
          ? "可写沙盒允许命令写入当前目录，但仍以当前 Windows 账户读取工作区外文件并联网；且命令自行产生的文件改动不在 dsh_edit 备份回滚范围内。"
          : undefined;
      const entries: Array<Record<string, unknown>> = [];
      for (const root of config.allowed_workspaces) {
        const access = workspaceAccess(config, root) ?? "read-only";
        const isDefault = Boolean(config.default_workspace && normalizedPath(root) === normalizedPath(config.default_workspace));
        const entry: Record<string, unknown> = { workspace: root, is_default: isDefault, access, access_label: access === "read-write" ? "可读可改" : "只读不改", git: "unknown", edit_mode: access === "read-only" ? "none" : "unavailable", pwsh_available: false };
        try {
          requireWorkspace(config, root);
          const git = await probeGit(root);
          const reusable = this.manager.reusable(root), forced = useWorktree(config, root);
          let editMode = "unavailable";
          if (access === "read-only") editMode = "none";
          else if (git.kind === "unknown") editMode = "unavailable";
          else if (reusable) editMode = reusable.git ? "in-place-git" : "in-place-backup";
          else if (git.kind === "root") editMode = forced ? "worktree" : "in-place-git";
          else if (git.kind === "inside" && git.head && !forced) editMode = "in-place-git";
          else if (git.kind === "none" || git.kind === "unborn") editMode = "in-place-backup";
          const pwshAvailable = git.kind !== "unknown" && workspacePwshEnabled(config, root);
          let sandbox = pwshAvailable ? "read-only" : "disabled";
          if (pwshAvailable && access === "read-write" && (git.kind === "none" || git.kind === "unborn")) sandbox = "workspace-write";
          const boundary = pwshBoundary(sandbox);
          Object.assign(entry, { git: git.kind, edit_mode: editMode, pwsh_available: pwshAvailable, pwsh_sandbox: sandbox, ...(boundary ? { pwsh_boundary: boundary } : {}), ...(reusable && !reusable.cleanupAction ? { active_task_id: reusable.id } : {}) });
          if (git.kind === "root") Object.assign(entry, { branch: (await gitExec(["-C", root, "branch", "--show-current"])).trim(), clean: !(await gitExec(["-C", root, "status", "--porcelain=v1"])).trim() });
          if (git.kind === "inside" && access === "read-write") entry.note = forced ? "该目录配置为 Worktree，编辑请授权并使用仓库根目录。命令仅以只读沙盒运行。" : "该 Git 子目录允许原地编辑，私有快照只包含此子目录；命令仅以只读沙盒运行。";
          if (git.kind === "unknown") entry.note = "无法安全识别 Git 状态，暂不可编辑或执行命令。";
        } catch { entry.note = "目录不可用或 Git 状态读取失败，请在本机检查。"; }
        entry.pwsh_sandbox ??= "disabled";
        entries.push(entry);
      }
      const active = this.manager.list().filter(task => task.state === "active"), visible = active.filter(task => config.allowed_workspaces.some(root => isWithin(root, task.workspace)));
      const settings = isolationSettings(config), now = Date.now();
      const untracked = this.manager.listUntrackedManagedDirs(config);
      const enabledTiers = [...(pwsh.read_write ? ["read_write"] : []), ...(pwsh.read_only ? ["read_only"] : [])];
      return JSON.stringify({
        default_workspace: config.default_workspace ?? null,
        workspace_selection_note: config.default_workspace
          ? "未指定项目时，dsh_inspect / dsh_edit / dsh_pwsh / dsh_codegraph 省略 workspace 将默认使用 default_workspace；若用户在当前对话已选定某个工作区，本对话后续调用请显式传入该 workspace（或活跃 task_id），不要省略。"
          : "当前未配置 default_workspace；每次操作请显式传入 workspace（或在已有活跃任务时传入 task_id）。",
        isolation: settings,
        pwsh_access: pwsh,
        ...(enabledTiers.length ? { pwsh_warning: `已开启远程命令执行（${enabledTiers.join(" / ")}）。Windows WRITE_RESTRICTED 沙盒仅限制写入，不限制读取当前账户其他文件与联网；且命令自行产生的文件改动不在 dsh_edit 备份回滚范围内。${pwsh.read_only ? "注意：只读档开启命令仍具备本机账户读取与联网能力。" : ""}` } : {}),
        workspaces: entries,
        tasks: visible.map(task => {
          const idle = Math.max(0, (now - (task.lastActiveAt ?? task.createdAt)) / 3_600_000);
          const enabled = workspacePwshEnabled(config, task.workspace), writable = workspaceAccess(config, task.workspace) === "read-write";
          let sandbox = enabled ? "read-only" : "disabled";
          if (enabled && writable && (task.mode === "worktree" || !task.git)) sandbox = "workspace-write";
          const boundary = pwshBoundary(sandbox);
          if (task.mode === "worktree") {
            const recoveryState = task.cleanupAction === "keep" ? "finishing_keep" : task.cleanupAction === "discard" ? "finishing_discard" : "ready";
            const recoveryHint = task.cleanupAction === "keep"
              ? "上次 keep 收尾中断，请重试 dsh_finish(action=\"keep\") 完成快照保留与清理。"
              : task.cleanupAction === "discard"
                ? "上次 discard 收尾中断，请重试 dsh_finish(action=\"discard\") 完成清理。"
                : undefined;
            return {
              task_id: task.id, workspace: task.workspace, mode: task.mode, branch: task.branch, worktree_dir: task.worktreeDir,
              ...(task.snapshotCommit ? { snapshot_commit: task.snapshotCommit.slice(0, 8) } : {}),
              label: task.label, idle_hours: idle, expires_in_hours: null, snapshot: null,
              pwsh_available: enabled, pwsh_sandbox: sandbox, ...(boundary ? { pwsh_boundary: boundary } : {}),
              recovery_state: recoveryState, ...(recoveryHint ? { recovery_hint: recoveryHint } : {}),
              status: writable ? "可继续编辑" : "仅可审阅或收尾"
            };
          }
          const recovery = inspectInPlaceRecovery(task, config);
          let backupBytes: number | null = null;
          try { backupBytes = this.manager.backupBytes(task, config); } catch { backupBytes = null; }
          return {
            task_id: task.id, workspace: task.workspace, mode: task.mode, backup_dir: task.backupDir,
            backup_summary: { manifest_status: recovery.manifest_status, tracked_files: recovery.tracked_files, removed_dirs: recovery.removed_dirs, tainted_files: recovery.tainted_files, conflict_count: recovery.conflict_count, backup_bytes: backupBytes },
            label: task.label, idle_hours: idle, expires_in_hours: Math.max(0, settings.implicit_task_ttl_hours - idle),
            snapshot: task.snap ? { ref: task.snap.ref, commit: task.snap.commit.slice(0, 8), files: task.snap.files, skipped: task.snap.skipped } : null,
            pwsh_available: enabled, pwsh_sandbox: sandbox, ...(boundary ? { pwsh_boundary: boundary } : {}),
            recovery_state: recovery.recovery_state, ...(recovery.recovery_hint ? { recovery_hint: recovery.recovery_hint } : {}),
            status: writable ? "可继续编辑" : "仅可审阅或收尾"
          };
        }),
        ...(untracked.length ? { untracked_managed_dirs: { store_root: config.isolation.worktree_root, dirs: untracked, warning: "发现未记录在任务索引中的托管目录；桥接器未擅自删除，请在本机人工核对后决定保留或清理。" } } : {}),
        ...(active.length > visible.length ? { paused_tasks: active.length - visible.length, task_warning: "有任务因工作区移出白名单暂停，请重新加入后收尾。" } : {}),
        ...(this.configError() ? { config_warning: "配置存在语法或校验错误，正使用旧快照，写操作与命令已暂停。" } : {}),
        ...(entries.length ? {} : { message: `白名单为空，请编辑 ${config.configPath}，例如 allowed_workspaces: { read_write: { enable_pwsh: false, paths: ["C:/Projects/YourRepo"] }, read_only: { enable_pwsh: false, paths: ["C:/Documents"] } }。` })
      }, null, 2);
    }
    if (name === "dsh_codegraph") {
      const args = z.object(toolShapes.dsh_codegraph).strict().parse(raw);
      const { root, usedDefault } = resolveWorkspace(config, args.workspace);
      if (usedDefault) noteAudit({ used_default_workspace: true, resolved_workspace: redact(root) });
      return exploreCodegraph(config, root, args.query, args.max_files, this.signal(25_000));
    }
    if (name === "dsh_inspect") {
      const args = z.object(toolShapes.dsh_inspect).strict().parse(raw);
      const { root, task } = this.resolveToolWorkspace(config, args, { noteAudit });
      if (task) this.manager.touch(task);
      const target = task ? task.mode === "worktree" ? task.worktreeDir : task.workspace : root;
      const handle = task ? await this.manager.ensureHandle(task) : await this.ctx.agents.create({ sessionId: `gemini-bridge-read-${randomUUID()}`, meta: { cwd: target }, setup: (_ctx, agent) => { agent.session.append("sandbox/mode", { mode: "read-only" }); } });
      try {
        const started = performance.now();
        const output: string[] = [];
        for (let index = 0; index < args.ops.length; index++) {
          if (index > 0 && performance.now() - started > BATCH_TIME_BUDGET_MS) {
            output.push(`本批耗时已接近上限，已停止后续操作；请从第 ${index + 1} 个操作重新提交剩余 ops。`);
            break;
          }
          const op = args.ops[index];
          let params: Record<string, unknown>;
          if (op.kind === "read") {
            if (!op.file_path) throw new BridgeError("ARGUMENT_REQUIRED", "read 必须提供 file_path。");
            params = { file_path: assertFileAllowed(target, op.file_path, config, true), ...(op.offset === undefined ? {} : { offset: op.offset }), ...(op.limit === undefined ? {} : { limit: op.limit }) };
          } else {
            if (!op.pattern) throw new BridgeError("ARGUMENT_REQUIRED", "搜索必须提供 pattern。");
            if (op.kind === "glob" && (path.isAbsolute(op.pattern) || op.pattern.split(/[\\/]/).includes("..") || op.pattern.includes(":"))) throw new BridgeError("PATTERN_ESCAPE", "glob 仅支持工作区内的相对模式。");
            if (op.include && /,(?![^{}]*\})/.test(op.include)) throw new BridgeError("INCLUDE_INVALID", "include 只支持单个 glob；多后缀请使用 *.{ts,js}。");
            params = { pattern: op.pattern, path: op.file_path ? assertFileAllowed(target, op.file_path, config, true) : target, ...(op.kind === "grep" && op.include ? { include: op.include } : {}) };
          }
          const result = this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: op.kind, arguments: params, agent: handle.agent, signal: this.signal(30000) }));
          let text = result.content.map(block => block.text).join("\n");
          if (op.kind !== "read") {
            const value = result.value && typeof result.value === "object" ? result.value as Record<string, unknown> : {};
            if (op.kind === "glob" && Array.isArray(value.paths)) {
              text = value.paths.filter((item): item is string => typeof item === "string").filter(item => { try { assertFileAllowed(target, item, config, true); return true; } catch { return false; } }).join("\n");
            } else if (op.kind === "grep" && Array.isArray(value.matches)) {
              text = value.matches.flatMap(item => {
                if (!item || typeof item !== "object") return [];
                const match = item as Record<string, unknown>;
                if (typeof match.path !== "string") return [];
                try { assertFileAllowed(target, match.path, config, true); return [`${match.path}:${match.lineNumber}: ${String(match.line ?? "")}`]; } catch { return []; }
              }).join("\n");
            } else text = sanitizeSearchOutput(text, target, config.security.blocked_file_patterns, config.projectRoot, Boolean(task));
          }
          output.push(`操作 ${index + 1}（${op.kind}）：\n${stripSpill(text)}`);
          if (Buffer.byteLength(output.join("\n")) > MAX_OUTPUT_BYTES - 1024 && index + 1 < args.ops.length) { output.push(`本批已停止后续操作；请从第 ${index + 2} 个操作重新提交剩余 ops。`); break; }
        }
        return output.join("\n\n");
      } finally { if (!task) await handle.dispose(); }
    }
    if (name === "dsh_edit") {
      const args = z.object(toolShapes.dsh_edit).strict().parse(raw);
      const { root, usedDefault, task: existing } = this.resolveToolWorkspace(config, args, {
        requireWritable: true,
        verifyTaskWorkspaceExists: true,
        lockedDefaultRoot,
        noteAudit
      });
      // 在创建资源前拒绝缺字段的操作，避免输入错误留下无意义分支。
      for (const op of args.ops) {
        if (op.kind === "edit" && (op.old_string === undefined || op.old_string === "" || op.new_string === undefined) || op.kind === "write" && op.content === undefined) throw new BridgeError("ARGUMENT_REQUIRED", "edit 需要非空 old_string 与 new_string；write 需要 content。");
        if (op.kind !== "delete" && op.recursive !== undefined) throw new BridgeError("ARGUMENT_CONFLICT", "仅 delete 操作支持 recursive 参数。");
        if (op.kind === "delete" && (op.old_string !== undefined || op.new_string !== undefined || op.content !== undefined || op.replace_all !== undefined)) throw new BridgeError("ARGUMENT_CONFLICT", "delete 操作不支持 content、old_string、new_string 或 replace_all 参数。");
        if (op.kind === "delete") assertDeletePath(root, path.resolve(root, op.file_path), fs.lstatSync(root));
        const checked = assertFileAllowed(root, op.file_path, config); requireWritable(config, checked);
        if (op.kind === "delete" && normalizedPath(checked) === normalizedPath(root)) throw new BridgeError("DELETE_ROOT_FORBIDDEN", "禁止删除工作区或任务根目录本身。");
      }
      const automatic = !args.task_id, reused = automatic && Boolean(this.manager.reusable(root)), task = existing ?? await this.manager.acquire(config, root, args.label);
      this.manager.touch(task);
      if (normalizedPath(task.workspace) !== normalizedPath(root)) throw new BridgeError("TASK_WORKSPACE_MISMATCH", "task_id 与 workspace 不匹配。");
      const targetRoot = task.mode === "worktree" ? task.worktreeDir : task.workspace;
      let modeText = "非 Git 文件与目录备份原地修改（改动立即生效）";
      if (task.mode === "worktree") modeText = `Git Worktree 隔离副本（分支：${task.branch}，主工作区未改动；须显式 dsh_finish 收尾）`;
      else if (task.git) modeText = "Git 原地修改（私有快照 + 逐文件备份，改动立即生效）";
      const lines = [`task_id: ${task.id}\n模式：${modeText}`];
      if (usedDefault) lines.push(`默认工作空间：${root}`);
      if (reused) lines.push("已自动复用同工作区任务。");
      if (task.mode === "in-place") lines.push(`无需调用 dsh_finish；闲置 ${isolationSettings(config).implicit_task_ttl_hours} 小时或备份超容量时自动收尾并保留改动（之后不能再撤销）；此前可用 dsh_finish(action="discard") 撤销。`);
      if (task.notice) { lines.push(task.notice); delete task.notice; }
      let handle: AgentHandle;
      try { handle = await this.manager.ensureHandle(task); }
      catch (error) { throw new BridgeError(errorCode(error), lines.join("\n") + "\n" + errorText(error)); }
      const started = performance.now();
      let failures = 0;
      for (let index = 0; index < args.ops.length; index++) {
        const op = args.ops[index];
        if (index > 0 && performance.now() - started > BATCH_TIME_BUDGET_MS) {
          failures++;
          lines.push(`未执行：${op.file_path}（本批耗时已接近上限，请重新提交该操作）`);
          continue;
        }
        try {
          if (op.kind === "delete") {
            const checkJobs = () => {
              const busy = this.manager.hasLiveJobs(task.workspace);
              if (busy) throw new BridgeError("JOBS_RUNNING", "当前工作区存在运行中的后台命令，为避免并发竞争或文件占用，请先等待完成或通过 dsh_job_kill 结束后再执行删除。");
            };
            checkJobs();
            const deleted = task.mode === "in-place" ? await executeInPlaceDelete(task, config, op.file_path, Boolean(op.recursive), checkJobs) : executeWorktreeDelete(task, config, op.file_path, Boolean(op.recursive));
            if (deleted.kind === "file") lines.push(`成功：${op.file_path}（已删除文件；各文件独立生效）。`);
            else if (task.mode === "in-place") lines.push(`成功：${op.file_path}（已删除目录，共清理 ${deleted.deletedFiles} 个文件、${deleted.deletedDirs} 个目录；各文件独立生效）。`);
            else if (deleted.deletedFiles === 0) lines.push(`成功：${op.file_path}（已在隔离副本删除空目录，共清理 0 个文件、${deleted.deletedDirs} 个目录；Git 不跟踪空目录，主工作区未改动）。`);
            else lines.push(`成功：${op.file_path}（已在隔离副本删除目录，共清理 ${deleted.deletedFiles} 个文件、${deleted.deletedDirs} 个目录；合并快照分支后才影响主工作区）。`);
            continue;
          }
          const file = task.mode === "in-place" ? assertSafeInPlaceTarget(task.workspace, op.file_path, config, { allowMissing: true, checkWritable: true }) : assertFileAllowed(targetRoot, op.file_path, config);
          if (task.mode === "worktree") requireWritable(config, path.resolve(task.workspace, path.relative(targetRoot, file)));
          if (automatic && op.kind === "edit" && fs.existsSync(file)) this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: "read", arguments: { file_path: file }, agent: handle.agent, signal: this.signal(30000) }));
          const params = op.kind === "write" ? { file_path: file, content: op.content } : { file_path: file, old_string: op.old_string, new_string: op.new_string, ...(op.replace_all === undefined ? {} : { replace_all: op.replace_all }) };
          const guard = task.mode === "in-place" ? await prepareInPlaceWrite(task, config, op.file_path) : undefined;
          let result: DshToolResult & { isError: false };
          try {
            result = this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: op.kind, arguments: params, agent: handle.agent, signal: this.signal(30000) }));
          } catch (error) { guard?.settle(false); throw error; }
          guard?.settle(true);
          const value = result.value && typeof result.value === "object" ? result.value as Record<string, unknown> : {};
          const countLines = (value: unknown) => typeof value !== "string" || value.length === 0 ? 0 : (value.endsWith("\n") ? value.slice(0, -1) : value).split("\n").length;
          const before = countLines(value.before), after = countLines(value.after);
          lines.push(`成功：${op.file_path}（修改前 ${before} 行，修改后 ${after} 行；各文件独立生效）。`);
        } catch (error) { failures++; lines.push(`失败：${op.file_path}（${errorCode(error)}）：${errorText(error)}`); }
      }
      if (failures) throw new BridgeError("BATCH_PARTIAL_FAILURE", lines.join("\n"));
      return lines.join("\n");
    }
    if (name === "dsh_review") { const args = z.object(toolShapes.dsh_review).strict().parse(raw); return this.manager.reviewTask(config, args.task_id, args.file_path, args.page); }
    if (name === "dsh_finish") { const args = z.object(toolShapes.dsh_finish).strict().parse(raw); return this.manager.finishTask(config, args.task_id, args.action, args.commit_message); }
    if (name === "dsh_history") {
      const args = z.object(toolShapes.dsh_history).strict().parse(raw);
      if (args.action === "list") return this.history.listText(config, args.limit, args.offset, args.workspace_filter);
      if (!args.session_id) throw new BridgeError("ARGUMENT_REQUIRED", "读取历史必须提供 session_id。");
      if (args.workspace_filter && !this.history.listSessions(config, args.workspace_filter).some(item => item.id === args.session_id)) throw new BridgeError("HISTORY_NOT_FOUND", "会话不在指定工作区范围内。");
      return this.history.readSession(config, args.session_id, Math.floor(args.offset / 20) + 1);
    }
    if (name === "dsh_pwsh") {
      const args = z.object(toolShapes.dsh_pwsh).strict().parse(raw);
      const { root, task } = this.resolveToolWorkspace(config, args, { lockedDefaultRoot, noteAudit });
      if (task) {
        this.manager.touch(task);
        const baseDir = task.mode === "worktree" ? task.worktreeDir : task.workspace;
        const workdir = assertFileAllowed(baseDir, args.workdir_rel || ".", config, true);
        if (!fs.statSync(workdir).isDirectory()) throw new BridgeError("WORKDIR_INVALID", "命令工作目录必须是目录。");
        const policyPath = task.mode === "worktree" ? path.resolve(task.workspace, path.relative(task.worktreeDir, workdir)) : workdir;
        const access = workspaceAccess(config, policyPath);
        if (!access) throw new BridgeError("WORKSPACE_DENIED", "该工作区尚未加入 config.yaml 的 allowed_workspaces。");
        if (!workspacePwshEnabled(config, policyPath)) throw new BridgeError("PWSH_DISABLED", `当前工作区所在的 ${access === "read-write" ? "read_write" : "read_only"} 档位未开启 enable_pwsh。`);
        if (task.mode === "in-place") await assertRepoMatchesTask(task, workdir);
        if (access === "read-write" && (task.mode === "worktree" || !task.git)) {
          const handle = await this.manager.ensureHandle(task);
          return (await this.runPwshJob(handle.agent, workdir, args)).text;
        }
        return this.runTemporaryPwsh(baseDir, task.workspace, workdir, "read-only", args);
      }
      const workdir = assertFileAllowed(root, args.workdir_rel || ".", config, true);
      if (!fs.statSync(workdir).isDirectory()) throw new BridgeError("WORKDIR_INVALID", "命令工作目录必须是目录。");
      const access = workspaceAccess(config, workdir);
      if (!access) throw new BridgeError("WORKSPACE_DENIED", "该工作区尚未加入 config.yaml 的 allowed_workspaces。");
      if (!workspacePwshEnabled(config, workdir)) throw new BridgeError("PWSH_DISABLED", `当前工作区所在的 ${access === "read-write" ? "read_write" : "read_only"} 档位未开启 enable_pwsh。`);
      const git = await probeGit(root);
      if (git.kind === "unknown") throw new BridgeError("GIT_STATE_UNKNOWN", "无法安全识别该目录的 Git 仓库状态，已拒绝执行命令。");
      const sandboxMode: SandboxMode = access === "read-write" && (git.kind === "none" || git.kind === "unborn") ? "workspace-write" : "read-only";
      return this.runTemporaryPwsh(root, root, workdir, sandboxMode, args);
    }
    if (name === "dsh_job") {
      const args = z.object(toolShapes.dsh_job).strict().parse(raw);
      const owned = this.collectOwnedJobs(config, false);
      if (args.action === "list") return JSON.stringify(owned.map(({ job, source }) => ({ ...job, ...(source.taskId ? { task_id: source.taskId } : { workspace: source.workspace }) })), null, 2);
      if (!args.job_id) throw new BridgeError("ARGUMENT_REQUIRED", "读取后台任务输出必须提供 job_id。");
      const found = owned.find(({ job }) => job.id === args.job_id);
      if (!found) throw new BridgeError("JOB_NOT_OWNED", "后台任务不存在或不属于本桥接器的活跃任务。");
      const caller = found.source.handle.agent;
      if (args.wait_ms) await this.ctx.jobs.wait(found.job.id, args.wait_ms, caller, this.signal(args.wait_ms + 1000));
      return JSON.stringify(this.ctx.jobs.read(found.job.id, caller));
    }
    const args = z.object(toolShapes.dsh_job_kill).strict().parse(raw);
    const found = this.collectOwnedJobs(config, true).find(({ job }) => job.id === args.job_id);
    if (!found) throw new BridgeError("JOB_NOT_OWNED", "后台任务不存在或不属于本桥接器的活跃任务。");
    return this.ctx.jobs.kill(found.job.id, found.source.handle.agent, "用户通过桥接器停止后台任务");
  }
  private collectOwnedJobs(config: BridgeConfig, includeRemovedWorkspaces: boolean) {
    const seen = new Set<string>();
    return this.manager.activeJobSources()
      .filter(source => includeRemovedWorkspaces || config.allowed_workspaces.some(root => isWithin(root, source.workspace)))
      .flatMap(source => this.ctx.jobs.list(source.handle.agent).flatMap(job => {
        if (seen.has(job.id)) return [];
        seen.add(job.id);
        return [{ job, source }];
      }));
  }
  async call(name: string, raw: Record<string, unknown>): Promise<ToolReply> {
    const start = performance.now(); let code = "OK", reply: ToolReply;
    let auditExtra: Record<string, string | number | boolean> | undefined;
    try {
      if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "服务正在关闭，请稍后重连。");
      if (!Object.hasOwn(toolShapes, name)) throw new BridgeError("TOOL_UNKNOWN", "工具不存在。");
      const tool = name as ToolName;
      const checked = z.object(toolShapes[tool]).strict().parse(raw) as Record<string, unknown>;
      const ghost = tool === "dsh_ghost_see" || tool === "dsh_ghost_act";
      const reservation = ghost ? undefined : this.reserveLocks(this.getConfig(), tool, checked);
      const noteAudit = (extra: Record<string, string | number | boolean>) => { auditExtra = { ...auditExtra, ...extra }; };
      const operation = async () => {
        if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "服务正在关闭，已取消尚未开始的工具调用。");
        return this.execute(this.getConfig(), tool, checked, { lockedDefaultRoot: reservation?.lockedDefaultRoot, noteAudit });
      };
      const running = reservation ? this.locks.runAll(reservation.keys, operation, LOCK_WAIT_MS) : operation();
      this.inFlight.add(running);
      let result: ExecuteResult;
      try { result = await running; } finally { this.inFlight.delete(running); reservation?.release(); }
      if (typeof result === "string") reply = { content: [{ type: "text", text: capOutput(redact(result)) }] };
      else {
        reply = { content: result.content };
        if (result.auditExtra) auditExtra = { ...auditExtra, ...result.auditExtra };
      }
    } catch (error) {
      code = error instanceof z.ZodError ? "ARGUMENT_INVALID" : errorCode(error);
      reply = { isError: true, content: [{ type: "text", text: capOutput(redact(error instanceof z.ZodError ? "参数类型、数量或字段不符合工具契约，请检查必填字段；不允许额外的权限提升字段。" : `${code}：${errorText(error)}`)) }] };
    }
    try {
      const args = name === "dsh_ghost_see" || name === "dsh_ghost_act"
        ? { tool: raw.tool, include_images: raw.include_images, arguments_json: raw.arguments_json } : raw;
      this.audit.record(name, args, Math.round(performance.now() - start), code, auditExtra);
    } catch {
      const first = reply.content.find(block => block.type === "text");
      const text = first?.type === "text" ? first.text : "";
      const warning = "审计日志写入失败；操作可能已经生效，请检查磁盘权限并审阅当前状态，避免盲目重试。";
      return { isError: true, content: [{ type: "text", text: capOutput(text ? warning + "\n" + text : warning) }] };
    }
    if ((name === "dsh_edit" || name === "dsh_finish") && Date.now() - this.lastReapAt >= 60_000) await this.reapIdleTasks().catch(() => console.warn("自动回收未能完成，保留任务供下次重试。"));
    return reply;
  }
  async reapIdleTasks(now = Date.now()): Promise<void> {
    if (this.closing || this.configError()) return;
    if (this.reaping) return this.reaping;
    const run = async () => {
      this.lastReapAt = Date.now();
      const config = this.getConfig();
      if (this.configError()) return;
      const candidatesFor = (current: BridgeConfig) => this.manager.list().filter(task => task.state === "active" && task.mode === "in-place" && !task.cleanupAction).map(task => {
        let bytes: number;
        try { bytes = task.mode === "in-place" ? this.manager.backupBytes(task, current) : 0; }
        catch { return { id: task.id, lastActiveAt: task.lastActiveAt ?? task.createdAt, bytes: 0, protected: true }; }
        return { id: task.id, lastActiveAt: task.lastActiveAt ?? task.createdAt, bytes, protected: !current.allowed_workspaces.some(root => isWithin(root, task.workspace)) || this.manager.hasLiveJobs(task.workspace) };
      });
      const candidates = candidatesFor(config);
      for (const id of planReap(candidates, isolationSettings(config), now)) {
        try {
          const peek = this.manager.peek(id);
          if (!peek) continue;
          await this.locks.runAll(this.lockKeys(config, "dsh_finish", { task_id: id }), async () => {
            if (this.closing || this.configError()) return;
            const current = this.getConfig(), task = this.manager.get(id, current);
            if (this.configError() || task.mode !== "in-place" || task.cleanupAction || this.manager.hasLiveJobs(task.workspace)) return;
            // 锁等待期间 touch、白名单或限额可能改变，重新规划后才执行 keep。
            const refreshed = candidatesFor(current);
            if (!planReap(refreshed, isolationSettings(current), now).includes(id)) return;
            await this.manager.finishTask(current, id, "keep");
            this.audit.record("auto_reap", { task_id: id }, 0, "OK");
          }, 50);
        } catch (error) { if (errorCode(error) !== "WORKSPACE_BUSY") console.warn("原地任务自动收尾失败，已保留记录供重试。"); }
      }
      if (!this.closing && !this.configError()) await this.manager.pruneSnapshots(this.getConfig(), now, async (task, action) => {
        try { await this.locks.runAll(this.lockKeys(config, "dsh_review", { task_id: task.id }), async () => {
          if (this.closing || this.configError()) return;
          this.manager.get(task.id, this.getConfig());
          if (!this.configError()) await action();
        }, 50); }
        catch (error) { if (errorCode(error) !== "WORKSPACE_BUSY") throw error; }
      });
    };
    this.reaping = run();
    try { await this.reaping; } finally { this.reaping = undefined; }
  }
  stopAccepting(): void {
    this.closing = true;
    this.shutdownController.abort(new Error("桥接服务正在关闭。"));
    this.ghost.stopAccepting();
  }
  async dispose(): Promise<void> {
    this.stopAccepting();
    try { await this.ghost.close("dispose"); }
    finally {
      await Promise.allSettled([...this.inFlight, ...(this.reaping ? [this.reaping] : [])]);
      await this.manager.dispose();
    }
  }
}
