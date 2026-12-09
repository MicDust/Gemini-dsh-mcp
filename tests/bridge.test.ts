import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import type { AgentHandle, BridgeConfig, DshAgent, DshContext, DshToolResult, JobSnapshot } from "../src/types.js";
import { ConfigLoader, assertFileAllowed, assertStoreRoot, isBlockedFilePath, isForbiddenWorkspacePath, requireWorkspace, requireWritable, workspaceAccess, resolveContainedPath, sanitizeSearchOutput } from "../src/config_loader.js";
import { MAX_OUTPUT_BYTES, atomicJson, capOutput, paginate, redact } from "../src/common.js";
import { gitExec, probeGit, type InPlaceTask, WorktreeManager } from "../src/worktree_manager.js";
import { prepareInPlaceWrite, reconcilePending, type BackupManifest } from "../src/in_place_backup.js";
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
    allowed_workspaces: [repo], writable_workspaces: [repo], readonly_workspaces: [], security: { blocked_file_patterns: [], history_scope: "allowed_only", enable_pwsh: false },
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
function services(config: BridgeConfig, configError: () => string | undefined = () => undefined) {
  const mock = mockContext(); let current = config;
  const manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(mock.ctx, manager, () => current, configError);
  return { mock, manager, bridge, getConfig: () => current, update: (next: BridgeConfig) => { current = next; } };
}
function textOf(reply: { content: Array<{ text: string }> }): string { return reply.content.map(block => block.text).join("\n"); }
function configYaml(config: BridgeConfig, groups: string): string {
  return `server: ${JSON.stringify(config.server)}\nallowed_workspaces:\n${groups}\nsecurity:\n  blocked_file_patterns: []\n  history_scope: allowed_only\n  enable_pwsh: false\nisolation: ${JSON.stringify(config.isolation)}\noauth: ${JSON.stringify(config.oauth)}\n`;
}
function loaderFixture(config: BridgeConfig, groups: string) {
  fs.writeFileSync(config.configPath, configYaml(config, groups));
  // 仅在测试临时目录生成虚构凭据，与真实桥接环境完全隔离。
  fs.writeFileSync(path.join(config.projectRoot, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=离线测试\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`);
  const warnings: string[] = [], loader = new ConfigLoader(config.projectRoot, message => warnings.push(message));
  return { loader, warnings, set: (next: string) => fs.writeFileSync(config.configPath, configYaml(config, next)) };
}
function inPlace(task: ReturnType<WorktreeManager["list"]>[number]): InPlaceTask {
  assert.equal(task.mode, "in-place"); if (task.mode !== "in-place") throw new Error("预期原地任务"); return task;
}
function manifestOf(task: InPlaceTask): BackupManifest { return JSON.parse(fs.readFileSync(path.join(task.backupDir, "manifest.json"), "utf8").replace(/^\uFEFF/, "")) as BackupManifest; }
async function editOk(api: ReturnType<typeof services>, root: string, ops: Array<Record<string, unknown>>, taskId?: string) {
  const reply = await api.bridge.call("dsh_edit", { workspace: root, ...(taskId ? { task_id: taskId } : {}), ops });
  assert.ok(!reply.isError, textOf(reply)); return reply;
}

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
  for (const invalid of [config.projectRoot, path.join(root, "backups"), path.dirname(root), "bad:stream"]) assert.throws(() => assertStoreRoot(config, invalid), { code: "WORKTREE_INVALID" });
  assert.equal(assertStoreRoot(config), config.isolation.worktree_root);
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
  const configured = configYaml(config, `  read_write: [${JSON.stringify(config.allowed_workspaces[0])}]\n  read_only: []`);
  fs.writeFileSync(path.join(root, "config.yaml"), configured);
  fs.writeFileSync(path.join(root, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=测试客户端\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`);
  const warnings: string[] = [], loader = new ConfigLoader(root, message => warnings.push(message)), first = loader.getConfigSnapshot();
  assert.ok(Object.isFrozen(first)); assert.ok(Object.isFrozen(first.allowed_workspaces));
  fs.writeFileSync(path.join(root, "config.yaml"), configured.replace("enable_pwsh: false", "enable_pwsh: true"));
  const second = loader.getConfigSnapshot(); assert.equal(second.security.enable_pwsh, true);
  fs.writeFileSync(path.join(root, "config.yaml"), "security: [\n");
  assert.equal(loader.getConfigSnapshot(), second); assert.equal(warnings.length, 1); assert.ok(loader.lastError());
  assert.equal(loader.getConfigSnapshot(), second); assert.equal(warnings.length, 1);
  fs.writeFileSync(path.join(root, "config.yaml"), configured);
  assert.equal(loader.getConfigSnapshot().security.enable_pwsh, false); assert.equal(loader.lastError(), undefined);
  const valid = loader.getConfigSnapshot();
  fs.writeFileSync(path.join(root, "config.yaml"), configured);
  fs.writeFileSync(path.join(root, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=测试客户端\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\nDSH_HOME=C:/temp\n`);
  assert.equal(loader.getConfigSnapshot(), valid); assert.equal(warnings.length, 2);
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
  assert.equal(record.mode, "worktree"); if (record.mode !== "worktree") throw new Error("预期 Git 任务");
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
  const record = api.manager.list()[0]; assert.equal(record.mode, "worktree"); if (record.mode !== "worktree") throw new Error("预期 Git 任务");
  assert.equal(fs.readFileSync(path.join(record.worktreeDir, "hello.txt"), "utf8"), "旧内容\n");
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
  assert.equal(task.mode, "worktree"); if (task.mode !== "worktree") throw new Error("预期 Git 任务");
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
test("两档配置解析、空子键、旧数组降级及重复路径只读优先", t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], fixture = loaderFixture(config, `  read_write: [${JSON.stringify(root)}]\n  read_only:`);
  const first = fixture.loader.getConfigSnapshot();
  assert.deepEqual(first.writable_workspaces, [fs.realpathSync.native(root)]); assert.deepEqual(first.readonly_workspaces, []);
  assert.ok(Object.isFrozen(first.writable_workspaces)); assert.ok(Object.isFrozen(first.readonly_workspaces));
  fixture.set("  read_write: null");
  assert.deepEqual(fixture.loader.getConfigSnapshot().allowed_workspaces, []);
  fixture.set(`  read_only: [${JSON.stringify(root)}, ${JSON.stringify(root)}]`);
  assert.equal(fixture.loader.getConfigSnapshot().allowed_workspaces.length, 1);
  fixture.set(`  read_write: [${JSON.stringify(root)}]\n  read_only: [${JSON.stringify(root)}]`);
  const overlap = fixture.loader.getConfigSnapshot();
  assert.deepEqual(overlap.writable_workspaces, []); assert.equal(overlap.readonly_workspaces?.length, 1); assert.match(fixture.warnings.join("\n"), /只读优先/);
  fixture.set(`  - ${JSON.stringify(root)}`);
  const legacy = fixture.loader.getConfigSnapshot(); assert.deepEqual(legacy.writable_workspaces, []); assert.equal(workspaceAccess(legacy, root), "read-only");
  const count = fixture.warnings.length; fixture.loader.getConfigSnapshot(); assert.equal(fixture.warnings.length, count); assert.match(fixture.warnings.join("\n"), /旧数组/);
});
test("嵌套目录最长匹配、同长只读优先与旧测试对象兼容", async t => {
  const config = configFor(temporary(t)), root = fs.realpathSync.native(config.allowed_workspaces[0]), child = path.join(root, "readonly"); fs.mkdirSync(child);
  const fixture = loaderFixture(config, `  read_write: [${JSON.stringify(root)}]\n  read_only: [${JSON.stringify(child)}]`), parsed = fixture.loader.getConfigSnapshot();
  assert.equal(workspaceAccess(parsed, path.join(child, "missing.txt")), "read-only");
  assert.throws(() => requireWritable(parsed, path.join(child, "missing.txt")), { code: "WORKSPACE_READ_ONLY" });
  assert.equal(workspaceAccess(parsed, path.join(root, "new.txt")), "read-write");
  const api = services(parsed);
  assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "readonly/new.txt", content: "禁止" }] })), /WORKSPACE_READ_ONLY/);
  assert.equal(api.manager.list().length, 0);
  fixture.set(`  read_only: [${JSON.stringify(root)}]\n  read_write: [${JSON.stringify(child)}]`);
  assert.equal(workspaceAccess(fixture.loader.getConfigSnapshot(), path.join(child, "new.txt")), "read-write");
  const fallback = { ...config, readonly_workspaces: undefined, allowed_workspaces: [root, child], writable_workspaces: [root] };
  assert.equal(workspaceAccess(fallback, child), "read-only"); assert.equal(workspaceAccess(fallback, path.join(root, "other")), "read-write");
  assert.equal(workspaceAccess({ ...config, readonly_workspaces: [root] }, root), "read-only");
  assert.equal(workspaceAccess(config, path.join(path.dirname(root), "unlisted")), undefined);
  const reverse = services(fixture.loader.getConfigSnapshot());
  await editOk(reverse, child, [{ kind: "write", file_path: "allowed.txt", content: "子目录显式可写" }]);
  await reverse.manager.finishTask(reverse.getConfig(), reverse.manager.list()[0].id, "discard");
  // 同一最长匹配规则也必须作用于已存在的 Worktree 映射目标。
  const gitConfig = configFor(temporary(t)), gitRoot = gitConfig.allowed_workspaces[0]; await initRepo(gitConfig);
  const gitApi = services(gitConfig), task = await gitApi.manager.create(gitConfig, gitRoot);
  const ref = path.join(gitRoot, "reference"); fs.mkdirSync(ref);
  gitApi.update({ ...gitConfig, allowed_workspaces: [gitRoot, ref], readonly_workspaces: [ref] });
  assert.match(textOf(await gitApi.bridge.call("dsh_edit", { workspace: gitRoot, task_id: task.id, ops: [{ kind: "write", file_path: "reference/new.txt", content: "禁止" }] })), /WORKSPACE_READ_ONLY/);
  await gitApi.manager.finishTask(gitApi.getConfig(), task.id, "discard");
});
test("配置损坏触发写熔断而读取照常，修复后立即恢复", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0]; fs.writeFileSync(path.join(root, "hello.txt"), "可读");
  const fixture = loaderFixture(config, `  read_write: [${JSON.stringify(root)}]`), mock = mockContext();
  const manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data", "tasks.json")), bridge = new ToolBridge(mock.ctx, manager, fixture.loader.getConfigSnapshot, fixture.loader.lastError);
  fs.writeFileSync(config.configPath, "allowed_workspaces: [\n");
  const edit = await bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "new.txt", content: "禁止" }] });
  assert.match(textOf(edit), /CONFIG_STALE_WRITE_BLOCKED/); assert.equal(manager.list().length, 0);
  assert.match(textOf(await bridge.call("dsh_pwsh", { task_id: randomUUID(), command: "Get-Date", description: "熔断" })), /CONFIG_STALE_WRITE_BLOCKED/);
  assert.ok(!(await bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "hello.txt" }] })).isError);
  assert.match(textOf(await bridge.call("workspace_list", {})), /config_warning/); assert.ok(fixture.loader.lastError());
  fixture.set(`  read_write: [${JSON.stringify(root)}]\n  read_only: []`);
  assert.ok(!(await bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "new.txt", content: "恢复" }] })).isError);
  assert.equal(fixture.loader.lastError(), undefined); await manager.finishTask(fixture.loader.getConfigSnapshot(), manager.list()[0].id, "discard");
});
test("只读 Git 仓库与普通目录拒绝编辑且不创建任务或分支，读取正常", async t => {
  for (const git of [false, true]) {
    const config = configFor(temporary(t)), root = config.allowed_workspaces[0];
    if (git) await initRepo(config); else fs.writeFileSync(path.join(root, "hello.txt"), "普通文件");
    const readonly = { ...config, writable_workspaces: [], readonly_workspaces: [root] }, api = services(readonly);
    const before = git ? await gitExec(["-C", root, "branch", "--list"]) : "";
    assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "x.txt", content: "禁止" }] })), /WORKSPACE_READ_ONLY/);
    assert.equal(api.manager.list().length, 0); assert.equal(api.mock.counters().created, 0);
    if (git) assert.equal(await gitExec(["-C", root, "branch", "--list"]), before);
    assert.ok(!(await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "hello.txt" }] })).isError);
  }
});
test("Git 状态自动分流：普通目录、无提交仓库、仓库子目录和损坏元数据", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  assert.equal((await probeGit(root)).kind, "none");
  await gitExec(["init", root]); assert.equal((await probeGit(root)).kind, "unborn");
  const task = await api.manager.create(config, root); assert.equal(task.mode, "in-place"); await api.manager.finishTask(config, task.id, "keep");
  await initRepo(config); assert.equal((await probeGit(root)).kind, "root");
  const child = path.join(root, "sub"); fs.mkdirSync(child); assert.equal((await probeGit(child)).kind, "inside");
  assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: child, ops: [{ kind: "write", file_path: "x.txt", content: "禁止" }] })), /GIT_ROOT_REQUIRED/);
  const brokenConfig = configFor(temporary(t)), broken = brokenConfig.allowed_workspaces[0], brokenApi = services(brokenConfig);
  fs.writeFileSync(path.join(broken, ".git"), "gitdir: missing-metadata\n");
  assert.equal((await probeGit(broken)).kind, "unknown");
  assert.match(textOf(await brokenApi.bridge.call("dsh_edit", { workspace: broken, ops: [{ kind: "write", file_path: "x.txt", content: "禁止" }] })), /GIT_STATE_UNKNOWN/);
  assert.equal(brokenApi.manager.list().length, 0);
});
test("原地工作区禁止绕过嵌套已提交仓库，异常 HEAD 不降级原地模式", async t => {
  const directory = temporary(t), config = configFor(directory), root = config.allowed_workspaces[0], api = services(config), nested = path.join(root, "nested"); fs.mkdirSync(nested);
  await initRepo({ ...config, allowed_workspaces: [nested], writable_workspaces: [nested] });
  const reply = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "nested/x.txt", content: "禁止" }] });
  assert.match(textOf(reply), /GIT_ROOT_REQUIRED/); assert.equal(fs.existsSync(path.join(nested, "x.txt")), false);
  const task = inPlace(api.manager.list()[0]); assert.equal(manifestOf(task).entries.length, 0); await api.manager.finishTask(config, task.id, "keep");
  await gitExec(["-C", nested, "symbolic-ref", "HEAD", "refs/heads/not-born"]);
  assert.equal((await probeGit(nested)).kind, "unknown");
  const sub = path.join(nested, "sub"); fs.mkdirSync(sub); assert.equal((await probeGit(sub)).kind, "inside");
});
test("原地 discard 精确恢复 BOM 与 CRLF、多次改动仅备份一次并清理新建空目录", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), file = path.join(root, "hello.txt"), original = Buffer.from("\uFEFF第一行\r\n第二行\r\n");
  fs.writeFileSync(file, original); fs.mkdirSync(path.join(root, "existing-empty"));
  const first = await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "第一行", new_string: "初改" }, { kind: "write", file_path: "new/deep/new.txt", content: "新建" }, { kind: "write", file_path: "existing-empty/new.txt", content: "临时" }]);
  const task = inPlace(api.manager.list()[0]); assert.match(textOf(first), /task_id:|原地修改/);
  await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "初改", new_string: "再改" }], task.id);
  const manifest = manifestOf(task); assert.equal(manifest.entries.length, 3); assert.equal(manifest.nextBlobSeq, 2); assert.equal(fs.readdirSync(path.join(task.backupDir, "blobs")).length, 1);
  const saved = manifest.entries.find(entry => entry.path === "hello.txt")!.original!;
  assert.deepEqual(fs.readFileSync(path.join(task.backupDir, saved.blob)), original);
  const done = await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" }); assert.ok(!done.isError, textOf(done));
  assert.deepEqual(fs.readFileSync(file), original); assert.equal(fs.existsSync(path.join(root, "new")), false); assert.equal(fs.existsSync(path.join(root, "existing-empty", "new.txt")), false);
  assert.equal(fs.existsSync(path.join(root, "existing-empty")), true); assert.equal(fs.existsSync(task.backupDir), false); assert.equal(api.mock.counters().disposed, 1);
});
test("原地 keep 保留改动并清理备份，忽略提交说明且禁止重复收尾", async t => {
  const config = configFor(temporary(t)), api = services(config), root = config.allowed_workspaces[0];
  await editOk(api, root, [{ kind: "write", file_path: "new.txt", content: "保留内容" }]); const task = inPlace(api.manager.list()[0]);
  const reply = await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep", commit_message: "不适用" });
  assert.ok(!reply.isError, textOf(reply)); assert.match(textOf(reply), /已忽略 commit_message/); assert.equal(fs.existsSync(task.backupDir), false);
  assert.equal(fs.readFileSync(path.join(root, "new.txt"), "utf8"), "保留内容"); assert.equal(api.manager.list()[0].state, "kept");
  assert.match(textOf(await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep" })), /TASK_NOT_ACTIVE/);
});
test("原地先读后改、首次失败清理条目、版本失效及持久 tainted", async t => {
  const config = configFor(temporary(t)), api = services(config), root = config.allowed_workspaces[0], file = path.join(root, "hello.txt"); fs.writeFileSync(file, "原始");
  const failed = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "hello.txt", content: "盲写" }] });
  assert.match(textOf(failed), /FS_NOT_OBSERVED/); const task = inPlace(api.manager.list()[0]); assert.match(textOf(failed), new RegExp(task.id));
  assert.equal(manifestOf(task).entries.length, 0); assert.equal(fs.readdirSync(path.join(task.backupDir, "blobs")).length, 0);
  const failedNew = await prepareInPlaceWrite(task, config, "temporary/deep/new.txt"); fs.mkdirSync(path.dirname(failedNew.file), { recursive: true }); failedNew.settle(false);
  assert.equal(fs.existsSync(path.join(root, "temporary")), false); assert.equal(manifestOf(task).entries.length, 0);
  await api.bridge.call("dsh_inspect", { workspace: root, task_id: task.id, ops: [{ kind: "read", file_path: "hello.txt" }] });
  await editOk(api, root, [{ kind: "write", file_path: "hello.txt", content: "本任务" }], task.id);
  const unchanged = await prepareInPlaceWrite(task, config, "hello.txt"); unchanged.settle(false);
  assert.equal(manifestOf(task).entries[0].pending, false); assert.equal(manifestOf(task).entries[0].tainted, false);
  fs.writeFileSync(file, "外部改动");
  const stale = await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "edit", file_path: "hello.txt", old_string: "外部", new_string: "重写" }] });
  assert.match(textOf(stale), /FS_STALE_VERSION/); assert.equal(manifestOf(task).entries[0].tainted, true);
  await api.bridge.call("dsh_inspect", { workspace: root, task_id: task.id, ops: [{ kind: "read", file_path: "hello.txt" }] });
  await editOk(api, root, [{ kind: "write", file_path: "hello.txt", content: "重读后修改" }], task.id);
  assert.equal(manifestOf(task).entries[0].tainted, true);
  assert.match(textOf(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })), /DISCARD_CONFLICT/);
  fs.writeFileSync(file, "原始"); assert.ok(!(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })).isError);
});
test("原地 review 展示修改和新建 diff、过滤反斜杠路径、分页且不泄漏备份路径", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); fs.writeFileSync(path.join(root, "hello.txt"), "旧文本\n-- 旧头\n");
  await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "旧文本\n-- 旧头", new_string: "新文本\n++ 新头" }, { kind: "write", file_path: "sub/new.txt", content: "新增内容\n" }, { kind: "write", file_path: "pages.txt", content: "分页内容\n".repeat(5000) }]);
  const task = inPlace(api.manager.list()[0]);
  const modified = textOf(await api.bridge.call("dsh_review", { task_id: task.id, file_path: "hello.txt" }));
  assert.match(modified, /--- a\/hello.txt/); assert.match(modified, /\+新文本/); assert.ok(!modified.includes(task.backupDir)); assert.ok(!modified.includes(root)); assert.doesNotMatch(modified, /blobs\/|0001.bin/);
  assert.match(modified, /--- 旧头/); assert.match(modified, /\+\+\+ 新头/);
  const single = textOf(await api.bridge.call("dsh_review", { task_id: task.id, file_path: process.platform === "win32" ? "SUB\\NEW.TXT" : "sub/new.txt" }));
  assert.match(single, /\+新增内容/); assert.doesNotMatch(single, /hello\.txt|pages\.txt/);
  const page1 = textOf(await api.bridge.call("dsh_review", { task_id: task.id })), page2 = textOf(await api.bridge.call("dsh_review", { task_id: task.id, page: 2 }));
  assert.match(page1, /page=2/); assert.match(page2, /第 2\//); assert.ok(Buffer.byteLength(page1) <= MAX_OUTPUT_BYTES); assert.ok(Buffer.byteLength(page2) <= MAX_OUTPUT_BYTES);
  await api.manager.finishTask(config, task.id, "discard");
});
test("原地 review 二进制与大文件摘要、敏感规则隐藏和外部删除状态", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  fs.writeFileSync(path.join(root, "binary.bin"), Buffer.from([1, 0, 2])); fs.writeFileSync(path.join(root, "large.txt"), "大".repeat(2 * 1024 * 1024)); fs.writeFileSync(path.join(root, "deleted.txt"), "原文件");
  const task = inPlace(await api.manager.create(config, root));
  for (const name of ["binary.bin", "large.txt", "deleted.txt"]) { const guard = await prepareInPlaceWrite(task, config, name); fs.writeFileSync(guard.file, name === "binary.bin" ? Buffer.from([3, 0, 4]) : name === "large.txt" ? "大".repeat(2 * 1024 * 1024) + "改" : "已改"); guard.settle(true); }
  await editOk(api, root, [{ kind: "write", file_path: "hidden.txt", content: "不应泄漏正文" }], task.id);
  fs.unlinkSync(path.join(root, "deleted.txt"));
  const sensitive = { ...config, security: { ...config.security, blocked_file_patterns: ["**/hidden.txt"] } }; api.update(sensitive);
  const review = textOf(await api.bridge.call("dsh_review", { task_id: task.id }));
  for (const expected of [/二进制文件差异/, /大文件差异/, /已隐藏内容/, /外部改动/, /D（/]) assert.match(review, expected);
  assert.doesNotMatch(review, /不应泄漏正文/);
  assert.match(textOf(await api.bridge.call("dsh_review", { task_id: task.id, file_path: "hidden.txt" })), /FILE_BLOCKED/);
  fs.writeFileSync(path.join(root, "deleted.txt"), "原文件");
  await api.manager.finishTask(sensitive, task.id, "discard"); assert.equal(fs.existsSync(path.join(root, "hidden.txt")), false);
});
test("原地路径防护：链接、硬链接、非普通文件及超过备份上限", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), task = inPlace(await api.manager.create(config, root));
  const folder = path.join(root, "real"); fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, "x.txt"), "原文件");
  fs.symlinkSync(folder, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(prepareInPlaceWrite(task, config, "link/x.txt"), { code: "LINK_NOT_ALLOWED" });
  fs.linkSync(path.join(folder, "x.txt"), path.join(root, "hard.txt"));
  await assert.rejects(prepareInPlaceWrite(task, config, "hard.txt"), { code: "HARDLINK_NOT_ALLOWED" });
  await assert.rejects(prepareInPlaceWrite(task, config, "real"), { code: "FILE_NOT_REGULAR" });
  const huge = path.join(root, "huge.bin"), fd = fs.openSync(huge, "w"); try { fs.ftruncateSync(fd, 32 * 1024 * 1024 + 1); } finally { fs.closeSync(fd); }
  await assert.rejects(prepareInPlaceWrite(task, config, "huge.bin"), { code: "BACKUP_TOO_LARGE" });
  assert.equal(manifestOf(task).entries.length, 0); await api.manager.finishTask(config, task.id, "keep");
});
test("discard 全量冲突预检零写入，手工恢复冲突后可重试", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(root, name), "原始");
  await editOk(api, root, ["a.txt", "b.txt"].map(file_path => ({ kind: "edit", file_path, old_string: "原始", new_string: "任务修改" })));
  const task = inPlace(api.manager.list()[0]); fs.writeFileSync(path.join(root, "b.txt"), "外部修改");
  const failed = await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" });
  for (const expected of [/DISCARD_CONFLICT/, /b.txt/, /blobs/]) assert.match(textOf(failed), expected);
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "任务修改"); assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "外部修改"); assert.equal(api.manager.list()[0].cleanupAction, undefined); assert.equal(api.mock.counters().disposed, 0);
  fs.writeFileSync(path.join(root, "b.txt"), "原始"); await api.manager.finishTask(config, task.id, "discard");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "原始"); assert.equal(fs.existsSync(task.backupDir), false);
});
test("discard 检查备份完整性与恢复路径链接，审阅安全隐藏链接内容", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), file = path.join(root, "hello.txt"); fs.writeFileSync(file, "原始");
  await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "原始", new_string: "修改" }]); const task = inPlace(api.manager.list()[0]), entry = manifestOf(task).entries[0], blob = path.join(task.backupDir, entry.original!.blob), bytes = fs.readFileSync(blob);
  fs.writeFileSync(blob, "损坏"); assert.match(textOf(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })), /BACKUP_CORRUPTED/); assert.equal(fs.readFileSync(file, "utf8"), "修改"); fs.writeFileSync(blob, bytes);
  const destination = path.join(root, "elsewhere.txt"); fs.writeFileSync(destination, "不得读取"); fs.unlinkSync(file);
  // 目录联接不依赖 Windows 开发者模式，可覆盖逐段链接防护。
  fs.mkdirSync(path.join(root, "linked")); const guard = await prepareInPlaceWrite(task, config, "linked/new.txt"); fs.writeFileSync(guard.file, "新增"); guard.settle(true);
  fs.rmSync(path.join(root, "linked"), { recursive: true }); fs.mkdirSync(path.join(root, "target")); fs.symlinkSync(path.join(root, "target"), path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  const review = textOf(await api.bridge.call("dsh_review", { task_id: task.id })); assert.match(review, /已隐藏内容/); assert.doesNotMatch(review, /不得读取/);
  assert.match(textOf(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })), /DISCARD_CONFLICT/); assert.equal(api.manager.list()[0].cleanupAction, undefined);
  await api.manager.finishTask(config, task.id, "keep");
});
test("原地任务重启恢复、pending 对账及懒创建 Agent", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  fs.writeFileSync(path.join(root, "same.txt"), "原始未变"); fs.writeFileSync(path.join(root, "changed.txt"), "原始");
  const task = inPlace(await api.manager.create(config, root));
  await prepareInPlaceWrite(task, config, "same.txt"); await prepareInPlaceWrite(task, config, "changed.txt"); fs.writeFileSync(path.join(root, "changed.txt"), "崩溃前写入");
  await api.manager.dispose(); const restored = services(config); await restored.manager.recover(config);
  assert.equal(restored.mock.counters().created, 0); const manifest = manifestOf(task); assert.ok(manifest.entries.every(entry => !entry.pending)); assert.equal(manifest.entries[0].tainted, false); assert.equal(manifest.entries[1].tainted, true);
  await restored.bridge.call("dsh_inspect", { workspace: root, task_id: task.id, ops: [{ kind: "read", file_path: "same.txt" }] }); assert.equal(restored.mock.counters().created, 1);
  assert.match(textOf(await restored.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })), /DISCARD_CONFLICT/);
  fs.writeFileSync(path.join(root, "changed.txt"), "原始"); await restored.manager.finishTask(config, task.id, "discard");
  const unsafe = inPlace(await restored.manager.create(config, root));
  fs.mkdirSync(path.join(root, "pending-dir")); const pending = await prepareInPlaceWrite(unsafe, config, "pending-dir/file.txt");
  fs.rmdirSync(path.dirname(pending.file)); fs.mkdirSync(path.join(root, "pending-target")); fs.symlinkSync(path.join(root, "pending-target"), path.join(root, "pending-dir"), process.platform === "win32" ? "junction" : "dir");
  reconcilePending(unsafe, config); assert.equal(manifestOf(unsafe).entries[0].tainted, true); assert.equal(manifestOf(unsafe).entries[0].pending, false);
  await restored.manager.finishTask(config, unsafe.id, "keep");
});
test("备份缺失容错、discard 清理中断幂等重试及恢复绑定防替换", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), task = inPlace(await api.manager.create(config, root));
  fs.rmSync(task.backupDir, { recursive: true }); await api.manager.dispose();
  const restored = services(config); await restored.manager.recover(config); assert.equal(restored.manager.list().length, 1);
  assert.match(textOf(await restored.bridge.call("dsh_review", { task_id: task.id })), /BACKUP_MISSING/); assert.match(textOf(await restored.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })), /BACKUP_MISSING/);
  assert.match(textOf(await restored.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "write", file_path: "x.txt", content: "不写" }] })), /BACKUP_MISSING/);
  assert.ok(!(await restored.bridge.call("dsh_finish", { task_id: task.id, action: "keep" })).isError);
  const next = inPlace(await restored.manager.create(config, root));
  const active = restored.manager.get(next.id, config); active.cleanupAction = "discard";
  atomicJson(path.join(config.projectRoot, "data", "tasks.json"), restored.manager.list());
  fs.unlinkSync(path.join(next.backupDir, "manifest.json")); await restored.manager.dispose();
  const retry = services(config); await retry.manager.recover(config); await retry.manager.finishTask(config, next.id, "discard"); assert.equal(fs.existsSync(next.backupDir), false);
  await editOk(retry, root, [{ kind: "write", file_path: "partial-a.txt", content: "新增甲" }, { kind: "write", file_path: "partial-b.txt", content: "新增乙" }]);
  const partial = inPlace(retry.manager.list().find(item => item.state === "active")!);
  retry.manager.get(partial.id, config).cleanupAction = "discard"; atomicJson(path.join(config.projectRoot, "data", "tasks.json"), retry.manager.list());
  fs.unlinkSync(path.join(root, "partial-a.txt")); await retry.manager.dispose();
  const partialRetry = services(config); await partialRetry.manager.recover(config); await partialRetry.manager.finishTask(config, partial.id, "discard");
  assert.equal(fs.existsSync(path.join(root, "partial-b.txt")), false); assert.equal(fs.existsSync(partial.backupDir), false);
  const linked = inPlace(await partialRetry.manager.create(config, root)), outside = path.join(path.dirname(root), "outside-backup"); fs.mkdirSync(outside); fs.rmSync(linked.backupDir, { recursive: true }); fs.symlinkSync(outside, linked.backupDir, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => partialRetry.manager.get(linked.id, config), { code: "TASK_PATH_CHANGED" });
});
test("任务热切只读仍可读取审阅收尾，Git 命令立即禁止", async t => {
  for (const git of [false, true]) {
    const base = configFor(temporary(t)), config = { ...base, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], api = services(config);
    if (git) await initRepo(config); else fs.writeFileSync(path.join(root, "hello.txt"), "旧内容\n");
    await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "旧", new_string: "新" }]); const task = api.manager.list()[0];
    api.update({ ...config, writable_workspaces: [], readonly_workspaces: [root] });
    assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "write", file_path: "x.txt", content: "不写" }] })), /WORKSPACE_READ_ONLY/);
    assert.match(textOf(await api.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "禁止命令" })), git ? /WORKSPACE_READ_ONLY/ : /PWSH_IN_PLACE_FORBIDDEN/);
    assert.ok(!(await api.bridge.call("dsh_inspect", { workspace: root, task_id: task.id, ops: [{ kind: "read", file_path: "hello.txt" }] })).isError);
    assert.ok(!(await api.bridge.call("dsh_review", { task_id: task.id })).isError); assert.match(textOf(await api.bridge.call("workspace_list", {})), /仅可审阅或收尾/);
    assert.ok(!(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })).isError);
  }
});
test("移出白名单后恢复不丢任务，后台作业隐藏但 kill 仍可止损", async t => {
  for (const git of [false, true]) {
    const base = configFor(temporary(t)), config = { ...base, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], api = services(config);
    if (git) await initRepo(config);
    const task = await api.manager.create(config, root), handle = await api.manager.ensureHandle(task);
    const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: "本桥接作业", status: "running", startedAt: Date.now() };
    api.mock.ctx.jobs.list = caller => caller === handle.agent ? [job] : [];
    api.mock.ctx.jobs.kill = id => { assert.equal(id, job.id); job.status = "killed"; return "requested"; };
    const hidden = { ...config, allowed_workspaces: [], writable_workspaces: [], readonly_workspaces: [] }; api.update(hidden);
    assert.equal(textOf(await api.bridge.call("dsh_job", { action: "list" })), "[]");
    assert.match(textOf(await api.bridge.call("dsh_job", { action: "output", job_id: job.id, wait_ms: 0 })), /JOB_NOT_OWNED/);
    assert.ok(!(await api.bridge.call("dsh_job", { action: "kill", job_id: job.id })).isError); assert.equal(job.status, "killed");
    const listed = textOf(await api.bridge.call("workspace_list", {})); assert.match(listed, /paused_tasks/); assert.ok(!listed.includes(root));
    await api.manager.dispose(); const recovered = services(hidden); await recovered.manager.recover(hidden);
    assert.equal(recovered.manager.list()[0].id, task.id); assert.equal(recovered.mock.counters().created, 0);
    assert.ok(!(await recovered.bridge.call("dsh_job", { action: "list" })).isError); recovered.update(config);
    assert.ok(!(await recovered.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })).isError);
  }
});
test("原地任务父子目录互斥、收尾中仍占用且禁止创建 Agent 后执行命令", async t => {
  const base = configFor(temporary(t)), config = { ...base, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], child = path.join(root, "sub"); fs.mkdirSync(child);
  const api = services(config), task = await api.manager.create(config, child);
  await assert.rejects(api.manager.create(config, root), { code: "TASK_CONFLICT" }); await assert.rejects(api.manager.create(config, child), { code: "TASK_CONFLICT" });
  await api.manager.dispose(); const recovered = services(config); await recovered.manager.recover(config); assert.equal(recovered.mock.counters().created, 0);
  assert.match(textOf(await recovered.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "原地不准执行" })), /PWSH_IN_PLACE_FORBIDDEN/); assert.equal(recovered.mock.counters().created, 0);
  recovered.manager.get(task.id, config).cleanupAction = "keep";
  await assert.rejects(recovered.manager.create(config, root), { code: "TASK_CONFLICT" }); await recovered.manager.finishTask(config, task.id, "keep");
  const parent = await recovered.manager.create(config, root); await assert.rejects(recovered.manager.create(config, child), { code: "TASK_CONFLICT" }); await recovered.manager.finishTask(config, parent.id, "keep");
});
test("workspace_list 返回双模式能力、坏目录独立容错及旧 Worktree 索引兼容", async t => {
  const directory = temporary(t), base = configFor(directory), config = { ...base, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], plain = path.join(directory, "plain"); fs.mkdirSync(plain); await initRepo(config);
  const missing = path.join(directory, "missing"), combined = { ...config, allowed_workspaces: [root, plain, missing], writable_workspaces: [root, plain], readonly_workspaces: [missing] }, api = services(combined);
  const reply = await api.bridge.call("workspace_list", {}); assert.ok(!reply.isError, textOf(reply));
  const listed = JSON.parse(textOf(reply)) as { workspaces: Array<{ git: string; edit_mode: string; access_label: string; pwsh_available: boolean; note?: string }> };
  assert.equal(listed.workspaces[0].edit_mode, "worktree"); assert.equal(listed.workspaces[0].pwsh_available, true); assert.equal(listed.workspaces[1].edit_mode, "in-place-backup"); assert.equal(listed.workspaces[1].pwsh_available, false); assert.ok(listed.workspaces[2].note);
  const task = await api.manager.create(config, root); await api.manager.dispose();
  const { mode: _mode, ...oldRecord } = task; const { handle: _handle, ...diskRecord } = oldRecord;
  atomicJson(path.join(config.projectRoot, "data", "tasks.json"), [diskRecord]);
  const restored = services(config); await restored.manager.recover(config); assert.equal(restored.manager.list()[0].mode, "worktree"); assert.equal(restored.mock.counters().created, 1); await restored.manager.finishTask(config, task.id, "discard");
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
