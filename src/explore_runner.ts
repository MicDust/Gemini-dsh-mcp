import vm from "node:vm";
import path from "node:path";
import type { BridgeConfig } from "./types.js";
import { BridgeError, capOutput, errorCode, errorText, MAX_OUTPUT_BYTES, redact } from "./common.js";
import { assertFileAllowed, sanitizeSearchOutput, stripSpill } from "./config_loader.js";
import { exploreCodegraph } from "./codegraph_reader.js";
import { listSkills, loadSkill, readSkillFile } from "./skill_reader.js";

const SCRIPT_SYNC_TIMEOUT_MS = 3_000;
const EXPLORE_WALL_TIMEOUT_MS = 25_000;
const MAX_GREP_ITEMS = 200;
const MAX_LOG_BYTES = MAX_OUTPUT_BYTES;

export interface ExploreToolAdapter {
  read(filePath: string, options: { offset?: number; limit?: number }, signal: AbortSignal): Promise<string>;
  glob(pattern: string, subPath: string | undefined, signal: AbortSignal): Promise<{ paths?: string[]; rawText: string }>;
  grep(pattern: string, subPath: string | undefined, include: string | undefined, signal: AbortSignal): Promise<{ matches?: Array<{ path: string; lineNumber: number; line: string }>; rawText: string }>;
}

export interface ExploreOptions {
  readonly config: BridgeConfig;
  readonly targetRoot: string;
  readonly workspaceRoot: string;
  readonly isTask: boolean;
  readonly script: string;
  readonly maxCalls: number;
  readonly adapter: ExploreToolAdapter;
  readonly parentSignal: AbortSignal;
}

