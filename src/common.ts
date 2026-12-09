import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const MAX_OUTPUT_BYTES = 20 * 1024;
export class BridgeError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
export function errorCode(error: unknown): string {
  return error instanceof BridgeError ? error.code : "BRIDGE_INTERNAL";
}
export function errorText(error: unknown): string {
  if (error instanceof BridgeError) return error.message;
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  return /^[A-Z_0-9]+$/.test(code) ? `本机资源操作失败（${code}），请检查路径、权限和资源状态。` : "操作失败，请检查本机配置、资源状态与日志。";
}
export function redact(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]")
    .replace(/ghp_[A-Za-z0-9]{20,}/g, "[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{30,}/g, "[REDACTED]")
    .replace(/\b(api[_-]?key|secret|token|password)\s*[:=]\s*["']?[^\s"',]{8,}/gi, "$1=[REDACTED]");
}
// 按码点保留 UTF-8 完整性；单条超长行也必须服从硬字节上限。
export function takeUtf8(text: string, bytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= bytes) return text;
  let end = Math.max(0, bytes);
  while (end > 0 && (data[end] & 0xc0) === 0x80) end--;
  return data.subarray(0, end).toString("utf8");
}
export function capOutput(text: string, hint = "请缩小查询范围，或增加 read 的 offset 继续读取。"): string {
  if (Buffer.byteLength(text) <= MAX_OUTPUT_BYTES) return text;
  const suffix = `\n[输出已截断；${hint}]`;
  let prefix = takeUtf8(text, MAX_OUTPUT_BYTES - Buffer.byteLength(suffix));
  const newline = prefix.lastIndexOf("\n");
  if (newline > prefix.length / 2) prefix = prefix.slice(0, newline);
  return prefix + suffix;
}
export function paginate(text: string, page: number, hint: string): string {
  if (!Number.isSafeInteger(page) || page < 1) throw new BridgeError("INVALID_PAGE", "页码必须为正整数。");
  const budget = MAX_OUTPUT_BYTES - 512;
  const pages: string[] = [];
  let rest = text;
  do {
    let part = takeUtf8(rest, budget);
    if (part.length < rest.length) {
      const end = part.lastIndexOf("\n");
      if (end > part.length / 2) part = part.slice(0, end + 1);
    }
    pages.push(part);
    rest = rest.slice(part.length);
  } while (rest.length);
  return capOutput(`${pages[page - 1] ?? "本页没有内容。"}\n[第 ${page}/${pages.length} 页；${hint}]`);
}
export function atomicJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, "\uFEFF" + JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.then(action, action);
    this.tail = next.catch(() => undefined);
    return next;
  }
}
