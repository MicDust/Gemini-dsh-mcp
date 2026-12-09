import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import type { AgentHandle, BridgeConfig, DshAgent, DshContext, DshToolResult, JobSnapshot } from "../src/types.js";
import { ConfigLoader, assertFileAllowed, isBlockedFilePath, isForbiddenWorkspacePath, requireWorkspace, resolveContainedPath, sanitizeSearchOutput } from "../src/config_loader.js";
import { MAX_OUTPUT_BYTES, capOutput, paginate, redact } from "../src/common.js";
import { gitExec, WorktreeManager } from "../src/worktree_manager.js";
import { HistoryReader, decodeSession, scanZstdFrames } from "../src/history_reader.js";
import { ToolBridge } from "../src/tool_bridge.js";
import { HttpGateway, memoryMcpDispatch, startHttpServer } from "../src/http_server.js";
import { constantSecretEqual, hashToken, pkceChallenge, validateAuthorization } from "../src/oauth.js";
import { OAuthCore, type HttpInput, type HttpOutput, type OAuthSettings } from "../scripts/oauth_core.mjs";
import { summarizeArguments } from "../src/audit_logger.js";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const secret = () => randomBytes(32).toString("hex");
function temporary(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-bridge-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function configFor(directory: string): BridgeConfig {
  const repo = path.join(directory, "repo"), projectRoot = path.join(directory, "bridge");
  fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(projectRoot, { recursive: true });
  return {
    projectRoot, configPath: path.join(projectRoot, "config.yaml"),
    server: { host: "127.0.0.1", port: 8787, public_base_url: "https://bridge.example.test" },
    allowed_workspaces: [repo], security: { blocked_file_patterns: [], history_scope: "allowed_only", enable_pwsh: false },
    isolation: { worktree_root: path.join(directory, "worktrees"), branch_prefix: "task/gemini-" },
    oauth: { allow_dynamic_registration: true, access_token_ttl_hours: 720, allowed_redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/gemini"] },
    env: { authMode: "oauth", adminSecret: secret(), clientId: "测试客户端", clientSecret: secret(), staticToken: secret(), dshHome: path.join(directory, "history") }
  };
}
function mockContext() {
  let disposed = 0, created = 0, attached = 0;
  const observations = new WeakMap<DshAgent, Map<string, string>>();
  const modes: string[] = [], handles: AgentHandle[] = [], jobs = new Map<string, JobSnapshot>();
  const fail = (code: string): DshToolResult => ({ isError: true, error: { message: "模拟工具失败", info: { code } }, content: [] });
  const ctx: DshContext = {
    agents: { create: async options => {
      created++;
      const agent: DshAgent = { session: { header: { cwd: options.meta.cwd }, append: (_type, data) => { modes.push(String(data.mode)); } } };
      observations.set(agent, new Map()); options.setup({}, agent);
      let released = false;
      const handle: AgentHandle = { agent, dispose: async () => { if (!released) { released = true; disposed++; for (const job of jobs.values()) job.status = "killed"; } } };
      handles.push(handle); return handle;
    } },
    tools: { execute: async options => {
      assert.ok(options.signal instanceof AbortSignal);
      assert.ok(!Object.hasOwn(options.arguments, "sandbox_permissions"));
      assert.ok(!Object.hasOwn(options.arguments, "justification"));
      const args = options.arguments, file = String(args.file_path || ""), observed = observations.get(options.agent)!;
      const digest = (text: string) => createHash("sha256").update(text).digest("hex");
      if (options.name === "read") {
        if (!fs.existsSync(file)) return fail("FS_NOT_FOUND");
        const text = fs.readFileSync(file, "utf8"); observed.set(file, digest(text));
        return { isError: false, value: text, content: [{ type: "text", text }] };
      }
      if (options.name === "write" || options.name === "edit") {
        const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
        if (before !== null && !observed.has(file)) return fail("FS_NOT_OBSERVED");
        if (before !== null && observed.get(file) !== digest(before)) return fail("FS_STALE_VERSION");
        if (options.name === "edit" && (before === null || !before.includes(String(args.old_string)))) return fail("FS_EDIT_MISMATCH");
        const after = options.name === "write" ? String(args.content) : args.replace_all ? before!.split(String(args.old_string)).join(String(args.new_string)) : before!.replace(String(args.old_string), String(args.new_string));
        fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, after); observed.set(file, digest(after));
        return { isError: false, value: { path: file, before, after }, content: [{ type: "text", text: "修改成功" }] };
      }
      if (options.name === "glob") return { isError: false, value: { paths: ["hello.txt", ".env", ".git/config"] }, content: [{ type: "text", text: "Full glob result stored at: C:/private/spill.txt" }] };
      if (options.name === "grep") return { isError: false, value: { matches: [{ path: "hello.txt", lineNumber: 1, line: "公开内容" }, { path: ".env", lineNumber: 1, line: "不应泄露" }] }, content: [] };
      return { isError: false, value: { jobId: "测试后台任务" }, content: [{ type: "text", text: "后台任务已创建" }] };
    } },
    jobs: {
      attachController: () => { attached++; return () => { attached--; }; }, list: () => [...jobs.values()],
      get: id => { const job = jobs.get(id); if (!job) throw new Error("后台任务不存在"); return job; },
      read: id => ({ text: "增量输出", snapshot: ctx.jobs.get(id) }),
      wait: async id => ctx.jobs.get(id), kill: id => { ctx.jobs.get(id).status = "killed"; return "requested"; }
    }, effect: callback => { callback(); }
  };
  return { ctx, modes, handles, counters: () => ({ disposed, created, attached }) };
}
async function initRepo(config: BridgeConfig): Promise<void> {
  const root = config.allowed_workspaces[0];
  await gitExec(["init", root]);
  await gitExec(["-C", root, "config", "user.name", "离线验收"]);
  await gitExec(["-C", root, "config", "user.email", "offline@example.invalid"]);
  await gitExec(["-C", root, "config", "commit.gpgSign", "false"]);
  fs.writeFileSync(path.join(root, "hello.txt"), "旧内容\n");
  await gitExec(["-C", root, "add", "hello.txt"]);
  await gitExec(["-C", root, "commit", "--no-verify", "-m", "测试初始快照"]);
}
function services(config: BridgeConfig) {
  const mock = mockContext(); let current = config;
  const manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(mock.ctx, manager, () => current);
  return { mock, manager, bridge, getConfig: () => current, update: (next: BridgeConfig) => { current = next; } };
}
function textOf(reply: { content: Array<{ text: string }> }): string { return reply.content.map(block => block.text).join("\n"); }

test("全部源码、脚本、配置与文档遵守 UTF-8 BOM 编码约定", () => {
  const noBom = new Set(["package.json", "package-lock.json", "tsconfig.json", "tsconfig.test.json", ".gitattributes"]);
  const ignored = new Set([".git", "node_modules", "dist", "dist-test", "release", "data", "logs", "gemini-code-1796633944933.md"]);
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name)) continue;
      const file = path.join(directory, entry.name), relative = path.relative(sourceRoot, file).replace(/\\/g, "/");
      if (entry.isDirectory()) { walk(file); continue; }
      if (!(noBom.has(relative) || /\.(?:ts|mts|mjs|ps1|yaml|yml|md)$/.test(file) || [".env.example", ".gitignore"].includes(entry.name))) continue;
      const buffer = fs.readFileSync(file), bom = buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
      assert.equal(bom, !noBom.has(relative), `${relative} 编码不符合约定`);
      assert.ok(!buffer.subarray(3, 6).equals(Buffer.from([0xef, 0xbb, 0xbf])), "不得重复写入 BOM");
    }
  };
  walk(sourceRoot);
});
test("空白名单、硬性禁入目录与同名前缀不能绕过", t => {
  const directory = temporary(t), config = configFor(directory), root = config.allowed_workspaces[0];
  assert.throws(() => requireWorkspace({ ...config, allowed_workspaces: [] }, root));
  for (const forbidden of ["G:\\", process.env.USERPROFILE || os.homedir(), path.join(process.env.USERPROFILE || os.homedir(), ".dsh"), config.projectRoot]) assert.equal(isForbiddenWorkspacePath(forbidden, config.projectRoot), true);
  const parentAllowed: BridgeConfig = { ...config, allowed_workspaces: [directory] };
  fs.writeFileSync(path.join(config.projectRoot, "plugin.ts"), "不可通过父目录读取自身");
  assert.throws(() => assertFileAllowed(directory, path.join(config.projectRoot, "plugin.ts"), parentAllowed));
  const evil = path.join(directory, "repo-evil"); fs.mkdirSync(evil);
  assert.throws(() => requireWorkspace(config, evil));
  assert.throws(() => resolveContainedPath(root, "../repo-evil/x"));
  assert.throws(() => resolveContainedPath(root, evil));
  for (const name of ["CON", "AUX.txt", "COM1.log", "x:stream", "x\0y", "name. "]) assert.throws(() => resolveContainedPath(root, name));
  assert.equal(resolveContainedPath(root, "new/sub/file.txt"), path.join(root, "new", "sub", "file.txt"));
});
test("目录联接、软链和敏感文件在入参与输出两端均被拦截", t => {
  const directory = temporary(t), config = configFor(directory), root = config.allowed_workspaces[0], outside = path.join(directory, "outside");
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "private.txt"), "外部内容");
  fs.writeFileSync(path.join(root, "hello.txt"), "公开内容"); fs.writeFileSync(path.join(root, ".env"), "不可返回");
  fs.symlinkSync(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => resolveContainedPath(root, "escape/private.txt"));
  assert.throws(() => resolveContainedPath(root, "escape/new.txt"));
  for (const name of [".env", "x/.env.production", "id_rsa.key", "x/.git/config", "mysecret.txt"]) {
    assert.equal(isBlockedFilePath(name, []), true); assert.throws(() => assertFileAllowed(root, name, config));
  }
  const cleaned = sanitizeSearchOutput("hello.txt:1: 公开\n.env:1: 私密\nescape/private.txt:1: 外部\nFull grep result stored at: C:/private/spill.txt\n[output truncated; full output: C:/private/other.txt]", root, []);
  assert.match(cleaned, /hello/); assert.doesNotMatch(cleaned, /\.env|private\/|spill|外部/); assert.match(cleaned, /offset/);
});
test("配置快照不可变，合法热更新生效，错误 YAML 保留上一快照", t => {
  const directory = temporary(t), config = configFor(directory), root = config.projectRoot;
  const original = fs.readFileSync(path.join(sourceRoot, "config.yaml"), "utf8");
  const configured = original.replace('allowed_workspaces: []', `allowed_workspaces: [${JSON.stringify(config.allowed_workspaces[0].replace(/\\/g, "/"))}]`).replace('"%LOCALAPPDATA%/gemini-dsh-bridge/worktrees"', JSON.stringify(config.isolation.worktree_root.replace(/\\/g, "/")));
  fs.writeFileSync(path.join(root, "config.yaml"), configured);
  fs.writeFileSync(path.join(root, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=测试客户端\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`);
  const warnings: string[] = [], loader = new ConfigLoader(root, message => warnings.push(message)), first = loader.getConfigSnapshot();
  assert.ok(Object.isFrozen(first)); assert.ok(Object.isFrozen(first.allowed_workspaces));
  fs.writeFileSync(path.join(root, "config.yaml"), configured.replace("enable_pwsh: false", "enable_pwsh: true"));
  const second = loader.getConfigSnapshot(); assert.equal(second.security.enable_pwsh, true);
  fs.writeFileSync(path.join(root, "config.yaml"), "security: [\n");
  assert.equal(loader.getConfigSnapshot(), second); assert.equal(warnings.length, 1);
  fs.writeFileSync(path.join(root, "config.yaml"), configured);
  fs.writeFileSync(path.join(root, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=测试客户端\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\nDSH_HOME=C:/temp\n`);
  assert.equal(loader.getConfigSnapshot(), second); assert.equal(warnings.length, 2);
});
test("只读 Agent 及时释放，双向过滤与命令开关实时生效", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), root = config.allowed_workspaces[0];
  fs.writeFileSync(path.join(root, "hello.txt"), "公开内容"); fs.writeFileSync(path.join(root, ".env"), "私密内容");
  assert.equal(api.bridge.toolNames().length, 6);
  const disabled = await api.bridge.call("dsh_pwsh", { task_id: randomUUID(), command: "Get-Date", description: "测试命令门控" });
  assert.equal(disabled.isError, true); assert.match(textOf(disabled), /PWSH_DISABLED/);
  const inspect = await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "glob", pattern: "**/*" }, { kind: "grep", pattern: "内容" }, { kind: "read", file_path: "hello.txt" }] });
  assert.ok(!inspect.isError); assert.doesNotMatch(textOf(inspect), /\.env|spill|私密/);
  assert.equal(api.mock.counters().created, 1); assert.equal(api.mock.counters().disposed, 1); assert.deepEqual(api.mock.modes, ["read-only"]);
  assert.equal((await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "missing.txt" }] })).isError, true);
  assert.equal(api.mock.counters().created, 2); assert.equal(api.mock.counters().disposed, 2);
  api.update({ ...config, security: { ...config.security, enable_pwsh: true } }); assert.equal(api.bridge.toolNames().length, 8);
  assert.ok(!(await api.bridge.call("dsh_job", { action: "list" })).isError);
  api.update(config); assert.equal(api.bridge.toolNames().length, 6);
  assert.equal((await api.bridge.call("dsh_job", { action: "list" })).isError, true);
  assert.equal((await api.bridge.call("dsh_inspect", { workspace: root, ops: Array.from({ length: 9 }, () => ({ kind: "glob", pattern: "*" })) })).isError, true);
  assert.equal((await api.bridge.call("dsh_inspect", { workspace: root, sandbox_permissions: "require_escalated", ops: [{ kind: "read", file_path: "hello.txt" }] })).isError, true);
});
test("真实 Git 隔离、篡改 .git 防逃逸、新文件审阅与快照提交闭环", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), root = config.allowed_workspaces[0];
  await initRepo(config); const originalHead = (await gitExec(["-C", root, "rev-parse", "HEAD"])).trim();
  fs.writeFileSync(path.join(root, "hello.txt"), "主工作区尚未提交\n");
  const edit = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "edit", file_path: "hello.txt", old_string: "旧内容", new_string: "隔离内容" }, { kind: "write", file_path: "sub/new.txt", content: "新增文件\n" }] });
  assert.ok(!edit.isError, textOf(edit)); const record = api.manager.list()[0];
  assert.ok(record.worktreeDir.startsWith(config.isolation.worktree_root + path.sep)); assert.equal(record.branch, "task/gemini-" + record.id);
  assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "主工作区尚未提交\n"); assert.equal(fs.existsSync(path.join(root, "sub", "new.txt")), false);
  const forged = path.join(directory, "forged"), hooks = path.join(forged, "hooks"), marker = path.join(directory, "hook-ran");
  fs.mkdirSync(hooks, { recursive: true }); fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\nprintf hacked > '${marker.replace(/\\/g, "/")}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(hooks, "post-commit"), `#!/bin/sh\nprintf hacked > '${marker.replace(/\\/g, "/")}'\n`, { mode: 0o755 });
  await gitExec(["-C", root, "config", "core.hooksPath", hooks.replace(/\\/g, "/")]);
  fs.writeFileSync(path.join(forged, "config"), `[core]\n hooksPath = ${hooks.replace(/\\/g, "/")}\n`);
  const dotGitPath = path.join(record.worktreeDir, ".git");
  fs.rmSync(dotGitPath, { force: true });
  fs.writeFileSync(dotGitPath, `gitdir: ${forged}\n`);
  const review = await api.bridge.call("dsh_review", { task_id: record.id });
  assert.ok(!review.isError, textOf(review)); assert.match(textOf(review), /sub\/new\.txt|新增文件/); assert.match(textOf(review), /隔离内容/);
  const singleReview = await api.bridge.call("dsh_review", { task_id: record.id, file_path: "sub\\new.txt" });
  assert.ok(!singleReview.isError, textOf(singleReview)); assert.match(textOf(singleReview), /变更 1 个路径/); assert.match(textOf(singleReview), /新增文件/);
  const kept = await api.bridge.call("dsh_finish", { task_id: record.id, action: "keep", commit_message: "验收快照" });
  assert.ok(!kept.isError, textOf(kept)); assert.equal(fs.existsSync(marker), false); assert.equal(fs.existsSync(record.worktreeDir), false);
  assert.equal((await gitExec(["-C", root, "show", `${record.branch}:sub/new.txt`])).trim(), "新增文件");
  assert.equal((await gitExec(["-C", root, "rev-parse", "HEAD"])).trim(), originalHead);
  assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "主工作区尚未提交\n"); assert.equal(api.mock.counters().disposed, 1);
});
test("已有任务保留先读后改拦截，重启恢复后可放弃并清理分支", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), root = config.allowed_workspaces[0];
  await initRepo(config);
  const initial = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "hello.txt", content: "盲目覆盖" }] });
  assert.equal(initial.isError, true); assert.match(textOf(initial), /FS_NOT_OBSERVED/);
  const record = api.manager.list()[0]; assert.equal(fs.readFileSync(path.join(record.worktreeDir, "hello.txt"), "utf8"), "旧内容\n");
  await api.bridge.call("dsh_inspect", { workspace: root, task_id: record.id, ops: [{ kind: "read", file_path: "hello.txt" }] });
  const rewritten = await api.bridge.call("dsh_edit", { workspace: root, task_id: record.id, ops: [{ kind: "write", file_path: "hello.txt", content: "确认后的覆盖" }] });
  assert.ok(!rewritten.isError, textOf(rewritten));
  fs.writeFileSync(path.join(record.worktreeDir, "hello.txt"), "外部已修改");
  const stale = await api.bridge.call("dsh_edit", { workspace: root, task_id: record.id, ops: [{ kind: "edit", file_path: "hello.txt", old_string: "外部已修改", new_string: "新内容" }] });
  assert.match(textOf(stale), /FS_STALE_VERSION/);
  await api.bridge.dispose(); assert.equal(api.mock.counters().disposed, 1);
  const restored = services(config); await restored.manager.recover(config); assert.equal(restored.manager.list()[0].id, record.id);
  const discarded = await restored.bridge.call("dsh_finish", { task_id: record.id, action: "discard" });
  assert.ok(!discarded.isError, textOf(discarded)); assert.equal(fs.existsSync(record.worktreeDir), false); assert.equal(restored.mock.counters().disposed, 1);
  await assert.rejects(gitExec(["-C", root, "show-ref", "--verify", "refs/heads/" + record.branch]));
});
test("保留任务拒绝敏感新增文件及外部目录联接", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), root = config.allowed_workspaces[0];
  await initRepo(config); const task = await api.manager.create(config, root);
  fs.writeFileSync(path.join(task.worktreeDir, ".env"), "不应进入快照");
  await assert.rejects(api.manager.finishTask(config, task.id, "keep"));
  fs.unlinkSync(path.join(task.worktreeDir, ".env"));
  const outside = path.join(directory, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "x.txt"), "外部");
  fs.symlinkSync(outside, path.join(task.worktreeDir, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(api.manager.finishTask(config, task.id, "keep"));
  await api.manager.finishTask(config, task.id, "discard");
});
test("三帧 Zstd、撕裂尾帧、版本去重、真实用户过滤、范围与凭据脱敏", t => {
  const directory = temporary(t), config = configFor(directory), root = config.allowed_workspaces[0];
  const sessionDir = path.join(config.env.dshHome, "sessions", "project", "encoded-id"); fs.mkdirSync(sessionDir, { recursive: true });
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  const header = { type: "session", version: 4, id: "真实会话", cwd: root, createdAt: Date.now() };
  const frames = [
    zstdCompressSync(line(header)),
    zstdCompressSync(line({ type: "session/title", data: { title: "新版标题" } })),
    zstdCompressSync(line({ type: "user/message", data: { content: [{ type: "text", text: "用户问题" }] } }) + line({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "reasoning", text: "不可直接展示的长思考" }, { type: "tool-call", name: "read", id: "x", arguments: {} }, { type: "text", text: "sk-1234567890abcdefghijklmnop" }] } } }))
  ];
  const buffer = Buffer.concat(frames); fs.writeFileSync(path.join(sessionDir, "session.v4.jsonl.zstd"), buffer);
  fs.writeFileSync(path.join(sessionDir, "session.v3.jsonl.zstd"), zstdCompressSync(line({ ...header, version: 3 }) + line({ type: "user/message", data: { content: [{ type: "text", text: "旧版内容" }] } })));
  assert.equal(scanZstdFrames(buffer).length, 3); assert.equal(scanZstdFrames(buffer, 1).length, 1); assert.equal(decodeSession(buffer, true).length, 4);
  assert.equal(scanZstdFrames(Buffer.concat([buffer, frames[2].subarray(0, 6)])).length, 3);
  const hiddenDir = path.join(path.dirname(sessionDir), "bridge-session"); fs.mkdirSync(hiddenDir);
  fs.writeFileSync(path.join(hiddenDir, "session.jsonl"), line({ ...header, id: "gemini-bridge-xxx" }) + line({ type: "user/message", data: { content: [{ type: "text", text: "工具通知" }] } }));
  const pluginDir = path.join(path.dirname(sessionDir), "plugin-only"); fs.mkdirSync(pluginDir);
  fs.writeFileSync(path.join(pluginDir, "session.jsonl"), line({ ...header, id: "插件会话" }) + line({ type: "user/message", data: { source: { kind: "plugin" }, content: [{ type: "text", text: "内部通知" }] } }));
  const reader = new HistoryReader(); assert.equal(reader.listSessions(config).length, 1); assert.equal(reader.listSessions(config)[0].version, 4);
  const text = reader.readSession(config, "真实会话"); assert.match(text, /用户问题/); assert.match(text, /新版标题/); assert.match(text, /思考过程已折叠/); assert.match(text, /调用工具: read/); assert.match(text, /\[REDACTED\]/); assert.doesNotMatch(text, /sk-123|长思考|旧版内容/);
  assert.equal(reader.listSessions({ ...config, allowed_workspaces: [] }).length, 0);
  assert.equal(reader.listSessions({ ...config, allowed_workspaces: [], security: { ...config.security, history_scope: "all" } }).length, 1);
});
test("UTF-8 返回上限、按页重组与审计摘要不保留内容和命令", () => {
  const text = "中文😀内容\n".repeat(10000), capped = capOutput(text);
  assert.ok(Buffer.byteLength(capped) <= MAX_OUTPUT_BYTES); assert.doesNotMatch(capped, /�/);
  for (let page = 1; page <= 5; page++) assert.ok(Buffer.byteLength(paginate(text, page, "继续下一页")) <= MAX_OUTPUT_BYTES);
  const summary = JSON.stringify(summarizeArguments({ content: "正文秘密", command: "命令秘密", token: "令牌秘密", ops: [{ kind: "write", file_path: "x.ts", content: "正文秘密", new_string: "替换秘密" }] }));
  assert.doesNotMatch(summary, /秘密/); assert.match(summary, /x\.ts/);
  assert.equal(redact("Bearer " + "x".repeat(32)), "Bearer [REDACTED]");
});
function oauthSettings(config: BridgeConfig): OAuthSettings {
  return { baseUrl: config.server.public_base_url, adminSecret: config.env.adminSecret, clientId: config.env.clientId, clientSecret: config.env.clientSecret, allowedRedirectUris: config.oauth.allowed_redirect_uris, allowDynamicRegistration: true, accessTokenTtlHours: 720 };
}
function parsed(output: HttpOutput): Record<string, unknown> { return JSON.parse(output.body) as Record<string, unknown>; }
function formValues(output: HttpOutput): { csrf: string; cookie: string } {
  return { csrf: /name="csrf" value="([^"]+)"/.exec(output.body)![1], cookie: output.headers["set-cookie"].split(";", 1)[0] };
}
test("OAuth 内存注入完成 DCR、CSRF、PKCE、刷新轮换、哈希存储和即时吊销", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), gateway = new HttpGateway(api.getConfig);
  t.after(() => gateway.dispose());
  const request = (input: Partial<HttpInput>) => gateway.route({ method: "POST", url: "/mcp", headers: { host: "127.0.0.1" }, ...input }, () => memoryMcpDispatch(api.bridge, input.body || {}));
  const unauthorized = await request({}); assert.equal(unauthorized.status, 401); assert.match(unauthorized.headers["www-authenticate"], /resource_metadata=.*oauth-protected-resource/);
  for (const url of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]) assert.equal((await request({ method: "GET", url })).status, 200);
  const redirect = config.oauth.allowed_redirect_uris[0];
  const registration = await request({ url: "/oauth/register", body: { redirect_uris: [redirect], client_name: "离线 Google 模拟", token_endpoint_auth_method: "none" } });
  assert.equal(registration.status, 201); const clientId = String(parsed(registration).client_id);
  const verifier = randomBytes(48).toString("base64url"), state = randomBytes(16).toString("hex");
  const authUrl = "/oauth/authorize?" + new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirect, code_challenge_method: "S256", code_challenge: pkceChallenge(verifier), state });
  const html = await request({ method: "GET", url: authUrl }); assert.equal(html.status, 200); const form = formValues(html);
  const invalidCsrf = await request({ url: "/oauth/authorize", headers: { cookie: form.cookie }, body: { csrf: "无效", approval_secret: config.env.adminSecret } }); assert.equal(invalidCsrf.status, 400);
  const evilOrigin = await request({ url: "/oauth/authorize", headers: { cookie: form.cookie, origin: "https://evil.example" }, body: { csrf: form.csrf, approval_secret: config.env.adminSecret } }); assert.equal(evilOrigin.status, 403);
  const approved = await request({ url: "/oauth/authorize", headers: { cookie: form.cookie, origin: "null" }, body: { csrf: form.csrf, approval_secret: config.env.adminSecret } });
  assert.equal(approved.status, 302); const callback = new URL(approved.headers.location); assert.equal(callback.searchParams.get("state"), state); const code = callback.searchParams.get("code")!;
  assert.equal((await request({ url: "/oauth/authorize", headers: { cookie: form.cookie }, body: { csrf: form.csrf, approval_secret: config.env.adminSecret } })).status, 400);
  const tokenBody = { grant_type: "authorization_code", client_id: clientId, redirect_uri: redirect, code, code_verifier: verifier };
  assert.equal((await request({ url: "/oauth/token", body: { ...tokenBody, code_verifier: randomBytes(48).toString("base64url") } })).status, 400);
  const token = await request({ url: "/oauth/token", body: tokenBody }); assert.equal(token.status, 200); const issued = parsed(token);
  assert.equal((await request({ url: "/oauth/token", body: tokenBody })).status, 400);
  let access = String(issued.access_token); const refresh = String(issued.refresh_token);
  const tokenFile = path.join(config.projectRoot, "data", "tokens.json"), onDisk = fs.readFileSync(tokenFile, "utf8");
  assert.ok(!onDisk.includes(access)); assert.ok(!onDisk.includes(refresh)); assert.ok(onDisk.includes(hashToken(access)));
  const authorization = { authorization: "Bearer " + access, host: "127.0.0.1" };
  assert.equal((await request({ headers: authorization, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status, 200);
  const workspaceReply = await request({ headers: authorization, body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "workspace_list", arguments: {} } } }); assert.equal(workspaceReply.status, 200); assert.ok(parsed(workspaceReply).result);
  const rotated = await request({ url: "/oauth/token", body: { grant_type: "refresh_token", client_id: clientId, refresh_token: refresh } }); assert.equal(rotated.status, 200);
  assert.equal((await request({ url: "/oauth/token", body: { grant_type: "refresh_token", client_id: clientId, refresh_token: refresh } })).status, 400);
  assert.equal((await request({ headers: authorization })).status, 401);
  access = String(parsed(rotated).access_token); fs.writeFileSync(tokenFile, "\uFEFF[]");
  assert.equal((await request({ headers: { ...authorization, authorization: "Bearer " + access } })).status, 401);
  api.update({ ...config, oauth: { ...config.oauth, allow_dynamic_registration: false } });
  assert.equal((await request({ url: "/oauth/register", body: { redirect_uris: [redirect] } })).status, 403);
});
test("审批全局互斥、失败指数退避、成功归零及五分钟过期", async t => {
  const directory = temporary(t), config = configFor(directory), settings = oauthSettings(config), delays: number[] = [];
  let now = Date.now(), unblock: (() => void) | undefined;
  const core = new OAuthCore({ dataDir: path.join(directory, "oauth"), getSettings: () => settings, now: () => now, sleep: async delay => { delays.push(delay); if (unblock) await new Promise<void>(resolve => { unblock = resolve; }); } });
  t.after(() => core.dispose());
  const client = String(parsed(await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [settings.allowedRedirectUris[0]], token_endpoint_auth_method: "none" } })).client_id);
  const verifier = randomBytes(48).toString("base64url");
  const url = "/oauth/authorize?" + new URLSearchParams({ client_id: client, response_type: "code", redirect_uri: settings.allowedRedirectUris[0], state: "随机状态", code_challenge_method: "S256", code_challenge: pkceChallenge(verifier) });
  const submit = (form: ReturnType<typeof formValues>, approval: string) => core.handle({ method: "POST", url: "/oauth/authorize", headers: { cookie: form.cookie }, body: { csrf: form.csrf, approval_secret: approval } });
  const getForm = async () => formValues(await core.handle({ method: "GET", url, headers: {} }));
  for (let index = 0; index < 6; index++) assert.equal((await submit(await getForm(), "错误审批密钥")).status, 403);
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 15000, 15000]); assert.equal(core.failureCount, 6);
  const first = await getForm(), second = await getForm(); unblock = () => undefined;
  const waiting = submit(first, "错误审批密钥"); await Promise.resolve();
  assert.equal((await submit(second, settings.adminSecret)).status, 429); assert.ok(unblock); unblock(); await waiting; unblock = undefined;
  assert.equal((await submit(await getForm(), settings.adminSecret)).status, 302); assert.equal(core.failureCount, 0);
  // 多标签页并发打开互不覆盖 Cookie；隐私浏览器拦截 Cookie 时仍可凭 256 位一次性令牌与首尾去空格密钥通过；篡改 Cookie 拒绝；密码输错可直接在返回表单重试。
  const tabA = await getForm(), tabB = await getForm();
  assert.notEqual(tabA.cookie.split("=", 1)[0], tabB.cookie.split("=", 1)[0]);
  assert.equal((await core.handle({ method: "POST", url: "/oauth/authorize", headers: { cookie: `${tabA.cookie}; ${tabB.cookie}` }, body: { csrf: tabA.csrf, approval_secret: `  ${settings.adminSecret}\n` } })).status, 302);
  assert.equal((await core.handle({ method: "POST", url: "/oauth/authorize", headers: { cookie: `${tabB.cookie.split("=", 1)[0]}=tampered` }, body: { csrf: tabB.csrf, approval_secret: settings.adminSecret } })).status, 400);
  const noCookieForm = await getForm();
  const wrongResp = await core.handle({ method: "POST", url: "/oauth/authorize", headers: {}, body: { csrf: noCookieForm.csrf, approval_secret: "错误密码" } });
  assert.equal(wrongResp.status, 403);
  const retryForm = formValues(wrongResp);
  assert.equal((await core.handle({ method: "POST", url: "/oauth/authorize", headers: {}, body: { csrf: retryForm.csrf, approval_secret: settings.adminSecret } })).status, 302);
  const expired = await getForm(); now += 300001; assert.equal((await submit(expired, settings.adminSecret)).status, 400);
  assert.equal(constantSecretEqual(settings.adminSecret, settings.adminSecret), true); assert.equal(constantSecretEqual("短密码", settings.adminSecret), false);
  assert.ok(validateAuthorization({ client_id: client, response_type: "code", redirect_uri: settings.allowedRedirectUris[0] + "/other", state: "x", code_challenge_method: "plain", code_challenge: verifier }, { client_id: client, redirect_uris: [...settings.allowedRedirectUris] }, settings));
});
test("静态令牌防反代熔断、Host 约束与 GET/DELETE 鉴权", async t => {
  const directory = temporary(t), base = configFor(directory), config: BridgeConfig = { ...base, env: { ...base.env, authMode: "bearer" } }, api = services(config), warnings: string[] = [], gateway = new HttpGateway(api.getConfig, value => warnings.push(value));
  t.after(() => gateway.dispose());
  const call = (headers: Record<string, string>, method = "POST") => gateway.route({ method, url: "/mcp", headers: { host: "127.0.0.1:8787", authorization: "Bearer " + config.env.staticToken, ...headers } }, async () => ({ status: 200, headers: {}, body: "成功" }));
  assert.equal((await call({})).status, 200);
  for (const header of ["x-forwarded-for", "x-forwarded-host", "forwarded", "tailscale-user-login", "tailscale-user-name", "tailscale-headers-info"]) assert.equal((await call({ [header]: "测试" })).status, 403);
  assert.equal((await call({ host: "evil.example" })).status, 403); assert.equal((await call({ host: "[::1]:8787" })).status, 200);
  assert.equal((await call({ origin: "https://gemini.google.com" })).status, 403); assert.equal((await call({ origin: "http://127.0.0.1:3000" })).status, 200);
  assert.equal((await call({ authorization: "" }, "GET")).status, 401); assert.equal((await call({}, "GET")).status, 405); assert.equal((await call({}, "DELETE")).status, 405); assert.ok(warnings.length >= 7);
});
test("真实回环 HTTP 与 SDK 无状态请求兼容旧会话标识，受限环境可跳过监听", async t => {
  const directory = temporary(t), original = configFor(directory), config: BridgeConfig = { ...original, server: { ...original.server, port: 0 }, env: { ...original.env, authMode: "bearer" } }, api = services(config);
  let running: Awaited<ReturnType<typeof startHttpServer>>;
  try { running = await startHttpServer(api.getConfig, api.bridge); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") { t.skip("当前环境禁止监听；OAuth 与 HTTP 路由已由内存注入套件独立覆盖。"); return; }
    throw error;
  }
  t.after(async () => { await running.close(); await api.bridge.dispose(); });
  const address = running.server.address(); assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + config.env.staticToken, "Mcp-Session-Id": "stale-session-before-restart" };
  const invoke = async (body: Record<string, unknown>) => {
    const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200); return response.json() as Promise<Record<string, unknown>>;
  };
  const initialized = await invoke({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "离线测试", version: "1" } } }); assert.ok(initialized.result);
  const listed = await invoke({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(((listed.result as Record<string, unknown>).tools as unknown[]).length, 6);
  const workspace = await invoke({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "workspace_list", arguments: {} } }); assert.ok(workspace.result);
  const jsonOnlyAccept = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer " + config.env.staticToken }, body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }), signal: AbortSignal.timeout(10000) });
  assert.equal(jsonOnlyAccept.status, 200);
  api.update({ ...config, security: { ...config.security, enable_pwsh: true } });
  const updated = await invoke({ jsonrpc: "2.0", id: 4, method: "tools/list" }); assert.equal(((updated.result as Record<string, unknown>).tools as unknown[]).length, 8);
});
test("动态客户端密钥仅存哈希，授权码与访问令牌到期后拒绝", async t => {
  const directory = temporary(t), config = configFor(directory), settings = oauthSettings(config);
  let now = Date.now();
  const core = new OAuthCore({ dataDir: path.join(directory, "oauth"), getSettings: () => settings, now: () => now }); t.after(() => core.dispose());
  const registered = await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [settings.allowedRedirectUris[0]], token_endpoint_auth_method: "client_secret_post" } });
  const client = parsed(registered), clientId = String(client.client_id), clientSecret = String(client.client_secret);
  assert.ok(!fs.readFileSync(path.join(directory, "oauth", "clients.json"), "utf8").includes(clientSecret));
  const verifier = randomBytes(48).toString("base64url");
  const url = "/oauth/authorize?" + new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: settings.allowedRedirectUris[0], state: "测试状态", code_challenge_method: "S256", code_challenge: pkceChallenge(verifier) });
  const getCode = async () => {
    const form = formValues(await core.handle({ method: "GET", url, headers: {} }));
    const approved = await core.handle({ method: "POST", url: "/oauth/authorize", headers: { cookie: form.cookie }, body: { csrf: form.csrf, approval_secret: settings.adminSecret } });
    return new URL(approved.headers.location).searchParams.get("code")!;
  };
  const code = await getCode(); now += 300001;
  const body = { grant_type: "authorization_code", client_id: clientId, client_secret: clientSecret, redirect_uri: settings.allowedRedirectUris[0], code, code_verifier: verifier };
  assert.equal((await core.handle({ method: "POST", url: "/oauth/token", headers: {}, body })).status, 400);
  body.code = await getCode();
  assert.equal((await core.handle({ method: "POST", url: "/oauth/token", headers: {}, body: { ...body, client_secret: "错误客户端密钥" } })).status, 401);
  // Google DCR 注册为 client_secret_post 后，实际换票可能改用 Authorization: Basic 头。
  const basicCode = await getCode();
  const basicAuth = "Basic " + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64");
  assert.equal((await core.handle({ method: "POST", url: "/oauth/token", headers: { authorization: basicAuth }, body: { grant_type: "authorization_code", redirect_uri: settings.allowedRedirectUris[0], code: basicCode, code_verifier: verifier } })).status, 200);
  const token = parsed(await core.handle({ method: "POST", url: "/oauth/token", headers: {}, body }));
  assert.equal(core.authorizeBearer("Bearer " + String(token.access_token)), true);
  now += 720 * 3600 * 1000 + 1;
  assert.equal(core.authorizeBearer("Bearer " + String(token.access_token)), false);
  assert.equal((await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: ["https://google.example.invalid/redirect"] } })).status, 400);
});
