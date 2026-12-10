import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export interface ProcessOptions { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number; signal?: AbortSignal }
export interface ProcessResult { exitCode: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }
const MAX_BUFFER = 16 * 1024 * 1024;

// 使用独占临时文件传递原始字节，兼容禁止 Node 命名管道的 Windows 受限环境。
// 仍异步等待子进程，避免阻塞其他工作区；不经过 Shell 或文本管道转码。
export async function runFileProcess(binary: string, args: readonly string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-bridge-process-"));
  const input = path.join(dir, "stdin"), output = path.join(dir, "stdout"), errors = path.join(dir, "stderr");
  const descriptors: number[] = [];
  let interval: ReturnType<typeof setInterval> | undefined;
  try {
    fs.writeFileSync(input, options.input ?? "", { mode: 0o600, flag: "wx" });
    descriptors.push(fs.openSync(input, "r"));
    descriptors.push(fs.openSync(output, "wx", 0o600));
    descriptors.push(fs.openSync(errors, "wx", 0o600));
    let failure: NodeJS.ErrnoException | undefined;
    const exitCode = await new Promise<number | null>(resolve => {
      const child = spawn(binary, [...args], { cwd: options.cwd, env: options.env, stdio: descriptors, windowsHide: true, timeout: options.timeoutMs ?? 30_000, signal: options.signal });
      child.on("error", error => { failure = error; });
      interval = setInterval(() => {
        if (fs.fstatSync(descriptors[1]).size > MAX_BUFFER || fs.fstatSync(descriptors[2]).size > MAX_BUFFER) {
          failure = Object.assign(new Error("子进程输出超过缓冲上限。"), { code: "MAX_BUFFER" }); child.kill();
        }
      }, 50);
      child.on("close", code => resolve(code));
    });
    clearInterval(interval);
    const read = (file: string) => {
      if (fs.statSync(file).size > MAX_BUFFER) { failure = Object.assign(new Error("子进程输出超过缓冲上限。"), { code: "MAX_BUFFER" }); return ""; }
      return fs.readFileSync(file, "utf8");
    };
    const stdout = read(output), stderr = read(errors);
    return { exitCode: failure ? null : exitCode, stdout, stderr, ...(failure ? { error: failure } : {}) };
  } finally {
    clearInterval(interval);
    for (const fd of descriptors) fs.closeSync(fd);
    for (const file of [input, output, errors]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  }
}