function safeFormat(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export async function runExploreScript(options: ExploreOptions): Promise<{ output: string; callsUsed: number }> {
  const { config, targetRoot, workspaceRoot, isTask, maxCalls, adapter } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([options.parentSignal, controller.signal, AbortSignal.timeout(EXPLORE_WALL_TIMEOUT_MS)]);
  let callsUsed = 0;
  let logBytes = 0;
  const logs: string[] = [];

  const consumeCall = () => {
    if (signal.aborted) throw new BridgeError("EXPLORE_TIMEOUT", "探索脚本已超时或被取消，请缩小查询范围。");
    if (callsUsed >= maxCalls) {
      throw new BridgeError("EXPLORE_CALL_LIMIT", `探索脚本子调用次数已达上限（${maxCalls} 次），请拆分脚本或提高 max_calls（≤24）。`);
    }
    callsUsed++;
  };

  const appendLog = (...items: unknown[]) => {
    if (logBytes >= MAX_LOG_BYTES) return;
    const line = items.map(safeFormat).join(" ");
    const size = Buffer.byteLength(line) + 1;
    logs.push(line);
    logBytes += size;
  };

  const hostDispatch = (
    op: string,
    payloadJson: string,
    resolveJson: (json: string) => void,
    rejectErr: (code: string, message: string) => void
  ): void => {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = payloadJson ? JSON.parse(payloadJson) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      rejectErr("ARGUMENT_INVALID", "参数序列化格式无效。");
      return;
    }

    if (op === "log") {
      const items = Array.isArray(args.items) ? args.items : [];
      appendLog(...items);
      resolveJson("null");
      return;
    }

    const execute = async (): Promise<unknown> => {
      if (op === "glob") {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        const subPath = args.subPath === undefined ? undefined : args.subPath;
        consumeCall();
        if (!pattern.trim()) throw new BridgeError("ARGUMENT_REQUIRED", "glob 需要非空 pattern。");
        if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..") || pattern.includes(":")) {
          throw new BridgeError("PATTERN_ESCAPE", "glob 仅支持工作区内的相对模式。");
        }
        if (subPath !== undefined && typeof subPath !== "string") throw new BridgeError("ARGUMENT_INVALID", "subPath 必须为字符串。");
        const safeDir = subPath ? assertFileAllowed(targetRoot, subPath, config, true) : targetRoot;
        const result = await adapter.glob(pattern, safeDir, signal);
        if (Array.isArray(result.paths)) {
          return result.paths.filter(item => {
            try { assertFileAllowed(targetRoot, item, config, true); return true; } catch { return false; }
          });
        }
        const cleaned = sanitizeSearchOutput(result.rawText, targetRoot, config.security.blocked_file_patterns, config.projectRoot, isTask);
        return cleaned.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      }

      if (op === "grep") {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        const opts = args.opts && typeof args.opts === "object" && !Array.isArray(args.opts)
          ? args.opts as { path?: unknown; include?: unknown }
          : undefined;
        consumeCall();
        if (!pattern.trim()) throw new BridgeError("ARGUMENT_REQUIRED", "grep 需要非空 pattern。");
        const include = typeof opts?.include === "string" ? opts.include : undefined;
        if (include && /,(?![^{}]*\})/.test(include)) {
          throw new BridgeError("INCLUDE_INVALID", "include 只支持单个 glob；多后缀请使用 *.{ts,js}。");
        }
        const reqPath = typeof opts?.path === "string" ? opts.path : undefined;
        const safeDir = reqPath ? assertFileAllowed(targetRoot, reqPath, config, true) : targetRoot;
        const result = await adapter.grep(pattern, safeDir, include, signal);
        if (Array.isArray(result.matches)) {
          const items: Array<{ path: string; lineNumber: number; line: string }> = [];
          for (const match of result.matches) {
            if (items.length >= MAX_GREP_ITEMS) break;
            try {
              assertFileAllowed(targetRoot, match.path, config, true);
              items.push({ path: match.path, lineNumber: match.lineNumber, line: redact(match.line) });
            } catch { /* 跳过受限路径 */ }
          }
          return items;
        }
        const cleaned = sanitizeSearchOutput(result.rawText, targetRoot, config.security.blocked_file_patterns, config.projectRoot, isTask);
        return cleaned.split(/\r?\n/).filter(Boolean).slice(0, MAX_GREP_ITEMS).map(line => {
          const m = /^(.+?):(\d+):(.*)$/.exec(line);
          return m ? { path: m[1], lineNumber: Number(m[2]), line: redact(m[3]) } : { path: "", lineNumber: 0, line: redact(line) };
        });
      }

      if (op === "read") {
        const filePath = typeof args.filePath === "string" ? args.filePath : "";
        const opts = args.opts && typeof args.opts === "object" && !Array.isArray(args.opts)
          ? args.opts as { offset?: unknown; limit?: unknown }
          : undefined;
        consumeCall();
        if (!filePath.trim()) throw new BridgeError("ARGUMENT_REQUIRED", "read 需要非空 filePath。");
        const safeFile = assertFileAllowed(targetRoot, filePath, config, true);
        const text = await adapter.read(safeFile, {
          ...(opts?.offset !== undefined ? { offset: Number(opts.offset) } : {}),
          ...(opts?.limit !== undefined ? { limit: Number(opts.limit) } : {})
        }, signal);
        return redact(stripSpill(text));
      }

      if (op === "codegraph") {
        const query = typeof args.query === "string" ? args.query : "";
        const maxFiles = typeof args.maxFiles === "number" ? args.maxFiles : 12;
        consumeCall();
        if (!query.trim()) throw new BridgeError("ARGUMENT_REQUIRED", "codegraph 需要非空 query。");
        const bounded = Math.max(1, Math.min(24, Number.isFinite(maxFiles) ? Math.floor(maxFiles) : 12));
        return redact(await exploreCodegraph(config, workspaceRoot, query, bounded, signal));
      }

      if (op === "skill") {
        const action = args.action;
        const params = args.params && typeof args.params === "object" && !Array.isArray(args.params)
          ? args.params as { name?: string; query?: string; file_path?: string; page?: number }
          : undefined;
        consumeCall();
        if (action === "list") return listSkills(config, { workspace: workspaceRoot, query: params?.query, page: params?.page });
        if (action === "load") {
          if (!params?.name) throw new BridgeError("ARGUMENT_REQUIRED", "skill load 需要 name。");
          return loadSkill(config, { name: params.name, workspace: workspaceRoot, page: params?.page });
        }
        if (action === "read_file") {
          if (!params?.name || !params?.file_path) throw new BridgeError("ARGUMENT_REQUIRED", "skill read_file 需要 name 和 file_path。");
          return readSkillFile(config, { name: params.name, file_path: params.file_path, workspace: workspaceRoot, page: params?.page });
        }
        throw new BridgeError("ARGUMENT_INVALID", "skill action 仅支持 list、load、read_file。");
      }

      throw new BridgeError("ARGUMENT_INVALID", "未知探索操作。");
    };

    void execute().then(
      val => {
        try {
          resolveJson(JSON.stringify(val ?? null));
        } catch {
          rejectErr("EXPLORE_FAILED", "探索结果序列化失败。");
        }
      },
      err => {
        rejectErr(errorCode(err), redact(errorText(err)));
      }
    );
  };

  // 严格隔离的 VM 沙盒：不向 globalThis 注入任何宿主函数/对象/Promise/Error，跨 Realm 仅传递原始字符串。
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const bootstrapSource = `((dispatch) => {
    const VmPromise = Promise;
    const VmThen = Promise.prototype.then;
    const VmError = Error;
    const VmString = String;
    const VmJSON = JSON;
    const VmObject = Object;
    const VmArray = Array;

    const safeFormat = (value) => {
      if (typeof value === "string") return value;
      try {
        const serialized = VmJSON.stringify(value, null, 2);
        return serialized === undefined ? VmString(value) : serialized;
      } catch {
        return VmString(value);
      }
    };

    const callHost = (op, payload) => new VmPromise((resolve, reject) => {
      let json = "{}";
      try {
        json = VmJSON.stringify(payload);
      } catch {
        reject(new VmError("ARGUMENT_INVALID: 参数无法序列化"));
        return;
      }
      dispatch(
        op,
        json,
        (resJson) => {
          try {
            resolve(VmJSON.parse(resJson));
          } catch {
            reject(new VmError("EXPLORE_FAILED: 响应解析失败"));
          }
        },
        (code, msg) => {
          const err = new VmError(VmString(msg));
          err.code = VmString(code);
          reject(err);
        }
      );
    });

    const log = (...items) => {
      const formatted = [];
      for (let i = 0; i < items.length; i++) formatted.push(safeFormat(items[i]));
      try {
        dispatch("log", VmJSON.stringify({ items: formatted }), () => {}, () => {});
      } catch {}
    };

    globalThis.glob = (pattern, subPath) => callHost("glob", { pattern, subPath });
    globalThis.grep = (pattern, opts) => callHost("grep", { pattern, opts });
    globalThis.read = (filePath, opts) => callHost("read", { filePath, opts });
    globalThis.codegraph = (query, maxFiles) => callHost("codegraph", { query, maxFiles });
    globalThis.skill = (action, params) => callHost("skill", { action, params });
    globalThis.log = log;
    globalThis.console = VmObject.freeze({ log, warn: log, info: log });

    return (userFn, onDone) => {
      try {
        const p = VmPromise.resolve(userFn());
        VmThen.call(
          p,
          (value) => {
            onDone("ok", "", value === undefined ? "" : safeFormat(value));
          },
          (err) => {
            const code = err && typeof err.code === "string" ? err.code : "";
            const message = err && typeof err.message === "string" ? err.message : VmString(err);
            onDone("err", code, message);
          }
        );
      } catch (err) {
        const code = err && typeof err.code === "string" ? err.code : "";
        const message = err && typeof err.message === "string" ? err.message : VmString(err);
        onDone("err", code, message);
      }
    };
  })`;
  const runInVm = new vm.Script(bootstrapSource, { filename: "dsh-explore-bootstrap.js" }).runInContext(context, { timeout: SCRIPT_SYNC_TIMEOUT_MS })(hostDispatch) as (
    userFn: unknown,
    onDone: (kind: string, code: string, message: string) => void
  ) => void;

  const wrapped = `(async () => {\n${options.script}\n})`;
  let compiled: vm.Script;
  try {
    compiled = new vm.Script(wrapped, { filename: "dsh-explore.js" });
  } catch (error) {
    throw new BridgeError("EXPLORE_SYNTAX_ERROR", `探索脚本语法错误：${error instanceof Error ? error.message : "无法解析"}`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const userFn: unknown = compiled.runInContext(context, { timeout: SCRIPT_SYNC_TIMEOUT_MS });
    const execPromise = new Promise<string | undefined>((resolve, reject) => {
      runInVm(userFn, (kind, code, message) => {
        if (kind === "ok") {
          resolve(message || undefined);
          return;
        }
        if (code && /^(?:EXPLORE_|ARGUMENT_|PATTERN_|INCLUDE_|PATH_|FILE_|WORKSPACE_|CODEGRAPH_|SKILL_)/.test(code)) {
          reject(new BridgeError(code, redact(message)));
          return;
        }
        reject(new BridgeError("EXPLORE_FAILED", `探索脚本执行失败：${redact(message).slice(0, 300)}`));
      });
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error("探索超时"));
        reject(new BridgeError("EXPLORE_TIMEOUT", `探索脚本超过 ${EXPLORE_WALL_TIMEOUT_MS / 1000} 秒墙钟时限。`));
      }, EXPLORE_WALL_TIMEOUT_MS);
    });
    const returned = await Promise.race([execPromise, timeoutPromise]);
    if (returned !== undefined) appendLog(returned);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/Script execution timed out/i.test(message)) {
      throw new BridgeError("EXPLORE_TIMEOUT", "探索脚本同步计算超过 3 秒上限，已中止。");
    }
    throw new BridgeError("EXPLORE_FAILED", `探索脚本执行失败：${redact(message).slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }

  const body = logs.join("\n").trim() || "（探索脚本执行完成，无输出；请用 log(...) 或 return 返回结果）";
  const header = `[探索完成：共执行 ${callsUsed}/${maxCalls} 次只读子调用]`;
  return { output: capOutput(redact(`${header}\n${body}`), "请精简探索脚本的 log(...) / return 输出。"), callsUsed };
}
