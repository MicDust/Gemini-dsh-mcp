import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BridgeConfig, ConfigProvider, DshContext, DshToolResult, ToolReply } from "./types.js";
import { assertFileAllowed, isBlockedFilePath, isWithin, normalizedPath, requireWorkspace, sanitizeSearchOutput, stripSpill } from "./config_loader.js";
import { BridgeError, capOutput, errorCode, errorText, redact } from "./common.js";
import { gitExec, WorktreeManager } from "./worktree_manager.js";
import { HistoryReader } from "./history_reader.js";
import { AuditLogger } from "./audit_logger.js";

const workspace = z.string().min(1).max(4096), taskId = z.string().uuid();
const inspectOp = z.object({ kind: z.enum(["glob", "grep", "read"]), pattern: z.string().max(4096).optional(), file_path: z.string().max(4096).optional(), include: z.string().max(1024).optional(), offset: z.number().int().positive().optional(), limit: z.number().int().positive().max(10000).optional() }).strict();
const editOp = z.object({ kind: z.enum(["edit", "write"]), file_path: z.string().min(1).max(4096), old_string: z.string().optional(), new_string: z.string().optional(), content: z.string().optional(), replace_all: z.boolean().optional() }).strict();
export const toolShapes = {
  workspace_list: {},
  dsh_inspect: { workspace, task_id: taskId.optional(), ops: z.array(inspectOp).min(1).max(8) },
  dsh_edit: { workspace, task_id: taskId.optional(), label: z.string().max(120).optional(), ops: z.array(editOp).min(1).max(8) },
  dsh_review: { task_id: taskId, file_path: z.string().max(4096).optional(), page: z.number().int().positive().default(1) },
  dsh_finish: { task_id: taskId, action: z.enum(["keep", "discard"]), commit_message: z.string().min(1).max(4096).optional() },
  dsh_history: { action: z.enum(["list", "read"]), session_id: z.string().max(512).optional(), workspace_filter: workspace.optional(), limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().nonnegative().default(0) },
  dsh_pwsh: { task_id: taskId, command: z.string().min(1).max(65536), description: z.string().min(1).max(512), workdir_rel: z.string().max(4096).optional(), timeout_ms: z.number().int().min(1).max(30000).default(30000), run_in_background: z.boolean().default(false) },
  dsh_job: { action: z.enum(["list", "output", "kill"]), job_id: z.string().max(256).optional(), wait_ms: z.number().int().min(0).max(30000).default(5000) }
} satisfies Record<string, z.ZodRawShape>;
export type ToolName = keyof typeof toolShapes;
export const descriptions: Record<ToolName, string> = {
  workspace_list: "列出允许的工作区及未结束的隔离任务；空白名单时给出配置指引。",
  dsh_inspect: "批量读取、搜索或列出文件，最多八步；带 task_id 时读取隔离任务并登记已读版本。",
  dsh_edit: "在外部 Git Worktree 中逐项修改；首次自动创建任务，主工作区不变。",
  dsh_review: "分页查看隔离任务的状态与差异，包含新增文件。",
  dsh_finish: "保留时提交快照分支，放弃时删除隔离任务；始终不自动合并主分支。",
  dsh_history: "只读查看本机历史会话，按白名单过滤、折叠思考并脱敏；read 的 offset 每二十递增代表下一页。",
  dsh_pwsh: "在隔离任务运行 PowerShell；仅在配置允许时可用，长命令请后台执行。",
  dsh_job: "查看本桥接隔离任务所属的后台进程、增量输出或停止任务。"
};
export class ToolBridge {
  readonly history = new HistoryReader();
  private readonly audit: AuditLogger;
  private closing = false;
  private readonly shutdownController = new AbortController();
  constructor(private readonly ctx: DshContext, readonly manager: WorktreeManager, private readonly getConfig: ConfigProvider) {
    this.audit = new AuditLogger(path.join(getConfig().projectRoot, "logs", "audit.jsonl"));
  }
  toolNames(config = this.getConfig()): ToolName[] {
    return (Object.keys(toolShapes) as ToolName[]).filter(name => config.security.enable_pwsh || !["dsh_pwsh", "dsh_job"].includes(name));
  }
  private signal(timeoutMs: number): AbortSignal { return AbortSignal.any([this.shutdownController.signal, AbortSignal.timeout(timeoutMs)]); }
  private unwrap(result: DshToolResult): DshToolResult & { isError: false } {
    if (result.isError) {
      const code = result.error.info?.code || "DSH_TOOL_FAILED";
      if (code === "FS_NOT_OBSERVED" || code === "FS_STALE_VERSION") throw new BridgeError(code, `文件尚未在本任务读取或已发生变化（${code}）；请传当前 task_id 调用 dsh_inspect 读取最新内容后再修改。`);
      throw new BridgeError(code, `底层工具执行失败（${code}），请检查路径、输入内容和沙盒权限。`);
    }
    return result;
  }
  private async execute(config: BridgeConfig, name: ToolName, raw: Record<string, unknown>): Promise<string> {
    if ((name === "dsh_pwsh" || name === "dsh_job") && !config.security.enable_pwsh) throw new BridgeError("PWSH_DISABLED", "远程命令执行已关闭，请在本机审阅风险后修改配置。");
    if (name === "workspace_list") {
      const entries: Array<Record<string, unknown>> = [];
      for (const root of config.allowed_workspaces) {
        requireWorkspace(config, root);
        try { entries.push({ workspace: root, branch: (await gitExec(["-C", root, "branch", "--show-current"])).trim(), clean: !(await gitExec(["-C", root, "status", "--porcelain=v1"])).trim() }); }
        catch { entries.push({ workspace: root, note: "未能读取 Git 状态，可能不是 Git 仓库。" }); }
      }
      return JSON.stringify({ workspaces: entries, tasks: this.manager.list().filter(task => task.state === "active" && config.allowed_workspaces.some(root => isWithin(root, task.workspace))).map(task => ({ task_id: task.id, workspace: task.workspace, branch: task.branch, label: task.label })), ...(entries.length ? {} : { message: `白名单为空，请编辑 ${config.configPath}，例如 allowed_workspaces: ["C:/Projects/YourRepo"]。` }) }, null, 2);
    }
    if (name === "dsh_inspect") {
      const args = z.object(toolShapes.dsh_inspect).strict().parse(raw), root = requireWorkspace(config, args.workspace);
      const task = args.task_id ? this.manager.get(args.task_id, config) : undefined;
      if (task && normalizedPath(task.workspace) !== normalizedPath(root)) throw new BridgeError("TASK_WORKSPACE_MISMATCH", "task_id 与 workspace 不匹配。");
      const target = task?.worktreeDir ?? root;
      const handle = task ? await this.manager.ensureHandle(task) : await this.ctx.agents.create({ sessionId: `gemini-bridge-read-${randomUUID()}`, meta: { cwd: target }, setup: (_ctx, agent) => { agent.session.append("sandbox/mode", { mode: "read-only" }); } });
      try {
        const output: string[] = [];
        for (const op of args.ops) {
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
          output.push(`操作 ${output.length + 1}（${op.kind}）：\n${stripSpill(text)}`);
          if (Buffer.byteLength(output.join("\n")) > 19 * 1024) { output.push(`本批已停止后续操作；请从第 ${output.length} 个操作重新提交剩余 ops。`); break; }
        }
        return output.join("\n\n");
      } finally { if (!task) await handle.dispose(); }
    }
    if (name === "dsh_edit") {
      const args = z.object(toolShapes.dsh_edit).strict().parse(raw), root = requireWorkspace(config, args.workspace);
      // 在创建资源前拒绝缺字段的操作，避免输入错误留下无意义分支。
      for (const op of args.ops) {
        if (op.kind === "edit" && (op.old_string === undefined || op.old_string === "" || op.new_string === undefined) || op.kind === "write" && op.content === undefined) throw new BridgeError("ARGUMENT_REQUIRED", "edit 需要非空 old_string 与 new_string；write 需要 content。");
        assertFileAllowed(root, op.file_path, config);
      }
      const automatic = !args.task_id, task = args.task_id ? this.manager.get(args.task_id, config) : await this.manager.create(config, root, args.label);
      if (normalizedPath(task.workspace) !== normalizedPath(root)) throw new BridgeError("TASK_WORKSPACE_MISMATCH", "task_id 与 workspace 不匹配。");
      const handle = await this.manager.ensureHandle(task), lines = [`task_id: ${task.id}\n隔离分支：${task.branch}`];
      let failures = 0;
      for (const op of args.ops) {
        try {
          const file = assertFileAllowed(task.worktreeDir, op.file_path, config);
          if (automatic && op.kind === "edit" && fs.existsSync(file)) this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: "read", arguments: { file_path: file }, agent: handle.agent, signal: this.signal(30000) }));
          const params = op.kind === "write" ? { file_path: file, content: op.content } : { file_path: file, old_string: op.old_string, new_string: op.new_string, ...(op.replace_all === undefined ? {} : { replace_all: op.replace_all }) };
          const result = this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: op.kind, arguments: params, agent: handle.agent, signal: this.signal(30000) }));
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
      const args = z.object(toolShapes.dsh_pwsh).strict().parse(raw), task = this.manager.get(args.task_id, config), handle = await this.manager.ensureHandle(task);
      const workdir = assertFileAllowed(task.worktreeDir, args.workdir_rel || ".", config, true);
      if (!fs.statSync(workdir).isDirectory()) throw new BridgeError("WORKDIR_INVALID", "命令工作目录必须是目录。");
      const result = this.unwrap(await this.ctx.tools.execute({ callId: `call-${randomUUID()}`, name: "pwsh", arguments: { command: args.command, description: args.description, workdir, timeoutMs: args.timeout_ms, run_in_background: args.run_in_background }, agent: handle.agent, signal: this.signal(args.run_in_background ? 30000 : args.timeout_ms + 1000) }));
      return stripSpill(result.content.map(block => block.text).join("\n")) + (args.run_in_background ? "\n后台任务：" + JSON.stringify(this.ctx.jobs.list(handle.agent)) : "");
    }
    const args = z.object(toolShapes.dsh_job).strict().parse(raw);
    const owned = this.manager.list().filter(task => task.state === "active").flatMap(record => {
      const task = this.manager.get(record.id, config);
      return task.handle ? this.ctx.jobs.list(task.handle.agent).map(job => ({ job, task })) : [];
    });
    if (args.action === "list") return JSON.stringify(owned.map(({ job, task }) => ({ ...job, task_id: task.id })), null, 2);
    const found = owned.find(({ job }) => job.id === args.job_id);
    if (!found?.task.handle) throw new BridgeError("JOB_NOT_OWNED", "后台任务不存在或不属于本桥接器的活跃任务。");
    const caller = found.task.handle.agent;
    if (args.action === "kill") return this.ctx.jobs.kill(found.job.id, caller, "用户通过桥接器停止后台任务");
    if (args.wait_ms) await this.ctx.jobs.wait(found.job.id, args.wait_ms, caller, this.signal(args.wait_ms + 1000));
    return JSON.stringify(this.ctx.jobs.read(found.job.id, caller));
  }
  async call(name: string, raw: Record<string, unknown>): Promise<ToolReply> {
    const start = performance.now(); let code = "OK", reply: ToolReply;
    try {
      if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "服务正在关闭，请稍后重连。");
      if (!Object.hasOwn(toolShapes, name)) throw new BridgeError("TOOL_UNKNOWN", "工具不存在。");
      const tool = name as ToolName;
      const checked = z.object(toolShapes[tool]).strict().parse(raw) as Record<string, unknown>;
      const operation = async () => {
        if (this.closing) throw new BridgeError("BRIDGE_CLOSING", "服务正在关闭，已取消尚未开始的工具调用。");
        return this.execute(this.getConfig(), tool, checked);
      };
      const text = await this.manager.exclusive(operation);
      reply = { content: [{ type: "text", text: capOutput(redact(text)) }] };
    } catch (error) {
      code = error instanceof z.ZodError ? "ARGUMENT_INVALID" : errorCode(error);
      reply = { isError: true, content: [{ type: "text", text: capOutput(redact(error instanceof z.ZodError ? "参数类型、数量或字段不符合工具契约，请检查必填字段；不允许额外的权限提升字段。" : `${code}：${errorText(error)}`)) }] };
    }
    try { this.audit.record(name, raw, Math.round(performance.now() - start), code); }
    catch { return { isError: true, content: [{ type: "text", text: capOutput((reply.content[0]?.text || "") + "\n审计日志写入失败；操作可能已经生效，请检查磁盘权限并审阅任务状态，避免盲目重试。") }] }; }
    return reply;
  }
  stopAccepting(): void { this.closing = true; this.shutdownController.abort(new Error("桥接服务正在关闭。")); }
  async dispose(): Promise<void> { this.stopAccepting(); await this.manager.exclusive(() => this.manager.dispose()); }
}
