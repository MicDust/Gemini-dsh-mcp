import fs from "node:fs";
import path from "node:path";
import { redact } from "./common.js";

export function summarizeArguments(args: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const key of ["workspace", "task_id", "job_id", "action", "name", "session_id", "file_path", "page", "offset", "limit"]) if (args[key] !== undefined) summary[key] = args[key];
  if (Array.isArray(args.ops)) summary.ops = args.ops.map(value => {
    const op = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return { kind: op.kind, file_path: op.file_path, offset: op.offset, limit: op.limit, ...(op.recursive === undefined ? {} : { recursive: op.recursive }) };
  });
  return JSON.parse(redact(JSON.stringify(summary))) as Record<string, unknown>;
}
export class AuditLogger {
  constructor(private readonly file: string) {}
  record(tool: string, args: Record<string, unknown>, elapsedMs: number, code: string): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify({ time: new Date().toISOString(), tool, elapsed_ms: elapsedMs, code, parameters: summarizeArguments(args) }) + "\n", { encoding: "utf8", mode: 0o600 });
  }
}
