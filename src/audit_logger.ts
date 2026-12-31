import fs from "node:fs";
import path from "node:path";
import { redact } from "./common.js";

export function summarizeArguments(args: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  if (typeof args.tool === "string" && /^[A-Za-z0-9_.:/-]{1,64}$/.test(args.tool)) summary.tool = args.tool;
  if (typeof args.action === "string") summary.action = args.action;
  if (typeof args.server === "string") summary.server = args.server;
  if (typeof args.include_images === "boolean") summary.include_images = args.include_images;
  if (typeof args.arguments_json === "string") {
    const bytes = Buffer.byteLength(args.arguments_json);
    summary.ghost_args_bytes = bytes;
    if (bytes <= 16384) {
      try {
        const parsed: unknown = JSON.parse(args.arguments_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          summary.ghost_arg_keys = Object.keys(parsed).filter(key => /^[A-Za-z0-9_]{1,40}$/.test(key)).slice(0, 16);
        }
      } catch { /* 无效 JSON 只保留字节数。 */ }
    }
    return JSON.parse(redact(JSON.stringify(summary))) as Record<string, unknown>;
  }
  for (const key of ["workspace", "task_id", "job_id", "action", "name", "session_id", "file_path", "page", "offset", "limit", "server", "profile", "step", "target", "verify_profile", "verify_step", "max_calls", "remote", "stage_all_tracked", "push_after_commit"]) if (args[key] !== undefined) summary[key] = args[key];
  if (typeof args.patch === "string") summary.patch_bytes = Buffer.byteLength(args.patch);
  if (typeof args.script === "string") summary.script_bytes = Buffer.byteLength(args.script);
  if (typeof args.commit_message === "string") summary.commit_message_bytes = Buffer.byteLength(args.commit_message);
  if (Array.isArray(args.files)) summary.files_count = args.files.length;
  if (Array.isArray(args.ops)) summary.ops = args.ops.map(value => {
    const op = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return { kind: op.kind, file_path: op.file_path, offset: op.offset, limit: op.limit, ...(op.recursive === undefined ? {} : { recursive: op.recursive }) };
  });
  return JSON.parse(redact(JSON.stringify(summary))) as Record<string, unknown>;
}
export class AuditLogger {
  constructor(private readonly file: string) {}
  record(tool: string, args: Record<string, unknown>, elapsedMs: number, code: string, extra?: Record<string, string | number | boolean>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify({ ...extra, time: new Date().toISOString(), tool, elapsed_ms: elapsedMs, code, parameters: summarizeArguments(args) }) + "\n", { encoding: "utf8", mode: 0o600 });
  }
}
