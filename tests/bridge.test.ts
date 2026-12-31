import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { AgentHandle, BridgeConfig, DshAgent, DshContext, DshToolResult, GhostSettings, JobSnapshot, ToolReply } from "../src/types.js";
import { summarizeBuildOutput, isBuildControlFile } from "../src/build_diagnostics.js";
import { BuildRunner } from "../src/build_runner.js";
import { preflightPatch } from "../src/patch_applier.js";
import { runExploreScript } from "../src/explore_runner.js";
import { McpGateway } from "../src/mcp_gateway.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { BRIDGE_MCP_INSTRUCTIONS } from "../src/tool_bridge.js";
import { ConfigLoader, assertFileAllowed, assertStoreRoot, expandPath, ghostSettings, isolationSettings, useWorktree, isBlockedFilePath, isForbiddenWorkspacePath, normalizedPath, pwshAccess, requireWorkspace, requireWritable, resolveWorkspace, skillSettings, validateGhostBinaryPath, workspaceAccess, workspacePwshEnabled, resolveContainedPath, sanitizeSearchOutput } from "../src/config_loader.js";
import { listSkills, loadSkill, readSkillFile, MAX_SKILL_MD_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_ATTACHMENTS } from "../src/skill_reader.js";
import { KeyedQueue, MAX_OUTPUT_BYTES, atomicJson, capOutput, paginate, redact } from "../src/common.js";
import { gitExec, probeGit, type InPlaceTask, WorktreeManager } from "../src/worktree_manager.js";
import { deletedFileHunk, executeInPlaceDelete, MAX_DELETE_DEPTH, MAX_DELETE_NODES, MAX_REMOVED_DIRS, MAX_TASK_BACKUP_BYTES, prepareInPlaceWrite, reconcilePending, type BackupManifest } from "../src/in_place_backup.js";
import { prepareDelete } from "../src/safe_delete.js";
import { HistoryReader, decodeSession, scanZstdFrames } from "../src/history_reader.js";
import { ToolBridge, descriptions, mapDshToolError, toolAnnotations, toolShapes, type ToolName } from "../src/tool_bridge.js";
import { HttpGateway, buildMcpServerName, memoryMcpDispatch, normalizeStatelessMcpHeaders, startHttpServer } from "../src/http_server.js";
import { DEFAULT_REDIRECT_URI_PATTERNS, constantSecretEqual, hashToken, pkceChallenge, validateAuthorization, validateRedirectPattern } from "../src/oauth.js";
import { OAuthCore, type HttpInput, type HttpOutput, type OAuthSettings } from "../scripts/oauth_core.mjs";
import { inspectClients, prunePendingClients, revokeClients, runCli } from "../scripts/manage_clients.mjs";
import { assertDshCompatibility, assertMcpSdkCompatibility, assertNodeCompatibility, assertRuntimeCompatibility, parseSemver } from "../src/compat_check.js";
import { summarizeArguments } from "../src/audit_logger.js";
import { GitSnapshot, type SnapshotPort } from "../src/git_snapshot.js";
import { planReap } from "../src/task_reaper.js";
import { runFileProcess } from "../src/process_runner.js";
import { GhostClient } from "../src/ghost_client.js";
import { assertGhostToolContract, GHOST_ACT_TOOLS, GHOST_DENIED_TOOLS, GHOST_SEE_ENUM, GHOST_SEE_TOOLS_NATIVE, parseGhostArguments, resolveGhostCall, sanitizeGhostResult } from "../src/ghost_policy.js";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const secret = () => randomBytes(32).toString("hex");
function promiseBarrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function temporary(t: TestContext): string {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-bridge-test-")));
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
    oauth: {
      allow_dynamic_registration: true,
      lock_registration_after_bind: true,
      unactivated_client_ttl_minutes: 15,
      access_token_ttl_hours: 4,
      refresh_token_ttl_days: 30,
      allowed_redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/gemini"],
      allowed_redirect_uri_patterns: DEFAULT_REDIRECT_URI_PATTERNS
    },
    env: { authMode: "oauth", adminSecret: secret(), clientId: "测试客户端", clientSecret: secret(), staticToken: secret(), dshHome: path.join(directory, "history") }
  };
}
function worktreeConfig(directory: string): BridgeConfig {
  const config = configFor(directory);
  return { ...config, isolation: { ...config.isolation, git_mode: "worktree" } };
}
function mockContext() {
  let disposed = 0, created = 0, attached = 0;
  const observations = new WeakMap<DshAgent, Map<string, string>>();
  const modes: string[] = [], handles: AgentHandle[] = [], jobs = new Map<string, JobSnapshot>();
  const fail = (code: string): DshToolResult => ({ isError: true, error: { message: "模拟工具失败", info: { code } }, content: [] });
  const ctx: DshContext = {
    agents: { create: async options => {
      created++;
      const agent: DshAgent = { id: options.sessionId, session: { header: { cwd: options.meta.cwd }, append: (_type, data) => { modes.push(String(data.mode)); } } };
      observations.set(agent, new Map()); options.setup({}, agent);
      let released = false;
      const handle: AgentHandle = { agent, dispose: async () => { if (!released) { released = true; disposed++; for (const job of jobs.values()) job.status = "killed"; } } };
      handles.push(handle); return handle;
    } },
    tools: { execute: async input => {
      assert.ok(input.signal instanceof AbortSignal);
      const agent = input.agent!;
      const observed = observations.get(agent)!;
      const digest = (text: string) => createHash("sha256").update(text).digest("hex");
      const results = input.calls.map(call => {
        const args = JSON.parse(call.arguments) as Record<string, unknown>;
        assert.ok(!Object.hasOwn(args, "sandbox_permissions"));
        assert.ok(!Object.hasOwn(args, "justification"));
        const file = String(args.file_path || "");
        if (call.name === "read") {
          if (!fs.existsSync(file)) return { callId: call.id, result: fail("FS_NOT_FOUND") };
          const text = fs.readFileSync(file, "utf8"); observed.set(file, digest(text));
          return { callId: call.id, result: { isError: false as const, value: text, content: [{ type: "text" as const, text }] } };
        }
        if (call.name === "write" || call.name === "edit") {
          const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
          if (before !== null && !observed.has(file)) return { callId: call.id, result: fail("FS_NOT_OBSERVED") };
          if (before !== null && observed.get(file) !== digest(before)) return { callId: call.id, result: fail("FS_STALE_VERSION") };
          if (call.name === "edit" && (before === null || !before.includes(String(args.old_string)))) return { callId: call.id, result: fail("FS_EDIT_MISMATCH") };
          const after = call.name === "write" ? String(args.content) : args.replace_all ? before!.split(String(args.old_string)).join(String(args.new_string)) : before!.replace(String(args.old_string), String(args.new_string));
          fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, after); observed.set(file, digest(after));
          return { callId: call.id, result: { isError: false as const, value: { path: file, before, after }, content: [{ type: "text" as const, text: "修改成功" }] } };
        }
        if (call.name === "glob") return { callId: call.id, result: { isError: false as const, value: { paths: ["hello.txt", ".env", ".git/config"] }, content: [{ type: "text" as const, text: "Full glob result stored at: C:/private/spill.txt" }] } };
        if (call.name === "grep") return { callId: call.id, result: { isError: false as const, value: { matches: [{ path: "hello.txt", lineNumber: 1, line: "公开内容" }, { path: ".env", lineNumber: 1, line: "不应泄露" }] }, content: [] } };
        if (call.name === "pwsh" && args.run_in_background) {
          const id = randomUUID();
          jobs.set(id, { id, kind: "pwsh", label: String(args.description || "pwsh"), owner: agent.id, status: "completed", detail: "exit code: 0", exitCode: 0, startedAt: Date.now(), output: { total: 12, earliest: 0 } });
          return { callId: call.id, result: { isError: false as const, value: { jobId: id }, content: [{ type: "text" as const, text: id }] } };
        }
        return { callId: call.id, result: { isError: false as const, value: { jobId: "测试后台任务" }, content: [{ type: "text" as const, text: "后台任务已创建" }] } };
      });
      return { results };
    } },
    jobs: {
      attachController: () => { attached++; return () => { attached--; }; },
      list: () => [...jobs.values()],
      get: id => { const job = jobs.get(id); if (!job) throw new Error("后台任务不存在"); return job; },
      read: (id, caller) => {
        if (caller !== undefined) assert.equal(typeof caller, "string");
        const snapshot = ctx.jobs.get(id);
        return { chunks: [{ at: 0, text: "增量输出", channel: "stdout" }], lossy: false, job: snapshot };
      },
      wait: async (id, _timeout, caller) => {
        if (caller !== undefined) assert.equal(typeof caller, "string");
        return ctx.jobs.get(id);
      },
      kill: (id, caller) => {
        if (caller !== undefined) assert.equal(typeof caller, "string");
        ctx.jobs.get(id).status = "killed"; return "requested";
      }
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
function textOf(reply: ToolReply): string { return reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"); }
function skillFixture(t: TestContext) {
  const directory = temporary(t), base = configFor(directory), userDir = path.join(directory, "user-agents", "skills");
  fs.mkdirSync(userDir, { recursive: true });
  const config: BridgeConfig = { ...base, skills: { enabled: true, user_dir: userDir, workspace_skills: true } };
  return { directory, config, userDir, api: services(config) };
}
function writeSkill(root: string, name: string, extra = "", body = "技能正文"): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), `\uFEFF---\nname: ${name}\ndescription: ${name} 简介\n${extra}---\n${body}\n`);
  return directory;
}
async function skillReply(api: ReturnType<typeof services>, args: Record<string, unknown>, code?: string): Promise<string> {
  const reply = await api.bridge.call("dsh_skill", args), text = textOf(reply);
  assert.equal(Boolean(reply.isError), Boolean(code), text);
  if (code) assert.ok(code === "ARGUMENT_INVALID" ? text.includes("不符合工具契约") : text.startsWith(`${code}：`), text);
  assert.equal(api.mock.counters().created, 0, "只读技能不得创建 Agent");
  return text;
}
function configYaml(config: BridgeConfig, groups: string, includeSkills = true): string {
  // 默认使用临时技能目录，避免既有配置用例因新增默认值而访问宿主技能库。
  const skills = config.skills ?? { user_dir: path.join(path.dirname(config.projectRoot), "test-skills") };
  return `server: ${JSON.stringify(config.server)}\nallowed_workspaces:\n${groups}\nsecurity:\n  blocked_file_patterns: []\n  history_scope: allowed_only\n  enable_pwsh: false\nisolation: ${JSON.stringify(config.isolation)}\noauth: ${JSON.stringify(config.oauth)}\n${includeSkills ? `skills: ${JSON.stringify(skills)}\n` : ""}`;
}
function loaderFixture(config: BridgeConfig, groups: string, includeSkills = true) {
  fs.writeFileSync(config.configPath, configYaml(config, groups, includeSkills));
  // 仅在测试临时目录生成虚构凭据，与真实桥接环境完全隔离。
  fs.writeFileSync(path.join(config.projectRoot, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=离线测试\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`);
  const warnings: string[] = [], loader = new ConfigLoader(config.projectRoot, message => warnings.push(message));
  return { loader, warnings, set: (next: string) => fs.writeFileSync(config.configPath, configYaml(config, next, includeSkills)) };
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
  const noBom = new Set(["package.json", "package-lock.json", "tsconfig.json", "tsconfig.test.json", ".gitattributes", "config/bridge.patch.yml"]);
  const ignored = new Set([".git", ".codegraph", "node_modules", "dist", "dist-test", "release", "data", "logs", "gemini-code-1796633944933.md"]);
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
test("技能配置缺省、空块和显式设置均为不可变快照，目录不必存在", t => {
  const { config, directory } = skillFixture(t), root = config.allowed_workspaces[0];
  const previousHome = process.env.USERPROFILE;
  process.env.USERPROFILE = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousHome; });
  const fixture = loaderFixture(config, `  read_only: [${JSON.stringify(root)}]`, false);
  const yaml = fs.readFileSync(config.configPath, "utf8"), first = fixture.loader.getConfigSnapshot();
  assert.deepEqual(first.skills, { enabled: true, user_dir: expandPath("~/.agents/skills"), workspace_skills: true });
  assert.ok(Object.isFrozen(first.skills));
  assert.deepEqual(skillSettings({ ...config, skills: undefined }, { USERPROFILE: directory }), { enabled: true, user_dir: path.join(directory, ".agents", "skills"), workspace_skills: true });
  assert.equal(skillSettings(config), config.skills);
  for (const block of ["skills: null\n", "skills: {}\n"]) {
    fs.writeFileSync(config.configPath, yaml + block);
    assert.deepEqual(fixture.loader.getConfigSnapshot().skills, first.skills);
  }
  const missing = path.join(directory, "not-created");
  fs.writeFileSync(config.configPath, yaml + `skills: ${JSON.stringify({ user_dir: missing, workspace_skills: false })}\n`);
  const next = fixture.loader.getConfigSnapshot();
  assert.equal(fixture.loader.lastError(), undefined);
  assert.deepEqual(next.skills, { enabled: true, user_dir: missing, workspace_skills: false });
  assert.equal(fs.existsSync(missing), false);
  assert.match(listSkills(next, {}), /共 0 个匹配技能/);
  assert.ok(listSkills(next, {}).includes(`未检测到用户技能目录：${missing}`));
  assert.equal(fs.existsSync(missing), false, "读取不得创建缺失目录");
  const fileNotDir = path.join(directory, "not-a-dir.txt"); fs.writeFileSync(fileNotDir, "普通文件");
  assert.throws(() => listSkills({ ...next, skills: { ...skillSettings(next), user_dir: fileNotDir } }, {}), { code: "SKILLS_DIR_INVALID" });
});

test("技能配置热关闭隐藏工具并拒绝三种动作，命令两档与技能开关独立", async t => {
  const { config, userDir } = skillFixture(t), root = config.allowed_workspaces[0];
  writeSkill(userDir, "demo");
  const fixture = loaderFixture(config, `  read_only: [${JSON.stringify(root)}]`, false), yaml = fs.readFileSync(config.configPath, "utf8");
  const setSkills = (enabled: boolean) => fs.writeFileSync(config.configPath, yaml + `skills: ${JSON.stringify({ enabled, user_dir: userDir })}\n`);
  setSkills(true);
  const mock = mockContext(), manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(mock.ctx, manager, fixture.loader.getConfigSnapshot, fixture.loader.lastError);
  assert.equal(bridge.toolNames().length, 9);
  setSkills(false);
  assert.equal(bridge.toolNames().includes("dsh_skill"), false); assert.equal(bridge.toolNames().length, 8);
  for (const action of ["list", "load", "read_file"]) {
    const reply = await bridge.call("dsh_skill", { action, name: "demo", file_path: "SKILL.md" });
    assert.equal(reply.isError, true); assert.match(textOf(reply), /SKILLS_DISABLED/);
  }
  const disabled = fixture.loader.getConfigSnapshot();
  for (const read_write of [false, true]) for (const read_only of [false, true]) for (const enabled of [false, true]) {
    const next: BridgeConfig = { ...disabled, skills: { ...skillSettings(disabled), enabled }, pwsh_access: { read_write, read_only } };
    assert.equal(bridge.toolNames(next).length, 8 + Number(enabled) + (read_write || read_only ? 3 : 0));
  }
  setSkills(true);
  assert.ok(bridge.toolNames().includes("dsh_skill"));
  assert.match(textOf(await bridge.call("dsh_skill", { action: "list" })), /demo/);
  assert.equal(mock.counters().created, 0);
});

test("技能禁入配置及未知键拒绝加载，坏热更新熔断写入而保留旧技能只读", async t => {
  const { config, userDir } = skillFixture(t), root = config.allowed_workspaces[0];
  writeSkill(userDir, "safe");
  const fixture = loaderFixture(config, `  read_write: [${JSON.stringify(root)}]`, false), yaml = fs.readFileSync(config.configPath, "utf8");
  const valid = yaml + `skills: ${JSON.stringify({ user_dir: userDir })}\n`;
  fs.writeFileSync(config.configPath, valid);
  const old = fixture.loader.getConfigSnapshot(), mock = mockContext();
  const manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(mock.ctx, manager, fixture.loader.getConfigSnapshot, fixture.loader.lastError);
  for (const user_dir of ["~/.claude/skills", "~/.codex/skills", "~/.dsh", "~", config.projectRoot, path.parse(userDir).root]) {
    fs.writeFileSync(config.configPath, yaml + `skills: ${JSON.stringify({ user_dir })}\n`);
    assert.throws(() => new ConfigLoader(config.projectRoot, () => {}).getConfigSnapshot(), { code: "SKILLS_DIR_FORBIDDEN" });
    assert.equal(fixture.loader.getConfigSnapshot(), old); assert.ok(fixture.loader.lastError());
    assert.match(textOf(await bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "x.txt", content: "不得写入" }] })), /CONFIG_STALE_WRITE_BLOCKED/);
    assert.match(textOf(await bridge.call("dsh_pwsh", { workspace: root, command: "Get-Date", description: "不得执行" })), /CONFIG_STALE_WRITE_BLOCKED/);
    assert.match(textOf(await bridge.call("dsh_skill", { action: "load", name: "safe" })), /技能正文/);
  }
  for (const block of [`skills: ${JSON.stringify({ user_dir: userDir, unknown: true })}\n`, `skills: ${JSON.stringify({ user_dir: userDir })}\nunknown: true\n`]) {
    fs.writeFileSync(config.configPath, yaml + block);
    assert.throws(() => new ConfigLoader(config.projectRoot, () => {}).getConfigSnapshot());
    assert.equal(fixture.loader.getConfigSnapshot(), old);
  }
  fs.writeFileSync(config.configPath, yaml + 'skills: { enabled: false, user_dir: "~/.claude/skills" }\n');
  assert.equal(new ConfigLoader(config.projectRoot, () => {}).getConfigSnapshot().skills?.enabled, false);
  fs.writeFileSync(config.configPath, valid);
  assert.equal(fixture.loader.getConfigSnapshot().skills?.user_dir, userDir); assert.equal(fixture.loader.lastError(), undefined);
  assert.equal(mock.counters().created, 0); assert.equal(manager.list().length, 0); assert.equal(fs.existsSync(path.join(root, "x.txt")), false);
});

test("技能列表解析 BOM/CRLF、静默忽略残留目录，坏元数据计数并支持大小写搜索", async t => {
  const { userDir, api } = skillFixture(t);
  writeSkill(userDir, "alpha", 'whenToUse: Deploy Windows\n');
  const crlf = writeSkill(userDir, "bravo");
  fs.writeFileSync(path.join(crlf, "SKILL.md"), '\uFEFF---\r\nname: bravo\r\ndescription: |\r\n  Multi Line\r\n  Guide\r\nwhen_to_use: Debug Camera\r\n---\r\nCRLF 正文\r\n');
  writeSkill(userDir, "hidden", "disable-model-invocation: true\n");
  for (const name of [".hidden", "_private", "retired.disabled", "empty"]) fs.mkdirSync(path.join(userDir, name));
  fs.writeFileSync(path.join(userDir, "flat.md"), "扁平文件");
  const bad = writeSkill(userDir, "bad"), invalid = writeSkill(userDir, "invalid");
  fs.writeFileSync(path.join(bad, "SKILL.md"), "---\nname: [\n---\n不得显示正文");
  fs.writeFileSync(path.join(invalid, "SKILL.md"), "---\nname: Invalid_Name\ndescription: x\n---\n");
  const listed = await skillReply(api, { action: "list" });
  assert.match(listed, /共 2 个可用技能/); assert.match(listed, /异常跳过 2/);
  assert.ok(listed.indexOf("- alpha") < listed.indexOf("- bravo")); assert.match(listed, /Multi Line Guide/);
  assert.doesNotMatch(listed, /hidden|private|empty|flat|retired|不得显示正文/);
  await skillReply(api, { action: "load", name: "hidden" }, "SKILL_NOT_INVOCABLE");
  for (const query of ["ALPHA", "  multi LINE  ", "DEBUG camera", "DEPLOY"]) {
    assert.match(await skillReply(api, { action: "list", query }), /共 1 个可用技能/);
  }
  assert.match(await skillReply(api, { action: "list", query: "没有匹配" }), /共 0 个匹配技能/);
  assert.match(await skillReply(api, { action: "load", name: "bravo" }), /适用场景：Debug Camera/);
});

test("技能 frontmatter 严格语法、调用策略兼容数字，别名炸弹及超限二进制均跳过", async t => {
  const { userDir, api, config } = skillFixture(t);
  const invalid = [
    "name: x\ndescription: x", " ---\nname: x\ndescription: x\n---", "---\nname: x\ndescription: x", "---\n[]\n---", "---\nnull\n---", "---\n- x\n---",
    "---\nname: x\n---", "---\nname: x\ndescription: ' '\n---", "---\nname: x\ndescription: 42\n---",
    ...["yes", "null", "[]", "2", '"true"'].map(value => `---\nname: x\ndescription: x\ndisable-model-invocation: ${value}\n---`),
    ...["disableModelInvocation", "modelInvocable"].map(key => `---\nname: x\ndescription: x\n${key}: false\n---`),
    '---\nname: bomb\ndescription: safe\na: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\n---\n'
  ];
  invalid.forEach((text, i) => { const dir = writeSkill(userDir, `bad-${i}`); fs.writeFileSync(path.join(dir, "SKILL.md"), text); });
  const binary = writeSkill(userDir, "binary"), large = writeSkill(userDir, "large");
  fs.writeFileSync(path.join(binary, "SKILL.md"), Buffer.from("---\nname: binary\ndescription: x\n---\n\0"));
  fs.writeFileSync(path.join(large, "SKILL.md"), Buffer.alloc(MAX_SKILL_MD_BYTES + 1, 65));
  for (const [i, value] of ["false", "0", '"0"', "true", "1", '"1"'].entries()) writeSkill(userDir, `policy-${i}`, `disable-model-invocation: ${value}\nwhen-to-use: Policy Example\n`);
  const listed = await skillReply(api, { action: "list" });
  assert.match(listed, /共 3 个可用技能/); assert.ok(listed.includes(`异常跳过 ${invalid.length + 2}`));
  for (const i of [3, 4, 5]) await skillReply(api, { action: "load", name: `policy-${i}` }, "SKILL_NOT_INVOCABLE");
  assert.match(loadSkill(config, { name: "policy-0" }), /适用场景：Policy Example/);
  const blocked: BridgeConfig = { ...config, security: { ...config.security, blocked_file_patterns: ["**/SKILL.md"] } };
  assert.match(listSkills(blocked, {}), /共 0 个匹配技能/);
});

test("技能列表与长正文分页，加载剥离元数据、适配提示及入口统一脱敏", async t => {
  const { config, userDir, api } = skillFixture(t);
  const bulkSkillCount = Math.max(180, Math.ceil(MAX_OUTPUT_BYTES * 1.5 / 450));
  for (let i = 0; i < bulkSkillCount; i++) {
    const name = `bulk-${String(i).padStart(3, "0")}`, dir = writeSkill(userDir, name);
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${"说明 ".repeat(120)}\n---\n正文\n`);
  }
  const first = await skillReply(api, { action: "list", page: 1 }), second = await skillReply(api, { action: "list", page: 2 });
  assert.match(first, /第 1\//); assert.match(second, /第 2\//); assert.notEqual(first, second);
  assert.ok(Buffer.byteLength(first) <= MAX_OUTPUT_BYTES); assert.ok(Buffer.byteLength(second) <= MAX_OUTPUT_BYTES);
  const descriptionLine = first.split("\n").find(line => line.startsWith("- bulk-"))!;
  assert.ok(Array.from(descriptionLine.split("：")[1]).length <= 200);
  const dir = writeSkill(userDir, "long", "whenToUse: 写代码\n", `api_key: xxxxxxxx\n${"长正文\n".repeat(Math.ceil(MAX_OUTPUT_BYTES * 1.5 / Buffer.byteLength("长正文\n")))}末尾正文`);
  const loaded = await skillReply(api, { action: "load", name: "long", page: 1 });
  assert.match(loaded, /技能名称：long/); assert.ok(loaded.includes(fs.realpathSync.native(dir).replace(/\\/g, "/")));
  assert.match(loaded, /适用场景：写代码/); assert.match(loaded, /dsh_inspect \/ dsh_edit \/ dsh_pwsh/);
  assert.match(loaded, /严格只读/); assert.match(loaded, /api_key=\[REDACTED\]/); assert.doesNotMatch(loaded, /xxxxxxxx|whenToUse:|description:/);
  assert.match(await skillReply(api, { action: "load", name: "long", page: 2 }), /第 2\//);
  assert.throws(() => loadSkill(config, { name: "unknown" }), { code: "SKILL_NOT_FOUND" });
  await skillReply(api, { action: "load", name: "unknown" }, "SKILL_NOT_FOUND");
  await skillReply(api, { action: "load" }, "ARGUMENT_REQUIRED");
  for (const args of [{}, { name: "long" }, { file_path: "guide.md" }]) await skillReply(api, { action: "read_file", ...args }, "ARGUMENT_REQUIRED");
  for (const args of [{ action: "run" }, { action: "load", name: "Bad_Name" }, { action: "list", page: 0 }, { action: "list", extra: true }]) await skillReply(api, args, "ARGUMENT_INVALID");
  // 凭据跨分页边界时，必须在切页前脱敏，不能只依赖 ToolBridge 的出口处理。
  const crossPageToken = "sk-" + "B".repeat(MAX_OUTPUT_BYTES + 2000);
  fs.writeFileSync(path.join(dir, "boundary.md"), `api_key: ${crossPageToken}\n后续参考`);
  for (const page of [1, 2]) {
    const output = await skillReply(api, { action: "read_file", name: "long", file_path: "boundary.md", page });
    assert.doesNotMatch(output, /B{8}/);
  }
});

test("技能附属文件清单剔除敏感和隐藏目录，三层递归与数量上限明确", async t => {
  const { userDir, api } = skillFixture(t), dir = writeSkill(userDir, "files");
  for (const file of ["references/guide.md", "references/.env", "my-secret.txt", ".env", ".git/config", ".cache/hidden.md", "a/b/c/deep.md", "a/b/c/d/too-deep.md"]) {
    const target = path.join(dir, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, "参考内容");
  }
  const loaded = await skillReply(api, { action: "load", name: "files" });
  assert.match(loaded, /references\/guide.md/); assert.match(loaded, /a\/b\/c\/deep.md/);
  assert.doesNotMatch(loaded, /- SKILL.md|\.env|my-secret|\.git\/config|hidden.md|too-deep/);
  for (let i = 0; i < MAX_SKILL_ATTACHMENTS + 3; i++) fs.writeFileSync(path.join(dir, `file-${i}.md`), "参考");
  const capped = await skillReply(api, { action: "load", name: "files" });
  assert.equal(capped.split("\n").filter(line => line.startsWith("- ")).length, MAX_SKILL_ATTACHMENTS);
  assert.match(capped, /…其余 5 个文件已省略/);
});

test("技能附属文本读取路径、类型、大小、二进制守卫与分页", async t => {
  const { directory, config, userDir, api } = skillFixture(t), dir = writeSkill(userDir, "reader");
  fs.mkdirSync(path.join(dir, "references")); fs.writeFileSync(path.join(dir, "references", "guide.md"), "\uFEFF指南正文\napi_key: xxxxxxxx\n");
  const text = await skillReply(api, { action: "read_file", name: "reader", file_path: "references/guide.md" });
  assert.match(text, /技能文件：reader \/ references\/guide.md/); assert.match(text, /指南正文/); assert.doesNotMatch(text, /\uFEFF|xxxxxxxx/);
  const call = (file_path: string, code: string) => skillReply(api, { action: "read_file", name: "reader", file_path }, code);
  for (const file of ["../escape.md", "x:stream", "CON", "NUL.txt", "COM1", "trailing.", "trailing "]) await call(file, "PATH_INVALID");
  await call(path.join(directory, "outside.md"), "PATH_ESCAPE");
  await call("references", "SKILL_FILE_NOT_REGULAR"); await call("missing.md", "SKILL_FILE_NOT_FOUND");
  for (const file of [".env", "my-secret.txt"]) { fs.writeFileSync(path.join(dir, file), "敏感内容"); await call(file, "FILE_BLOCKED"); }
  fs.writeFileSync(path.join(dir, "binary.bin"), Buffer.from([65, 0, 66])); await call("binary.bin", "SKILL_FILE_BINARY");
  fs.writeFileSync(path.join(dir, "large.txt"), Buffer.alloc(MAX_SKILL_FILE_BYTES + 1, 65)); await call("large.txt", "SKILL_FILE_TOO_LARGE");
  fs.writeFileSync(path.join(dir, "paged.md"), "参考长文本\n".repeat(Math.ceil(MAX_OUTPUT_BYTES * 1.5 / Buffer.byteLength("参考长文本\n"))));
  assert.match(await skillReply(api, { action: "read_file", name: "reader", file_path: "paged.md", page: 2 }), /第 2\//);
  assert.throws(() => readSkillFile(config, { name: "reader", file_path: "" }), { code: "PATH_INVALID" });
  assert.throws(() => readSkillFile(config, { name: "unknown", file_path: "x" }), { code: "SKILL_NOT_FOUND" });
  writeSkill(userDir, "manual", "disable-model-invocation: true\n"); await skillReply(api, { action: "read_file", name: "manual", file_path: "SKILL.md" }, "SKILL_NOT_INVOCABLE");
});

test("技能目录、SKILL.md 和附属目录联接逃逸均拒绝，物理根重新校验禁入", async t => {
  const { directory, config, userDir, api } = skillFixture(t), outside = path.join(directory, ".claude", "skills");
  const external = writeSkill(outside, "escaped", "", "外部敏感正文"), dir = writeSkill(userDir, "safe");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(external, path.join(userDir, "escaped"), linkType);
  fs.symlinkSync(external, path.join(dir, "outside"), linkType);
  assert.match(await skillReply(api, { action: "list" }), /异常跳过 1/);
  await skillReply(api, { action: "load", name: "escaped" }, "SKILL_NOT_FOUND");
  await skillReply(api, { action: "read_file", name: "safe", file_path: "outside/SKILL.md" }, "PATH_ESCAPE");
  assert.doesNotMatch(await skillReply(api, { action: "load", name: "safe" }), /- outside|外部敏感正文/);
  const aliasRoot = path.join(directory, "forbidden-alias"); fs.symlinkSync(config.projectRoot, aliasRoot, linkType);
  assert.throws(() => listSkills({ ...config, skills: { ...skillSettings(config), user_dir: aliasRoot } }, {}), { code: "SKILLS_DIR_FORBIDDEN" });
  // Windows 文件软链可能要求开发者模式；目录联接测试始终覆盖，文件软链单独报告跳过。
  await t.test("SKILL.md 与内部文件软链", async sub => {
    const badDir = path.join(userDir, "bad-file"); fs.mkdirSync(badDir);
    try { fs.symlinkSync(path.join(external, "SKILL.md"), path.join(badDir, "SKILL.md"), "file"); }
    catch (error) { if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) { sub.skip("当前环境不允许创建文件软链"); return; } throw error; }
    fs.symlinkSync(path.join(external, "SKILL.md"), path.join(dir, "escape.md"), "file");
    // 按外部文件实际声明的名称查找，才能证明没有从 SKILL.md 链接加载正文。
    await skillReply(api, { action: "load", name: "escaped" }, "SKILL_NOT_FOUND");
    await skillReply(api, { action: "read_file", name: "safe", file_path: "escape.md" }, "PATH_ESCAPE");
  });
});

test("工作区技能覆盖用户技能，授权先于开关且不向父目录查找", async t => {
  const { directory, config, userDir, api } = skillFixture(t), root = config.allowed_workspaces[0], workspaceSkills = path.join(root, ".agents", "skills");
  writeSkill(userDir, "shared", "", "用户正文"); writeSkill(userDir, "user-only");
  const workspaceDir = writeSkill(workspaceSkills, "shared", "whenToUse: 项目内\n", "工作区正文"); writeSkill(workspaceSkills, "project-only");
  fs.writeFileSync(path.join(workspaceDir, "guide.md"), "项目参考");
  assert.doesNotMatch(await skillReply(api, { action: "list" }), /workspace-agents|project-only/);
  const list = await skillReply(api, { action: "list", workspace: root });
  assert.match(list, /共 3 个可用技能/); assert.match(list, /同名覆盖 1/); assert.match(list, /shared \[workspace-agents\]/);
  const load = await skillReply(api, { action: "load", name: "shared", workspace: root });
  assert.match(load, /工作区正文/); assert.doesNotMatch(load, /用户正文/); assert.match(load, /安全提示：该技能来自项目工作区/);
  assert.match(await skillReply(api, { action: "read_file", name: "shared", workspace: root, file_path: "guide.md" }), /项目参考/);
  const denied = path.join(directory, "denied"); fs.mkdirSync(denied);
  for (const workspace of [denied, config.projectRoot]) await skillReply(api, { action: "list", workspace }, workspace === denied ? "WORKSPACE_DENIED" : "WORKSPACE_FORBIDDEN");
  api.update({ ...config, skills: { ...skillSettings(config), workspace_skills: false } });
  assert.doesNotMatch(await skillReply(api, { action: "list", workspace: root }), /workspace-agents|project-only/);
  await skillReply(api, { action: "list", workspace: denied }, "WORKSPACE_DENIED");
  await skillReply(api, { action: "list", workspace: config.projectRoot }, "WORKSPACE_FORBIDDEN");
  const child = path.join(root, "child"); fs.mkdirSync(child);
  api.update({ ...config, allowed_workspaces: [child], readonly_workspaces: [child], writable_workspaces: [] });
  assert.doesNotMatch(await skillReply(api, { action: "list", workspace: child }), /workspace-agents|project-only/);
  api.update(config);
  writeSkill(workspaceSkills, "shared", "disable-model-invocation: true\n");
  assert.doesNotMatch(await skillReply(api, { action: "list", workspace: root }), /- shared/);
  await skillReply(api, { action: "load", name: "shared", workspace: root }, "SKILL_NOT_INVOCABLE");
});

test("工作区 .agents 或 skills 联接外部目录跳过，附属文件遵守工作区敏感规则", async t => {
  for (const linkAgents of [true, false]) {
    const { directory, config, api } = skillFixture(t), root = config.allowed_workspaces[0], outside = path.join(directory, "outside");
    writeSkill(path.join(outside, "skills"), "escape");
    const agents = path.join(root, ".agents");
    if (!linkAgents) fs.mkdirSync(agents);
    fs.symlinkSync(linkAgents ? outside : path.join(outside, "skills"), linkAgents ? agents : path.join(agents, "skills"), process.platform === "win32" ? "junction" : "dir");
    const listed = await skillReply(api, { action: "list", workspace: root });
    assert.match(listed, /异常跳过 1/); assert.doesNotMatch(listed, /- escape/);
    await skillReply(api, { action: "load", workspace: root, name: "escape" }, "SKILL_NOT_FOUND");
  }
  const { config, api } = skillFixture(t), root = config.allowed_workspaces[0], dir = writeSkill(path.join(root, ".agents", "skills"), "guarded");
  fs.writeFileSync(path.join(dir, "guide.md"), "不得读取");
  // 仅匹配工作区相对路径，证明额外 assertFileAllowed 生效。
  api.update({ ...config, security: { ...config.security, blocked_file_patterns: [".agents/skills/guarded/guide.md"] } });
  assert.doesNotMatch(await skillReply(api, { action: "load", workspace: root, name: "guarded" }), /- guide.md/);
  await skillReply(api, { action: "read_file", workspace: root, name: "guarded", file_path: "guide.md" }, "FILE_BLOCKED");
});

test("技能全流程零 Agent、零底层工具及技能库零写入，审计不含查询或正文", async t => {
  const { config, userDir, api } = skillFixture(t), dir = writeSkill(userDir, "readonly", "", "api_key: xxxxxxxx");
  fs.writeFileSync(path.join(dir, "guide.md"), "参考内容");
  fs.writeFileSync(path.join(dir, "danger.ps1"), "throw '不得执行脚本'");
  api.mock.ctx.tools.execute = async () => { assert.fail("技能流程不得调用 ctx.tools"); };
  const before = fs.readdirSync(dir).map(file => [file, fs.readFileSync(path.join(dir, file)).toString("hex")]);
  await skillReply(api, { action: "list", query: "xxxxxxxx", page: 1 });
  await skillReply(api, { action: "load", name: "readonly", page: 1 });
  await skillReply(api, { action: "read_file", name: "readonly", file_path: "guide.md", page: 1 });
  assert.deepEqual(fs.readdirSync(dir).map(file => [file, fs.readFileSync(path.join(dir, file)).toString("hex")]), before);
  assert.equal(api.manager.list().length, 0); assert.equal(api.mock.counters().created, 0);
  const summary = summarizeArguments({ action: "load", name: "readonly", page: 2, query: "敏感查询", content: "正文秘密" });
  assert.deepEqual(summary, { action: "load", name: "readonly", page: 2 });
  const audit = fs.readFileSync(path.join(config.projectRoot, "logs", "audit.jsonl"), "utf8");
  assert.match(audit, /"name":"readonly"/); assert.match(audit, /"action":"load"/); assert.match(audit, /"page":1/);
  assert.doesNotMatch(audit, /query|xxxxxxxx|api_key|参考内容|正文秘密/);
});

test("只读 Agent 及时释放，双向过滤与命令开关实时生效", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), root = config.allowed_workspaces[0];
  fs.writeFileSync(path.join(root, "hello.txt"), "公开内容"); fs.writeFileSync(path.join(root, ".env"), "私密内容");
  assert.equal(api.bridge.toolNames().length, 9);
  const disabled = await api.bridge.call("dsh_pwsh", { task_id: randomUUID(), command: "Get-Date", description: "测试命令门控" });
  assert.equal(disabled.isError, true); assert.match(textOf(disabled), /PWSH_DISABLED/);
  const inspect = await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "glob", pattern: "**/*" }, { kind: "grep", pattern: "内容" }, { kind: "read", file_path: "hello.txt" }] });
  assert.ok(!inspect.isError); assert.doesNotMatch(textOf(inspect), /\.env|spill|私密/);
  assert.equal(api.mock.counters().created, 1); assert.equal(api.mock.counters().disposed, 1); assert.deepEqual(api.mock.modes, ["read-only"]);
  assert.equal((await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "missing.txt" }] })).isError, true);
  assert.equal(api.mock.counters().created, 2); assert.equal(api.mock.counters().disposed, 2);
  api.update({ ...config, security: { ...config.security, enable_pwsh: true } }); assert.equal(api.bridge.toolNames().length, 12);
  assert.ok(!(await api.bridge.call("dsh_job", { action: "list" })).isError);
  assert.ok(!(await api.bridge.call("dsh_job", { action: "list", job_id: "" })).isError);
  assert.match(textOf(await api.bridge.call("dsh_job", { action: "output" })), /ARGUMENT_REQUIRED/);
  assert.match(textOf(await api.bridge.call("dsh_job", { action: "output", job_id: "" })), /ARGUMENT_REQUIRED/);
  assert.match(textOf(await api.bridge.call("dsh_job", { action: "kill" })), /不符合工具契约/);
  assert.match(textOf(await api.bridge.call("dsh_job_kill", { job_id: "missing-job" })), /JOB_NOT_OWNED/);
  api.update(config); assert.equal(api.bridge.toolNames().length, 9);
  assert.equal((await api.bridge.call("dsh_job", { action: "list" })).isError, true);
  assert.equal((await api.bridge.call("dsh_job_kill", { job_id: "missing-job" })).isError, true);
  assert.ok(!(await api.bridge.call("dsh_inspect", { workspace: root, ops: Array.from({ length: 16 }, () => ({ kind: "glob", pattern: "*" })) })).isError);
  assert.equal((await api.bridge.call("dsh_inspect", { workspace: root, ops: Array.from({ length: 17 }, () => ({ kind: "glob", pattern: "*" })) })).isError, true);
  assert.equal((await api.bridge.call("dsh_inspect", { workspace: root, sandbox_permissions: "require_escalated", ops: [{ kind: "read", file_path: "hello.txt" }] })).isError, true);
});
test("真实 Git 隔离、篡改 .git 防逃逸、新文件审阅与快照提交闭环", async t => {
  const directory = temporary(t), config = worktreeConfig(directory), api = services(config), root = config.allowed_workspaces[0];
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
  const directory = temporary(t), config = worktreeConfig(directory), api = services(config), root = config.allowed_workspaces[0];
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
  const directory = temporary(t), config = worktreeConfig(directory), api = services(config), root = config.allowed_workspaces[0];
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
  const text = "中文😀内容\n".repeat(Math.ceil(MAX_OUTPUT_BYTES * 2 / Buffer.byteLength("中文😀内容\n"))), capped = capOutput(text);
  assert.ok(Buffer.byteLength(capped) <= MAX_OUTPUT_BYTES); assert.doesNotMatch(capped, /�/);
  for (let page = 1; page <= 5; page++) assert.ok(Buffer.byteLength(paginate(text, page, "继续下一页")) <= MAX_OUTPUT_BYTES);
  const summary = JSON.stringify(summarizeArguments({ content: "正文秘密", command: "命令秘密", token: "令牌秘密", ops: [{ kind: "write", file_path: "x.ts", content: "正文秘密", new_string: "替换秘密" }, { kind: "delete", file_path: "tmp", recursive: true }] }));
  assert.doesNotMatch(summary, /秘密/); assert.match(summary, /x\.ts/);
  assert.equal(JSON.parse(summary).ops[1].recursive, true);
  assert.equal(Object.hasOwn(JSON.parse(summary).ops[0], "recursive"), false);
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
  const childTask = inPlace(await api.manager.create(config, child)); assert.equal(childTask.git?.pathspec, "sub"); assert.ok(childTask.snap);
  await api.manager.finishTask(config, childTask.id, "keep");
  await assert.rejects(api.manager.create({ ...config, isolation: { ...config.isolation, git_mode: "worktree" } }, child), { code: "GIT_ROOT_REQUIRED" });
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
  await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "旧文本\n-- 旧头", new_string: "新文本\n++ 新头" }, { kind: "write", file_path: "sub/new.txt", content: "新增内容\n" }, { kind: "write", file_path: "pages.txt", content: "分页内容\n".repeat(Math.ceil(MAX_OUTPUT_BYTES * 1.5 / Buffer.byteLength("分页内容\n"))) }]);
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
test("任务热切只读仍可读取审阅收尾，分档命令开关与只读沙盒降级即时生效", async t => {
  for (const git of [false, true]) {
    const base = configFor(temporary(t)), config: BridgeConfig = { ...base, pwsh_access: { read_write: true, read_only: false }, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], api = services(config);
    if (git) await initRepo(config); else fs.writeFileSync(path.join(root, "hello.txt"), "旧内容\n");
    await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "旧", new_string: "新" }]); const task = api.manager.list()[0];
    assert.ok(!(await api.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "可写档命令可用" })).isError);
    api.update({ ...config, writable_workspaces: [], readonly_workspaces: [root], pwsh_access: { read_write: true, read_only: false } });
    assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "write", file_path: "x.txt", content: "不写" }] })), /WORKSPACE_READ_ONLY/);
    assert.match(textOf(await api.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "只读档默认关命令" })), /PWSH_DISABLED/);
    api.update({ ...config, writable_workspaces: [], readonly_workspaces: [root], pwsh_access: { read_write: true, read_only: true } });
    const modesBefore = api.mock.modes.length;
    assert.ok(!(await api.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "只读档开命令降级只读沙盒" })).isError);
    assert.equal(api.mock.modes[modesBefore], "read-only");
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
    api.mock.ctx.jobs.list = caller => caller === handle.agent.id ? [job] : [];
    api.mock.ctx.jobs.kill = id => { assert.equal(id, job.id); job.status = "killed"; return "requested"; };
    const hidden = { ...config, allowed_workspaces: [], writable_workspaces: [], readonly_workspaces: [] }; api.update(hidden);
    assert.equal(textOf(await api.bridge.call("dsh_job", { action: "list" })), "[]");
    assert.match(textOf(await api.bridge.call("dsh_job", { action: "output", job_id: job.id, wait_ms: 0 })), /JOB_NOT_OWNED/);
    assert.ok(!(await api.bridge.call("dsh_job_kill", { job_id: job.id })).isError); assert.equal(job.status, "killed");
    const listed = textOf(await api.bridge.call("workspace_list", {})); assert.match(listed, /paused_tasks/); assert.ok(!listed.includes(root));
    await api.manager.dispose(); const recovered = services(hidden); await recovered.manager.recover(hidden);
    assert.equal(recovered.manager.list()[0].id, task.id); assert.equal(recovered.mock.counters().created, 0);
    assert.ok(!(await recovered.bridge.call("dsh_job", { action: "list" })).isError); recovered.update(config);
    assert.ok(!(await recovered.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })).isError);
  }
});
test("原地任务父子目录互斥、收尾中仍占用且分档命令未开启时不创建 Agent", async t => {
  const base = configFor(temporary(t)), config: BridgeConfig = { ...base, pwsh_access: { read_write: false, read_only: true }, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], child = path.join(root, "sub"); fs.mkdirSync(child);
  const api = services(config), task = await api.manager.create(config, child);
  await assert.rejects(api.manager.create(config, root), { code: "TASK_CONFLICT" }); await assert.rejects(api.manager.create(config, child), { code: "TASK_CONFLICT" });
  await api.manager.dispose(); const recovered = services(config); await recovered.manager.recover(config); assert.equal(recovered.mock.counters().created, 0);
  assert.match(textOf(await recovered.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "可写档未开命令" })), /PWSH_DISABLED/); assert.equal(recovered.mock.counters().created, 0);
  recovered.update({ ...config, pwsh_access: { read_write: true, read_only: true } });
  assert.ok(!(await recovered.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "可写档开命令后原地可用" })).isError); assert.equal(recovered.mock.counters().created, 1);
  recovered.manager.get(task.id, config).cleanupAction = "keep";
  await assert.rejects(recovered.manager.create(config, root), { code: "TASK_CONFLICT" }); await recovered.manager.finishTask(config, task.id, "keep");
  const parent = await recovered.manager.create(config, root); await assert.rejects(recovered.manager.create(config, child), { code: "TASK_CONFLICT" }); await recovered.manager.finishTask(config, parent.id, "keep");
});
test("workspace_list 返回双模式能力、坏目录独立容错及旧 Worktree 索引兼容", async t => {
  const directory = temporary(t), base = configFor(directory), config: BridgeConfig = { ...base, pwsh_access: { read_write: true, read_only: false }, security: { ...base.security, enable_pwsh: true } }, root = config.allowed_workspaces[0], plain = path.join(directory, "plain"); fs.mkdirSync(plain); await initRepo(config);
  const missing = path.join(directory, "missing"), combined: BridgeConfig = { ...config, allowed_workspaces: [root, plain, missing], writable_workspaces: [root, plain], readonly_workspaces: [missing] }, api = services(combined);
  const reply = await api.bridge.call("workspace_list", {}); assert.ok(!reply.isError, textOf(reply));
  const listed = JSON.parse(textOf(reply)) as { workspaces: Array<{ git: string; edit_mode: string; access_label: string; pwsh_available: boolean; note?: string }> };
  assert.equal(listed.workspaces[0].edit_mode, "in-place-git"); assert.equal(listed.workspaces[0].pwsh_available, true); assert.equal(listed.workspaces[1].edit_mode, "in-place-backup"); assert.equal(listed.workspaces[1].pwsh_available, true); assert.equal(listed.workspaces[2].pwsh_available, false); assert.ok(listed.workspaces[2].note);
  const legacyConfig = { ...config, isolation: { ...config.isolation, git_mode: "worktree" as const } };
  api.update(legacyConfig); assert.equal(JSON.parse(textOf(await api.bridge.call("workspace_list", {}))).workspaces[0].edit_mode, "worktree");
  const task = await api.manager.create(legacyConfig, root); await api.manager.dispose();
  const { mode: _mode, ...oldRecord } = task; const { handle: _handle, ...diskRecord } = oldRecord;
  atomicJson(path.join(config.projectRoot, "data", "tasks.json"), [diskRecord]);
  const restored = services(config); await restored.manager.recover(config); assert.equal(restored.manager.list()[0].mode, "worktree"); assert.equal(restored.mock.counters().created, 1); await restored.manager.finishTask(config, task.id, "discard");
});
test("两档内嵌 enable_pwsh 解析、免任务执行、Git 主库只读沙盒与后台命令句柄淘汰", async t => {
  const directory = temporary(t), base = configFor(directory), rwPlain = base.allowed_workspaces[0], roDir = path.join(directory, "ro"), gitDir = path.join(directory, "gitrepo");
  fs.mkdirSync(roDir); fs.mkdirSync(gitDir);
  await gitExec(["init", gitDir]); await gitExec(["-C", gitDir, "config", "user.name", "离线验收"]); await gitExec(["-C", gitDir, "config", "user.email", "offline@example.invalid"]); await gitExec(["-C", gitDir, "config", "commit.gpgSign", "false"]);
  fs.writeFileSync(path.join(gitDir, "a.txt"), "初始\n"); await gitExec(["-C", gitDir, "add", "a.txt"]); await gitExec(["-C", gitDir, "commit", "--no-verify", "-m", "初始提交"]);
  const yaml = `server: ${JSON.stringify(base.server)}\nallowed_workspaces:\n  read_write:\n    enable_pwsh: false\n    paths: [${JSON.stringify(rwPlain)}, ${JSON.stringify(gitDir)}]\n  read_only:\n    enable_pwsh: true\n    paths: [${JSON.stringify(roDir)}]\nsecurity:\n  blocked_file_patterns: []\n  history_scope: allowed_only\nisolation: ${JSON.stringify(base.isolation)}\noauth: ${JSON.stringify(base.oauth)}\nskills: ${JSON.stringify({ user_dir: path.join(directory, "test-skills") })}\n`;
  fs.writeFileSync(base.configPath, yaml);
  fs.writeFileSync(path.join(base.projectRoot, ".env"), `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=离线测试\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`);
  const warnings: string[] = [], loader = new ConfigLoader(base.projectRoot, msg => warnings.push(msg)), snap = loader.getConfigSnapshot();
  assert.deepEqual(pwshAccess(snap), { read_write: false, read_only: true });
  assert.equal(snap.security.enable_pwsh, true);
  assert.equal(workspacePwshEnabled(snap, roDir), true);
  assert.equal(workspacePwshEnabled(snap, rwPlain), false);
  const api = services(snap);
  assert.equal(api.bridge.toolNames().length, 12);
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { command: "Get-Date", description: "缺少目标" })), /ARGUMENT_REQUIRED/);
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { workspace: rwPlain, command: "Get-Date", description: "可写档关闭" })), /PWSH_DISABLED/);
  const fg = await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "Get-Date", description: "只读档前台命令" });
  assert.ok(!fg.isError, textOf(fg)); assert.equal(api.mock.modes.at(-1), "read-only"); assert.equal(api.mock.counters().created, 1); assert.equal(api.mock.counters().disposed, 1);
  // 开启可写档命令：普通目录免任务为 workspace-write；有提交 Git 主目录免任务为 read-only 防直改主分支。
  const bothOn: BridgeConfig = { ...snap, pwsh_access: { read_write: true, read_only: true } }; api.update(bothOn);
  assert.ok(!(await api.bridge.call("dsh_pwsh", { workspace: rwPlain, command: "Get-Date", description: "普通可写免任务" })).isError);
  assert.equal(api.mock.modes.at(-1), "workspace-write");
  assert.ok(!(await api.bridge.call("dsh_pwsh", { workspace: gitDir, command: "Get-Date", description: "Git 主库免任务只读保护" })).isError);
  assert.equal(api.mock.modes.at(-1), "read-only");
  // 无任务后台作业全闭环及 16 槽位上限与空闲淘汰。
  const agentJobs = new Map<string, JobSnapshot[]>();
  const allJobs = new Map<string, JobSnapshot>();
  api.mock.ctx.jobs.list = caller => caller ? (agentJobs.get(caller) ?? []) : [...allJobs.values()];
  api.mock.ctx.jobs.get = id => { const j = allJobs.get(id); if (!j) throw new Error("不存在"); return j; };
  api.mock.ctx.jobs.kill = id => { api.mock.ctx.jobs.get(id).status = "killed"; return "requested"; };
  const origExec = api.mock.ctx.tools.execute;
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    const parsedArgs = JSON.parse(first.arguments) as Record<string, unknown>;
    if (first.name === "pwsh" && parsedArgs.run_in_background) {
      const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: String(parsedArgs.description), owner: input.agent!.id, status: "running", startedAt: Date.now() };
      allJobs.set(job.id, job); agentJobs.set(input.agent!.id, [...(agentJobs.get(input.agent!.id) ?? []), job]);
      return { results: [{ callId: first.id, result: { isError: false, value: { jobId: job.id }, content: [{ type: "text", text: job.id }] } }] };
    }
    return origExec(input);
  };
  const startedIds: string[] = [];
  for (let i = 0; i < 16; i++) {
    const bg = await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "Start-Sleep 5", description: `后台-${i}`, run_in_background: true });
    assert.ok(!bg.isError, textOf(bg)); startedIds.push(/job_id: (\S+)/.exec(textOf(bg))![1]);
  }
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "Start-Sleep 5", description: "超限", run_in_background: true })), /TASK_LIMIT/);
  const listJson = JSON.parse(textOf(await api.bridge.call("dsh_job", { action: "list" }))) as Array<{ id: string; workspace?: string }>;
  assert.equal(listJson.length, 16); assert.ok(listJson[0].workspace);
  assert.ok(!(await api.bridge.call("dsh_job", { action: "output", job_id: startedIds[0], wait_ms: 0 })).isError);
  assert.ok(!(await api.bridge.call("dsh_job_kill", { job_id: startedIds[0] })).isError);
  // 第 0 个被 kill 后已不再 running，新后台命令自动淘汰其旧句柄并成功创建。
  assert.ok(!(await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "Start-Sleep 5", description: "淘汰后新建", run_in_background: true })).isError);
  await api.bridge.dispose();
});
function oauthSettings(config: BridgeConfig): OAuthSettings {
  return {
    baseUrl: config.server.public_base_url,
    adminSecret: config.env.adminSecret,
    clientId: config.env.clientId,
    clientSecret: config.env.clientSecret,
    allowedRedirectUris: config.oauth.allowed_redirect_uris,
    allowedRedirectUriPatterns: config.oauth.allowed_redirect_uri_patterns,
    allowDynamicRegistration: config.oauth.allow_dynamic_registration,
    lockRegistrationAfterBind: config.oauth.lock_registration_after_bind,
    unactivatedClientTtlMinutes: config.oauth.unactivated_client_ttl_minutes,
    accessTokenTtlHours: config.oauth.access_token_ttl_hours,
    refreshTokenTtlDays: config.oauth.refresh_token_ttl_days
  };
}
function parsed(output: HttpOutput): Record<string, unknown> { return JSON.parse(output.body) as Record<string, unknown>; }
function formValues(output: HttpOutput): { csrf: string; cookie: string } {
  return { csrf: /name="csrf" value="([^"]+)"/.exec(output.body)![1], cookie: output.headers["set-cookie"].split(";", 1)[0] };
}
test("delete 在 Worktree 删除跟踪、未跟踪文件与目录，keep 快照隔离且 discard 放弃", async t => {
  const config = worktreeConfig(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  await initRepo(config);
  fs.mkdirSync(path.join(root, "tracked")); fs.writeFileSync(path.join(root, "tracked/child.txt"), "跟踪子文件\n");
  // 删除正文超过 gitExecRaw 的缓冲上限，审阅必须只保留删除状态与统计。
  fs.writeFileSync(path.join(root, "large.txt"), "大文件文本\n".repeat(1200000));
  await gitExec(["-C", root, "add", "tracked", "large.txt"]); await gitExec(["-C", root, "commit", "-m", "删除测试基线"]);
  const head = (await gitExec(["-C", root, "rev-parse", "HEAD"])).trim();
  const task = await api.manager.create(config, root);
  assert.equal(task.mode, "worktree"); if (task.mode !== "worktree") throw new Error("预期隔离任务");
  fs.writeFileSync(path.join(task.worktreeDir, "untracked.txt"), "未跟踪");
  fs.mkdirSync(path.join(task.worktreeDir, "empty")); fs.mkdirSync(path.join(task.worktreeDir, "untracked-dir/deep"), { recursive: true });
  fs.writeFileSync(path.join(task.worktreeDir, "untracked-dir/deep/child.txt"), "临时");
  const reply = await editOk(api, root, [
    { kind: "delete", file_path: "hello.txt", recursive: false }, { kind: "delete", file_path: "untracked.txt", recursive: true },
    { kind: "delete", file_path: "empty" }, { kind: "delete", file_path: "tracked", recursive: true },
    { kind: "delete", file_path: "untracked-dir", recursive: true }, { kind: "delete", file_path: "large.txt" }
  ], task.id);
  assert.match(textOf(reply), /Git 不跟踪空目录/); assert.match(textOf(reply), /合并快照分支后才影响主工作区/);
  for (const name of ["hello.txt", "untracked.txt", "empty", "tracked", "untracked-dir", "large.txt"]) assert.equal(fs.existsSync(path.join(task.worktreeDir, name)), false);
  const review = await api.bridge.call("dsh_review", { task_id: task.id });
  assert.ok(!review.isError, textOf(review)); assert.match(textOf(review), /D hello\.txt/); assert.match(textOf(review), /删除 3 个/);
  assert.match(textOf(review), /large\.txt/); assert.doesNotMatch(textOf(review), /GIT_FAILED|大文件文本/);
  const keep = await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep", commit_message: "文件删除快照" });
  assert.ok(!keep.isError, textOf(keep));
  assert.equal((await gitExec(["-C", root, "ls-tree", "-r", "--name-only", task.branch])).trim(), "");
  assert.equal((await gitExec(["-C", root, "rev-parse", "HEAD"])).trim(), head);
  assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "旧内容\n"); assert.ok(fs.existsSync(path.join(root, "tracked/child.txt")));
  const next = await api.manager.create(config, root);
  await editOk(api, root, [{ kind: "delete", file_path: "hello.txt" }], next.id);
  await api.manager.finishTask(config, next.id, "discard");
  assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "旧内容\n");
});

test("原地 delete 保留原字节和多层空目录，宿主删除只读文件后 discard 完整恢复", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  const bytes = Buffer.from("\uFEFF第一行\r\n第二行\r\n", "utf8"), binary = Buffer.from([0, 3, 255, 10]);
  fs.writeFileSync(path.join(root, "hello.txt"), bytes);
  fs.mkdirSync(path.join(root, "_smoke_tmp/_MEI000074e42/empty/deeper"), { recursive: true });
  fs.mkdirSync(path.join(root, "_smoke_tmp/_MEI000074e42/other-empty"));
  const locked = path.join(root, "_smoke_tmp/_MEI000074e42/readonly.bin"); fs.writeFileSync(locked, binary);
  if (process.platform === "win32") fs.chmodSync(locked, 0o444);
  await editOk(api, root, [{ kind: "delete", file_path: "hello.txt" }, { kind: "delete", file_path: "_smoke_tmp", recursive: true }]);
  const task = inPlace(api.manager.list()[0]);
  assert.equal(fs.existsSync(path.join(root, "_smoke_tmp")), false);
  const review = textOf(await api.bridge.call("dsh_review", { task_id: task.id }));
  assert.match(review, /D hello\.txt/); assert.match(review, /deleted file mode 100644/); assert.match(review, /--- a\/hello\.txt/);
  assert.match(review, /二进制文件已删除/); assert.match(review, /已删除目录/);
  const finish = await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" }); assert.ok(!finish.isError, textOf(finish));
  assert.deepEqual(fs.readFileSync(path.join(root, "hello.txt")), bytes); assert.deepEqual(fs.readFileSync(locked), binary);
  for (const dir of ["_smoke_tmp", "_smoke_tmp/_MEI000074e42", "_smoke_tmp/_MEI000074e42/empty", "_smoke_tmp/_MEI000074e42/empty/deeper", "_smoke_tmp/_MEI000074e42/other-empty"]) assert.ok(fs.statSync(path.join(root, dir)).isDirectory());
  assert.equal(fs.existsSync(task.backupDir), false);
});

test("原地 delete 组合状态 A、B1、B2 与类型互换保护", async t => {
  for (const parent of [false, true]) await t.test(`A：删除${parent ? "父目录" : "文件"}后无变化并清理新建目录`, async st => {
    const config = configFor(temporary(st)), root = config.allowed_workspaces[0], api = services(config);
    await editOk(api, root, [{ kind: "write", file_path: "new/deep/file.txt", content: "任务新建" }]); const task = inPlace(api.manager.list()[0]);
    await editOk(api, root, [{ kind: "delete", file_path: parent ? "new" : "new/deep/file.txt", recursive: parent }], task.id);
    const review = textOf(await api.bridge.call("dsh_review", { task_id: task.id })); assert.match(review, /无变化 new\/deep\/file\.txt/); assert.doesNotMatch(review, /deleted file mode|已删除目录/);
    await api.manager.finishTask(config, task.id, "discard"); assert.equal(fs.existsSync(path.join(root, "new")), false);
  });
  await t.test("B1：删除原文件后重写同名文件仍按修改审阅并还原", async st => {
    const config = configFor(temporary(st)), root = config.allowed_workspaces[0], api = services(config); fs.writeFileSync(path.join(root, "file.txt"), "原字节\r\n");
    await editOk(api, root, [{ kind: "delete", file_path: "file.txt" }]); const task = inPlace(api.manager.list()[0]);
    await editOk(api, root, [{ kind: "write", file_path: "file.txt", content: "重新写入" }], task.id);
    assert.match(textOf(await api.bridge.call("dsh_review", { task_id: task.id })), /M file\.txt/);
    assert.equal(manifestOf(task).entries.length, 1); await api.manager.finishTask(config, task.id, "discard"); assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "原字节\r\n");
  });
  await t.test("B2：保护原有空目录及其祖先，discard 不误删重建目录", async st => {
    const config = configFor(temporary(st)), root = config.allowed_workspaces[0], api = services(config); fs.mkdirSync(path.join(root, "empty_orig"));
    await editOk(api, root, [{ kind: "delete", file_path: "empty_orig", recursive: true }]); const task = inPlace(api.manager.list()[0]);
    await editOk(api, root, [{ kind: "write", file_path: "empty_orig/temp.txt", content: "临时" }], task.id);
    reconcilePending(task, config); assert.deepEqual(manifestOf(task).removedDirs, ["empty_orig"]);
    await api.manager.finishTask(config, task.id, "discard"); assert.ok(fs.statSync(path.join(root, "empty_orig")).isDirectory()); assert.deepEqual(fs.readdirSync(path.join(root, "empty_orig")), []);
  });
  await t.test("已删除的原文件和原目录均禁止类型互换", async st => {
    const config = configFor(temporary(st)), root = config.allowed_workspaces[0], api = services(config); fs.mkdirSync(path.join(root, "dir")); fs.writeFileSync(path.join(root, "file.txt"), "原文件");
    await editOk(api, root, [{ kind: "delete", file_path: "dir" }, { kind: "delete", file_path: "file.txt" }]); const task = inPlace(api.manager.list()[0]);
    for (const file_path of ["dir", "file.txt/sub.txt"]) assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "write", file_path, content: "变换类型" }] })), /PATH_TYPE_SWAP/);
    assert.equal(fs.existsSync(path.join(root, "dir")), false); assert.equal(fs.existsSync(path.join(root, "file.txt")), false);
    await api.manager.finishTask(config, task.id, "discard"); assert.ok(fs.statSync(path.join(root, "dir")).isDirectory()); assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "原文件");
  });
});

test("delete 崩溃 pendingDelete 对账与旧版清单兼容回滚", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), task = inPlace(await api.manager.create(config, root));
  for (const name of ["gone.txt", "still.txt"]) { fs.writeFileSync(path.join(root, name), name); await prepareInPlaceWrite(task, config, name); }
  fs.mkdirSync(path.join(root, "still-dir"));
  const pending = manifestOf(task); for (const entry of pending.entries) entry.pendingDelete = true;
  pending.removedDirs = ["gone-dir", "still-dir"]; atomicJson(path.join(task.backupDir, "manifest.json"), pending);
  fs.unlinkSync(path.join(root, "gone.txt"));
  await api.manager.dispose(); const recovered = services(config); await recovered.manager.recover(config);
  const reconciled = manifestOf(task); assert.ok(reconciled.entries.every(entry => !entry.tainted && !entry.pending && entry.pendingDelete === undefined));
  assert.equal(reconciled.entries.find(entry => entry.path === "gone.txt")!.current, null);
  assert.equal(reconciled.entries.find(entry => entry.path === "still.txt")!.current, pending.entries[1].current);
  assert.deepEqual(reconciled.removedDirs, ["gone-dir"]);
  await recovered.manager.finishTask(config, task.id, "discard");
  assert.equal(fs.readFileSync(path.join(root, "gone.txt"), "utf8"), "gone.txt"); assert.ok(fs.statSync(path.join(root, "gone-dir")).isDirectory());
  const legacy = inPlace(await recovered.manager.create(config, root));
  const guard = await prepareInPlaceWrite(legacy, config, "still.txt"); fs.writeFileSync(guard.file, "旧版任务改动"); guard.settle(true);
  const oldManifest = manifestOf(legacy); delete oldManifest.removedDirs; for (const entry of oldManifest.entries) delete entry.pendingDelete;
  atomicJson(path.join(legacy.backupDir, "manifest.json"), oldManifest); reconcilePending(legacy, config);
  await recovered.manager.finishTask(config, legacy.id, "discard"); assert.equal(fs.readFileSync(path.join(root, "still.txt"), "utf8"), "still.txt");
});

test("delete 后外部占用原文件或目录时 discard 全量零写入", async t => {
  for (const occupied of ["同名文件", "同名目录", "目录位置改成文件"]) await t.test(occupied, async st => {
    const config = configFor(temporary(st)), root = config.allowed_workspaces[0], api = services(config);
    fs.writeFileSync(path.join(root, "untouched.txt"), "等待恢复"); fs.writeFileSync(path.join(root, "file.txt"), "原始"); fs.mkdirSync(path.join(root, "dir"));
    await editOk(api, root, [{ kind: "delete", file_path: "untouched.txt" }, { kind: "delete", file_path: "file.txt" }, { kind: "delete", file_path: "dir" }]);
    const task = inPlace(api.manager.list()[0]), occupiedPath = path.join(root, occupied === "目录位置改成文件" ? "dir" : "file.txt");
    if (occupied === "同名目录") fs.mkdirSync(occupiedPath); else fs.writeFileSync(occupiedPath, "外部占用");
    assert.match(textOf(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })), /DISCARD_CONFLICT/);
    assert.equal(fs.existsSync(path.join(root, "untouched.txt")), false); assert.equal(api.manager.list()[0].cleanupAction, undefined); assert.ok(fs.existsSync(task.backupDir));
    if (occupied === "同名目录") fs.rmdirSync(occupiedPath); else fs.unlinkSync(occupiedPath);
    await api.manager.finishTask(config, task.id, "discard"); assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "原始"); assert.ok(fs.statSync(path.join(root, "dir")).isDirectory());
  });
});

test("delete 根目录、参数冲突与非空目录拒绝，不留下根删除孤立任务", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  for (const op of [
    { kind: "delete", file_path: "." }, { kind: "edit", file_path: "file.txt", old_string: "旧", new_string: "新", recursive: false },
    ...["content", "old_string", "new_string", "replace_all"].map(field => ({ kind: "delete", file_path: "file.txt", [field]: field === "replace_all" ? false : "冲突" }))
  ]) {
    const reply = await api.bridge.call("dsh_edit", { workspace: root, ops: [op] }); assert.ok(reply.isError); assert.match(textOf(reply), op.file_path === "." ? /DELETE_ROOT_FORBIDDEN/ : /ARGUMENT_CONFLICT/); assert.equal(api.manager.list().length, 0);
  }
  fs.mkdirSync(path.join(root, "nonempty")); fs.writeFileSync(path.join(root, "nonempty/file.txt"), "保留");
  const failed = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "delete", file_path: "nonempty" }] }); assert.match(textOf(failed), /DIR_NOT_EMPTY/);
  assert.equal(fs.readFileSync(path.join(root, "nonempty/file.txt"), "utf8"), "保留");
  const task = inPlace(api.manager.list()[0]); assert.deepEqual(manifestOf(task).entries, []);
  assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "delete", file_path: "nonempty", recursive: false }] })), /DIR_NOT_EMPTY/);
  assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "delete", file_path: "missing" }] })), /FS_NOT_FOUND/);
  await editOk(api, root, [{ kind: "write", file_path: "compat.txt", content: "旧内容", old_string: "", new_string: "兼容字段", replace_all: false }, { kind: "edit", file_path: "compat.txt", old_string: "旧", new_string: "新", content: "兼容字段" }], task.id);
  assert.equal(fs.readFileSync(path.join(root, "compat.txt"), "utf8"), "新内容");
  await api.manager.finishTask(config, task.id, "discard");
});

test("delete 子树敏感路径、嵌套 Git、只读目录和 junction 在三种模式均零删除", async t => {
  for (const gitMode of [false, true, "in-place-git"] as const) for (const danger of [".env", ".git", "read-only", "junction", "secrets-rule"]) await t.test(`${gitMode === true ? "Worktree" : gitMode || "原地"} ${danger}`, async st => {
    const config = gitMode === true ? worktreeConfig(temporary(st)) : configFor(temporary(st)), root = config.allowed_workspaces[0], api = services(config);
    if (gitMode) await initRepo(config);
    const task = await api.manager.create(config, root), target = task.mode === "worktree" ? task.worktreeDir : task.workspace;
    fs.mkdirSync(path.join(target, "tree/deep"), { recursive: true }); fs.writeFileSync(path.join(target, "tree/sibling.txt"), "正常兄弟文件");
    let code: RegExp;
    if (danger === ".env") { fs.writeFileSync(path.join(target, "tree/deep/.env"), "虚构测试内容"); code = /FILE_BLOCKED/; }
    else if (danger === ".git") { fs.mkdirSync(path.join(target, "tree/deep/.git")); code = /FILE_BLOCKED|GIT_ROOT_REQUIRED/; }
    else if (danger === "read-only") {
      const restricted = path.join(root, "tree/deep"); fs.mkdirSync(restricted, { recursive: true });
      api.update({ ...config, allowed_workspaces: [root, restricted], readonly_workspaces: [restricted] }); code = /WORKSPACE_READ_ONLY/;
    } else if (danger === "secrets-rule") {
      fs.mkdirSync(path.join(target, "tree/deep/private")); fs.writeFileSync(path.join(target, "tree/deep/private/file.txt"), "受规则保护");
      api.update({ ...config, security: { ...config.security, blocked_file_patterns: ["tree/deep/private/**"] } }); code = /FILE_BLOCKED/;
    } else {
      fs.mkdirSync(path.join(target, "junction-target")); fs.writeFileSync(path.join(target, "junction-target/kept.txt"), "链接目标");
      fs.symlinkSync(path.join(target, "junction-target"), path.join(target, "tree/deep/link"), process.platform === "win32" ? "junction" : "dir"); code = /LINK_NOT_ALLOWED/;
    }
    const reply = await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "delete", file_path: "tree", recursive: true }] });
    assert.ok(reply.isError, textOf(reply)); assert.match(textOf(reply), code); assert.equal(fs.readFileSync(path.join(target, "tree/sibling.txt"), "utf8"), "正常兄弟文件"); assert.ok(fs.statSync(path.join(target, "tree/deep")).isDirectory());
    if (task.mode === "in-place") { assert.deepEqual(manifestOf(task).entries, []); assert.deepEqual(fs.readdirSync(path.join(task.backupDir, "blobs")), []); }
    await api.manager.finishTask(api.getConfig(), task.id, "discard");
  });
});

test("原地 delete 拒绝已备份文件的外部改动与后台作业竞争", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  fs.mkdirSync(path.join(root, "tree")); fs.writeFileSync(path.join(root, "tree/file.txt"), "原始"); fs.writeFileSync(path.join(root, "tree/sibling.txt"), "同级");
  await editOk(api, root, [{ kind: "edit", file_path: "tree/file.txt", old_string: "原始", new_string: "任务修改" }]); const task = inPlace(api.manager.list()[0]);
  fs.writeFileSync(path.join(root, "tree/file.txt"), "外部偷改");
  const conflict = await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "delete", file_path: "tree", recursive: true }] });
  assert.match(textOf(conflict), /EXTERNAL_CHANGE/); assert.equal(fs.readFileSync(path.join(root, "tree/sibling.txt"), "utf8"), "同级");
  const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: "删除互斥", status: "running", startedAt: Date.now() };
  api.mock.ctx.jobs.list = () => [job];
  for (const status of ["running", "stopping"] as const) {
    job.status = status;
    const busy = await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "delete", file_path: "tree/sibling.txt" }] }); assert.match(textOf(busy), /JOBS_RUNNING/); assert.ok(fs.existsSync(path.join(root, "tree/sibling.txt")));
  }
  api.mock.ctx.jobs.list = () => []; fs.writeFileSync(path.join(root, "tree/file.txt"), "原始");
  await api.manager.finishTask(config, task.id, "discard");
});

test("delete 节点、深度、累计备份及目录记录上限均在写入前拦截", async t => {
  assert.equal(MAX_DELETE_NODES, 512); assert.equal(MAX_DELETE_DEPTH, 32); assert.equal(MAX_TASK_BACKUP_BYTES, 64 * 1024 * 1024); assert.equal(MAX_REMOVED_DIRS, 1024);
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), task = inPlace(await api.manager.create(config, root));
  fs.mkdirSync(path.join(root, "many"));
  for (let index = 0; index < MAX_DELETE_NODES - 1; index++) fs.writeFileSync(path.join(root, "many", String(index)), "保留");
  assert.equal(prepareDelete(task, config, "many", true).files.length, MAX_DELETE_NODES - 1);
  fs.writeFileSync(path.join(root, "many/overflow"), "超额");
  assert.throws(() => prepareDelete(task, config, "many", true), { code: "DELETE_TOO_MANY_ITEMS" }); assert.equal(fs.readdirSync(path.join(root, "many")).length, MAX_DELETE_NODES);
  let deepest = path.join(root, "deep"); fs.mkdirSync(deepest);
  for (let index = 0; index < MAX_DELETE_DEPTH; index++) { deepest = path.join(deepest, "d"); fs.mkdirSync(deepest); }
  assert.equal(prepareDelete(task, config, "deep", true).dirs.length, MAX_DELETE_DEPTH + 1);
  fs.mkdirSync(path.join(deepest, "d")); assert.throws(() => prepareDelete(task, config, "deep", true), { code: "DELETE_TOO_DEEP" });
  fs.mkdirSync(path.join(root, "large"));
  for (const [name, size] of [["a", 32 * 1024 * 1024], ["b", 32 * 1024 * 1024], ["c", 1]] as const) { const file = path.join(root, "large", name); fs.writeFileSync(file, ""); fs.truncateSync(file, size); }
  await assert.rejects(executeInPlaceDelete(task, config, "large", true), { code: "BACKUP_TOO_LARGE" });
  assert.equal(fs.readdirSync(path.join(root, "large")).length, 3); assert.deepEqual(fs.readdirSync(path.join(task.backupDir, "blobs")), []);
  await executeInPlaceDelete(task, config, "large/a", false); await executeInPlaceDelete(task, config, "large/b", false);
  assert.equal(manifestOf(task).entries.reduce((sum, entry) => sum + entry.original!.size, 0), MAX_TASK_BACKUP_BYTES);
  await assert.rejects(executeInPlaceDelete(task, config, "large/c", false), { code: "BACKUP_TOO_LARGE" }); assert.equal(fs.readFileSync(path.join(root, "large/c")).length, 1);
  const oversized = path.join(root, "oversized"); fs.writeFileSync(oversized, ""); fs.truncateSync(oversized, 32 * 1024 * 1024 + 1);
  await assert.rejects(executeInPlaceDelete(task, config, "oversized", false), { code: "BACKUP_TOO_LARGE" }); assert.ok(fs.existsSync(oversized));
  fs.writeFileSync(path.join(root, "hard-original.txt"), "硬链接"); fs.linkSync(path.join(root, "hard-original.txt"), path.join(root, "hard-alias.txt"));
  await assert.rejects(executeInPlaceDelete(task, config, "hard-alias.txt", false), { code: "HARDLINK_NOT_ALLOWED" }); assert.equal(fs.readFileSync(path.join(root, "hard-original.txt"), "utf8"), "硬链接");
  fs.mkdirSync(path.join(root, "empty")); const manifest = manifestOf(task); manifest.removedDirs = Array.from({ length: MAX_REMOVED_DIRS }, (_, index) => `original-${index}`);
  atomicJson(path.join(task.backupDir, "manifest.json"), manifest);
  await assert.rejects(executeInPlaceDelete(task, config, "empty", false), { code: "DELETE_TOO_MANY_ITEMS" }); assert.ok(fs.statSync(path.join(root, "empty")).isDirectory());
  // 无需恢复虚构的历史目录，释放任务即可。
  await api.manager.finishTask(config, task.id, "keep");
});

test("delete 备份失败零残留、部分删除对账不误标 tainted 且可回滚", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), task = inPlace(await api.manager.create(config, root));
  fs.mkdirSync(path.join(root, "tree")); for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(root, "tree", name), name);
  const rename = fs.renameSync; let blobs = 0;
  try {
    fs.renameSync = (from, to) => { if (/^[0-9]+\.bin$/.test(path.basename(String(to))) && ++blobs === 2) throw Object.assign(new Error("模拟备份写入失败"), { code: "EIO" }); rename(from, to); };
    await assert.rejects(executeInPlaceDelete(task, config, "tree", true), /模拟备份写入失败/);
  } finally { fs.renameSync = rename; }
  assert.equal(fs.readdirSync(path.join(root, "tree")).length, 2); assert.deepEqual(manifestOf(task).entries, []); assert.deepEqual(fs.readdirSync(path.join(task.backupDir, "blobs")), []);
  const unlink = fs.unlinkSync; let removed = 0;
  try {
    fs.unlinkSync = file => { if (path.dirname(String(file)) === path.join(root, "tree") && ++removed === 2) throw Object.assign(new Error("模拟文件占用"), { code: "EBUSY" }); unlink(file); };
    await assert.rejects(executeInPlaceDelete(task, config, "tree", true), /模拟文件占用/);
  } finally { fs.unlinkSync = unlink; }
  const settled = manifestOf(task); assert.equal(settled.entries.length, 1); assert.equal(settled.entries[0].current, null); assert.equal(settled.entries[0].tainted, false); assert.equal(settled.entries[0].pending, false); assert.deepEqual(settled.removedDirs, []);
  assert.equal(fs.readdirSync(path.join(task.backupDir, "blobs")).length, 1);
  await api.manager.finishTask(config, task.id, "discard"); for (const name of ["a.txt", "b.txt"]) assert.equal(fs.readFileSync(path.join(root, "tree", name), "utf8"), name);
});

test("delete 补丁处理空文件、尾换行、二进制、大文本及备份损坏", t => {
  const dir = temporary(t), blob = path.join(dir, "blob.bin");
  const diff = (bytes: Buffer) => { fs.writeFileSync(blob, bytes); return deletedFileHunk("file.txt", blob, createHash("sha256").update(bytes).digest("hex")); };
  assert.equal(diff(Buffer.alloc(0)), "\ndiff --git a/file.txt b/file.txt\ndeleted file mode 100644\n");
  assert.match(diff(Buffer.from("第一行\r\n尾行")), /@@ -1,2 \+0,0 @@\n-第一行\r\n-尾行\n\\ No newline at end of file\n/);
  assert.doesNotMatch(diff(Buffer.from("尾换行\n")), /No newline/);
  assert.match(diff(Buffer.from([0, 1])), /二进制文件已删除/);
  assert.match(diff(Buffer.alloc(256 * 1024 + 1, 65)), /文本文件已删除/);
  assert.match(diff(Buffer.alloc(4 * 1024 * 1024 + 1, 65)), /大文件已删除/);
  assert.throws(() => deletedFileHunk("file.txt", blob, "0".repeat(64)), { code: "BACKUP_CORRUPTED" });
});

test("delete 同时检查父子工作区的无任务后台句柄，忽略无关工作区并在 Git 探测后重检", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config), task = inPlace(await api.manager.create(config, root));
  fs.mkdirSync(path.join(root, "child")); fs.writeFileSync(path.join(root, "file.txt"), "不应删除");
  const jobs = new Map<string, JobSnapshot[]>(); api.mock.ctx.jobs.list = agentId => agentId ? (jobs.get(agentId) ?? []) : [];
  for (const workspace of [root, path.join(root, "child"), path.dirname(root)]) {
    const source = await api.manager.createCommandAgent(root, workspace, "workspace-write"); api.manager.retainCommandAgent(source);
    const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: "其他句柄作业", status: "running", startedAt: Date.now() }; jobs.set(source.handle.agent.id, [job]);
    const reply = await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "delete", file_path: "file.txt" }] }); assert.match(textOf(reply), /JOBS_RUNNING/); assert.ok(fs.existsSync(path.join(root, "file.txt")));
    jobs.set(source.handle.agent.id, []);
  }
  await assert.rejects(executeInPlaceDelete(task, config, "file.txt", false, () => { throw Object.assign(new Error("探测后发现后台命令"), { code: "JOBS_RUNNING" }); }), { code: "JOBS_RUNNING" });
  assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "不应删除"); assert.deepEqual(fs.readdirSync(path.join(task.backupDir, "blobs")), []);
  const unrelated = await api.manager.createCommandAgent(root, path.join(path.dirname(root), "unrelated"), "workspace-write"); api.manager.retainCommandAgent(unrelated);
  jobs.set(unrelated.handle.agent.id, [{ id: randomUUID(), kind: "pwsh", label: "无关作业", status: "running", startedAt: Date.now() }]);
  await editOk(api, root, [{ kind: "delete", file_path: "file.txt" }], task.id); assert.equal(fs.existsSync(path.join(root, "file.txt")), false);
  await api.manager.finishTask(config, task.id, "discard"); assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "不应删除");
});

test("OAuth 内存注入完成 DCR、CSRF、PKCE、刷新轮换、哈希存储和即时吊销", async t => {
  const directory = temporary(t), config = configFor(directory), api = services(config), gateway = new HttpGateway(api.getConfig);
  t.after(() => gateway.dispose());
  const request = (input: Partial<HttpInput>) => gateway.route({ method: "POST", url: "/mcp", headers: { host: "127.0.0.1" }, ...input }, () => memoryMcpDispatch(api.bridge, input.body || {}));
  const unauthorized = await request({}); assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers["www-authenticate"], /resource_metadata=.*oauth-protected-resource/);
  assert.doesNotMatch(unauthorized.headers["www-authenticate"], /invalid_token/);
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
  const toolsResp = await request({ headers: authorization, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(toolsResp.status, 200);
  assert.equal(((parsed(toolsResp).result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools).find(item => item.name === "workspace_list")?.annotations?.readOnlyHint, true);
  const workspaceReply = await request({ headers: authorization, body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "workspace_list", arguments: {} } } }); assert.equal(workspaceReply.status, 200); assert.ok(parsed(workspaceReply).result);
  const rotated = await request({ url: "/oauth/token", body: { grant_type: "refresh_token", client_id: clientId, refresh_token: refresh } }); assert.equal(rotated.status, 200);
  assert.equal((await request({ url: "/oauth/token", body: { grant_type: "refresh_token", client_id: clientId, refresh_token: refresh } })).status, 400);
  const expiredBearer = await request({ headers: authorization });
  assert.equal(expiredBearer.status, 401);
  assert.match(expiredBearer.headers["www-authenticate"], /error="invalid_token"/);
  assert.match(expiredBearer.headers["www-authenticate"], /resource_metadata=.*oauth-protected-resource/);
  const auditText = fs.readFileSync(path.join(config.projectRoot, "logs", "audit.jsonl"), "utf8");
  const auditEntries = auditText.trim().split(/\r?\n/).map(line => JSON.parse(line) as Record<string, unknown>);
  assert.ok(auditEntries.some(e => e.tool === "oauth_token" && e.grant_type === "authorization_code" && e.code === "OK"));
  assert.ok(auditEntries.some(e => e.tool === "oauth_token" && e.grant_type === "refresh_token" && e.code === "OK"));
  assert.ok(auditEntries.some(e => e.tool === "oauth_token" && e.grant_type === "refresh_token" && e.code === "invalid_grant"));
  assert.ok(!auditText.includes(access) && !auditText.includes(refresh) && !auditText.includes(code) && !auditText.includes(config.env.adminSecret));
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
  const initialized = await invoke({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "离线测试", version: "1" } } });
  assert.ok(initialized.result);
  assert.equal(((initialized.result as Record<string, unknown>).serverInfo as { name: string }).name, buildMcpServerName({ publicBaseUrl: config.server.public_base_url }));
  assert.equal((initialized.result as Record<string, unknown>).instructions, BRIDGE_MCP_INSTRUCTIONS);
  const listed = await invoke({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const initialTools = (listed.result as Record<string, unknown>).tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
  assert.equal(initialTools.length, 9);
  for (const item of initialTools) assert.deepEqual(item.annotations, toolAnnotations[item.name as ToolName]);
  const workspace = await invoke({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "workspace_list", arguments: {} } }); assert.ok(workspace.result);
  const jsonOnlyAccept = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer " + config.env.staticToken }, body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }), signal: AbortSignal.timeout(10000) });
  assert.equal(jsonOnlyAccept.status, 200);
  api.update({ ...config, security: { ...config.security, enable_pwsh: true } });
  const updated = await invoke({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const updatedTools = (updated.result as Record<string, unknown>).tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
  assert.equal(updatedTools.length, 12);
  for (const item of updatedTools) assert.deepEqual(item.annotations, toolAnnotations[item.name as ToolName]);
});
test("MCP 服务名动态附加稳定电脑识别码，同名主机与中文主机名均可区分", () => {
  const first = buildMcpServerName({ hostname: "DESKTOP-WORK01", publicBaseUrl: "https://desktop-work01.tail000000.ts.net", platform: "win32", arch: "x64" });
  const same = buildMcpServerName({ hostname: "DESKTOP-WORK01", publicBaseUrl: "https://desktop-work01.tail000000.ts.net", platform: "win32", arch: "x64" });
  const otherMachine = buildMcpServerName({ hostname: "DESKTOP-WORK01", publicBaseUrl: "https://desktop-work01-1.tail000000.ts.net", platform: "win32", arch: "x64" });
  const nonAscii = buildMcpServerName({ hostname: "我的主力电脑", publicBaseUrl: "https://pc-a.tail000000.ts.net", platform: "win32", arch: "x64" });
  const longHost = buildMcpServerName({ hostname: "A".repeat(40) + "---", publicBaseUrl: "https://long.tail000000.ts.net", platform: "win32", arch: "x64" });
  assert.equal(first, same);
  assert.match(first, /^gemini-dsh-bridge-desktop-work01-[a-f0-9]{6}$/);
  assert.notEqual(first, otherMachine);
  assert.match(nonAscii, /^gemini-dsh-bridge-[a-f0-9]{6}$/);
  assert.match(longHost, /^gemini-dsh-bridge-a{24}-[a-f0-9]{6}$/);
});
test("动态客户端密钥仅存哈希，授权码与访问令牌到期后拒绝", async t => {
  const directory = temporary(t), config = configFor(directory), settings = oauthSettings(config);
  let now = Date.now();
  const core = new OAuthCore({ dataDir: path.join(directory, "oauth"), getSettings: () => settings, now: () => now }); t.after(() => core.dispose());
  assert.equal((await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: ["https://google.example.invalid/redirect"] } })).status, 400);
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
  now += settings.accessTokenTtlHours * 3600 * 1000 + 1;
  assert.equal(core.authorizeBearer("Bearer " + String(token.access_token)), false);
});
test("KeyedQueue 同键串行、异键并行、超时放弃及多键顺序获取", async () => {
  const queue = new KeyedQueue();
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
  };
  const order: string[] = [];
  const d1 = deferred();
  const first = queue.run("same", async () => { order.push("start-1"); await d1.promise; order.push("end-1"); });
  const second = queue.run("same", async () => { order.push("start-2"); order.push("end-2"); });
  const other = queue.run("other", async () => { order.push("other"); return "ok"; });
  assert.equal(await other, "ok");
  assert.deepEqual(order, ["start-1", "other"]);
  d1.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["start-1", "other", "end-1", "start-2", "end-2"]);

  const busy = deferred();
  let abandonedExecuted = false;
  const holder = queue.run("busy", async () => { await busy.promise; });
  await assert.rejects(
    queue.run("busy", async () => { abandonedExecuted = true; }, 15),
    (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "WORKSPACE_BUSY")
  );
  busy.resolve();
  await holder;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(abandonedExecuted, false);

  const outer = deferred();
  const holdOuter = queue.run("ws:a", async () => { await outer.promise; });
  let innerBeforeOuter = false;
  const both = queue.runAll(["ws:a", "task:1"], async () => "done");
  await queue.run("task:1", async () => { innerBeforeOuter = true; });
  assert.equal(innerBeforeOuter, true);
  outer.resolve();
  assert.equal(await both, "done");
  await holdOuter;
});
test("dsh_pwsh 前台窗口内结束：输出正文与非零退出码标记及句柄释放", async t => {
  const base = configFor(temporary(t)), config: BridgeConfig = { ...base, pwsh_access: { read_write: false, read_only: true }, security: { ...base.security, enable_pwsh: true } };
  const roDir = path.join(path.dirname(config.allowed_workspaces[0]), "ro");
  fs.mkdirSync(roDir);
  const roConfig: BridgeConfig = { ...config, allowed_workspaces: [roDir], writable_workspaces: [], readonly_workspaces: [roDir] };
  const api = services(roConfig);
  const jobStore = new Map<string, { snapshot: JobSnapshot; text: string }>();
  let nextExit = 0;
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    const parsedArgs = JSON.parse(first.arguments) as Record<string, unknown>;
    const id = randomUUID();
    jobStore.set(id, {
      snapshot: { id, kind: "pwsh", label: String(parsedArgs.description), status: "completed", detail: `exit code: ${nextExit}`, exitCode: nextExit, startedAt: Date.now() },
      text: `结果-${nextExit}`
    });
    return { results: [{ callId: first.id, result: { isError: false, value: { jobId: id }, content: [{ type: "text", text: id }] } }] };
  };
  api.mock.ctx.jobs.get = id => jobStore.get(id)!.snapshot;
  api.mock.ctx.jobs.wait = async id => jobStore.get(id)!.snapshot;
  api.mock.ctx.jobs.read = id => {
    const entry = jobStore.get(id)!;
    return { chunks: [{ at: 0, text: entry.text, channel: "stdout" }], lossy: false, job: entry.snapshot };
  };

  const ok = await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "Write-Output ok", description: "正常结束" });
  assert.ok(!ok.isError, textOf(ok));
  assert.equal(textOf(ok), "结果-0");
  assert.doesNotMatch(textOf(ok), /退出码/);
  assert.equal(api.mock.counters().created, 1); assert.equal(api.mock.counters().disposed, 1);

  nextExit = 2;
  const nonZero = await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "exit 2", description: "非零退出" });
  assert.ok(!nonZero.isError, textOf(nonZero));
  assert.match(textOf(nonZero), /结果-2/);
  assert.match(textOf(nonZero), /\[退出码：2\]/);
  assert.equal(api.mock.counters().created, 2); assert.equal(api.mock.counters().disposed, 2);
});
test("dsh_pwsh 前台超时自动转后台：返回 job_id、保留句柄且 dsh_job 可见", async t => {
  const base = configFor(temporary(t)), config: BridgeConfig = { ...base, security: { ...base.security, enable_pwsh: true } };
  const root = config.allowed_workspaces[0], api = services(config);
  const agentJobs = new Map<string, JobSnapshot[]>(), allJobs = new Map<string, JobSnapshot>();
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    const parsedArgs = JSON.parse(first.arguments) as Record<string, unknown>;
    const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: String(parsedArgs.description), owner: input.agent!.id, status: "running", startedAt: Date.now() };
    allJobs.set(job.id, job); agentJobs.set(input.agent!.id, [job]);
    return { results: [{ callId: first.id, result: { isError: false, value: { jobId: job.id }, content: [{ type: "text", text: job.id }] } }] };
  };
  api.mock.ctx.jobs.list = caller => caller ? (agentJobs.get(caller) ?? []) : [...allJobs.values()];
  api.mock.ctx.jobs.get = id => allJobs.get(id)!;
  api.mock.ctx.jobs.wait = async id => allJobs.get(id)!;
  api.mock.ctx.jobs.read = id => ({ chunks: [{ at: 0, text: "部分输出", channel: "stdout" }], lossy: false, job: allJobs.get(id)! });

  const reply = await api.bridge.call("dsh_pwsh", { workspace: root, command: "Start-Sleep 60", description: "慢命令", timeout_ms: 1000 });
  assert.ok(!reply.isError, textOf(reply));
  const text = textOf(reply);
  const jobId = /job_id: (\S+)/.exec(text)?.[1];
  assert.ok(jobId);
  assert.match(text, /已自动转入后台继续运行/);
  assert.match(text, /dsh_job\(action="output"/);
  assert.match(text, /dsh_job_kill\(job_id=/);
  assert.match(text, /部分输出/);
  assert.equal(api.mock.counters().created, 1);
  assert.equal(api.mock.counters().disposed, 0);

  const list = JSON.parse(textOf(await api.bridge.call("dsh_job", { action: "list" }))) as Array<{ id: string }>;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, jobId);
  await api.bridge.dispose();
  assert.equal(api.mock.counters().disposed, 1);
});
test("dsh_pwsh 等待期间同工作区免任务 dsh_inspect 不阻塞且先行返回", async t => {
  const base = configFor(temporary(t)), config: BridgeConfig = { ...base, security: { ...base.security, enable_pwsh: true } };
  const root = config.allowed_workspaces[0], api = services(config);
  fs.writeFileSync(path.join(root, "hello.txt"), "并行可读内容\n");
  let resolveWait!: () => void, notifyWaitStarted!: () => void;
  const waitDone = new Promise<void>(r => { resolveWait = r; });
  const waitStarted = new Promise<void>(r => { notifyWaitStarted = r; });
  const origExec = api.mock.ctx.tools.execute;
  const jobStore = new Map<string, JobSnapshot>();
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    const parsedArgs = JSON.parse(first.arguments) as Record<string, unknown>;
    if (first.name === "pwsh" && parsedArgs.run_in_background) {
      const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: String(parsedArgs.description), status: "running", startedAt: Date.now() };
      jobStore.set(job.id, job);
      return { results: [{ callId: first.id, result: { isError: false, value: { jobId: job.id }, content: [{ type: "text", text: job.id }] } }] };
    }
    return origExec(input);
  };
  api.mock.ctx.jobs.get = id => jobStore.get(id)!;
  api.mock.ctx.jobs.wait = async id => {
    notifyWaitStarted();
    await waitDone;
    const job = jobStore.get(id)!;
    job.status = "completed";
    job.detail = "exit code: 0";
    job.exitCode = 0;
    return job;
  };
  api.mock.ctx.jobs.read = id => ({ chunks: [{ at: 0, text: "命令结束", channel: "stdout" }], lossy: false, job: jobStore.get(id)! });

  const pwshPromise = api.bridge.call("dsh_pwsh", { workspace: root, command: "Start-Sleep 5", description: "阻塞等待中的命令" });
  await waitStarted;
  const inspectReply = await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "hello.txt" }] });
  assert.ok(!inspectReply.isError, textOf(inspectReply));
  assert.match(textOf(inspectReply), /并行可读内容/);
  resolveWait();
  const pwshReply = await pwshPromise;
  assert.ok(!pwshReply.isError, textOf(pwshReply));
  assert.equal(textOf(pwshReply), "命令结束");
  await api.bridge.dispose();
});
test("read 底层参数错误翻译为明确提示且不泄露本机路径", async t => {
  const base = configFor(temporary(t)), root = base.allowed_workspaces[0], api = services(base);
  fs.writeFileSync(path.join(root, "sample.txt"), "行1\n");
  let mode: "limit" | "range" | "positive" = "limit";
  api.mock.ctx.tools.execute = async input => {
    const callId = input.calls[0].id;
    const error = mode === "limit"
      ? { message: "limit must be less than or equal to 10000" }
      : mode === "positive"
        ? { message: "offset must be a positive integer" }
        : { message: 'offset 5000 is out of range for "C:/x/y.py" (3146 lines)' };
    return { results: [{ callId, result: { isError: true, error, content: [] } }] };
  };

  const limitReply = await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "sample.txt", limit: 10000 }] });
  assert.equal(limitReply.isError, true);
  assert.match(textOf(limitReply), /READ_LIMIT_EXCEEDED/);
  assert.match(textOf(limitReply), /不能超过 10000 行/);

  mode = "range";
  const rangeReply = await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "sample.txt", offset: 5000 }] });
  assert.equal(rangeReply.isError, true);
  assert.match(textOf(rangeReply), /READ_OFFSET_OUT_OF_RANGE/);
  assert.match(textOf(rangeReply), /offset 5000 超出文件总行数/);
  assert.ok(!textOf(rangeReply).includes("C:/x/y.py"));

  mode = "positive";
  const posReply = await api.bridge.call("dsh_inspect", { workspace: root, ops: [{ kind: "read", file_path: "sample.txt" }] });
  assert.equal(posReply.isError, true);
  assert.match(textOf(posReply), /ARGUMENT_INVALID/);
});
test("dsh_codegraph 白名单索引边界、无 Shell 安全调用与敏感片段过滤", async t => {
  const dir = temporary(t), parentRepo = path.join(dir, "parent"), subDir = path.join(parentRepo, "sub"), outside = path.join(dir, "outside");
  fs.mkdirSync(path.join(parentRepo, ".codegraph"), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const stub = path.join(dir, "fake_codegraph.mjs");
  fs.writeFileSync(stub, [
    "const args = process.argv.slice(2);",
    "console.log('## Call Graph');",
    "console.log('ARGS=' + JSON.stringify(args));",
    "console.log('=== .env ===');",
    "console.log('SECRET_SHOULD_HIDE=123456');",
    "console.log('=== src/main.ts ===');",
    "console.log('export function hello() { return 1; }');"
  ].join("\n"));
  const base = configFor(dir);
  const subOnly: BridgeConfig = { ...base, allowed_workspaces: [subDir], readonly_workspaces: [subDir], writable_workspaces: [] };
  const api = services(subOnly);
  const previousBin = process.env.CODEGRAPH_BIN;
  process.env.CODEGRAPH_BIN = stub;
  try {
    // 1) 白名单外目录拒绝
    const denied = await api.bridge.call("dsh_codegraph", { workspace: outside, query: "hello" });
    assert.equal(denied.isError, true); assert.match(textOf(denied), /WORKSPACE_DENIED/);
    // 2) 子目录白名单不得越界向上命中父目录的 .codegraph
    const noIndex = await api.bridge.call("dsh_codegraph", { workspace: subDir, query: "hello" });
    assert.equal(noIndex.isError, true); assert.match(textOf(noIndex), /CODEGRAPH_NOT_INDEXED/);
    // 3) 授权父目录后可命中索引，参数原样传递且敏感片段被过滤
    api.update({ ...base, allowed_workspaces: [parentRepo], readonly_workspaces: [parentRepo], writable_workspaces: [] });
    const ok = await api.bridge.call("dsh_codegraph", { workspace: subDir, query: "hello & echo injected", max_files: 6 });
    assert.ok(!ok.isError, textOf(ok));
    const text = textOf(ok);
    assert.match(text, /## Call Graph/);
    assert.match(text, /"--max-files","6","--","hello & echo injected"/);
    assert.match(text, /\[已屏蔽敏感文件片段\]/);
    assert.doesNotMatch(text, /SECRET_SHOULD_HIDE/);
    assert.match(text, /export function hello/);
    assert.equal(api.mock.counters().created, 0);
  } finally {
    if (previousBin === undefined) delete process.env.CODEGRAPH_BIN;
    else process.env.CODEGRAPH_BIN = previousBin;
  }
});

test("方案三配置缺省、旧配置兼容、严格键名与范围校验", t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0];
  assert.deepEqual(isolationSettings(config), { git_mode: "in_place", worktree_workspaces: [], implicit_task_ttl_hours: 48, max_backup_total_mb: 256, max_git_snapshots_per_repo: 10 });
  const groups = `  read_write: [${JSON.stringify(root)}]`;
  const fixture = loaderFixture(config, groups);
  assert.equal(isolationSettings(fixture.loader.getConfigSnapshot()).git_mode, "in_place");
  const child = path.join(root, "sub"); fs.mkdirSync(child);
  const good = { ...config, isolation: { ...config.isolation, worktree_workspaces: [child], implicit_task_ttl_hours: 2.5, max_backup_total_mb: 1, max_git_snapshots_per_repo: 1 } };
  fs.writeFileSync(config.configPath, configYaml(good, groups));
  const loaded = fixture.loader.getConfigSnapshot(); assert.equal(useWorktree(loaded, child), true); assert.equal(useWorktree(loaded, root), false);
  for (const invalid of [{ git_mode: "typo" }, { git_mod: "worktree" }, { implicit_task_ttl_hours: 0 }, { implicit_task_ttl_hours: 8761 }, { max_backup_total_mb: 0 }, { max_backup_total_mb: 65537 }, { max_backup_total_mb: 1.5 }, { max_git_snapshots_per_repo: 0 }, { max_git_snapshots_per_repo: 101 }, { worktree_workspaces: [path.dirname(root)] }, { worktree_workspaces: [path.join(root, "missing")] }, { worktree_workspaces: [config.projectRoot] }]) {
    fs.writeFileSync(config.configPath, configYaml({ ...config, isolation: { ...config.isolation, ...invalid } } as BridgeConfig, groups));
    assert.equal(fixture.loader.getConfigSnapshot(), loaded); assert.ok(fixture.loader.lastError());
  }
  fs.writeFileSync(config.configPath, configYaml(good, `  read_only: [${JSON.stringify(root)}]`));
  assert.equal(fixture.loader.getConfigSnapshot(), loaded); assert.ok(fixture.loader.lastError());
});

test("真实 Git 私有快照不改索引分支或 stash，不执行钩子与 clean 过滤器", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  await initRepo(config);
  fs.writeFileSync(path.join(root, "hello.txt"), "预存未提交\r\n");
  await gitExec(["-C", root, "stash", "push", "-m", "已有暂存"]);
  fs.writeFileSync(path.join(root, "hello.txt"), "编辑前已有改动\r\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n"); fs.writeFileSync(path.join(root, "ignored.txt"), "被忽略");
  const special = "子目录/带 空格与\"引号.txt";
  // Windows 文件名禁止引号；空格、中文与制表符以各平台允许的形式覆盖。
  const name = process.platform === "win32" ? "子目录/带 空格.txt" : special;
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), "\uFEFF字节\r\n");
  const marker = path.join(path.dirname(root), "不应执行"), hooks = path.join(root, ".git/hooks");
  for (const hook of ["pre-commit", "post-commit", "reference-transaction"]) fs.writeFileSync(path.join(hooks, hook), `#!/bin/sh\nprintf unsafe > '${marker.replace(/\\/g, "/")}'\n`, { mode: 0o755 });
  await gitExec(["-C", root, "config", "filter.unsafe.clean", `sh -c 'echo unsafe > "${marker.replace(/\\/g, "/")}"; cat'`]);
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt filter=unsafe\n");
  const large = path.join(root, "large.bin"), fd = fs.openSync(large, "w"); fs.ftruncateSync(fd, 32 * 1024 * 1024 + 1); fs.closeSync(fd);
  fs.symlinkSync(path.join(root, "子目录"), path.join(root, "junction"), process.platform === "win32" ? "junction" : "dir");
  const index = fs.readFileSync(path.join(root, ".git/index"));
  const before = await Promise.all([["rev-parse", "HEAD"], ["branch", "--list"], ["stash", "list"], ["status", "--porcelain=v1", "-z"]].map(args => gitExec(["-C", root, ...args])));
  const task = inPlace(await api.manager.create(config, root)); assert.ok(task.snap); assert.ok(task.snap.skipped >= 2);
  assert.equal(task.snap.ref, `refs/gemini/snap/${task.id}`);
  assert.equal((await gitExec(["-C", root, "rev-parse", task.snap.ref + "^"])).trim(), before[0].trim());
  assert.equal(await gitExec(["-C", root, "show", `${task.snap.ref}:hello.txt`]), "编辑前已有改动\r\n");
  assert.equal(await gitExec(["-C", root, "show", `${task.snap.ref}:${name}`]), "\uFEFF字节\r\n");
  const files = await gitExec(["-C", root, "ls-tree", "-r", "--name-only", task.snap.ref]);
  assert.doesNotMatch(files, /ignored\.txt|large\.bin|junction/);
  assert.deepEqual(fs.readFileSync(path.join(root, ".git/index")), index);
  const after = await Promise.all([["rev-parse", "HEAD"], ["branch", "--list"], ["stash", "list"], ["status", "--porcelain=v1", "-z"]].map(args => gitExec(["-C", root, ...args])));
  assert.deepEqual(after, before); assert.equal(fs.existsSync(marker), false); assert.equal(fs.existsSync(path.join(task.backupDir, "snap.index")), false);
  await api.manager.finishTask(config, task.id, "keep"); assert.equal(fs.existsSync(marker), false);
});

test("Git 原地立即生效、隐式串行复用、双段审阅及 discard 还原到编辑前状态", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  fs.writeFileSync(path.join(root, "hello.txt"), "预存旧内容\r\n"); fs.writeFileSync(path.join(root, "other.txt"), "基线");
  const head = await gitExec(["-C", root, "rev-parse", "HEAD"]), branches = await gitExec(["-C", root, "branch", "--list"]);
  const one = await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "旧", new_string: "新" }]);
  const task = inPlace(api.manager.list()[0]); assert.ok(task.snap); assert.match(textOf(one), /无需调用 dsh_finish|之后不能再撤销/);
  const replies = await Promise.all(["a.txt", "b.txt"].map(file => editOk(api, root, [{ kind: "write", file_path: file, content: file }])));
  for (const reply of replies) { assert.match(textOf(reply), new RegExp(task.id)); assert.match(textOf(reply), /已自动复用/); }
  assert.equal(api.manager.list().length, 1); assert.equal(api.mock.counters().created, 1); assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "预存新内容\r\n");
  fs.writeFileSync(path.join(root, "other.txt"), "外部变化"); fs.writeFileSync(path.join(root, ".env"), "虚构敏感内容");
  const review = textOf(await api.bridge.call("dsh_review", { task_id: task.id }));
  assert.match(review, /Git 私有快照 \+ 逐文件备份/); assert.match(review, /其他变化/); assert.match(review, /M other\.txt/); assert.match(review, /已隐藏 1 项/); assert.doesNotMatch(review, /虚构敏感内容|外部变化/);
  const second = review.split("其他变化")[1]; assert.doesNotMatch(second, /M hello\.txt|A a\.txt|A b\.txt/);
  assert.equal(await gitExec(["-C", root, "rev-parse", "HEAD"]), head); assert.equal(await gitExec(["-C", root, "branch", "--list"]), branches);
  const ref = task.snap.ref;
  assert.ok(!(await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" })).isError);
  assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "预存旧内容\r\n"); assert.equal(fs.existsSync(path.join(root, "a.txt")), false);
  assert.equal(fs.readFileSync(path.join(root, "other.txt"), "utf8"), "外部变化"); assert.equal(fs.existsSync(task.backupDir), false);
  await assert.rejects(gitExec(["-C", root, "rev-parse", "--verify", ref]));
});

test("Git 原地 keep 不提交，快照降级仍能编辑和撤销，降级提示仅出现一次", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0]; await initRepo(config);
  const head = await gitExec(["-C", root, "rev-parse", "HEAD"]), mock = mockContext(), real = new GitSnapshot();
  const port: SnapshotPort = { create: async () => { throw new Error("模拟快照失败"); }, remove: task => real.remove(task), verify: task => real.verify(task), externalChanges: (task, cfg, paths) => real.externalChanges(task, cfg, paths), listRefs: task => real.listRefs(task) };
  const manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data/tasks.json"), port), bridge = new ToolBridge(mock.ctx, manager, () => config);
  const first = await bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "edit", file_path: "hello.txt", old_string: "旧", new_string: "新" }] });
  assert.ok(!first.isError, textOf(first)); assert.match(textOf(first), /降级为逐文件备份/);
  const task = inPlace(manager.list()[0]); assert.equal(task.snap, undefined);
  const next = await bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "new.txt", content: "新增" }] }); assert.doesNotMatch(textOf(next), /降级为逐文件备份/);
  await manager.finishTask(config, task.id, "discard"); assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "旧内容\n");
  const api = services(config); await editOk(api, root, [{ kind: "edit", file_path: "hello.txt", old_string: "旧", new_string: "新" }]);
  const kept = await api.bridge.call("dsh_finish", { task_id: api.manager.list()[0].id, action: "keep", commit_message: "不创建提交" });
  assert.ok(!kept.isError, textOf(kept)); assert.match(textOf(kept), /已忽略 commit_message/); assert.equal(await gitExec(["-C", root, "rev-parse", "HEAD"]), head);
  assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "新内容\n");
});

test("Git 子目录快照严格限定路径，空树与全忽略目录可建快照", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  fs.mkdirSync(path.join(root, "child")); fs.writeFileSync(path.join(root, "child/中文.txt"), "子目录基线");
  let task = inPlace(await api.manager.create(config, path.join(root, "child"))); assert.equal(task.git?.pathspec, "child"); assert.ok(task.snap);
  assert.equal(await gitExec(["-C", root, "ls-tree", "-r", "--name-only", "-z", task.snap.ref]), "child/中文.txt\0");
  await api.manager.finishTask(config, task.id, "keep");
  fs.mkdirSync(path.join(root, "empty")); task = inPlace(await api.manager.create(config, path.join(root, "empty"))); assert.ok(task.snap); assert.equal(task.snap.files, 0);
  await api.manager.finishTask(config, task.id, "keep");
  fs.mkdirSync(path.join(root, "ignored")); fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n"); fs.writeFileSync(path.join(root, "ignored/a.txt"), "忽略");
  task = inPlace(await api.manager.create(config, path.join(root, "ignored"))); assert.ok(task.snap); assert.equal(task.snap.files, 0);
  const blocked = await api.bridge.call("dsh_edit", { workspace: task.workspace, task_id: task.id, ops: [{ kind: "write", file_path: ".git/config", content: "禁止" }] }); assert.match(textOf(blocked), /FILE_BLOCKED/);
  await api.manager.finishTask(config, task.id, "discard");
});

test("热改 Worktree 不改变既有原地任务，严格创建及父子冲突仍保留", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); await initRepo(config); fs.mkdirSync(path.join(root, "child"));
  await editOk(api, root, [{ kind: "write", file_path: "a.txt", content: "立即" }]); const task = inPlace(api.manager.list()[0]);
  const forced: BridgeConfig = { ...config, isolation: { ...config.isolation, git_mode: "worktree" } }; api.update(forced);
  const reused = await editOk(api, root, [{ kind: "write", file_path: "b.txt", content: "复用" }]); assert.match(textOf(reused), new RegExp(task.id)); assert.equal(api.mock.counters().created, 1);
  await assert.rejects(api.manager.create(config, root), { code: "TASK_CONFLICT" });
  const conflict = await api.bridge.call("dsh_edit", { workspace: path.join(root, "child"), ops: [{ kind: "write", file_path: "c.txt", content: "冲突" }] }); assert.match(textOf(conflict), /TASK_CONFLICT/); assert.match(textOf(conflict), new RegExp(task.id));
  api.manager.get(task.id, config).cleanupAction = "keep"; await assert.rejects(api.manager.acquire(forced, root), { code: "TASK_CONFLICT" });
  await api.manager.finishTask(config, task.id, "keep"); const fresh = await api.manager.create(forced, root); assert.equal(fresh.mode, "worktree"); await api.manager.finishTask(forced, fresh.id, "discard");
});

test("原地 Git 恢复快照与活跃时间，缺失引用软降级，非法结构拒绝接管", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  await editOk(api, root, [{ kind: "write", file_path: "a.txt", content: "原地" }]); const task = inPlace(api.manager.list()[0]); assert.ok(task.snap);
  await api.bridge.dispose();
  const recovered = services(config); await recovered.manager.recover(config); assert.deepEqual(inPlace(recovered.manager.list()[0]).snap, task.snap); assert.equal(recovered.mock.counters().created, 0);
  const live = recovered.manager.get(task.id, config); await Promise.all([recovered.manager.ensureHandle(live), recovered.manager.ensureHandle(live)]); assert.equal(recovered.mock.counters().created, 1);
  const old = live.lastActiveAt!; recovered.manager.touch(live, old + 60_001); await recovered.bridge.dispose();
  await gitExec(["-C", root, "update-ref", "-d", task.snap.ref]);
  const downgraded = services(config); await downgraded.manager.recover(config); assert.equal(inPlace(downgraded.manager.list()[0]).snap, undefined); assert.equal(downgraded.manager.list()[0].lastActiveAt, old + 60_001);
  const index = path.join(config.projectRoot, "data/tasks.json"), base = downgraded.manager.list()[0];
  for (const invalid of [{ ...base, snap: { ...task.snap, ref: "refs/heads/main" } }, { ...base, snap: { ...task.snap, commit: "invalid" } }, { ...base, git: { ...task.git, commonDir: path.join(process.env.USERPROFILE ?? os.homedir(), ".codex") } }]) {
    atomicJson(index, [invalid]); const bytes = fs.readFileSync(index), rejected = services(config);
    await assert.rejects(rejected.manager.recover(config), { code: "TASK_INDEX_INVALID" }); await rejected.manager.dispose(); assert.deepEqual(fs.readFileSync(index), bytes);
  }
  atomicJson(index, [base]); await downgraded.manager.finishTask(config, task.id, "discard"); assert.equal(fs.existsSync(path.join(root, "a.txt")), false);
});

test("回收计划按 TTL、LRU、保护与九成迟滞选择", t => {
  const settings = { ...isolationSettings(configFor(temporary(t))), implicit_task_ttl_hours: 1, max_backup_total_mb: 1 }, mb = 1024 * 1024, now = 10 * 3_600_000;
  const candidates = [
    { id: "protected", lastActiveAt: 0, bytes: mb, protected: true },
    { id: "ttl", lastActiveAt: 0, bytes: mb, protected: false },
    { id: "lru", lastActiveAt: now - 100, bytes: mb / 2, protected: false },
    { id: "fresh", lastActiveAt: now, bytes: mb / 2, protected: false }
  ];
  assert.deepEqual(planReap(candidates, settings, now), ["ttl", "lru", "fresh"]);
  assert.deepEqual(planReap(candidates.slice(1), { ...settings, max_backup_total_mb: 3 }, now), ["ttl"]);
  assert.deepEqual(planReap([{ ...candidates[2], bytes: mb }], settings, now), []);
});

test("自动 TTL 收尾保留改动并清理双备份与审计，touch、白名单、配置和后台作业保护", async t => {
  const base = configFor(temporary(t)), config = { ...base, pwsh_access: { read_write: true, read_only: true } }, root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  await editOk(api, root, [{ kind: "write", file_path: "a.txt", content: "保留" }]); const task = inPlace(api.manager.list()[0]); assert.ok(task.snap);
  const now = task.createdAt + 49 * 3_600_000, live = api.manager.get(task.id, config), handle = await api.manager.ensureHandle(live);
  const job: JobSnapshot = { id: "test-job", kind: "pwsh", label: "保护", status: "running", startedAt: Date.now() };
  api.mock.ctx.jobs.list = caller => caller === handle.agent.id ? [job] : [];
  await api.bridge.reapIdleTasks(now); assert.equal(api.manager.list()[0].state, "active"); job.status = "stopping";
  await api.bridge.reapIdleTasks(now); assert.equal(api.manager.list()[0].state, "active"); job.status = "completed";
  api.update({ ...config, allowed_workspaces: [], writable_workspaces: [], readonly_workspaces: [] }); await api.bridge.reapIdleTasks(now); assert.equal(api.manager.list()[0].state, "active"); api.update(config);
  api.manager.touch(live, now); await api.bridge.reapIdleTasks(now); assert.equal(api.manager.list()[0].state, "active");
  const frozen = new ToolBridge(api.mock.ctx, api.manager, () => config, () => "配置错误"); await frozen.reapIdleTasks(now + 49 * 3_600_000); assert.equal(api.manager.list()[0].state, "active");
  await api.bridge.reapIdleTasks(now + 49 * 3_600_000); assert.equal(api.manager.list()[0].state, "kept");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "保留"); assert.equal(fs.existsSync(task.backupDir), false); await assert.rejects(gitExec(["-C", root, "rev-parse", "--verify", task.snap.ref]));
  assert.match(fs.readFileSync(path.join(config.projectRoot, "logs/audit.jsonl"), "utf8"), /auto_reap/);
  assert.match(textOf(await api.bridge.call("dsh_review", { task_id: task.id })), /TASK_NOT_ACTIVE.*闲置/);
});

test("备份总容量超限按 LRU 回收，Worktree 不自动回收", async t => {
  const base = configFor(temporary(t)), config = { ...base, isolation: { ...base.isolation, max_backup_total_mb: 1 } }, root = config.allowed_workspaces[0], api = services(config);
  for (const dir of ["one", "two"]) { fs.mkdirSync(path.join(root, dir)); fs.writeFileSync(path.join(root, dir, "a.txt"), "x".repeat(600 * 1024)); }
  for (const dir of ["one", "two"]) await editOk(api, path.join(root, dir), [{ kind: "edit", file_path: "a.txt", old_string: "x", new_string: "y" }]);
  const tasks = api.manager.list(); api.manager.get(tasks[0].id, config).lastActiveAt = Date.now() - 5000;
  await api.bridge.reapIdleTasks(); assert.equal(api.manager.list()[0].state, "kept"); assert.equal(api.manager.list()[1].state, "active"); assert.ok(fs.readFileSync(path.join(root, "one/a.txt"), "utf8").startsWith("y"));
  await api.manager.finishTask(config, tasks[1].id, "keep");
  const wtConfig = worktreeConfig(temporary(t)), wt = services(wtConfig); await initRepo(wtConfig); const task = await wt.manager.create(wtConfig, wtConfig.allowed_workspaces[0]);
  await wt.bridge.reapIdleTasks(task.createdAt + 100 * 3_600_000); assert.equal(wt.manager.list()[0].state, "active"); await wt.manager.finishTask(wtConfig, task.id, "discard");
});

test("快照数量上限先清理超时孤儿，再摘除最旧快照且保留任务备份", async t => {
  const base = configFor(temporary(t)), config = { ...base, isolation: { ...base.isolation, max_git_snapshots_per_repo: 1 } }, root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  for (const name of ["a", "b"]) { fs.mkdirSync(path.join(root, name)); fs.writeFileSync(path.join(root, name, "a.txt"), name); }
  const first = inPlace(await api.manager.create(config, path.join(root, "a"))), next = inPlace(await api.manager.create(config, path.join(root, "b"))); assert.ok(first.snap); assert.ok(next.snap);
  const orphan = `refs/gemini/snap/${randomUUID()}`; await gitExec(["-C", root, "update-ref", orphan, first.snap.commit]);
  await api.bridge.reapIdleTasks(Date.now() + 2 * 3_600_000);
  await assert.rejects(gitExec(["-C", root, "rev-parse", "--verify", orphan]));
  const remaining = api.manager.list().map(inPlace);
  assert.equal(remaining.filter(task => task.snap).length, 1);
  assert.equal(remaining.find(task => task.id === first.id)?.snap, undefined); assert.ok(remaining.find(task => task.id === next.id)?.snap);
  for (const task of remaining) { assert.equal(task.state, "active"); assert.ok(fs.existsSync(path.join(task.backupDir, "manifest.json"))); }
  for (const task of remaining) await api.manager.finishTask(config, task.id, "discard");
});

test("任务内慢命令不阻塞读取，持锁任务不会自动回收", async t => {
  const base = configFor(temporary(t)), config = { ...base, pwsh_access: { read_write: true, read_only: false } }, root = config.allowed_workspaces[0], api = services(config);
  fs.writeFileSync(path.join(root, "a.txt"), "读取内容"); const task = await api.manager.create(config, root);
  let started!: () => void, unblock!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; }), gate = new Promise<void>(resolve => { unblock = resolve; });
  const execute = api.mock.ctx.tools.execute;
  api.mock.ctx.tools.execute = async input => { if (input.calls[0]?.name === "pwsh") { started(); await gate; } return execute(input); };
  const command = api.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "慢命令" }); await entered;
  try {
    const read = await Promise.race([api.bridge.call("dsh_inspect", { workspace: root, task_id: task.id, ops: [{ kind: "read", file_path: "a.txt" }] }), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("读取被任务锁阻塞")), 1000); timer.unref(); })]);
    assert.ok(!read.isError, textOf(read)); assert.match(textOf(read), /读取内容/);
    await api.bridge.reapIdleTasks(Date.now() + 49 * 3_600_000); assert.equal(api.manager.list()[0].state, "active");
  } finally { unblock(); await command; }
  await api.manager.finishTask(config, task.id, "keep");
});

test("同一白名单内不重叠子工作区可并行编辑，父子目录保持互斥", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config);
  for (const name of ["a", "b"]) fs.mkdirSync(path.join(root, name));
  const first = await api.manager.create(config, path.join(root, "a")), second = await api.manager.create(config, path.join(root, "b"));
  let unblock!: () => void, started!: () => void; const gate = new Promise<void>(resolve => { unblock = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
  const execute = api.mock.ctx.tools.execute;
  api.mock.ctx.tools.execute = async input => { if (input.calls[0]?.name === "write" && input.agent!.session.header.cwd === first.workspace) { started(); await gate; } return execute(input); };
  const one = editOk(api, first.workspace, [{ kind: "write", file_path: "a.txt", content: "一" }], first.id); await entered;
  try {
    const reply = await Promise.race([editOk(api, second.workspace, [{ kind: "write", file_path: "b.txt", content: "二" }], second.id), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("无关子工作区被阻塞")), 1000); timer.unref(); })]); assert.ok(!reply.isError);
  } finally { unblock(); await one; }
  const conflict = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "c.txt", content: "冲突" }] }); assert.match(textOf(conflict), /TASK_CONFLICT/);
  for (const task of [first, second]) await api.manager.finishTask(config, task.id, "keep");
});

test("Git 原地任务与免任务根/子目录命令只读，Worktree 与普通任务可写，列表字段齐全", async t => {
  for (const mode of ["git", "plain", "worktree"] as const) await t.test({ git: "Git 原地", plain: "普通原地", worktree: "Worktree 副本" }[mode], async sub => {
    const base = mode === "worktree" ? worktreeConfig(temporary(sub)) : configFor(temporary(sub));
    const config = { ...base, pwsh_access: { read_write: true, read_only: true } }, root = config.allowed_workspaces[0], api = services(config);
    if (mode !== "plain") await initRepo(config); fs.mkdirSync(path.join(root, "child"));
    await editOk(api, root, [{ kind: "write", file_path: "new.txt", content: "新建" }]); const task = api.manager.list()[0];
    const start = api.mock.modes.length;
    const pwsh = await api.bridge.call("dsh_pwsh", { task_id: task.id, command: "Get-Date", description: "沙盒验证" }); assert.ok(!pwsh.isError, textOf(pwsh));
    if (mode === "git") assert.equal(api.mock.modes[start], "read-only"); else assert.equal(api.mock.modes.at(-1), "workspace-write");
    for (const workspace of [root, path.join(root, "child")]) {
      assert.ok(!(await api.bridge.call("dsh_pwsh", { workspace, command: "Get-Date", description: "免任务验证" })).isError);
      assert.equal(api.mock.modes.at(-1), mode === "plain" ? "workspace-write" : "read-only");
    }
    const listing = JSON.parse(textOf(await api.bridge.call("workspace_list", {})));
    assert.equal(listing.tasks[0].pwsh_sandbox, mode === "git" ? "read-only" : "workspace-write");
    assert.equal(listing.workspaces[0].pwsh_sandbox, mode === "plain" ? "workspace-write" : "read-only");
    assert.equal(typeof listing.tasks[0].idle_hours, "number"); assert.equal(listing.tasks[0].expires_in_hours === null, mode === "worktree");
    assert.equal(listing.tasks[0].snapshot === null, mode !== "git"); assert.equal(listing.isolation.git_mode, mode === "worktree" ? "worktree" : "in_place");
    if (mode !== "worktree") assert.equal(listing.workspaces[0].active_task_id, task.id);
    assert.equal(api.bridge.toolNames().length, 12); await api.manager.finishTask(config, task.id, "discard");
  });
});

test("Git 原地嵌套仓库与损坏元数据不降级绕过，强制目录配置仍创建 Worktree", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  const task = inPlace(await api.manager.create(config, root)), nested = path.join(root, "nested"); fs.mkdirSync(nested);
  await initRepo({ ...config, allowed_workspaces: [nested], writable_workspaces: [nested] });
  const edit = await api.bridge.call("dsh_edit", { workspace: root, task_id: task.id, ops: [{ kind: "write", file_path: "nested/new.txt", content: "禁止" }] }); assert.match(textOf(edit), /GIT_ROOT_REQUIRED/); assert.equal(fs.existsSync(path.join(nested, "new.txt")), false);
  await api.manager.finishTask(config, task.id, "keep");
  const forced = { ...config, isolation: { ...config.isolation, worktree_workspaces: [root] } };
  const wt = await api.manager.create(forced, root); assert.equal(wt.mode, "worktree"); await api.manager.finishTask(forced, wt.id, "discard");
  const broken = path.join(root, "broken"); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, ".git"), "gitdir: missing\n");
  api.update({ ...config, pwsh_access: { read_write: true, read_only: false } });
  const command = await api.bridge.call("dsh_pwsh", { workspace: broken, command: "Get-Date", description: "损坏仓库" });
  assert.ok(command.isError); assert.match(textOf(command), /GIT_STATE_UNKNOWN/);
});

test("现有外部 Worktree 内原地快照使用该副本的 HEAD 和索引", async t => {
  const base = configFor(temporary(t)), main = base.allowed_workspaces[0]; await initRepo(base);
  const linked = path.join(path.dirname(main), "linked"), mainHead = await gitExec(["-C", main, "rev-parse", "HEAD"]);
  await gitExec(["-C", main, "worktree", "add", "-b", "linked-test", linked]);
  fs.writeFileSync(path.join(linked, "linked.txt"), "副本专属"); await gitExec(["-C", linked, "add", "linked.txt"]); await gitExec(["-C", linked, "commit", "-m", "副本提交"]);
  const config = { ...base, allowed_workspaces: [linked], writable_workspaces: [linked] }, api = services(config), head = await gitExec(["-C", linked, "rev-parse", "HEAD"]);
  assert.notEqual(head, mainHead);
  const task = inPlace(await api.manager.create(config, linked)); assert.ok(task.snap); assert.equal(task.snap.head, head.trim());
  assert.equal(await gitExec(["-C", linked, "show", `${task.snap.ref}:linked.txt`]), "副本专属");
  await api.manager.finishTask(config, task.id, "discard"); await gitExec(["-C", main, "worktree", "remove", linked]);
});

test("大文件变化不误报删除，快照引用移位软降级且删除缺失引用幂等", async t => {
  const config = configFor(temporary(t)), root = config.allowed_workspaces[0], api = services(config); await initRepo(config);
  const task = inPlace(await api.manager.create(config, root)); assert.ok(task.snap);
  const fd = fs.openSync(path.join(root, "hello.txt"), "w"); fs.ftruncateSync(fd, 33 * 1024 * 1024); fs.closeSync(fd);
  const text = await api.manager.reviewTask(config, task.id); assert.doesNotMatch(text, /D hello\.txt/); assert.match(text, /未纳入快照/);
  await api.bridge.dispose(); await gitExec(["-C", root, "update-ref", task.snap.ref, task.snap.head]);
  const restored = services(config); await restored.manager.recover(config); assert.equal(inPlace(restored.manager.list()[0]).snap, undefined);
  await restored.manager.finishTask(config, task.id, "keep");
  await gitExec(["-C", root, "update-ref", "-d", task.snap.ref]); const snapshots = new GitSnapshot(); await snapshots.remove(task); await snapshots.remove(task);
});

test("子进程原始输入不转码，超时与超量输出失败且临时文件及时释放", async () => {
  const before = new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("gemini-bridge-process-")));
  const input = Buffer.from("\uFEFF中文\r\n\0字节"), expected = createHash("sha256").update(input).digest("hex");
  const digest = await runFileProcess(process.execPath, ["-e", 'const fs = require("node:fs"); const crypto = require("node:crypto"); process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(0)).digest("hex"));'], { input });
  assert.equal(digest.exitCode, 0); assert.equal(digest.stdout, expected);
  const timed = await runFileProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 100 }); assert.notEqual(timed.exitCode, 0);
  const large = await runFileProcess(process.execPath, ["-e", 'require("node:fs").writeFileSync(1, "x".repeat(17 * 1024 * 1024))']); assert.notEqual(large.exitCode, 0); assert.equal(large.error?.code, "MAX_BUFFER"); assert.equal(large.stdout, "");
  const missing = await runFileProcess("gemini-bridge-missing-executable-123456", []); assert.notEqual(missing.exitCode, 0);
  assert.deepEqual(new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("gemini-bridge-process-"))), before);
});

test("workspace_list 展示命令安全边界、统一任务恢复状态与未索引托管目录", async t => {
  const base = configFor(temporary(t)), root = base.allowed_workspaces[0];
  const roDir = path.join(path.dirname(root), "readonly-ws"); fs.mkdirSync(roDir);
  const wtRepo = path.join(path.dirname(root), "wt-repo"); fs.mkdirSync(wtRepo);
  await initRepo({ ...base, allowed_workspaces: [wtRepo], writable_workspaces: [wtRepo] });
  const config: BridgeConfig = {
    ...base,
    allowed_workspaces: [root, wtRepo, roDir],
    writable_workspaces: [root, wtRepo],
    readonly_workspaces: [roDir],
    pwsh_access: { read_write: true, read_only: true },
    isolation: { ...base.isolation, worktree_workspaces: [wtRepo] }
  };
  const api = services(config);
  const editReply = await api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "note.txt", content: "第一版" }] });
  assert.ok(!editReply.isError, textOf(editReply));
  const wtTask = await api.manager.create(config, wtRepo, "隔离任务");
  assert.equal(wtTask.mode, "worktree");
  const orphanName = "inplace-00000000-0000-4000-8000-000000000001";
  fs.mkdirSync(path.join(config.isolation.worktree_root, orphanName), { recursive: true });

  const initial = JSON.parse(textOf(await api.bridge.call("workspace_list", {}))) as Record<string, unknown>;
  assert.match(String(initial.pwsh_warning), /只读档开启命令/);
  const workspaces = initial.workspaces as Array<Record<string, unknown>>;
  assert.match(String(workspaces.find(item => item.workspace === roDir)?.pwsh_boundary), /只读沙盒仅限制写入/);
  assert.match(String(workspaces.find(item => item.workspace === root)?.pwsh_boundary), /不在 dsh_edit 备份回滚范围内/);
  const tasks = initial.tasks as Array<Record<string, unknown>>;
  const inPlaceView = tasks.find(item => item.workspace === root)!;
  assert.equal(inPlaceView.recovery_state, "ready");
  assert.equal(typeof inPlaceView.backup_dir, "string");
  assert.equal((inPlaceView.backup_summary as Record<string, unknown>).manifest_status, "ok");
  assert.equal((inPlaceView.backup_summary as Record<string, unknown>).tracked_files, 1);
  assert.equal((inPlaceView.backup_summary as Record<string, unknown>).conflict_count, 0);
  const wtView = tasks.find(item => item.task_id === wtTask.id)!;
  assert.equal(wtView.recovery_state, "ready");
  assert.equal(wtView.branch, wtTask.branch);
  assert.equal(typeof wtView.worktree_dir, "string");
  const untracked = initial.untracked_managed_dirs as { dirs: string[]; warning: string };
  assert.ok(untracked.dirs.includes(orphanName));

  // 外部改写已跟踪文件后，workspace_list 直接标出 conflict 与恢复提示。
  fs.writeFileSync(path.join(root, "note.txt"), "外部手改");
  const conflicted = JSON.parse(textOf(await api.bridge.call("workspace_list", {}))) as { tasks: Array<Record<string, unknown>> };
  const conflictView = conflicted.tasks.find(item => item.workspace === root)!;
  assert.equal(conflictView.recovery_state, "conflict");
  assert.equal((conflictView.backup_summary as Record<string, unknown>).conflict_count, 1);
  assert.match(String(conflictView.recovery_hint), /零写入拦截/);

  // 备份清单缺失时标出 backup_missing，并提示仅可 keep 释放。
  fs.unlinkSync(path.join(String(inPlaceView.backup_dir), "manifest.json"));
  const missing = JSON.parse(textOf(await api.bridge.call("workspace_list", {}))) as { tasks: Array<Record<string, unknown>> };
  const missingView = missing.tasks.find(item => item.workspace === root)!;
  assert.equal(missingView.recovery_state, "backup_missing");
  assert.equal((missingView.backup_summary as Record<string, unknown>).manifest_status, "missing");
  assert.match(String(missingView.recovery_hint), /keep/);

  await api.manager.finishTask(config, String(inPlaceView.task_id), "keep");
  await api.manager.finishTask(config, wtTask.id, "discard");
  await api.bridge.dispose();
});

test("本机与标准默认 config.yaml 零告警加载，兼容旧版配置并拦截危险回调正则", t => {
  const directory = temporary(t);
  // 1) 校验仓库根目录当前 config.yaml 可零告警正常加载（本机允许通过 skip-worktree 配置个人白名单与命令档位）。
  const localRoot = path.join(directory, "local-copy");
  fs.mkdirSync(localRoot, { recursive: true });
  fs.copyFileSync(path.join(sourceRoot, "config.yaml"), path.join(localRoot, "config.yaml"));
  fs.writeFileSync(
    path.join(localRoot, ".env"),
    `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=本机校验\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`
  );
  const localWarnings: string[] = [];
  const localLoader = new ConfigLoader(localRoot, message => localWarnings.push(message));
  const localSnap = localLoader.getConfigSnapshot();
  assert.equal(localLoader.lastError(), undefined);
  const unexpectedLocalWarnings = localSnap.oauth.access_token_ttl_hours > 24
    ? localWarnings.filter(item => !item.includes("超过 24 小时"))
    : localWarnings;
  assert.deepEqual(unexpectedLocalWarnings, []);
  assert.equal(typeof ghostSettings(localSnap).enabled, "boolean");
  assert.equal(typeof ghostSettings(localSnap).allow_actions, "boolean");
  assert.ok(localSnap.oauth.access_token_ttl_hours > 0 && localSnap.oauth.access_token_ttl_hours <= 8760);
  assert.equal(localSnap.oauth.refresh_token_ttl_days, 30);
  assert.equal(localSnap.oauth.lock_registration_after_bind, true);
  assert.equal(localSnap.oauth.unactivated_client_ttl_minutes, 15);

  // 2) 校验标准空白默认模板（两档空路径、命令关闭、缺省 OAuth 新字段时回退安全默认值）。
  const defaultRoot = path.join(directory, "default-template");
  fs.mkdirSync(defaultRoot, { recursive: true });
  fs.writeFileSync(
    path.join(defaultRoot, "config.yaml"),
    "\uFEFF" + [
      "server:",
      '  host: "127.0.0.1"',
      "  port: 8787",
      '  public_base_url: ""',
      "allowed_workspaces:",
      "  read_write:",
      "    enable_pwsh: false",
      "    paths: []",
      "  read_only:",
      "    enable_pwsh: false",
      "    paths: []",
      "security:",
      "  blocked_file_patterns: []",
      '  history_scope: "allowed_only"',
      "isolation:",
      `  worktree_root: ${JSON.stringify(path.join(directory, "wt-default"))}`,
      '  branch_prefix: "task/gemini-"',
      "oauth: {}"
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(defaultRoot, ".env"),
    `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=默认校验\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`
  );
  const defaultWarnings: string[] = [];
  const defaultLoader = new ConfigLoader(defaultRoot, message => defaultWarnings.push(message));
  const defaultSnap = defaultLoader.getConfigSnapshot();
  assert.equal(defaultLoader.lastError(), undefined);
  assert.deepEqual(defaultWarnings, []);
  assert.equal(defaultSnap.oauth.access_token_ttl_hours, 4);
  assert.equal(defaultSnap.oauth.refresh_token_ttl_days, 30);
  assert.equal(defaultSnap.oauth.lock_registration_after_bind, true);
  assert.equal(defaultSnap.oauth.unactivated_client_ttl_minutes, 15);
  assert.deepEqual([...defaultSnap.oauth.allowed_redirect_uri_patterns], [...DEFAULT_REDIRECT_URI_PATTERNS]);
  assert.deepEqual(defaultSnap.pwsh_access, { read_write: false, read_only: false });
  assert.equal(ghostSettings(defaultSnap).enabled, false);
  assert.equal(ghostSettings(defaultSnap).allow_actions, false);

  // 旧版配置缺省新增 OAuth 字段、且带 access_token_ttl_hours: 720 与旧 security.enable_pwsh 应兼容加载且告警不重复刷屏。
  const legacyRoot = path.join(directory, "legacy");
  const ws = path.join(directory, "ws");
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(
    path.join(legacyRoot, ".env"),
    `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=旧配置\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`
  );
  const baseLegacyYaml = [
    'server:',
    '  host: "127.0.0.1"',
    '  port: 8787',
    '  public_base_url: "https://bridge.example.test"',
    'allowed_workspaces:',
    `  read_write: [${JSON.stringify(ws)}]`,
    '  read_only: []',
    'security:',
    '  blocked_file_patterns: []',
    '  history_scope: "allowed_only"',
    '  enable_pwsh: false',
    'isolation:',
    `  worktree_root: ${JSON.stringify(path.join(directory, "wt-legacy"))}`,
    '  branch_prefix: "task/gemini-"',
    'oauth:',
    '  allow_dynamic_registration: true',
    '  access_token_ttl_hours: 720',
    '  allowed_redirect_uris:',
    '    - "https://oauth-redirect.googleusercontent.com/r/gemini"'
  ].join("\n");
  fs.writeFileSync(path.join(legacyRoot, "config.yaml"), "\uFEFF" + baseLegacyYaml);
  const legacyWarnings: string[] = [];
  const legacyLoader = new ConfigLoader(legacyRoot, message => legacyWarnings.push(message));
  const legacySnap = legacyLoader.getConfigSnapshot();
  assert.equal(legacyLoader.lastError(), undefined);
  assert.equal(legacySnap.oauth.lock_registration_after_bind, true);
  assert.equal(legacySnap.oauth.unactivated_client_ttl_minutes, 15);
  assert.equal(legacySnap.oauth.refresh_token_ttl_days, 30);
  assert.equal(legacySnap.oauth.access_token_ttl_hours, 720);
  assert.equal(legacyWarnings.filter(item => item.includes("超过 24 小时")).length, 1);
  // 文件签名未变化时再次读取不得重复告警。
  assert.equal(legacyLoader.getConfigSnapshot(), legacySnap);
  assert.equal(legacyWarnings.filter(item => item.includes("超过 24 小时")).length, 1);

  // 危险回调正则与非法 TTL 必须被拒绝，并保留上一份合法快照且设置 lastError。
  const dangerousPatterns = [
    "^https://.*$",
    "^https://[^/]+/r$",
    "^https://evil\\.com|a\\.googleusercontent\\.com/r$",
    "^https://a\\.googleusercontent\\.com/r|^https://evil\\.com/x$",
    "^https://evil\\.com\\?a\\.googleusercontent\\.com/r$",
    "^https://.{1,20}\\.googleusercontent\\.com/r$",
    "^https://[a-z.?]+\\.googleusercontent\\.com/r$",
    "^https://a\\.googleusercontent\\.com/r\\$",
    "https://oauth-redirect.googleusercontent.com/r",
    "^https://a\\.googleusercontent\\.com$",
    "^https://a\\.googleusercontent\\.com:8443/r$"
  ];
  for (const bad of dangerousPatterns) {
    assert.throws(() => validateRedirectPattern(bad), { code: "REDIRECT_PATTERN_INVALID" });
    fs.writeFileSync(
      path.join(legacyRoot, "config.yaml"),
      `\uFEFF${baseLegacyYaml}\n  allowed_redirect_uri_patterns:\n    - ${JSON.stringify(bad)}\n`
    );
    assert.equal(legacyLoader.getConfigSnapshot(), legacySnap);
    assert.ok(legacyLoader.lastError());
  }
  fs.writeFileSync(
    path.join(legacyRoot, "config.yaml"),
    `\uFEFF${baseLegacyYaml}\n  unactivated_client_ttl_minutes: 0\n`
  );
  assert.equal(legacyLoader.getConfigSnapshot(), legacySnap);
  assert.ok(legacyLoader.lastError());
  fs.writeFileSync(
    path.join(legacyRoot, "config.yaml"),
    `\uFEFF${baseLegacyYaml}\n  refresh_token_ttl_days: 366\n`
  );
  assert.equal(legacyLoader.getConfigSnapshot(), legacySnap);
  assert.ok(legacyLoader.lastError());
});

test("动态回调正则可配置化覆盖与关闭（[] 仅认精确 URI）", async t => {
  const directory = temporary(t), config = configFor(directory);
  const googleDynamic = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-0123456789abcdef01234567";
  const partnerDynamic = "https://custom.partner.example.com/oauth/a1b2c3d4";
  let patterns: readonly string[] = ["^https://custom\\.partner\\.example\\.com/oauth/[a-f0-9]{8}$"];
  const core = new OAuthCore({
    dataDir: path.join(directory, "oauth"),
    getSettings: () => ({
      ...oauthSettings(config),
      lockRegistrationAfterBind: false,
      allowedRedirectUriPatterns: patterns
    })
  });
  t.after(() => core.dispose());

  // 自定义模式覆盖后，匹配自定义模式的回调通过，默认 Google 动态回调反而被拒。
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [googleDynamic] } })).status,
    400
  );
  const regPartner = await core.handle({
    method: "POST",
    url: "/oauth/register",
    headers: {},
    body: { redirect_uris: [partnerDynamic], token_endpoint_auth_method: "none" }
  });
  assert.equal(regPartner.status, 201);
  const verifier = randomBytes(48).toString("base64url");
  const authUrl = "/oauth/authorize?" + new URLSearchParams({
    client_id: String(parsed(regPartner).client_id),
    response_type: "code",
    redirect_uri: partnerDynamic,
    state: "st-partner",
    code_challenge_method: "S256",
    code_challenge: pkceChallenge(verifier)
  });
  const form = formValues(await core.handle({ method: "GET", url: authUrl, headers: {} }));
  const approved = await core.handle({
    method: "POST",
    url: "/oauth/authorize",
    headers: { cookie: form.cookie },
    body: { csrf: form.csrf, approval_secret: config.env.adminSecret }
  });
  assert.equal(approved.status, 302);

  // 显式传空数组 [] 时关闭动态正则，仅精确 allowed_redirect_uris 可注册。
  patterns = [];
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [googleDynamic] } })).status,
    400
  );
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]] } })).status,
    201
  );
});

test("DCR 首次绑定自动收紧、未激活过期清理、并发槽位上限与老版 clients.json 兼容", async t => {
  const directory = temporary(t), config = configFor(directory);
  const dataDir = path.join(directory, "oauth");
  let now = Date.parse("2026-12-10T00:00:00Z");
  let lockRegistrationAfterBind = true;
  const settings = (): OAuthSettings => ({
    ...oauthSettings(config),
    lockRegistrationAfterBind,
    unactivatedClientTtlMinutes: 15,
    accessTokenTtlHours: 4,
    refreshTokenTtlDays: 30
  });
  const core = new OAuthCore({ dataDir, getSettings: settings, now: () => now });
  t.after(() => core.dispose());

  // 连续注册 8 个未激活客户端，第 9 个触发 429 上限保护；推进时钟超过 15 分钟后自动清理并恢复。
  for (let i = 0; i < 8; i++) {
    const r = await core.handle({
      method: "POST",
      url: "/oauth/register",
      headers: {},
      body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]], client_name: `待激活-${i}` }
    });
    assert.equal(r.status, 201);
  }
  const ninth = await core.handle({
    method: "POST",
    url: "/oauth/register",
    headers: {},
    body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]], client_name: "超限" }
  });
  assert.equal(ninth.status, 429);
  now += 15 * 60_000 + 1;

  // 过期清理后重新注册客户端 A；仅拿到 authorization_code 尚未换票时仍未锁定 DCR。
  const regA = await core.handle({
    method: "POST",
    url: "/oauth/register",
    headers: {},
    body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]], client_name: "主客户端A", token_endpoint_auth_method: "none" }
  });
  assert.equal(regA.status, 201);
  const clientA = String(parsed(regA).client_id);
  const clientsAfterPrune = JSON.parse(fs.readFileSync(path.join(dataDir, "clients.json"), "utf8").replace(/^\uFEFF/, "")) as Array<Record<string, unknown>>;
  assert.equal(clientsAfterPrune.length, 1);
  assert.equal(clientsAfterPrune[0].activated_at, null);

  const verifier = randomBytes(48).toString("base64url");
  const authUrl = "/oauth/authorize?" + new URLSearchParams({
    client_id: clientA,
    response_type: "code",
    redirect_uri: config.oauth.allowed_redirect_uris[0],
    state: "st-a",
    code_challenge_method: "S256",
    code_challenge: pkceChallenge(verifier)
  });
  const form = formValues(await core.handle({ method: "GET", url: authUrl, headers: {} }));
  const approved = await core.handle({
    method: "POST",
    url: "/oauth/authorize",
    headers: { cookie: form.cookie },
    body: { csrf: form.csrf, approval_secret: config.env.adminSecret }
  });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.location).searchParams.get("code")!;

  // 尚未换票激活前仍可注册第二个待激活客户端。
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]] } })).status,
    201
  );

  // 客户端 A 完成 authorization_code 首次换票后激活，DCR 自动收紧返回 403。
  const tokenResp = await core.handle({
    method: "POST",
    url: "/oauth/token",
    headers: {},
    body: { grant_type: "authorization_code", client_id: clientA, redirect_uri: config.oauth.allowed_redirect_uris[0], code, code_verifier: verifier }
  });
  assert.equal(tokenResp.status, 200);
  const issued = parsed(tokenResp);
  assert.equal(issued.expires_in, 4 * 3600);
  const blockedDcr = await core.handle({
    method: "POST",
    url: "/oauth/register",
    headers: {},
    body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]] }
  });
  assert.equal(blockedDcr.status, 403);
  assert.match(blockedDcr.body, /clients:revoke|lock_registration_after_bind/);

  // 已绑定客户端 A 可持续 refresh_token 滑动续期 30 天，旧 refresh_token 立即作废。
  now += 20 * 24 * 3600 * 1000;
  const refreshed = await core.handle({
    method: "POST",
    url: "/oauth/token",
    headers: {},
    body: { grant_type: "refresh_token", client_id: clientA, refresh_token: String(issued.refresh_token) }
  });
  assert.equal(refreshed.status, 200);
  assert.equal(parsed(refreshed).expires_in, 4 * 3600);
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/token", headers: {}, body: { grant_type: "refresh_token", client_id: clientA, refresh_token: String(issued.refresh_token) } })).status,
    400
  );
  const tokenList = JSON.parse(fs.readFileSync(path.join(dataDir, "tokens.json"), "utf8").replace(/^\uFEFF/, "")) as Array<{ refresh_expires_at: number }>;
  assert.equal(tokenList[0].refresh_expires_at, now + 30 * 24 * 3600 * 1000);

  // 临时热关闭 lock_registration_after_bind 后恢复允许注册；再切回 true 后吊销客户端 A 同样自动恢复开放。
  lockRegistrationAfterBind = false;
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]] } })).status,
    201
  );
  lockRegistrationAfterBind = true;
  assert.equal(revokeClients({ dataDir, clientId: clientA }).found, true);
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]] } })).status,
    201
  );

  // 老版 clients.json（缺少 activated_at 键）绝不被清理误删，可正常续期并阻断陌生 DCR。
  const legacyDir = path.join(directory, "legacy-oauth");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyRefresh = "legacy-refresh-token-value";
  const legacyCreated = now - 3 * 3600 * 1000;
  fs.writeFileSync(
    path.join(legacyDir, "clients.json"),
    "\uFEFF" + JSON.stringify([{
      client_id: "legacy-client-1",
      redirect_uris: [config.oauth.allowed_redirect_uris[0]],
      client_name: "旧版已绑定客户端",
      token_endpoint_auth_method: "none",
      created_at: legacyCreated
    }], null, 2)
  );
  fs.writeFileSync(
    path.join(legacyDir, "tokens.json"),
    "\uFEFF" + JSON.stringify([{
      access_hash: hashToken("legacy-access"),
      refresh_hash: hashToken(legacyRefresh),
      access_expires_at: now + 3600_000,
      refresh_expires_at: now + 10 * 24 * 3600 * 1000,
      client_id: "legacy-client-1",
      scope: "mcp:tools",
      created_at: legacyCreated
    }], null, 2)
  );
  const legacyCore = new OAuthCore({ dataDir: legacyDir, getSettings: settings, now: () => now });
  t.after(() => legacyCore.dispose());
  now += 60 * 60_000;
  assert.equal(
    (await legacyCore.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]] } })).status,
    403
  );
  const legacyRenew = await legacyCore.handle({
    method: "POST",
    url: "/oauth/token",
    headers: {},
    body: { grant_type: "refresh_token", client_id: "legacy-client-1", refresh_token: legacyRefresh }
  });
  assert.equal(legacyRenew.status, 200);
  const upgradedClients = JSON.parse(fs.readFileSync(path.join(legacyDir, "clients.json"), "utf8").replace(/^\uFEFF/, "")) as Array<Record<string, unknown>>;
  assert.equal(upgradedClients.length, 1);
  assert.equal(typeof upgradedClients[0].activated_at, "number");
});

test("本地客户端查看、过期清理与精准吊销脚本脱敏且实时联动 OAuthCore", async t => {
  const directory = temporary(t), config = configFor(directory);
  const dataDir = path.join(directory, "manage-oauth");
  let now = Date.parse("2026-12-10T01:00:00Z");
  const core = new OAuthCore({
    dataDir,
    getSettings: () => ({ ...oauthSettings(config), lockRegistrationAfterBind: false }),
    now: () => now
  });
  t.after(() => core.dispose());

  // 注册两个客户端并激活其中一个，再注入一个老版客户端与一个已过期未激活客户端。
  const reg1 = await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]], client_name: "活跃端", token_endpoint_auth_method: "client_secret_post" } });
  const c1 = String(parsed(reg1).client_id), s1 = String(parsed(reg1).client_secret);
  const verifier = randomBytes(48).toString("base64url");
  const url = "/oauth/authorize?" + new URLSearchParams({ client_id: c1, response_type: "code", redirect_uri: config.oauth.allowed_redirect_uris[0], state: "s1", code_challenge_method: "S256", code_challenge: pkceChallenge(verifier) });
  const form = formValues(await core.handle({ method: "GET", url, headers: {} }));
  const approved = await core.handle({ method: "POST", url: "/oauth/authorize", headers: { cookie: form.cookie }, body: { csrf: form.csrf, approval_secret: config.env.adminSecret } });
  const code = new URL(approved.headers.location).searchParams.get("code")!;
  const tok1 = parsed(await core.handle({ method: "POST", url: "/oauth/token", headers: {}, body: { grant_type: "authorization_code", client_id: c1, client_secret: s1, redirect_uri: config.oauth.allowed_redirect_uris[0], code, code_verifier: verifier } }));
  const access1 = String(tok1.access_token), refresh1 = String(tok1.refresh_token);

  const regExpired = await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]], client_name: "过期未激活" } });
  const cExpired = String(parsed(regExpired).client_id);
  now += 20 * 60_000;
  const regFresh = await core.handle({ method: "POST", url: "/oauth/register", headers: {}, body: { redirect_uris: [config.oauth.allowed_redirect_uris[0]], client_name: "新鲜未激活" } });
  const cFresh = String(parsed(regFresh).client_id);

  // 追加一条老版无 activated_at 记录（无活跃令牌），验证分类为 legacy 且不被 prune 删除。
  const rawClients = JSON.parse(fs.readFileSync(path.join(dataDir, "clients.json"), "utf8").replace(/^\uFEFF/, "")) as Array<Record<string, unknown>>;
  rawClients.push({ client_id: "legacy-idle", client_name: "旧版空闲", redirect_uris: [config.oauth.allowed_redirect_uris[0]], token_endpoint_auth_method: "none", created_at: now - 3600_000 });
  fs.writeFileSync(path.join(dataDir, "clients.json"), "\uFEFF" + JSON.stringify(rawClients, null, 2));

  const inspected = inspectClients({ projectRoot: config.projectRoot, dataDir, now, ttlMinutes: 15 });
  assert.equal(inspected.dcr_locked_by_binding, true);
  const byId = new Map(inspected.clients.map(item => [item.client_id, item]));
  assert.equal(byId.get(c1)?.status, "activated");
  assert.equal(byId.get(c1)?.active_access_tokens, 1);
  assert.equal(byId.get(c1)?.active_refresh_tokens, 1);
  assert.equal(byId.get(cFresh)?.status, "pending");
  assert.equal(byId.get("legacy-idle")?.status, "legacy");
  // 注意：regFresh 触发过 OAuthCore 的 pruneClients，cExpired 已被清理；手动再塞一条已过期验证 prunePendingClients。
  assert.equal(byId.has(cExpired), false);
  const raw2 = JSON.parse(fs.readFileSync(path.join(dataDir, "clients.json"), "utf8").replace(/^\uFEFF/, "")) as Array<Record<string, unknown>>;
  raw2.push({ client_id: "expired-manual", client_name: "手工过期", redirect_uris: [], token_endpoint_auth_method: "none", created_at: now - 30 * 60_000, activated_at: null, last_used_at: null });
  fs.writeFileSync(path.join(dataDir, "clients.json"), "\uFEFF" + JSON.stringify(raw2, null, 2));
  const inspected2 = inspectClients({ projectRoot: config.projectRoot, dataDir, now, ttlMinutes: 15 });
  assert.equal(inspected2.clients.find(item => item.client_id === "expired-manual")?.status, "expired_pending");
  const serialized = JSON.stringify(inspected2);
  assert.doesNotMatch(serialized, /client_secret_hash|access_hash|refresh_hash/);
  assert.ok(!serialized.includes(hashToken(s1)));
  assert.ok(!serialized.includes(hashToken(access1)));

  const pruned = prunePendingClients({ dataDir, now, ttlMinutes: 15 });
  assert.deepEqual(pruned.removedIds, ["expired-manual"]);
  assert.equal(pruned.remaining, 3);

  // 精准吊销 c1：同一运行中 OAuthCore 立即拒绝旧 access_token 与 refresh_token，且其他客户端保留。
  assert.equal(core.authorizeBearer("Bearer " + access1), true);
  const revoked = revokeClients({ dataDir, clientId: c1 });
  assert.equal(revoked.found, true);
  assert.equal(revoked.removedClients, 1);
  assert.equal(revoked.removedTokens, 1);
  assert.equal(core.authorizeBearer("Bearer " + access1), false);
  assert.equal(
    (await core.handle({ method: "POST", url: "/oauth/token", headers: {}, body: { grant_type: "refresh_token", client_id: c1, client_secret: s1, refresh_token: refresh1 } })).status,
    401
  );
  assert.equal(inspectClients({ dataDir, now, ttlMinutes: 15 }).clients.some(item => item.client_id === cFresh), true);

  // CLI 指定不存在 clientId 返回退出码 2；--data-dir 缺值或空值必须立即退 1 防误操作默认目录；全部吊销幂等返回 0；损坏 JSON 返回退出码 1 且不覆盖文件。
  assert.equal(runCli(["revoke", "--all", "--data-dir"]), 1);
  assert.equal(runCli(["list", "--data-dir="]), 1);
  assert.equal(runCli(["list", "--data-dir", "--json"]), 1);
  assert.equal(runCli(["revoke", "--client-id", "not-exists", "--data-dir", dataDir, "--json"]), 2);
  assert.equal(revokeClients({ dataDir, all: true }).found, true);
  assert.equal(revokeClients({ dataDir, all: true }).removedClients, 0);
  const brokenDir = path.join(directory, "broken-oauth");
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, "clients.json"), "{损坏的JSON");
  assert.equal(runCli(["list", "--data-dir", brokenDir]), 1);
  assert.equal(fs.readFileSync(path.join(brokenDir, "clients.json"), "utf8"), "{损坏的JSON");
});

test("启动兼容性保险丝（Node / MCP SDK / dsh）与 HTTP Accept 兼容规范化", () => {
  assert.deepEqual(parseSemver("v24.15.0"), { major: 24, minor: 15, patch: 0 });
  assert.deepEqual(parseSemver("0.1.5-rc.1"), { major: 0, minor: 1, patch: 5, prerelease: "rc.1" });
  assert.equal(parseSemver("invalid"), undefined);

  // 当前真实环境与合法 mock DshContext 应全部通过。
  const { ctx } = mockContext();
  assert.doesNotThrow(() => assertRuntimeCompatibility(ctx, { readDshVersion: () => "0.3.0-rc.4" }));

  // Node / zstd 失败路径（传 null 而非 undefined，避免触发默认参数）。
  assert.throws(() => assertNodeCompatibility("22.12.0", () => Buffer.alloc(0)), { code: "COMPAT_NODE_UNSUPPORTED" });
  assert.throws(() => assertNodeCompatibility("24.15.0", null), { code: "COMPAT_NODE_UNSUPPORTED" });

  // MCP SDK 版本与契约失败路径。
  assert.throws(() => assertMcpSdkCompatibility({ readSdkVersion: () => "2.0.0" }), { code: "COMPAT_SDK_UNSUPPORTED" });
  assert.throws(() => assertMcpSdkCompatibility({ readSdkVersion: () => "1.11.9" }), { code: "COMPAT_SDK_UNSUPPORTED" });
  assert.throws(() => assertMcpSdkCompatibility({ readSdkVersion: () => "1.32.2", McpServerCtor: class {} }), { code: "COMPAT_SDK_CONTRACT" });
  assert.throws(
    () => assertMcpSdkCompatibility({
      readSdkVersion: () => "1.32.2",
      TransportCtor: class {
        constructor() { throw new Error("boom"); }
        handleRequest() { return undefined; }
      }
    }),
    { code: "COMPAT_SDK_CONTRACT" }
  );

  // dsh 宿主契约与版本路径。
  assert.throws(() => assertDshCompatibility({} as DshContext), { code: "COMPAT_DSH_CONTRACT" });
  assert.throws(() => assertDshCompatibility(ctx, { readDshVersion: () => "0.1.7" }), { code: "COMPAT_DSH_UNSUPPORTED" });
  assert.throws(() => assertDshCompatibility(ctx, { readDshVersion: () => "0.2.9" }), { code: "COMPAT_DSH_UNSUPPORTED" });
  assert.doesNotThrow(() => assertDshCompatibility(ctx, { readDshVersion: () => "0.3.0-rc.4" }));
  const futureWarnings: string[] = [];
  assert.doesNotThrow(() => assertDshCompatibility(ctx, { readDshVersion: () => "0.4.0", warn: msg => futureWarnings.push(msg) }));
  assert.equal(futureWarnings.length, 1);
  assert.match(futureWarnings[0], /0\.4\.0/);
  assert.throws(() => assertDshCompatibility(ctx, { readDshVersion: () => "0.4.0", strict: true }), { code: "COMPAT_DSH_UNSUPPORTED" });

  // HTTP Accept 规范化与 mcp-session-id 剥离（含大小写敏感校验：混合大小写须规范化为小写以适配 MCP SDK）。
  const reqEmpty: { headers: { accept?: string; "mcp-session-id"?: string } } = { headers: { "mcp-session-id": "stale-id" } };
  normalizeStatelessMcpHeaders(reqEmpty);
  assert.equal(reqEmpty.headers["mcp-session-id"], undefined);
  assert.equal(reqEmpty.headers.accept, "application/json, text/event-stream");

  const reqWildcard: { headers: { accept?: string; "mcp-session-id"?: string } } = { headers: { accept: "*/*" } };
  normalizeStatelessMcpHeaders(reqWildcard);
  assert.equal(reqWildcard.headers.accept, "application/json, text/event-stream");

  const reqMixedCase: { headers: { accept?: string; "mcp-session-id"?: string } } = { headers: { accept: "Application/JSON, Text/Event-Stream" } };
  normalizeStatelessMcpHeaders(reqMixedCase);
  assert.equal(reqMixedCase.headers.accept, "application/json, text/event-stream");

  const reqValidLower: { headers: { accept?: string; "mcp-session-id"?: string } } = { headers: { accept: "application/json, text/event-stream;q=0.9" } };
  normalizeStatelessMcpHeaders(reqValidLower);
  assert.equal(reqValidLower.headers.accept, "application/json, text/event-stream;q=0.9");
});

test("mapDshToolError 结构化错误码优先映射且不泄露本机物理路径", () => {
  const secretPath = "C:/Users/secret/private-project/file.ts";
  const cases: Array<[string, string, RegExp]> = [
    ["FS_NOT_FOUND", "FS_NOT_FOUND", /不存在/],
    ["FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND", /old_string/],
    ["FS_AMBIGUOUS_EDIT", "FS_AMBIGUOUS_EDIT", /多处/],
    ["FS_NOT_REGULAR_FILE", "FS_NOT_REGULAR_FILE", /普通文件/],
    ["FS_NOT_TEXT", "FS_NOT_TEXT", /文本文件/],
    ["FS_TOO_LARGE", "FS_TOO_LARGE", /大小上限/],
    ["FS_PERMISSION_DENIED", "FS_PERMISSION_DENIED", /权限/],
    ["FS_SANDBOX_DENIED", "FS_SANDBOX_DENIED", /沙盒/],
    ["SEARCH_INVALID_PATTERN", "SEARCH_INVALID_PATTERN", /表达式/],
    ["SEARCH_TIMEOUT_MS", "SEARCH_TIMEOUT_MS", /超时/],
    ["TOOL_ABORTED", "TOOL_ABORTED", /超时或被取消/]
  ];
  for (const [inputCode, expectedCode, pattern] of cases) {
    const mapped = mapDshToolError({ message: `failed on ${secretPath}`, info: { code: inputCode } });
    assert.equal(mapped.code, expectedCode);
    assert.match(mapped.message, pattern);
    assert.equal(mapped.message.includes("secret"), false);
  }

  // dsh-tool-fs 复用 FS_NOT_FOUND 表示 offset 越界时，精准映射为 READ_OFFSET_OUT_OF_RANGE。
  const rangeMapped = mapDshToolError({ message: "offset 5000 is out of range (total 120)", info: { code: "FS_NOT_FOUND" } });
  assert.equal(rangeMapped.code, "READ_OFFSET_OUT_OF_RANGE");
  assert.match(rangeMapped.message, /5000/);

  // 无结构化 code 时的受限参数报错兜底。
  assert.equal(mapDshToolError({ message: "limit must be less than or equal to 10000" }).code, "READ_LIMIT_EXCEEDED");
  assert.equal(mapDshToolError({ message: "offset must be a positive integer" }).code, "ARGUMENT_INVALID");
  assert.equal(mapDshToolError({ message: "old_string and new_string must differ" }).code, "ARGUMENT_INVALID");
  const unknown = mapDshToolError({ message: `unexpected error at ${secretPath}` });
  assert.equal(unknown.code, "DSH_TOOL_FAILED");
  assert.equal(unknown.message.includes("secret"), false);
});

test("MCP 工具只读注解契约完备，dsh_job 与 dsh_job_kill 读写分离且配置熔断不阻断止损", async t => {
  const allNames = Object.keys(toolShapes) as ToolName[];
  const readOnlyNames = allNames.filter(name => toolAnnotations[name].readOnlyHint);
  const writeNames = allNames.filter(name => !toolAnnotations[name].readOnlyHint);
  assert.deepEqual(readOnlyNames.sort(), ["dsh_codegraph", "dsh_explore", "dsh_ghost_see", "dsh_history", "dsh_inspect", "dsh_job", "dsh_mcp", "dsh_review", "dsh_skill", "workspace_list"]);
  assert.deepEqual(writeNames.sort(), ["dsh_build", "dsh_edit", "dsh_finish", "dsh_ghost_act", "dsh_git", "dsh_job_kill", "dsh_mcp_act", "dsh_pwsh"]);
  for (const name of allNames) {
    const meta = toolAnnotations[name];
    assert.ok(Object.isFrozen(meta), `${name} 注解对象应为不可变`);
    assert.ok(descriptions[name].length > 0);
    assert.equal(typeof meta.readOnlyHint, "boolean");
    assert.equal(typeof meta.destructiveHint, "boolean");
    assert.equal(typeof meta.idempotentHint, "boolean");
    assert.equal(typeof meta.openWorldHint, "boolean");
    assert.equal(meta.destructiveHint, !meta.readOnlyHint, `${name} 的 readOnlyHint 与 destructiveHint 应严格互补`);
    assert.equal(meta.openWorldHint, name === "dsh_pwsh" || name === "dsh_mcp_act" || name === "dsh_git", "仅 dsh_pwsh、dsh_mcp_act 与 dsh_git 具备外部开放边界");
  }

  // 配置热加载失败触发写熔断时，后台进程止损工具 dsh_job_kill 仍可执行，且审计摘要记录 job_id 而不记录命令。
  const base = configFor(temporary(t)), config: BridgeConfig = { ...base, security: { ...base.security, enable_pwsh: true } };
  let broken: string | undefined;
  const api = services(config, () => broken), root = config.allowed_workspaces[0];
  const task = await api.manager.create(config, root), handle = await api.manager.ensureHandle(task);
  const job: JobSnapshot = { id: "job-stop-loss-1", kind: "pwsh", label: "长耗时命令", status: "running", startedAt: Date.now() };
  api.mock.ctx.jobs.list = caller => caller === handle.agent.id ? [job] : [];
  api.mock.ctx.jobs.kill = id => { assert.equal(id, job.id); job.status = "killed"; return "requested"; };
  broken = "config.yaml 语法错误";
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { workspace: root, command: "Get-Date", description: "应被熔断" })), /CONFIG_STALE_WRITE_BLOCKED/);
  const killed = await api.bridge.call("dsh_job_kill", { job_id: job.id });
  assert.ok(!killed.isError, textOf(killed));
  assert.equal(job.status, "killed");
  assert.deepEqual(summarizeArguments({ job_id: job.id, command: "私密命令" }), { job_id: job.id });
  await api.bridge.dispose();
});

test("Ghost 默认值冻结，关闭时零告警，开启时校验配置并延后报告缺失安装", { skip: process.platform !== "win32" }, async t => {
  const directory = temporary(t), base = configFor(directory);
  const defaults = ghostSettings(base, { USERPROFILE: directory });
  assert.ok(Object.isFrozen(defaults));
  assert.deepEqual(defaults, {
    enabled: false, allow_actions: false, binary: path.join(directory, ".agents", "tools", "ghost", "ghost-mcp.exe"),
    call_timeout_ms: 25_000, idle_shutdown_minutes: 10, max_image_kb: 1536
  });
  assert.strictEqual(ghostSettings({ ...base, ghost: defaults }), defaults);
  const binary = path.join(directory, "install", "missing.exe");
  const raw = configYaml(base, "  read_write: []\n  read_only: []");
  loaderFixture(base, "  read_write: []\n  read_only: []");
  for (const invalid of [
    { GHOST_SHELL: "on" }, { GHOST_FOCUS_POLICY: "foreground" }, { call_timeout_ms: 999 },
    { call_timeout_ms: 40_001 }, { idle_shutdown_minutes: -1 }, { idle_shutdown_minutes: 1441 },
    { max_image_kb: 63 }, { max_image_kb: 4097 }, { allow_actions: "true" }
  ]) {
    fs.writeFileSync(base.configPath, raw + "ghost: " + JSON.stringify(invalid));
    assert.throws(() => new ConfigLoader(base.projectRoot).getConfigSnapshot());
  }
  const warnings: string[] = [], loader = new ConfigLoader(base.projectRoot, warning => warnings.push(warning));
  fs.writeFileSync(base.configPath, raw + "ghost: " + JSON.stringify({ enabled: false, binary }));
  assert.equal(loader.getConfigSnapshot().ghost?.enabled, false);
  assert.deepEqual(warnings, []);
  fs.writeFileSync(base.configPath, raw + "ghost: " + JSON.stringify({ enabled: true, binary }));
  const config = loader.getConfigSnapshot();
  assert.equal(config.ghost?.enabled, true);
  assert.ok(Object.isFrozen(config.ghost));
  assert.strictEqual(loader.getConfigSnapshot(), config);
  assert.equal(warnings.length, 1);
  const api = services(config);
  try {
    assert.match(textOf(await api.bridge.call("dsh_ghost_see", { tool: "ghost_see" })), /GHOST_NOT_INSTALLED/);
  } finally { await api.bridge.dispose(); }
  fs.mkdirSync(binary, { recursive: true });
  assert.throws(() => new ConfigLoader(base.projectRoot).getConfigSnapshot(), { code: "GHOST_BINARY_INVALID" });
});

test("Ghost 二进制校验拒绝相对路径、网络路径、非法段及与受保护根双向重叠", { skip: process.platform !== "win32" }, t => {
  const directory = temporary(t), base = configFor(directory);
  const context = { projectRoot: base.projectRoot, worktreeRoot: base.isolation.worktree_root, allowedWorkspaces: base.allowed_workspaces };
  const install = path.join(directory, "install"), binary = path.join(install, "Ghost.EXE");
  assert.equal(validateGhostBinaryPath("%GHOST_TEST_INSTALL%/Ghost.EXE", context, { ...process.env, GHOST_TEST_INSTALL: install }), binary);
  for (const invalid of [
    "Ghost.exe", "C:Ghost.exe", "\\\\server\\share\\Ghost.exe", "\\\\?\\C:\\Ghost.exe",
    path.join(install, "Ghost.cmd"), path.join(install, "NUL.exe"), path.join(install, "Ghost.exe:alt"),
    path.join(install, "COM¹.exe"), path.join(install, "CONIN$.exe"),
    install + "\\..\\Ghost.exe", "%GHOST_TEST_INSTALL%/../Ghost.exe"
  ]) {
    assert.throws(() => validateGhostBinaryPath(invalid, context, { ...process.env, GHOST_TEST_INSTALL: install }), { code: "GHOST_BINARY_INVALID" });
  }
  for (const forbidden of [base.projectRoot, base.isolation.worktree_root, base.allowed_workspaces[0], directory, path.parse(directory).root, os.homedir()]) {
    assert.throws(() => validateGhostBinaryPath(path.join(forbidden, "Ghost.exe"), context), { code: "GHOST_BINARY_FORBIDDEN" });
  }
  const junction = path.join(directory, "junction");
  fs.symlinkSync(base.allowed_workspaces[0], junction, "junction");
  assert.throws(() => validateGhostBinaryPath(path.join(junction, "Ghost.exe"), context), { code: "GHOST_BINARY_FORBIDDEN" });
});

test("54 个 Ghost 工具分区，验证观察、桌面操作与进程级止损边界", () => {
  const expected = [
    "act", "assert", "browser_attach", "browser_close", "browser_launch", "browser_list_installed", "browser_tabs",
    "clipboard", "desktop_capture", "desktop_click", "desktop_close", "desktop_create", "desktop_describe", "desktop_launch",
    "desktop_press", "desktop_scroll", "desktop_shortcut", "desktop_type", "desktop_wait_for_window", "desktop_windows",
    "drag", "find", "focus_policy", "http_get", "http_post", "key", "query", "reset", "run", "screenshot", "scroll",
    "see", "session_state", "set_focus_policy", "shell", "snapshot", "stats", "stop", "tab_click", "tab_close",
    "tab_describe", "tab_eval", "tab_find", "tab_navigate", "tab_open", "tab_press", "tab_screenshot", "tab_scroll",
    "tab_select_option", "tab_text", "tab_type", "tab_wait_for", "wait", "window"
  ].map(name => "ghost_" + name).sort();
  const all = [...GHOST_SEE_TOOLS_NATIVE, ...GHOST_ACT_TOOLS, ...GHOST_DENIED_TOOLS];
  assert.deepEqual([GHOST_SEE_TOOLS_NATIVE.length, GHOST_ACT_TOOLS.length, GHOST_DENIED_TOOLS.length], [13, 14, 27]);
  assert.equal(new Set(all).size, 54);
  assert.deepEqual(all.sort(), expected);
  assert.deepEqual(GHOST_SEE_ENUM, ["ghost_schema", "ghost_window", ...GHOST_SEE_TOOLS_NATIVE]);
  for (const route of ["dsh_ghost_see", "dsh_ghost_act"] as const) {
    for (const tool of [...GHOST_DENIED_TOOLS, "ghost_unknown"]) {
      assert.throws(() => resolveGhostCall(route, tool, {}), { code: "GHOST_TOOL_DENIED" });
    }
    for (const args of [{ op: "launch" }, { op: "list", exe: "fixture.exe" }]) {
      assert.throws(() => resolveGhostCall(route, "ghost_window", args), { code: "GHOST_OPERATION_DENIED" });
    }
  }
  assert.equal(resolveGhostCall("dsh_ghost_see", "ghost_schema", {}).localSchema, true);
  assert.throws(() => resolveGhostCall("dsh_ghost_see", "ghost_act", {}), { code: "GHOST_ROUTE_MISMATCH" });
  assert.throws(() => resolveGhostCall("dsh_ghost_act", "ghost_screenshot", {}), { code: "GHOST_ROUTE_MISMATCH" });
  assert.throws(() => resolveGhostCall("dsh_ghost_act", "ghost_schema", {}), { code: "GHOST_ROUTE_MISMATCH" });
  for (const args of [{ op: "focus" }, { op: "anchor" }, { op: "state" }, { clear: false }, { name: "窗口" }, { state: "最小化" }]) {
    assert.throws(() => resolveGhostCall("dsh_ghost_see", "ghost_window", args), { code: "GHOST_ROUTE_MISMATCH" });
  }
  const list = resolveGhostCall("dsh_ghost_see", "ghost_window", { include_hidden: false });
  assert.deepEqual(list.args, { op: "list", include_hidden: false });
  assert.doesNotThrow(() => assertGhostToolContract(list, { name: "ghost_window", annotations: { readOnlyHint: false } }));
  assert.throws(() => resolveGhostCall("dsh_ghost_act", "ghost_window", { op: "invalid" }), { code: "GHOST_ARGUMENT_INVALID" });
  assert.throws(() => resolveGhostCall("dsh_ghost_act", "ghost_stop", { scope: "everywhere" }), { code: "GHOST_ARGUMENT_FORBIDDEN" });
  assert.deepEqual(resolveGhostCall("dsh_ghost_act", "ghost_stop", {}).args, { scope: "process" });
  assert.throws(() => parseGhostArguments('{"exe":"fixture.exe"}', "ghost_window"), { code: "GHOST_OPERATION_DENIED" });
});

test("Ghost 参数按字节、键数和深度限制，运行时验证子进程工具契约", () => {
  for (const json of [undefined, "", " \n "]) assert.deepEqual(parseGhostArguments(json), {});
  assert.deepEqual(parseGhostArguments('{"text":"","zero":0,"bool":false,"empty":{},"items":[{"optional":"","text":"保留"}]}'),
    { zero: 0, bool: false, empty: {}, items: [{ text: "保留" }] });
  for (const invalid of ["{", "null", "[]", "1", " ".repeat(16385), JSON.stringify({ value: "汉".repeat(5500) }),
    '{"item":'.repeat(7) + "{}" + "}".repeat(7),
    JSON.stringify(Object.fromEntries(Array.from({ length: 201 }, (_, i) => ["key" + i, ""])))]) {
    assert.throws(() => parseGhostArguments(invalid), { code: "GHOST_ARGUMENT_INVALID" });
  }
  for (const key of ["SaVe_To", "outputPath", "out_file", "DESTINATION", "FILE_NAME", "path", "cwd", "workdir", "url", "URI", "command", "args", "Executable", "script", "code", "js", "eval", "expression"]) {
    assert.throws(() => parseGhostArguments(JSON.stringify({ nested: [{ [key]: "敏感值" }] })), { code: "GHOST_ARGUMENT_FORBIDDEN" });
  }
  const call = resolveGhostCall("dsh_ghost_see", "ghost_see", { query: "窗口" });
  assert.throws(() => assertGhostToolContract(call, undefined), { code: "GHOST_TOOL_UNAVAILABLE" });
  assert.throws(() => assertGhostToolContract(call, { name: call.tool }), { code: "GHOST_TOOL_DRIFT" });
  const tools = { name: call.tool, annotations: { readOnlyHint: true }, inputSchema: { properties: { selector: {} } } };
  assert.throws(() => assertGhostToolContract(call, tools), { code: "GHOST_ARGUMENT_INVALID", message: /selector/ });
  assert.doesNotThrow(() => assertGhostToolContract(call, { ...tools, inputSchema: { ...tools.inputSchema, additionalProperties: true } }));
});

test("Ghost 文本总量、路径脱敏、截图魔数、数量和解码字节上限", () => {
  const image = (mimeType: string, bytes: Buffer) => ({ type: "image", mimeType, data: bytes.toString("base64") });
  const pngBytes = Buffer.from("89504e470d0a1a0a", "hex");
  const png = image("image/png", pngBytes);
  const jpeg = image("image/jpeg", Buffer.from("ffd8ff", "hex"));
  const webp = image("image/webp", Buffer.from("524946460400000057454250", "hex"));
  const valid = sanitizeGhostResult({ content: [png, jpeg, webp, png, webp] }, true, 64);
  assert.deepEqual(valid.content.filter(block => block.type === "image"), [png, jpeg, webp, png]);
  assert.equal(valid.auditExtra.ghost_images, 4);
  assert.equal(valid.auditExtra.ghost_image_bytes, 31);
  assert.match(textOf(valid), /第 5 张截图超出/);
  const tooBig = image("image/png", Buffer.concat([pngBytes, Buffer.alloc(64 * 1024)]));
  const invalid = sanitizeGhostResult({ content: [tooBig, { ...png, data: "A===" }, image("image/jpeg", pngBytes), image("image/gif", pngBytes), { type: "resource", uri: "隐藏" }] }, true, 64);
  assert.equal(invalid.auditExtra.ghost_images, 0);
  assert.match(textOf(invalid), /第 1 张截图超出/);
  assert.match(textOf(invalid), /第 4 张截图格式无效/);
  assert.match(textOf(invalid), /不支持的 Ghost 输出块/);
  assert.match(textOf(sanitizeGhostResult({ content: [png, jpeg] }, false, 64)), /\[已按 include_images=false 省略 2 张截图\]/);
  assert.equal(textOf(sanitizeGhostResult({ content: [], structuredContent: { visible: true } }, true, 64)), '{"visible":true}');
  assert.equal(textOf(sanitizeGhostResult({}, true, 64)), "(无输出)");
  const largeText = sanitizeGhostResult({ content: [
    { type: "text", text: "token=private-canary-123\0\n" + "汉".repeat(20_000) },
    { type: "text", text: "字".repeat(20_000) }, png
  ] }, false, 64);
  assert.equal(largeText.auditExtra.ghost_truncated, true);
  assert.ok(largeText.auditExtra.ghost_text_bytes <= MAX_OUTPUT_BYTES);
  assert.match(textOf(largeText), /REDACTED/);
  assert.doesNotMatch(textOf(largeText), /private-canary|\0|�/);
  assert.match(textOf(largeText), /省略 1 张截图/);
  for (const location of ["C:\\secret\\private", "\\\\server\\secret", "/Users/private", "/home/private"]) {
    assert.throws(() => sanitizeGhostResult({ isError: true, content: [{ type: "text", text: "\x1b[31m出错\0 " + location + "\n内部第二行" }] }, true, 64),
      { code: "GHOST_TOOL_FAILED", message: /^出错 \[路径已隐藏\]$/ });
  }
  assert.throws(
    () => sanitizeGhostResult({
      isError: true,
      content: [{ type: "text", text: "{\n  \"data\": null,\n  \"error\": \"unknown variant 'normal', expected restore at C:\\\\secret\\\\file\",\n  \"ok\": false\n}" }]
    }, true, 64),
    { code: "GHOST_TOOL_FAILED", message: /^unknown variant 'normal', expected restore at \[路径已隐藏\]$/ }
  );
});

function ghostFixture(t: TestContext, options: { switches?: string[]; settings?: Partial<GhostSettings> } = {}) {
  const directory = temporary(t), base = configFor(directory), install = path.join(directory, "install");
  const binary = path.join(install, "fake-ghost.exe");
  fs.mkdirSync(install);
  fs.writeFileSync(binary, "");
  const config: BridgeConfig = {
    ...base, server: { ...base.server, port: 0 }, env: { ...base.env, authMode: "bearer" },
    ghost: { ...ghostSettings(base), enabled: true, allow_actions: true, binary, ...options.settings }
  };
  const script = path.join(sourceRoot, "tests", "fixtures", "fake_ghost_mcp.mjs");
  const mock = mockContext(), manager = new WorktreeManager(mock.ctx, path.join(config.projectRoot, "data", "tasks.json"));
  let current = config, broken: string | undefined, starts = 0, rejectSend = false, now = Date.now();
  const events: Array<{ event: string; code: string; reason?: string }> = [];
  const getConfig = () => current;
  const ghost = new GhostClient(getConfig, {
    now: () => now,
    onEvent: (event, detail) => events.push({ event, code: detail.code, reason: detail.reason }),
    createTransport: params => {
      assert.equal(params.command, binary);
      assert.deepEqual(params.env, { GHOST_SHELL: "off", GHOST_FOCUS_POLICY: "background" });
      assert.deepEqual(params.args, []);
      starts++;
      const transport = new StdioClientTransport({ command: process.execPath, args: [script, ...(options.switches ?? [])], env: params.env, stderr: "pipe" });
      const send = transport.send.bind(transport);
      transport.send = async message => {
        if (rejectSend && "method" in message && message.method === "tools/call") {
          rejectSend = false;
          throw new Error("Not connected");
        }
        return send(message);
      };
      return transport;
    }
  });
  const bridge = new ToolBridge(mock.ctx, manager, getConfig, () => broken, { ghost });
  t.after(() => bridge.dispose());
  const see = (tool = "ghost_see", args?: Record<string, unknown>, include_images = true) => bridge.call("dsh_ghost_see", {
    tool, include_images, ...(args ? { arguments_json: JSON.stringify(args) } : {})
  });
  const act = (tool = "ghost_act", args?: Record<string, unknown>, description = "模拟人工确认") => bridge.call("dsh_ghost_act", {
    tool, description, ...(args ? { arguments_json: JSON.stringify(args) } : {})
  });
  return {
    binary, config, getConfig, bridge, ghost, events, see, act, starts: () => starts,
    breakConfig: () => { broken = "配置热加载失败"; },
    update: (ghostConfig: Partial<GhostSettings>) => { current = { ...current, ghost: { ...ghostSettings(current), ...ghostConfig } }; },
    failNextSend: () => { rejectSend = true; },
    advance: (ms: number) => { now += ms; }
  };
}

test("Ghost 假服务器验证懒启动、并发共享握手、环境隔离、本地 schema 与图片回传", { skip: process.platform !== "win32" }, async t => {
  const api = ghostFixture(t, { settings: { max_image_kb: 64 } });
  const canaries = { CANARY_SECRET_TOKEN: "敏感测试值", GHOST_SHELL: "on", GHOST_FOCUS_POLICY: "foreground", GHOST_UNSAFE_FLAG: "潜在覆盖" };
  const previous = Object.fromEntries(Object.keys(canaries).map(key => [key, process.env[key]]));
  Object.assign(process.env, canaries);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(api.starts(), 0);
  assert.equal(api.bridge.toolNames().length, 11);
  assert.equal(api.bridge.toolNames({ ...api.config, security: { ...api.config.security, enable_pwsh: true } }).length, 14);
  assert.match(textOf(await api.act("ghost_stop")), /没有运行中的 Ghost/);
  assert.equal(api.starts(), 0);
  const [schema, status] = await Promise.all([api.see("ghost_schema"), api.see("ghost_stats")]);
  assert.match(textOf(schema), /dsh_ghost_see.*只读/);
  assert.match(textOf(schema), /ghost_window：op（string=list\|focus\|anchor\|state，可选）/);
  assert.match(textOf(schema), /ghost_stop：scope.*必填/);
  assert.deepEqual(JSON.parse(textOf(status)).counts, { ghost_stats: 1 });
  assert.equal(api.starts(), 1);
  const env = JSON.parse(textOf(await api.see("ghost_see", { mode: "env" })));
  assert.equal(env.shell, "off");
  assert.equal(env.focus, "background");
  assert.ok(!env.keys.includes("CANARY_SECRET_TOKEN") && !env.keys.includes("GHOST_UNSAFE_FLAG"));
  const windows = await api.see("ghost_window", { include_hidden: true });
  assert.deepEqual(JSON.parse(textOf(windows)), { op: "list", include_hidden: true });
  assert.match(textOf(await api.see("ghost_see", { unexpected: true })), /GHOST_ARGUMENT_INVALID/);
  assert.match(textOf(await api.see("ghost_screenshot", { mode: "oversize" })), /第 3 张截图超出/);
  assert.match(textOf(await api.see("ghost_screenshot", {}, false)), /省略 2 张截图/);
  assert.match(textOf(await api.see("ghost_see", { mode: "error" })), /GHOST_TOOL_FAILED.*路径已隐藏/);
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dsh_ghost_see", arguments: { tool: "ghost_screenshot" } } };
  const memory = JSON.parse((await memoryMcpDispatch(api.bridge, body)).body) as { result: ToolReply };
  assert.equal(memory.result.content.filter(block => block.type === "image").length, 2);
  let running: Awaited<ReturnType<typeof startHttpServer>>;
  try { running = await startHttpServer(api.getConfig, api.bridge); }
  catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      t.diagnostic("当前环境禁止监听，图片传输已通过内存入口覆盖。");
      return;
    }
    throw error;
  }
  try {
    const address = running.server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + "/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: "Bearer " + api.config.env.staticToken }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
    });
    assert.equal(response.status, 200);
    const http = await response.json() as { result: ToolReply };
    assert.deepEqual(http.result.content, memory.result.content);
  } finally { await running.close(); }
});

test("Ghost 连续调用超时回收进程，只读限双并发，桌面动作串行且积压有上限", { skip: process.platform !== "win32" }, async t => {
  const api = ghostFixture(t, { settings: { call_timeout_ms: 1000 } });
  assert.ok(!(await api.see()).isError);
  const calls = Array.from({ length: 9 }, () => api.act("ghost_act", { delay_ms: 50 }));
  const replies = await Promise.all(calls);
  assert.equal(replies.filter(reply => !reply.isError).length, 8);
  assert.match(textOf(replies[8]), /GHOST_BUSY/);
  const observations = await Promise.all(Array.from({ length: 3 }, () => api.see("ghost_see", { delay_ms: 50 })));
  assert.ok(observations.every(reply => !reply.isError));
  const stats = JSON.parse(textOf(await api.see("ghost_stats")));
  assert.deepEqual(stats.peak, { read: 2, write: 1 });
  for (let index = 0; index < 2; index++) {
    assert.match(textOf(await api.act("ghost_act", { delay_ms: 1500 })), /GHOST_TIMEOUT/);
  }
  assert.equal(api.starts(), 1);
  assert.ok(api.events.some(event => event.event === "ghost_stop" && event.reason === "连续调用超时"));
  assert.ok(!(await api.see()).isError);
  assert.equal(api.starts(), 2);
});

test("Ghost 仅对发送前断线的只读调用重连一次，已发送的桌面动作绝不重试", { skip: process.platform !== "win32" }, async t => {
  const api = ghostFixture(t);
  assert.ok(!(await api.see("ghost_stats")).isError);
  api.failNextSend();
  const read = await api.see();
  assert.ok(!read.isError, textOf(read));
  assert.equal(JSON.parse(textOf(read)).counts.ghost_see, 1);
  assert.equal(api.starts(), 2);
  assert.match(textOf(await api.act("ghost_act", { mode: "crash" })), /GHOST_PROCESS_EXITED/);
  assert.equal(api.starts(), 2);
  assert.ok(!(await api.see()).isError);
  assert.equal(api.starts(), 3);
  assert.match(textOf(await api.see("ghost_see", { mode: "crash" })), /GHOST_PROCESS_EXITED/);
  assert.equal(api.starts(), 3);
});

test("Ghost 握手失败熔断并冷却，子进程 stderr 不回传；只读契约漂移被拒绝", { skip: process.platform !== "win32" }, async t => {
  const failure = ghostFixture(t, { switches: ["--fail-start"] });
  for (let index = 0; index < 3; index++) {
    const reply = await failure.see();
    assert.match(textOf(reply), /GHOST_UNAVAILABLE/);
    assert.doesNotMatch(textOf(reply), /内部诊断内容/);
  }
  assert.match(textOf(await failure.see()), /GHOST_UNAVAILABLE.*熔断/);
  assert.equal(failure.starts(), 3);
  failure.advance(30_001);
  assert.match(textOf(await failure.see()), /GHOST_UNAVAILABLE/);
  assert.equal(failure.starts(), 4);
  const drift = ghostFixture(t, { switches: ["--drift"] });
  assert.match(textOf(await drift.see()), /GHOST_TOOL_DRIFT/);
  assert.match(textOf(await drift.see("ghost_snapshot")), /GHOST_TOOL_UNAVAILABLE/);
  assert.ok(!(await drift.see("ghost_window")).isError);
});

test("Ghost 热关闭回收，配置错误阻断动作但进程级止损可立即穿透，审计隐藏输入", { skip: process.platform !== "win32" }, async t => {
  const api = ghostFixture(t);
  const sensitiveInput = "桌面输入敏感测试值", sensitiveDescription = "动作描述敏感测试值";
  const typed = await api.act("ghost_desktop_type", { text: sensitiveInput }, sensitiveDescription);
  assert.ok(!typed.isError, textOf(typed));
  await api.see("ghost_screenshot");
  const audit = fs.readFileSync(path.join(api.config.projectRoot, "logs", "audit.jsonl"), "utf8");
  assert.ok(!audit.includes(sensitiveInput) && !audit.includes(sensitiveDescription) && !audit.includes("arguments_json"));
  const rows = audit.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows[0].parameters.ghost_arg_keys, ["text"]);
  assert.equal(rows[0].parameters.ghost_args_bytes, Buffer.byteLength(JSON.stringify({ text: sensitiveInput })));
  assert.equal(rows[1].ghost_images, 2);
  assert.ok(rows[1].ghost_image_bytes > 0);
  assert.deepEqual(summarizeArguments({ tool: "ghost_act", arguments_json: "{", description: "隐私" }), { tool: "ghost_act", ghost_args_bytes: 1 });
  assert.equal((summarizeArguments({ arguments_json: JSON.stringify(Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["key" + i, i]))) }).ghost_arg_keys as string[]).length, 16);

  const active = api.act("ghost_act", { delay_ms: 2000 });
  try {
    let stats: { active: { write: number } } | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      stats = JSON.parse(textOf(await api.see("ghost_stats")));
      if (stats?.active.write === 1) break;
      await delay(10);
    }
    assert.equal(stats?.active.write, 1);
    api.breakConfig();
    assert.match(textOf(await api.act()), /CONFIG_STALE_WRITE_BLOCKED/);
    api.update({ allow_actions: false, enabled: false });
    assert.ok(!api.bridge.toolNames().includes("dsh_ghost_see") && !api.bridge.toolNames().includes("dsh_ghost_act"));
    assert.match(textOf(await api.see()), /GHOST_DISABLED/);
    const stopped = await api.act("ghost_stop");
    assert.deepEqual(JSON.parse(textOf(stopped)), { scope: "process", active: { read: 0, write: 1 } });
    await api.ghost.reconcile();
    assert.match(textOf(await active), /GHOST_PROCESS_EXITED/);
  } finally { await active; }
  assert.ok(api.events.some(event => event.event === "ghost_stop" && event.reason === "reconcile"));
  assert.match(textOf(await api.act("ghost_stop")), /没有运行中的 Ghost/);
  assert.equal(api.starts(), 1);
});

test("Ghost 巡检根据文件指纹和空闲期限回收，观察与操作独立曝光", { skip: process.platform !== "win32" }, async t => {
  const api = ghostFixture(t, { settings: { allow_actions: false, idle_shutdown_minutes: 1 } });
  assert.ok(api.bridge.toolNames().includes("dsh_ghost_see"));
  assert.ok(!api.bridge.toolNames().includes("dsh_ghost_act"));
  assert.match(textOf(await api.act()), /GHOST_ACT_DISABLED/);
  assert.ok(!(await api.see()).isError);
  fs.appendFileSync(api.binary, "仅用于指纹变化的占位内容");
  await api.ghost.reconcile();
  assert.ok(!(await api.see()).isError);
  api.advance(60_001);
  await api.ghost.reconcile();
  assert.equal(api.events.filter(event => event.event === "ghost_stop" && event.reason === "reconcile").length, 2);
});

test("MCP SDK 兼容性守卫校验 Ghost Client 与 stdio 传输原型", () => {
  assert.throws(() => assertMcpSdkCompatibility({ readSdkVersion: () => "1.32.2", ClientCtor: class {} }), { code: "COMPAT_SDK_CONTRACT" });
  assert.throws(() => assertMcpSdkCompatibility({ readSdkVersion: () => "1.32.2", StdioClientTransportCtor: class { close() {} } }), { code: "COMPAT_SDK_CONTRACT" });
});

test("default_workspace 配置解析校验、热重载容错与 workspace_list 标记", async t => {
  const directory = temporary(t), base = configFor(directory);
  const rwDir = base.allowed_workspaces[0], rwSub = path.join(rwDir, "sub"), roDir = path.join(directory, "ro-ws"), outsideDir = path.join(directory, "outside-ws");
  fs.mkdirSync(rwSub, { recursive: true }); fs.mkdirSync(roDir, { recursive: true }); fs.mkdirSync(outsideDir, { recursive: true });
  const envText = `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=默认工作区测试\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`;
  fs.writeFileSync(path.join(base.projectRoot, ".env"), envText);
  const writeConfig = (extraLine: string) => {
    const skills = { user_dir: path.join(directory, "test-skills") };
    const yaml = [
      `server: ${JSON.stringify(base.server)}`,
      "allowed_workspaces:",
      "  read_write:",
      "    enable_pwsh: true",
      `    paths: [${JSON.stringify(rwDir)}]`,
      "  read_only:",
      "    enable_pwsh: false",
      `    paths: [${JSON.stringify(roDir)}]`,
      ...(extraLine ? [extraLine] : []),
      "security:",
      "  blocked_file_patterns: []",
      "  history_scope: allowed_only",
      `isolation: ${JSON.stringify(base.isolation)}`,
      `oauth: ${JSON.stringify(base.oauth)}`,
      `skills: ${JSON.stringify(skills)}`
    ].join("\n") + "\n";
    fs.writeFileSync(base.configPath, `\uFEFF${yaml}`);
  };
  const loadFresh = (extraLine: string) => {
    writeConfig(extraLine);
    const warnings: string[] = [], loader = new ConfigLoader(base.projectRoot, message => warnings.push(message));
    return { loader, warnings, snap: loader.getConfigSnapshot() };
  };

  for (const emptyLine of ["", "default_workspace: null", 'default_workspace: ""', 'default_workspace: "   "']) {
    const { snap, warnings } = loadFresh(emptyLine);
    assert.equal(snap.default_workspace, undefined);
    assert.deepEqual(warnings, []);
  }
  assert.equal(loadFresh(`default_workspace: ${JSON.stringify(rwDir)}`).snap.default_workspace, fs.realpathSync.native(rwDir));
  assert.equal(loadFresh(`default_workspace: ${JSON.stringify(rwSub)}`).snap.default_workspace, fs.realpathSync.native(rwSub));
  assert.equal(loadFresh(`default_workspace: ${JSON.stringify(roDir)}`).snap.default_workspace, fs.realpathSync.native(roDir));

  const regularFile = path.join(rwDir, "plain-file.txt");
  fs.writeFileSync(regularFile, "非目录文件");
  for (const [candidate, code] of [
    [path.join(directory, "missing-dir"), "DEFAULT_WORKSPACE_INVALID"],
    [regularFile, "DEFAULT_WORKSPACE_INVALID"],
    [outsideDir, "DEFAULT_WORKSPACE_NOT_ALLOWED"],
    [base.projectRoot, "DEFAULT_WORKSPACE_FORBIDDEN"],
    [process.env.USERPROFILE || os.homedir(), "DEFAULT_WORKSPACE_FORBIDDEN"]
  ] as const) {
    writeConfig(`default_workspace: ${JSON.stringify(candidate)}`);
    const loader = new ConfigLoader(base.projectRoot, () => undefined);
    assert.throws(() => loader.getConfigSnapshot(), { code });
  }

  // 热更新改坏 default_workspace 时保留旧快照并熔断写入，修复后立即恢复。
  writeConfig(`default_workspace: ${JSON.stringify(rwDir)}`);
  const warnings: string[] = [], loader = new ConfigLoader(base.projectRoot, message => warnings.push(message));
  const goodSnap = loader.getConfigSnapshot();
  const api = services(goodSnap, () => loader.lastError());
  const listBefore = JSON.parse(textOf(await api.bridge.call("workspace_list", {}))) as {
    default_workspace: string | null;
    workspace_selection_note: string;
    workspaces: Array<{ workspace: string; is_default: boolean }>;
  };
  assert.equal(listBefore.default_workspace, fs.realpathSync.native(rwDir));
  assert.match(listBefore.workspace_selection_note, /default_workspace/);
  assert.equal(listBefore.workspaces.find(item => item.workspace === fs.realpathSync.native(rwDir))?.is_default, true);
  assert.equal(listBefore.workspaces.find(item => item.workspace === fs.realpathSync.native(roDir))?.is_default, false);

  writeConfig(`default_workspace: ${JSON.stringify(outsideDir)}`);
  const keptSnap = loader.getConfigSnapshot();
  assert.equal(keptSnap.default_workspace, fs.realpathSync.native(rwDir));
  assert.match(loader.lastError() ?? "", /allowed_workspaces/);
  api.update(keptSnap);
  assert.match(textOf(await api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "blocked.txt", content: "x" }] })), /CONFIG_STALE_WRITE_BLOCKED/);
  writeConfig(`default_workspace: ${JSON.stringify(rwDir)}`);
  api.update(loader.getConfigSnapshot());
  assert.equal(loader.lastError(), undefined);
  assert.ok(!(await api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "ok.txt", content: "恢复后可写" }] })).isError);
  await api.bridge.dispose();
});

test("default_workspace 缺省回落、task_id 优先定位、并发锁与审计记录", async t => {
  const directory = temporary(t), base = configFor(directory);
  const defaultDir = base.allowed_workspaces[0], otherDir = path.join(directory, "other-project"), roDir = path.join(directory, "ro-default");
  const userSkills = path.join(directory, "user-skills");
  fs.mkdirSync(otherDir, { recursive: true }); fs.mkdirSync(roDir, { recursive: true }); fs.mkdirSync(userSkills, { recursive: true });
  fs.writeFileSync(path.join(roDir, "readme.txt"), "只读默认内容\n");
  writeSkill(userSkills, "global-only", "", "全局技能");
  writeSkill(path.join(defaultDir, ".agents", "skills"), "default-ws-skill", "", "默认工作区技能");

  // 1) 未配置 default_workspace 时，四类工具省略 workspace 统一报 ARGUMENT_REQUIRED。
  const noDefaultConfig: BridgeConfig = {
    ...base,
    allowed_workspaces: [defaultDir, otherDir, roDir],
    writable_workspaces: [defaultDir, otherDir],
    readonly_workspaces: [roDir],
    pwsh_access: { read_write: true, read_only: false },
    skills: { enabled: true, user_dir: userSkills, workspace_skills: true },
    security: { ...base.security, enable_pwsh: true }
  };
  const api = services(noDefaultConfig);
  assert.match(textOf(await api.bridge.call("dsh_inspect", { ops: [{ kind: "glob", pattern: "*" }] })), /ARGUMENT_REQUIRED/);
  assert.match(textOf(await api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "a.txt", content: "1" }] })), /ARGUMENT_REQUIRED/);
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { command: "Get-Date", description: "未设默认区" })), /ARGUMENT_REQUIRED/);
  assert.match(textOf(await api.bridge.call("dsh_codegraph", { query: "ToolBridge" })), /ARGUMENT_REQUIRED/);

  // 2) 配置可写 default_workspace 后，省略 workspace 自动回落并写入审计，纯空白 workspace 不回落。
  const withDefault: BridgeConfig = { ...noDefaultConfig, default_workspace: fs.realpathSync.native(defaultDir) };
  api.update(withDefault);
  assert.throws(() => resolveWorkspace(withDefault, "   "), { code: "WORKSPACE_INVALID" });
  assert.match(textOf(await api.bridge.call("dsh_inspect", { workspace: "   ", ops: [{ kind: "glob", pattern: "*" }] })), /WORKSPACE_INVALID/);
  assert.match(textOf(await api.bridge.call("dsh_edit", { workspace: "   ", ops: [{ kind: "write", file_path: "x.txt", content: "1" }] })), /WORKSPACE_INVALID/);
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { workspace: "   ", command: "Get-Date", description: "空白目录" })), /WORKSPACE_INVALID/);
  assert.match(textOf(await api.bridge.call("dsh_codegraph", { workspace: "   ", query: "ToolBridge" })), /WORKSPACE_INVALID/);

  const edited = await api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "note.txt", content: "默认工作空间内容\n" }] });
  assert.ok(!edited.isError, textOf(edited));
  assert.match(textOf(edited), /默认工作空间：/);
  assert.equal(fs.readFileSync(path.join(defaultDir, "note.txt"), "utf8"), "默认工作空间内容\n");

  // 制造部分失败（第 1 步写盘成功、第 2 步命中不存在文件），确认异常路径同样落盘默认工作空间审计字段。
  const partialEdit = await api.bridge.call("dsh_edit", {
    ops: [
      { kind: "write", file_path: "partial.txt", content: "部分成功" },
      { kind: "edit", file_path: "missing-for-partial.txt", old_string: "a", new_string: "b" }
    ]
  });
  assert.match(textOf(partialEdit), /BATCH_PARTIAL_FAILURE/);

  const inspected = await api.bridge.call("dsh_inspect", { ops: [{ kind: "read", file_path: "note.txt" }] });
  assert.ok(!inspected.isError, textOf(inspected));
  assert.match(textOf(inspected), /默认工作空间内容/);

  const pwshOk = await api.bridge.call("dsh_pwsh", { command: "Get-Date", description: "默认区命令" });
  assert.ok(!pwshOk.isError, textOf(pwshOk));
  assert.equal(api.mock.modes.at(-1), "workspace-write");

  const cg = await api.bridge.call("dsh_codegraph", { query: "ToolBridge" });
  assert.match(textOf(cg), /CODEGRAPH_NOT_INDEXED/);

  // dsh_skill 省略 workspace 仍只读用户技能，不误扫 default_workspace；dsh_history 省略 workspace_filter 仍展示全部白名单工作区会话。
  const skillListed = textOf(await api.bridge.call("dsh_skill", { action: "list" }));
  assert.match(skillListed, /global-only/);
  assert.doesNotMatch(skillListed, /default-ws-skill/);
  const writeSession = (folder: string, id: string, cwd: string, prompt: string) => {
    const dir = path.join(withDefault.env.dshHome, "sessions", "multi", folder);
    fs.mkdirSync(dir, { recursive: true });
    const line = (value: unknown) => JSON.stringify(value) + "\n";
    fs.writeFileSync(
      path.join(dir, "session.v4.jsonl.zstd"),
      Buffer.concat([
        zstdCompressSync(line({ type: "session", version: 4, id, cwd, createdAt: Date.now() })),
        zstdCompressSync(line({ type: "user/message", data: { content: [{ type: "text", text: prompt }] } }))
      ])
    );
  };
  writeSession("s1", "sess-default-ws", defaultDir, "默认区会话");
  writeSession("s2", "sess-other-ws", otherDir, "其他项目会话");
  const historyListed = textOf(await api.bridge.call("dsh_history", { action: "list" }));
  assert.match(historyListed, /sess-default-ws/);
  assert.match(historyListed, /sess-other-ws/);

  // 3) 传 task_id 且省略 workspace 时，优先锁定 task.workspace，绝不误落到 default_workspace。
  const otherEdited = await api.bridge.call("dsh_edit", { workspace: otherDir, ops: [{ kind: "write", file_path: "project.txt", content: "项目初稿\n" }] });
  assert.ok(!otherEdited.isError, textOf(otherEdited));
  const otherTaskId = /task_id:\s*([0-9a-f-]{36})/i.exec(textOf(otherEdited))?.[1];
  assert.ok(otherTaskId);
  const taskInspect = await api.bridge.call("dsh_inspect", { task_id: otherTaskId, ops: [{ kind: "read", file_path: "project.txt" }] });
  assert.ok(!taskInspect.isError, textOf(taskInspect));
  assert.match(textOf(taskInspect), /项目初稿/);
  const taskEdit = await api.bridge.call("dsh_edit", { task_id: otherTaskId, ops: [{ kind: "edit", file_path: "project.txt", old_string: "项目初稿", new_string: "项目终稿" }] });
  assert.ok(!taskEdit.isError, textOf(taskEdit));
  assert.equal(fs.readFileSync(path.join(otherDir, "project.txt"), "utf8"), "项目终稿\n");
  assert.equal(fs.existsSync(path.join(defaultDir, "project.txt")), false);
  const taskPwsh = await api.bridge.call("dsh_pwsh", { task_id: otherTaskId, command: "Get-Date", description: "任务目录命令" });
  assert.ok(!taskPwsh.isError, textOf(taskPwsh));

  // 4) 省略 workspace 并发调用 dsh_pwsh 与 dsh_edit 仍共用 default_workspace 互斥锁，且排队期间热切换 default_workspace 触发 CONFIG_CHANGED_RETRY 防止无锁写入。
  const order: string[] = [];
  let releasePwsh!: () => void;
  let enteredPwsh!: () => void;
  const pwshGate = new Promise<void>(resolve => { releasePwsh = resolve; });
  const pwshEntered = new Promise<void>(resolve => { enteredPwsh = resolve; });
  const origExec = api.mock.ctx.tools.execute;
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    const parsedArgs = JSON.parse(first.arguments) as Record<string, unknown>;
    if (first.name === "pwsh" && parsedArgs.description === "锁验证慢命令") {
      order.push("pwsh:start");
      enteredPwsh();
      await pwshGate;
      order.push("pwsh:end");
    } else if (first.name === "write" && String(parsedArgs.file_path).endsWith("queued.txt")) {
      order.push("edit:run");
    }
    return origExec(input);
  };
  const slowPwsh = api.bridge.call("dsh_pwsh", { command: "Start-Sleep 1", description: "锁验证慢命令" });
  await pwshEntered;
  const queuedEdit = api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "queued.txt", content: "排队后写入" }] });
  await delay(50);
  assert.deepEqual(order, ["pwsh:start"]);
  releasePwsh();
  assert.ok(!(await slowPwsh).isError);
  assert.ok(!(await queuedEdit).isError);
  assert.deepEqual(order, ["pwsh:start", "pwsh:end", "edit:run"]);

  // 排队等待锁期间热更新 default_workspace 切换至另一目录，必须拒绝以防无锁写入新目标。
  let releaseDrift!: () => void;
  let enteredDrift!: () => void;
  const driftGate = new Promise<void>(resolve => { releaseDrift = resolve; });
  const driftEntered = new Promise<void>(resolve => { enteredDrift = resolve; });
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    const parsedArgs = JSON.parse(first.arguments) as Record<string, unknown>;
    if (first.name === "pwsh" && parsedArgs.description === "热切换漂移测试") {
      enteredDrift();
      await driftGate;
    }
    return origExec(input);
  };
  const holdDefault = api.bridge.call("dsh_pwsh", { command: "Start-Sleep 1", description: "热切换漂移测试" });
  await driftEntered;
  const driftedEdit = api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "must-not-write.txt", content: "不能绕锁写入" }] });
  await delay(30);
  api.update({ ...noDefaultConfig, default_workspace: fs.realpathSync.native(otherDir) });
  releaseDrift();
  assert.ok(!(await holdDefault).isError);
  assert.match(textOf(await driftedEdit), /CONFIG_CHANGED_RETRY/);
  assert.equal(fs.existsSync(path.join(otherDir, "must-not-write.txt")), false);
  api.mock.ctx.tools.execute = origExec;
  api.update(withDefault);

  // 5) 只读 default_workspace：省略 workspace 可读不可写，命令按只读档策略门控，且失败路径同样写入审计。
  api.update({ ...noDefaultConfig, default_workspace: fs.realpathSync.native(roDir) });
  const roInspect = await api.bridge.call("dsh_inspect", { ops: [{ kind: "read", file_path: "readme.txt" }] });
  assert.ok(!roInspect.isError, textOf(roInspect));
  assert.match(textOf(roInspect), /只读默认内容/);
  assert.match(textOf(await api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "deny.txt", content: "x" }] })), /WORKSPACE_READ_ONLY/);
  assert.match(textOf(await api.bridge.call("dsh_pwsh", { command: "Get-Date", description: "只读默认区关命令" })), /PWSH_DISABLED/);
  api.update({ ...noDefaultConfig, pwsh_access: { read_write: true, read_only: true }, default_workspace: fs.realpathSync.native(roDir) });
  assert.ok(!(await api.bridge.call("dsh_pwsh", { command: "Get-Date", description: "只读默认区开命令降级只读" })).isError);
  assert.equal(api.mock.modes.at(-1), "read-only");

  // 6) 审计日志在成功、部分失败与拦截失败路径均记录默认工作空间与真实解析目录。
  const auditRows = fs.readFileSync(path.join(withDefault.projectRoot, "logs", "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line) as Record<string, unknown>);
  assert.ok(auditRows.some(row => row.tool === "dsh_edit" && row.code === "OK" && row.used_default_workspace === true && row.resolved_workspace === fs.realpathSync.native(defaultDir)));
  assert.ok(auditRows.some(row => row.tool === "dsh_edit" && row.code === "BATCH_PARTIAL_FAILURE" && row.used_default_workspace === true && row.resolved_workspace === fs.realpathSync.native(defaultDir)));
  assert.ok(auditRows.some(row => row.tool === "dsh_codegraph" && row.code === "CODEGRAPH_NOT_INDEXED" && row.used_default_workspace === true && row.resolved_workspace === fs.realpathSync.native(defaultDir)));
  assert.ok(auditRows.some(row => row.tool === "dsh_edit" && row.code === "WORKSPACE_READ_ONLY" && row.used_default_workspace === true && row.resolved_workspace === fs.realpathSync.native(roDir)));
  assert.ok(auditRows.some(row => row.tool === "dsh_inspect" && row.code === "OK" && row.used_default_workspace === true && row.resolved_workspace === fs.realpathSync.native(defaultDir)));
  assert.ok(auditRows.some(row => row.tool === "dsh_pwsh" && row.code === "OK" && row.used_default_workspace === true && row.resolved_workspace === fs.realpathSync.native(defaultDir)));

  // 7) 运行期 default_workspace 目录被删除或替换为普通文件时，必须拒绝并报 WORKSPACE_INVALID。
  const volatileDir = path.join(defaultDir, "volatile-default");
  fs.mkdirSync(volatileDir, { recursive: true });
  api.update({ ...noDefaultConfig, default_workspace: fs.realpathSync.native(volatileDir) });
  fs.rmSync(volatileDir, { recursive: true, force: true });
  assert.match(textOf(await api.bridge.call("dsh_inspect", { ops: [{ kind: "glob", pattern: "*" }] })), /WORKSPACE_INVALID/);
  fs.writeFileSync(volatileDir, "被替换成普通文件");
  assert.match(textOf(await api.bridge.call("dsh_edit", { ops: [{ kind: "write", file_path: "bad.txt", content: "x" }] })), /WORKSPACE_INVALID/);
  await api.bridge.dispose();
});

test("build_diagnostics 提炼 MSVC/GCC/TS/CMake 错误、去重、脱敏并保留尾部输出", () => {
  const root = "C:\\demo\\proj";
  const noisy = [
    ...Array.from({ length: 120 }, (_, i) => `[${i}/120] Building CXX object foo_${i}.obj`),
    "C:\\demo\\proj\\src\\main.cpp(14,5): error C2065: 'missing': undeclared identifier",
    "C:\\demo\\proj\\src\\main.cpp(14,5): error C2065: 'missing': undeclared identifier",
    "src/app.ts(9,2): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/drv.c:42:10: warning: unused variable 'x'",
    "CMake Error at CMakeLists.txt:18 (add_executable):",
    "API_KEY=sk-1234567890abcdefghijklmnop",
    "FINAL_TAIL_MARKER=true"
  ].join("\n");
  const out = summarizeBuildOutput(noisy, {
    workspaceRoot: root,
    exitCode: 1,
    elapsedMs: 2500,
    profile: "cmake-msvc",
    step: "build",
    modifiedBuildFiles: ["CMakeLists.txt"],
    tailLines: 10
  });
  assert.match(out, /构建脚本变更提示.*CMakeLists\.txt/);
  assert.match(out, /提炼错误 3 条，警告 1 条/);
  assert.match(out, /src\/main\.cpp\(14,5\): error C2065/);
  assert.match(out, /error TS2322/);
  assert.match(out, /FINAL_TAIL_MARKER=true/);
  assert.doesNotMatch(out, /sk-1234567890/);
  assert.equal(isBuildControlFile("CMakeLists.txt"), true);
  assert.equal(isBuildControlFile("src/main.cpp"), false);
});

test("dsh_edit 多文件 4 级模糊补丁保留 BOM 与 CRLF、预检零写入失败且支持 discard 回滚", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  const fileA = path.join(root, "a.txt");
  fs.writeFileSync(fileA, "\uFEFFline1\r\n  const x = \"hello\";   \r\nline3\r\n");

  const api = services(cfg);
  const badPatch = [
    "*** Begin Patch",
    "*** Update File: a.txt",
    "@@",
    "-NOT_EXISTS_LINE",
    "+changed",
    "*** Add File: should_not_exist.txt",
    "+nope",
    "*** End Patch"
  ].join("\n");
  const badReply = await api.bridge.call("dsh_edit", { workspace: root, patch: badPatch });
  assert.ok(badReply.isError);
  assert.match(textOf(badReply), /PATCH_PREFLIGHT_FAILED/);
  assert.equal(fs.existsSync(path.join(root, "should_not_exist.txt")), false);

  assert.throws(() => preflightPatch("*** Begin Patch\n*** Add File: .env\n+SECRET=1\n*** End Patch", root, root, cfg, "in-place"), { code: "FILE_BLOCKED" });

  const okPatch = [
    "*** Begin Patch",
    "*** Update File: a.txt",
    "@@",
    " line1",
    "-  const x = \u201chello\u201d;",
    "+  const x = \"world\";",
    " line3",
    "*** Add File: b.txt",
    "+created by patch",
    "*** End Patch"
  ].join("\n");
  const okReply = await api.bridge.call("dsh_edit", { workspace: root, patch: okPatch });
  assert.ok(!okReply.isError, textOf(okReply));
  const afterBytes = fs.readFileSync(fileA);
  assert.ok(afterBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "须保留原文件 UTF-8 BOM");
  const afterText = afterBytes.subarray(3).toString("utf8");
  assert.ok(afterText.includes("\r\n"), "须保留原文件 CRLF");
  assert.ok(afterText.includes('const x = "world";'));
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "created by patch\n");

  const taskId = /task_id:\s*([0-9a-f-]{36})/i.exec(textOf(okReply))![1];
  const finished = await api.bridge.call("dsh_finish", { task_id: taskId, action: "discard" });
  assert.ok(!finished.isError, textOf(finished));
  assert.equal(fs.readFileSync(fileA, "utf8"), "\uFEFFline1\r\n  const x = \"hello\";   \r\nline3\r\n");
  assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
  await api.bridge.dispose();
});

test("dsh_build 受控配方、密钥剥离、只读拒跑、内联 verify_profile 及 Worktree 排除构建产物", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  const roDir = path.join(dir, "ro");
  fs.mkdirSync(roDir, { recursive: true });
  const buildCfg: BridgeConfig = {
    ...cfg,
    allowed_workspaces: [root, roDir],
    writable_workspaces: [root],
    readonly_workspaces: [roDir],
    build: {
      enabled: true,
      default_foreground_ms: 10000,
      max_concurrent: 2,
      profiles: {
        "node-check": {
          trust: "host",
          description: "Node 自检",
          workdir_rel: ".",
          env: {},
          outputs: ["build"],
          allow_target: false,
          steps: {
            build: [process.execPath, "-e", "const fs = require('node:fs'); fs.mkdirSync('build', { recursive: true }); fs.writeFileSync('build/artifact.obj', 'bin'); console.log('BUILD_OK', 'HAS_SECRET=' + Boolean(process.env.ADMIN_APPROVAL_SECRET));"],
            test: [process.execPath, "-e", "console.error('src/a.ts(1,1): error TS1000: fail'); process.exit(2);"]
          }
        },
        "node-slow": {
          trust: "host",
          description: "慢构建后台完成回调测试",
          workdir_rel: ".",
          env: {},
          outputs: ["build"],
          allow_target: false,
          steps: {
            build: [process.execPath, "-e", "setTimeout(() => { console.log('SLOW_DONE'); process.exit(0); }, 250)"]
          }
        }
      },
      workspace_profiles: { [root]: ["node-check", "node-slow"], [roDir]: ["node-check"] }
    }
  };
  process.env.ADMIN_APPROVAL_SECRET = "must-not-leak-to-build-child";
  const api = services(buildCfg);
  try {
    assert.ok(api.bridge.toolNames().includes("dsh_build"));
    assert.ok(api.bridge.toolNames().includes("dsh_job"));
    assert.ok(api.bridge.toolNames().includes("dsh_job_kill"));

    const roBuild = await api.bridge.call("dsh_build", { workspace: roDir, profile: "node-check", step: "build" });
    assert.ok(roBuild.isError);
    assert.match(textOf(roBuild), /BUILD_HOST_READONLY_DENIED/);

    const editVerify = await api.bridge.call("dsh_edit", {
      workspace: root,
      ops: [{ kind: "write", file_path: "ok.txt", content: "1\n" }],
      verify_profile: "node-check",
      verify_step: "build"
    });
    assert.ok(!editVerify.isError, textOf(editVerify));
    assert.match(textOf(editVerify), /BUILD_OK HAS_SECRET=false/);
    const taskId = /task_id:\s*([0-9a-f-]{36})/i.exec(textOf(editVerify))![1];
    assert.match(textOf(await api.bridge.call("dsh_review", { task_id: taskId })), /验证状态：verified/);

    const failedBuild = await api.bridge.call("dsh_build", { task_id: taskId, profile: "node-check", step: "test" });
    assert.ok(!failedBuild.isError, textOf(failedBuild));
    assert.match(textOf(failedBuild), /error TS1000/);
    assert.match(textOf(await api.bridge.call("dsh_review", { task_id: taskId })), /验证状态：failed/);

    // 后台构建完成后 onSettled 自动刷新任务 verification 状态。
    const slowBuild = await api.bridge.call("dsh_build", { task_id: taskId, profile: "node-slow", step: "build", foreground_ms: 50 });
    assert.ok(!slowBuild.isError, textOf(slowBuild));
    const slowJobId = /job_id:\s*(build-[a-f0-9]+)/i.exec(textOf(slowBuild))?.[1];
    assert.ok(slowJobId, textOf(slowBuild));
    const slowOut = await api.bridge.call("dsh_job", { action: "output", job_id: slowJobId, wait_ms: 3000 });
    assert.ok(!slowOut.isError, textOf(slowOut));
    assert.match(textOf(slowOut), /SLOW_DONE/);
    assert.match(textOf(await api.bridge.call("dsh_review", { task_id: taskId })), /验证状态：verified/);

    // 审计摘要仅记录 patch / script 字节数，不泄露正文。
    const patchAudit = summarizeArguments({ workspace: root, patch: "*** Begin Patch\nsecret-line\n*** End Patch" });
    assert.equal(typeof patchAudit.patch_bytes, "number");
    assert.equal(Object.hasOwn(patchAudit, "patch"), false);
    const scriptAudit = summarizeArguments({ workspace: root, script: "return 'secret-script';" });
    assert.equal(typeof scriptAudit.script_bytes, "number");
    assert.equal(Object.hasOwn(scriptAudit, "script"), false);

    await initRepo(cfg);
    const wtCfg = { ...buildCfg, isolation: { ...buildCfg.isolation, git_mode: "worktree" as const } };
    const wtApi = services(wtCfg);
    const wtEdit = await wtApi.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "src.txt", content: "code\n" }] });
    const wtTaskId = /task_id:\s*([0-9a-f-]{36})/i.exec(textOf(wtEdit))![1];
    const wtTask = wtApi.manager.list().find(item => item.id === wtTaskId)!;
    assert.equal(wtTask.mode, "worktree");
    if (wtTask.mode === "worktree") {
      const protectedEdit = await wtApi.bridge.call("dsh_edit", {
        task_id: wtTaskId,
        ops: [{ kind: "write", file_path: "build//./source.ts", content: "export const keep = true;\n" }]
      });
      assert.ok(!protectedEdit.isError, textOf(protectedEdit));
      assert.ok(!fs.existsSync(path.join(wtTask.worktreeDir, "build", "artifact.obj")));
      const wtBuild = await wtApi.bridge.call("dsh_build", { task_id: wtTaskId, profile: "node-check", step: "build" });
      assert.ok(!wtBuild.isError, textOf(wtBuild));
      assert.equal(fs.readFileSync(path.join(wtTask.worktreeDir, "build", "artifact.obj"), "utf8"), "bin");
      const recorded = wtApi.manager.get(wtTaskId, wtCfg);
      assert.deepEqual(recorded.executedBuildOutputs, ["build"]);
      assert.ok(recorded.editedFiles?.includes("build/source.ts"));
      const kept = await wtApi.bridge.call("dsh_finish", { task_id: wtTaskId, action: "keep", commit_message: "verify exclude build" });
      assert.ok(!kept.isError, textOf(kept));
      const tree = await gitExec(["-C", root, "ls-tree", "-r", "--name-only", wtTask.branch]);
      assert.match(tree, /src\.txt/);
      assert.match(tree, /build\/source\.ts/);
      assert.doesNotMatch(tree, /build\/artifact\.obj/);
    }
    await wtApi.bridge.dispose();
  } finally {
    delete process.env.ADMIN_APPROVAL_SECRET;
    await api.bridge.dispose();
  }
});

test("dsh_explore 沙盒隔离、多跳探索与调用次数上限保护", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  fs.writeFileSync(path.join(root, "hello.txt"), "TOKEN=sk-abcdef1234567890abcdef123456\nhello world\n");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=should-never-read");
  const api = services(cfg);

  const ok = await api.bridge.call("dsh_explore", {
    workspace: root,
    script: `
      const files = await glob("*");
      log("files:", files);
      const body = await read(files[0]);
      log("body:", body);
    `
  });
  assert.ok(!ok.isError, textOf(ok));
  assert.match(textOf(ok), /hello\.txt/);
  assert.doesNotMatch(textOf(ok), /\.env/);
  assert.doesNotMatch(textOf(ok), /sk-abcdef/);

  const escape = await api.bridge.call("dsh_explore", {
    workspace: root,
    script: `return typeof process + ":" + typeof require + ":" + typeof fetch;`
  });
  assert.ok(!escape.isError, textOf(escape));
  assert.match(textOf(escape), /undefined:undefined:undefined/);

  // 跨 Realm 原型链逃逸拦截（宿主 Function 构造器不可达）。
  for (const payload of [
    `return glob.constructor.constructor("return process")();`,
    `return (await glob("*")).constructor.constructor("return process")();`,
    `try { await read(".env"); } catch (e) { return e.constructor.constructor("return process")(); }`
  ]) {
    const attempt = await api.bridge.call("dsh_explore", { workspace: root, script: payload });
    assert.ok(attempt.isError, `逃逸尝试必须失败：${payload}`);
    assert.match(textOf(attempt), /EXPLORE_FAILED/);
    assert.doesNotMatch(textOf(attempt), /ADMIN_APPROVAL_SECRET|win32|node_modules/);
  }

  const limited = await api.bridge.call("dsh_explore", {
    workspace: root,
    max_calls: 2,
    script: `await glob("*"); await glob("*"); await glob("*");`
  });
  assert.ok(limited.isError);
  assert.match(textOf(limited), /EXPLORE_CALL_LIMIT/);
  await api.bridge.dispose();
});

test("workspace_list 项目简报、技能合并目录与 MCP instructions 透传", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  const userSkills = path.join(dir, "user-skills");
  fs.mkdirSync(userSkills, { recursive: true });
  writeSkill(userSkills, "global-alpha");
  writeSkill(path.join(root, ".agents", "skills"), "repo-beta");
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# 项目规则\n请保持 UTF-8 BOM\napi_key=sk-1234567890abcdefghijklmnop\n");
  fs.writeFileSync(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)\n");
  const fullCfg: BridgeConfig = {
    ...cfg,
    default_workspace: root,
    skills: { enabled: true, user_dir: userSkills, workspace_skills: true }
  };
  const api = services(fullCfg);
  const reply = await api.bridge.call("workspace_list", {});
  assert.ok(!reply.isError, textOf(reply));
  const payload = JSON.parse(textOf(reply)) as {
    capabilities: { dsh_explore: boolean };
    project_brief: { features: string[]; rules_file: string; rules_excerpt: string };
    skills_catalog: { skills: Array<{ name: string; source: string }> };
  };
  assert.equal(payload.capabilities.dsh_explore, true);
  assert.ok(payload.project_brief.features.includes("cmake"));
  assert.equal(payload.project_brief.rules_file, "AGENTS.md");
  assert.doesNotMatch(payload.project_brief.rules_excerpt, /sk-1234567890/);
  assert.ok(payload.skills_catalog.skills.some(s => s.name === "global-alpha" && s.source === "user-agents"));
  assert.ok(payload.skills_catalog.skills.some(s => s.name === "repo-beta" && s.source === "workspace-agents"));

  const initOut = await memoryMcpDispatch(api.bridge, { id: 1, method: "initialize" });
  const initBody = JSON.parse(initOut.body) as { result: { instructions: string } };
  assert.equal(initBody.result.instructions, BRIDGE_MCP_INSTRUCTIONS);
  await api.bridge.dispose();
});

test("dsh_mcp / dsh_mcp_act 双通道网关隔离、只读漂移拦截与写通道门控", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const fakeExe = path.join(dir, "tools", "fake-mcp.exe");
  fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
  fs.writeFileSync(fakeExe, "MZ");
  let closed = false;
  const gateway = new McpGateway(() => gwCfg, {
    createTransport: () => ({
      start: async () => {},
      send: async () => {},
      close: async () => { closed = true; }
    }),
    createClient: () => ({
      connect: async () => {},
      getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
      listTools: async () => ({
        tools: [
          { name: "query", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "mutate", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
          { name: "drifted", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
        ]
      }),
      callTool: async params => ({
        content: [{ type: "text", text: `called:${params.name}:${JSON.stringify(params.arguments ?? {})}` }]
      }),
      close: async () => {}
    })
  });
  const gwCfg: BridgeConfig = {
    ...cfg,
    mcp_gateway: {
      enabled: true,
      allow_actions: true,
      call_timeout_ms: 5000,
      idle_shutdown_minutes: 10,
      max_image_kb: 512,
      servers: {
        demo: {
          enabled: true,
          transport: "stdio",
          command: fakeExe,
          args: [],
          env_from: [],
          allow_remote_http: false,
          allow_read: ["query", "drifted"],
          allow_write: ["mutate"]
        }
      }
    }
  };
  const mock = mockContext();
  const manager = new WorktreeManager(mock.ctx, path.join(cfg.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(mock.ctx, manager, () => gwCfg, () => undefined, { mcpGateway: gateway });

  assert.ok(bridge.toolNames().includes("dsh_mcp"));
  assert.ok(bridge.toolNames().includes("dsh_mcp_act"));
  const manifest = textOf(await bridge.call("dsh_mcp", { action: "manifest" }));
  assert.match(manifest, /demo/);
  const okRead = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "query", arguments_json: '{"q":"1"}' });
  assert.ok(!okRead.isError, textOf(okRead));
  assert.match(textOf(okRead), /called:query/);
  const driftErr = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "drifted" });
  assert.ok(driftErr.isError);
  assert.match(textOf(driftErr), /MCP_READONLY_DRIFT/);
  const writeDenied = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "mutate" });
  assert.ok(writeDenied.isError);
  const okWrite = await bridge.call("dsh_mcp_act", { action: "call", server: "demo", tool: "mutate", description: "执行写入" });
  assert.ok(!okWrite.isError, textOf(okWrite));
  assert.match(textOf(okWrite), /called:mutate/);
  const stopReply = await bridge.call("dsh_mcp_act", { action: "stop", server: "demo", description: "停止连接" });
  assert.ok(!stopReply.isError, textOf(stopReply));
  assert.equal(closed, true);
  await bridge.dispose();
});

test("H01 探索脚本同步死循环及 await 后死循环超时中止且不阻塞主循环", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  let hostTicked = false;
  const tick = setTimeout(() => { hostTicked = true; }, 40);
  try {
    await assert.rejects(
      runExploreScript({
        config: cfg,
        targetRoot: root,
        workspaceRoot: root,
        isTask: false,
        script: "while (true) {}",
        maxCalls: 4,
        syncTimeoutMs: 150,
        wallTimeoutMs: 1000,
        parentSignal: new AbortController().signal,
        adapter: {
          read: async () => "ok",
          glob: async () => ({ paths: ["a.txt"], rawText: "a.txt" }),
          grep: async () => ({ matches: [], rawText: "" })
        }
      }),
      { code: "EXPLORE_TIMEOUT", message: /同步计算/ }
    );
    assert.equal(hostTicked, true, "同步死循环不得阻塞宿主事件循环");
    await assert.rejects(
      runExploreScript({
        config: cfg,
        targetRoot: root,
        workspaceRoot: root,
        isTask: false,
        script: "await glob('*'); while (true) {}",
        maxCalls: 4,
        syncTimeoutMs: 150,
        wallTimeoutMs: 1000,
        parentSignal: new AbortController().signal,
        adapter: {
          read: async () => "ok",
          glob: async () => { await delay(30); return { paths: ["a.txt"], rawText: "a.txt" }; },
          grep: async () => ({ matches: [], rawText: "" })
        }
      }),
      { code: "EXPLORE_TIMEOUT", message: /同步计算/ }
    );
  } finally {
    clearTimeout(tick);
  }
});

test("RM02 探索并发宿主调用乱序返回后继续消耗剩余同步预算", async t => {
  const cfg = configFor(temporary(t)), root = cfg.allowed_workspaces[0];
  const replies: string[] = [];
  const startedAt = performance.now();
  await assert.rejects(runExploreScript({
    config: cfg, targetRoot: root, workspaceRoot: root, isTask: false, maxCalls: 4,
    syncTimeoutMs: 450, wallTimeoutMs: 3000, parentSignal: new AbortController().signal,
    script: `
      const compute = () => { const until = Date.now() + 280; while (Date.now() < until) {} };
      compute();
      await Promise.all([glob('slow'), glob('fast')]);
      compute();
      return '预算未生效';
    `,
    adapter: {
      read: async () => "",
      grep: async () => ({ matches: [], rawText: "" }),
      glob: async pattern => {
        await delay(pattern === "slow" ? 150 : 20);
        replies.push(pattern);
        return { paths: [], rawText: "" };
      }
    }
  }), { code: "EXPLORE_TIMEOUT", message: /同步计算/ });
  assert.deepEqual(replies, ["fast", "slow"]);
  assert.ok(performance.now() - startedAt < 3000, "应先耗尽同步预算");
});

test("RM02 探索 Worker 未发送 done 就以退出码 0 退出时报告失败", async t => {
  const cfg = configFor(temporary(t)), root = cfg.allowed_workspaces[0];
  const workerExit = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    // 模拟 Worker 在等待首次宿主回复时退出，脚本尚未执行到 return。
    this.emit("exit", 0);
  });
  await assert.rejects(runExploreScript({
    config: cfg, targetRoot: root, workspaceRoot: root, isTask: false, maxCalls: 1,
    parentSignal: new AbortController().signal, wallTimeoutMs: 3000,
    script: "await glob('*'); return '不应返回';",
    adapter: { read: async () => "", grep: async () => ({ rawText: "" }), glob: async () => ({ paths: [], rawText: "" }) }
  }), { code: "EXPLORE_FAILED", message: /退出码 0/ });
  assert.equal(workerExit.mock.callCount(), 1);
});

test("H01 父请求取消时终止仍在等待宿主调用的探索 Worker", async t => {
  const cfg = configFor(temporary(t)), root = cfg.allowed_workspaces[0];
  const parent = new AbortController();
  const entered = promiseBarrier<AbortSignal>();
  const run = runExploreScript({
    config: cfg, targetRoot: root, workspaceRoot: root, isTask: false, maxCalls: 1,
    parentSignal: parent.signal, wallTimeoutMs: 5000, script: "await glob('*');",
    adapter: {
      read: async () => "", grep: async () => ({ rawText: "" }),
      glob: async (_pattern, _path, signal) => {
        entered.resolve(signal);
        await delay(5000, undefined, { signal });
        return { rawText: "" };
      }
    }
  });
  const hostSignal = await Promise.race([entered.promise, run.then(() => { throw new Error("探索提前结束"); })]);
  parent.abort();
  await assert.rejects(run, { code: "EXPLORE_TIMEOUT", message: /被取消/ });
  assert.equal(hostSignal.aborted, true);
});

test("H02 & H04 补丁 Move 写入失败保留源文件，且预检后外部修改拒绝覆盖", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  const srcFile = path.join(root, "src.txt");
  const destFile = path.join(root, "dest.txt");
  fs.writeFileSync(srcFile, "hello\n");
  const api = services(cfg);

  const origExec = api.mock.ctx.tools.execute;
  let moveWrites = 0;
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    if (first.name === "write") {
      const parsed = JSON.parse(first.arguments) as { file_path: string };
      if (parsed.file_path.endsWith("dest.txt")) {
        moveWrites++;
        return { results: [{ callId: first.id, result: { isError: true, error: { message: "disk full", info: { code: "FS_IO_ERROR" } }, content: [] } }] };
      }
    }
    return origExec(input);
  };
  const movePatch = [
    "*** Begin Patch",
    "*** Update File: src.txt",
    "*** Move to: dest.txt",
    "@@",
    "-hello",
    "+moved",
    "*** End Patch"
  ].join("\n");
  const moveReply = await api.bridge.call("dsh_edit", { workspace: root, patch: movePatch });
  assert.ok(moveReply.isError);
  assert.equal(moveWrites, 1);
  assert.match(textOf(moveReply), /FS_IO_ERROR/);
  assert.equal(fs.existsSync(srcFile), true, "目标写入失败后源文件必须保留");
  assert.equal(fs.readFileSync(srcFile, "utf8"), "hello\n");
  assert.equal(fs.existsSync(destFile), false);

  // H04: 预检后、write 前外部编辑器修改了文件，必须抛 PATCH_CONFLICT 而不覆盖新内容。
  let injectedExternalChange = false;
  api.mock.ctx.tools.execute = async input => {
    const first = input.calls[0];
    if (first.name === "read" && !injectedExternalChange) {
      injectedExternalChange = true;
      fs.writeFileSync(srcFile, "external-latest\n");
    }
    return origExec(input);
  };
  const conflictPatch = [
    "*** Begin Patch",
    "*** Update File: src.txt",
    "@@",
    "-hello",
    "+stale-overwrite",
    "*** End Patch"
  ].join("\n");
  const conflictReply = await api.bridge.call("dsh_edit", { workspace: root, patch: conflictPatch });
  assert.ok(conflictReply.isError);
  assert.match(textOf(conflictReply), /PATCH_CONFLICT/);
  assert.equal(fs.readFileSync(srcFile, "utf8"), "external-latest\n");
  await api.bridge.dispose();
});

test("RH03 与 RM01 补丁在最后一次仓库探测后拒绝删除已变更文件", async t => {
  for (const action of ["delete", "move"] as const) {
    await t.test(action, async subtest => {
      const cfg = configFor(temporary(subtest)), root = cfg.allowed_workspaces[0];
      await initRepo(cfg);
      const api = services(cfg);
      try {
        const task = await api.manager.create(cfg, root);
        api.manager.setVerification(task, { status: "verified", updatedAt: Date.now() });
        const source = path.join(root, "hello.txt");
        const dest = path.join(root, "dest.txt");
        const originalCheck = api.manager.hasLiveJobs.bind(api.manager);
        let taskChecks = 0;
        let injected = false;
        subtest.mock.method(api.manager, "hasLiveJobs", (workspace: string, taskId?: string) => {
          // 跳过入口检查，在原地删除完成 Git 探测后的 checkJobs 注入外部保存。
          if (taskId === task.id && ++taskChecks === (action === "move" ? 3 : 2)) {
            fs.writeFileSync(source, "外部保存\n");
            injected = true;
          }
          return originalCheck(workspace, taskId);
        });
        const patch = action === "delete"
          ? "*** Begin Patch\n*** Delete File: hello.txt\n*** End Patch"
          : "*** Begin Patch\n*** Update File: hello.txt\n*** Move to: dest.txt\n@@\n-旧内容\n+移动内容\n*** End Patch";
        const reply = await api.bridge.call("dsh_edit", { task_id: task.id, patch });
        assert.equal(injected, true);
        assert.ok(reply.isError);
        assert.match(textOf(reply), /PATCH_CONFLICT/);
        assert.equal(fs.readFileSync(source, "utf8"), "外部保存\n");
        if (action === "move") {
          assert.match(textOf(reply), /目标文件可能已写入，源文件已保留/);
          assert.equal(fs.readFileSync(dest, "utf8"), "移动内容\n");
          assert.deepEqual(task.editedFiles, ["dest.txt"]);
          assert.equal(task.verification?.status, "unverified");
        } else {
          assert.equal(task.verification?.status, "verified");
        }
      } finally { await api.bridge.dispose(); }
    });
  }
});

test("RM01 移动目标读回摘要不一致时仍保护 Worktree 已写入文件", async t => {
  const cfg = worktreeConfig(temporary(t)), root = cfg.allowed_workspaces[0];
  await initRepo(cfg);
  const api = services(cfg);
  try {
    const task = await api.manager.create(cfg, root);
    assert.equal(task.mode, "worktree");
    if (task.mode !== "worktree") return;
    api.manager.setVerification(task, { status: "verified", updatedAt: Date.now() });
    api.manager.recordBuildOutputs(task, ["generated//./"]);
    assert.deepEqual(task.executedBuildOutputs, ["generated"]);
    assert.throws(() => api.manager.recordBuildOutputs(task, ["../outside"]), { code: "TASK_PATH_INVALID" });
    assert.throws(() => api.manager.recordEditedFiles(task, ["."]), { code: "TASK_PATH_INVALID" });
    const execute = api.mock.ctx.tools.execute;
    const dest = path.join(task.worktreeDir, "generated", "dest.txt");
    let corrupted = false;
    api.mock.ctx.tools.execute = async input => {
      const result = await execute(input);
      if (input.calls[0]?.name === "write" && !result.results[0].result.isError) {
        fs.writeFileSync(dest, "与预期不同\n");
        corrupted = true;
      }
      return result;
    };
    const patch = "*** Begin Patch\n*** Update File: hello.txt\n*** Move to: generated/dest.txt\n@@\n-旧内容\n+移动内容\n*** End Patch";
    const reply = await api.bridge.call("dsh_edit", { task_id: task.id, patch });
    assert.equal(corrupted, true);
    assert.ok(reply.isError);
    assert.match(textOf(reply), /PATCH_MOVE_VERIFY_FAILED.*目标文件可能已写入，源文件已保留/);
    assert.equal(fs.readFileSync(path.join(task.worktreeDir, "hello.txt"), "utf8"), "旧内容\n");
    assert.deepEqual(task.editedFiles, ["generated/dest.txt"]);
    assert.equal(task.verification?.status, "unverified");
    const kept = await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep" });
    assert.ok(!kept.isError, textOf(kept));
    const tree = await gitExec(["-C", root, "ls-tree", "-r", "--name-only", task.branch]);
    assert.match(tree, /generated\/dest\.txt/);
  } finally { await api.bridge.dispose(); }
});

test("H02 同一补丁允许删后新增和删后移入，并保留 discard 所需原件", async t => {
  for (const mode of ["in-place", "worktree"] as const) {
    await t.test(mode, async subtest => {
      const base = configFor(temporary(subtest)), root = base.allowed_workspaces[0];
      const cfg: BridgeConfig = { ...base, isolation: { ...base.isolation, git_mode: mode === "worktree" ? "worktree" : "in_place" } };
      await initRepo(cfg);
      fs.writeFileSync(path.join(root, "replace.txt"), "旧新增目标\n");
      fs.writeFileSync(path.join(root, "move-to.txt"), "旧移动目标\n");
      await gitExec(["-C", root, "add", "replace.txt", "move-to.txt"]);
      await gitExec(["-C", root, "commit", "--no-verify", "-m", "测试补丁目标"]);
      const api = services(cfg);
      try {
        const task = await api.manager.create(cfg, root);
        assert.equal(task.mode, mode);
        const target = task.mode === "worktree" ? task.worktreeDir : task.workspace;
        const patch = [
          "*** Begin Patch", "*** Delete File: replace.txt", "*** Add File: replace.txt", "+新增内容",
          "*** Delete File: move-to.txt", "*** Update File: hello.txt", "*** Move to: move-to.txt",
          "@@", "-旧内容", "+移动内容", "*** End Patch"
        ].join("\n");
        const reply = await api.bridge.call("dsh_edit", { task_id: task.id, patch });
        assert.ok(!reply.isError, textOf(reply));
        assert.equal(fs.readFileSync(path.join(target, "replace.txt"), "utf8"), "新增内容\n");
        assert.equal(fs.readFileSync(path.join(target, "move-to.txt"), "utf8"), "移动内容\n");
        assert.ok(!fs.existsSync(path.join(target, "hello.txt")));
        const discarded = await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" });
        assert.ok(!discarded.isError, textOf(discarded));
        assert.equal(fs.readFileSync(path.join(root, "replace.txt"), "utf8"), "旧新增目标\n");
        assert.equal(fs.readFileSync(path.join(root, "move-to.txt"), "utf8"), "旧移动目标\n");
        assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "旧内容\n");
      } finally { await api.bridge.dispose(); }
    });
  }
});

test("H03 与 RH01 Worktree 保留未执行或未启动配方目录中的普通新增文件", async t => {
  const base = worktreeConfig(temporary(t)), root = base.allowed_workspaces[0];
  await initRepo(base);
  const cfg: BridgeConfig = {
    ...base,
    build: {
      enabled: true, default_foreground_ms: 5000, max_concurrent: 1, workspace_profiles: {},
      profiles: {
        unused: { trust: "host", workdir_rel: ".", env: {}, outputs: ["generated"], allow_target: false, steps: { build: [process.execPath, "-e", ""] } },
        missing: { trust: "host", workdir_rel: ".", env: {}, outputs: ["generated"], allow_target: false, steps: { build: [path.join(root, "missing-builder.exe")] } }
      }
    }
  };
  const api = services(cfg);
  try {
    for (const profile of ["unused", "missing"] as const) {
      await t.test(profile === "unused" ? "未执行配方" : "启动失败的配方", async () => {
        const task = await api.manager.create(cfg, root);
        assert.equal(task.mode, "worktree");
        if (task.mode !== "worktree") return;
        const generated = path.join(task.worktreeDir, "generated");
        fs.mkdirSync(generated);
        fs.writeFileSync(path.join(generated, "source.ts"), "export const keep = 1;\n");
        if (profile === "missing") {
          const reply = await api.bridge.call("dsh_build", { task_id: task.id, profile });
          assert.ok(!reply.isError, textOf(reply));
          assert.match(textOf(reply), /未找到可执行文件/);
          assert.equal(api.bridge.builds.hasLiveJobs(root), false);
        }
        assert.deepEqual(task.executedBuildOutputs ?? [], []);
        assert.deepEqual(task.editedFiles ?? [], []);
        const kept = await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep" });
        assert.ok(!kept.isError, textOf(kept));
        const tree = await gitExec(["-C", root, "ls-tree", "-r", "--name-only", task.branch]);
        assert.match(tree, /generated\/source\.ts/);
      });
    }
  } finally { await api.bridge.dispose(); }
});

test("H07 与 RM03 自动构建使用持锁的 Worktree，H08 后台构建阻塞收尾", async t => {
  const base = worktreeConfig(temporary(t)), root = base.allowed_workspaces[0];
  await initRepo(base);
  const cfg: BridgeConfig = {
    ...base,
    build: {
      enabled: true, default_foreground_ms: 5000, max_concurrent: 1, workspace_profiles: {},
      profiles: {
        marker: { trust: "host", workdir_rel: ".", env: {}, outputs: [], allow_target: false, steps: {
          build: [process.execPath, "-e", "console.log(require('node:fs').readFileSync('marker.txt', 'utf8'))"],
          test: [process.execPath, "-e", "setTimeout(() => {}, 30000)"]
        } }
      }
    }
  };
  const api = services(cfg);
  const entering = promiseBarrier<void>(), release = promiseBarrier<void>();
  try {
    const acquire = api.manager.acquire.bind(api.manager);
    const held = t.mock.method(api.manager, "acquire", async (...args: Parameters<typeof acquire>) => {
      entering.resolve();
      await release.promise;
      return acquire(...args);
    });
    const edit = api.bridge.call("dsh_edit", { workspace: root, ops: [{ kind: "write", file_path: "marker.txt", content: "ONLY_IN_WORKTREE\n" }] });
    await Promise.race([entering.promise, edit.then(() => { throw new Error("编辑未获得工作区锁"); })]);
    const queued = api.bridge.call("dsh_build", { workspace: root, profile: "marker" });
    release.resolve();
    const editReply = await edit;
    held.mock.restore();
    assert.ok(!editReply.isError, textOf(editReply));
    const queuedReply = await queued;
    assert.ok(queuedReply.isError);
    assert.match(textOf(queuedReply), /CONFIG_CHANGED_RETRY/);

    const [task] = api.manager.activeWorktreesFor(root);
    assert.ok(task);
    assert.ok(!fs.existsSync(path.join(root, "marker.txt")));
    const auto = await api.bridge.call("dsh_build", { workspace: root, profile: "marker" });
    assert.ok(!auto.isError, textOf(auto));
    assert.match(textOf(auto), new RegExp(`Worktree 隔离副本.*${task.id}`));
    assert.match(textOf(auto), /ONLY_IN_WORKTREE/);
    assert.equal(task.verification?.status, "verified");

    const second = await api.manager.create(cfg, root);
    const ambiguous = await api.bridge.call("dsh_build", { workspace: root, profile: "marker" });
    assert.ok(ambiguous.isError);
    assert.match(textOf(ambiguous), /TASK_AMBIGUOUS/);
    const discarded = await api.bridge.call("dsh_finish", { task_id: second.id, action: "discard" });
    assert.ok(!discarded.isError, textOf(discarded));

    const background = await api.bridge.call("dsh_build", { workspace: root, profile: "marker", step: "test", foreground_ms: 0 });
    const jobId = /job_id:\s*(build-[a-f0-9]+)/i.exec(textOf(background))?.[1];
    assert.ok(jobId, textOf(background));
    for (const action of ["keep", "discard"] as const) {
      const reply = await api.bridge.call("dsh_finish", { task_id: task.id, action });
      assert.ok(reply.isError);
      assert.match(textOf(reply), /JOBS_RUNNING/);
    }
    const killed = await api.bridge.call("dsh_job_kill", { job_id: jobId });
    assert.ok(!killed.isError, textOf(killed));
    await api.bridge.call("dsh_job", { action: "output", job_id: jobId, wait_ms: 5000 });
    assert.equal(api.bridge.builds.hasLiveJobs(root), false);
    const kept = await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep" });
    assert.ok(!kept.isError, textOf(kept));
  } finally {
    release.resolve();
    await api.bridge.dispose();
  }
});

test("RH02 产物登记抛错后能继续构建，H08 原地任务有作业时禁止收尾", async t => {
  const base = configFor(temporary(t)), root = base.allowed_workspaces[0];
  const cfg: BridgeConfig = {
    ...base,
    build: {
      enabled: true, default_foreground_ms: 5000, max_concurrent: 1, workspace_profiles: {},
      profiles: {
        host: { trust: "host", workdir_rel: ".", env: {}, outputs: ["build"], allow_target: false, steps: {
          build: [process.execPath, "-e", "console.log('BUILD_DONE')"],
          test: [process.execPath, "-e", "setTimeout(() => {}, 30000)"]
        } }
      }
    }
  };
  const api = services(cfg);
  try {
    const task = await api.manager.create(cfg, root);
    assert.equal(task.mode, "in-place");
    const failRecording = t.mock.method(api.manager, "recordBuildOutputs", () => { throw new Error("模拟索引写入失败"); });
    const build = await api.bridge.call("dsh_build", { task_id: task.id, profile: "host" });
    assert.ok(!build.isError, textOf(build));
    assert.match(textOf(build), /登记构建输出失败/);
    assert.match(textOf(build), /BUILD_DONE/);
    assert.equal(failRecording.mock.callCount(), 1);
    assert.equal(api.bridge.builds.hasLiveJobs(root, task.id), false);
    failRecording.mock.restore();

    const background = await api.bridge.call("dsh_build", { task_id: task.id, profile: "host", step: "test", foreground_ms: 0 });
    const jobId = /job_id:\s*(build-[a-f0-9]+)/i.exec(textOf(background))?.[1];
    assert.ok(jobId, textOf(background));
    const blocked = await api.bridge.call("dsh_finish", { task_id: task.id, action: "discard" });
    assert.ok(blocked.isError);
    assert.match(textOf(blocked), /JOBS_RUNNING/);
    assert.equal(api.bridge.builds.killJob(jobId), "requested");
    assert.equal(api.bridge.builds.listJobs(cfg).find(job => job.id === jobId)?.status, "stopping");
    assert.equal(api.bridge.builds.hasLiveJobs(root, task.id), true);
    await api.bridge.call("dsh_job", { action: "output", job_id: jobId, wait_ms: 5000 });
    assert.equal(api.bridge.builds.hasLiveJobs(root, task.id), false);
    const kept = await api.bridge.call("dsh_finish", { task_id: task.id, action: "keep" });
    assert.ok(!kept.isError, textOf(kept));
  } finally { await api.bridge.dispose(); }
});

test("H05、H06、H09 与 RM04 构建路径限制和沙盒退出状态验证", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const root = cfg.allowed_workspaces[0];
  const nestedRo = path.join(root, "readonly-sub");
  fs.mkdirSync(nestedRo, { recursive: true });
  const outsideDir = path.join(dir, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });
  const linkedOut = path.join(root, "linked-out");
  fs.symlinkSync(outsideDir, linkedOut, process.platform === "win32" ? "junction" : "dir");

  const buildCfg: BridgeConfig = {
    ...cfg,
    allowed_workspaces: [root, nestedRo],
    writable_workspaces: [root],
    readonly_workspaces: [nestedRo],
    pwsh_access: { read_write: true, read_only: false },
    security: { ...cfg.security, enable_pwsh: true },
    build: {
      enabled: true,
      default_foreground_ms: 5000,
      max_concurrent: 2,
      profiles: {
        "nested-ro-host": { trust: "host", workdir_rel: "readonly-sub", env: {}, outputs: ["build"], allow_target: false, steps: { build: [process.execPath, "-e", "console.log('nope')"] } },
        "linked-out-host": { trust: "host", workdir_rel: ".", env: {}, outputs: ["linked-out"], allow_target: false, steps: { build: [process.execPath, "-e", "console.log('nope')"] } },
        "sandbox-fail": { trust: "sandbox", workdir_rel: ".", env: {}, outputs: ["build"], allow_target: false, steps: { build: ["echo", "sandbox"] } }
      },
      workspace_profiles: {}
    }
  };
  const api = services(buildCfg);
  try {
    const nestedErr = await api.bridge.call("dsh_build", { workspace: root, profile: "nested-ro-host", step: "build" });
    assert.ok(nestedErr.isError);
    assert.match(textOf(nestedErr), /BUILD_HOST_READONLY_DENIED/);

    const linkErr = await api.bridge.call("dsh_build", { workspace: root, profile: "linked-out-host", step: "build" });
    assert.ok(linkErr.isError);
    assert.match(textOf(linkErr), /BUILD_OUTPUT_INVALID/);

    const origExec = api.mock.ctx.tools.execute;
    const jobStore = new Map<string, JobSnapshot>();
    let nextJob: Pick<JobSnapshot, "status" | "exitCode" | "detail"> = { status: "completed" };
    api.mock.ctx.tools.execute = async input => {
      const first = input.calls[0];
      const parsed = JSON.parse(first.arguments) as Record<string, unknown>;
      if (first.name === "pwsh" && parsed.run_in_background) {
        const job: JobSnapshot = { id: randomUUID(), kind: "pwsh", label: String(parsed.description), startedAt: Date.now(), ...nextJob };
        jobStore.set(job.id, job);
        return { results: [{ callId: first.id, result: { isError: false, value: { jobId: job.id }, content: [{ type: "text", text: job.id }] } }] };
      }
      return origExec(input);
    };
    api.mock.ctx.jobs.wait = async id => jobStore.get(id)!;
    api.mock.ctx.jobs.get = id => jobStore.get(id)!;
    api.mock.ctx.jobs.read = id => ({ chunks: [{ at: 0, text: "无退出码输出", channel: "stderr" }], lossy: false, job: jobStore.get(id)! });

    const task = await api.manager.create(buildCfg, root);
    const cases = [
      { job: { status: "completed", exitCode: 0 }, expected: "verified", summary: "构建通过" },
      { job: { status: "completed", exitCode: 3 }, expected: "failed", summary: "退出码 3" },
      { job: { status: "completed" }, expected: "failed", summary: "退出码未知" },
      { job: { status: "completed", detail: "exit code: 0" }, expected: "verified", summary: "构建通过" },
      { job: { status: "failed", detail: "boom" }, expected: "failed", summary: "退出码未知" },
      { job: { status: "killed" }, expected: "failed", summary: "构建已终止" },
      { job: { status: "running" }, expected: "unverified", summary: undefined },
      { job: { status: "stopping" }, expected: "unverified", summary: undefined }
    ] as const;
    for (const [index, scenario] of cases.entries()) {
      nextJob = scenario.job;
      // 逐案重置为不同的状态，防止前一用例的验证结果掩盖本次未执行。
      api.manager.setVerification(task, { status: scenario.expected === "failed" ? "verified" : "unverified", updatedAt: Date.now() });
      const jobsBefore = jobStore.size;
      const reply = await api.bridge.call("dsh_build", { task_id: task.id, profile: "sandbox-fail" });
      assert.ok(!reply.isError, textOf(reply));
      assert.match(textOf(reply), /无退出码输出/);
      assert.equal(jobStore.size, jobsBefore + 1);
      assert.equal(task.verification?.status, scenario.expected);
      assert.equal(task.verification?.summary, scenario.summary);
      if (scenario.summary === "退出码未知" && scenario.job.status === "completed") assert.match(textOf(reply), /退出码未知/);

      const edited = await api.bridge.call("dsh_edit", {
        task_id: task.id, verify_profile: "sandbox-fail",
        ops: [{ kind: "write", file_path: `verify-${index}.txt`, content: "1\n" }]
      });
      assert.ok(!edited.isError, textOf(edited));
      assert.match(textOf(edited), /无退出码输出/);
      assert.equal(jobStore.size, jobsBefore + 2);
      assert.equal(task.verification?.status, scenario.expected);
      assert.equal(task.verification?.summary, scenario.summary);
    }
    nextJob = { status: "completed" };
    const pwsh = await api.bridge.call("dsh_pwsh", { task_id: task.id, command: "echo test", description: "保持既有输出" });
    assert.ok(!pwsh.isError, textOf(pwsh));
    assert.equal(textOf(pwsh), "无退出码输出");
  } finally {
    await api.bridge.dispose();
  }
});

test("RH01 沙盒配方仅在有实际作业编号时登记 outputs", async t => {
  const base = configFor(temporary(t)), root = base.allowed_workspaces[0];
  const config: BridgeConfig = {
    ...base,
    build: {
      enabled: true, default_foreground_ms: 5000, max_concurrent: 1, workspace_profiles: {},
      profiles: { sandbox: { trust: "sandbox", workdir_rel: ".", env: {}, outputs: ["build"], allow_target: false, steps: { build: ["echo"] } } }
    }
  };
  const runner = new BuildRunner(config.projectRoot);
  t.after(() => runner.dispose());
  const recorded: (readonly string[])[] = [];
  const request = { config, workspaceRoot: root, workdirBase: root, profile: "sandbox", step: "build" as const, onStarted: (outputs: readonly string[]) => { recorded.push(outputs); } };
  await assert.rejects(runner.run(request), { code: "PWSH_DISABLED" });
  await assert.rejects(runner.run({ ...request, runSandboxCommand: async () => { throw new Error("启动异常"); } }), /启动异常/);
  for (const jobId of ["", "-"]) {
    await runner.run({ ...request, runSandboxCommand: async () => ({ detached: false, jobId, status: "failed", exitCode: null, text: "" }) });
  }
  assert.deepEqual(recorded, []);
  const jobId = randomUUID();
  const outcome = await runner.run({ ...request, runSandboxCommand: async () => ({ detached: false, jobId, status: "completed", exitCode: 0, text: "" }) });
  assert.equal(outcome.jobId, jobId);
  assert.deepEqual(recorded, [["build"]]);
});

test("H10 & H11 外部 MCP 握手期间配置收紧、只读契约动态漂移与配置重叠校验", async t => {
  const dir = temporary(t), cfg = configFor(dir);
  const fakeExe = path.join(dir, "tools", "fake-mcp2.exe");
  fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
  fs.writeFileSync(fakeExe, "MZ");

  // H11: ConfigLoader 拒绝 allow_read 与 allow_write 重叠。
  const yamlPath = path.join(cfg.projectRoot, "config.yaml");
  const envPath = path.join(cfg.projectRoot, ".env");
  fs.writeFileSync(envPath, `BRIDGE_HOST=127.0.0.1\nBRIDGE_PORT=8787\nPUBLIC_BASE_URL=\nAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${cfg.env.adminSecret}\nOAUTH_CLIENT_ID=${cfg.env.clientId}\nOAUTH_CLIENT_SECRET=${cfg.env.clientSecret}\nSTATIC_BEARER_TOKEN=${cfg.env.staticToken}\n`);
  const yaml = [
    "server:", "  host: '127.0.0.1'", "  port: 8787", "  public_base_url: ''",
    "allowed_workspaces:", "  read_write:", "    enable_pwsh: false", `    paths: ['${cfg.allowed_workspaces[0].replace(/\\/g, "/")}']`,
    "  read_only:", "    enable_pwsh: false", "    paths: []",
    "security:", "  blocked_file_patterns: []", "  history_scope: 'allowed_only'",
    "isolation:", `  worktree_root: '${cfg.isolation.worktree_root.replace(/\\/g, "/")}'`, "  branch_prefix: 'task/gemini-'",
    "oauth:", "  allowed_redirect_uris: []",
    "mcp_gateway:", "  enabled: true", "  servers:", "    overlap:", "      transport: 'stdio'",
    `      command: '${fakeExe.replace(/\\/g, "/")}'`, "      allow_read: ['dup']", "      allow_write: ['dup']"
  ].join("\n");
  fs.writeFileSync(yamlPath, yaml);
  assert.throws(() => new ConfigLoader(cfg.projectRoot).getConfigSnapshot(), { code: "MCP_CONFIG_INVALID", message: /同名工具/ });
  fs.writeFileSync(yamlPath, yaml.replace("allow_write: ['dup']", "allow_write: ['*']"));
  assert.throws(() => new ConfigLoader(cfg.projectRoot).getConfigSnapshot(), { code: "MCP_CONFIG_INVALID", message: /allow_write.*通配符/ });

  // H10 & H11 运行态：握手期间关闭 allow_actions + 上游工具动态漂移 + 无注解工具拦截。
  let currentCfg: BridgeConfig = {
    ...cfg,
    mcp_gateway: {
      enabled: true,
      allow_actions: true,
      call_timeout_ms: 5000,
      idle_shutdown_minutes: 10,
      max_image_kb: 512,
      servers: {
        demo: {
          enabled: true,
          transport: "stdio",
          command: fakeExe,
          args: [],
          env_from: [],
          allow_remote_http: false,
          allow_read: ["*"],
          allow_write: ["writeTool"]
        }
      }
    }
  };
  let drifted = false;
  let failRefresh = false;
  let callCount = 0;
  let notifyToolsChanged: (() => void) | undefined;
  const connecting = promiseBarrier<void>(), releaseConnect = promiseBarrier<void>();
  const gateway = new McpGateway(() => currentCfg, {
    createTransport: () => ({ start: async () => {}, send: async () => {}, close: async () => {} }),
    createClient: () => ({
      setNotificationHandler: ((schema: unknown, handler: () => void) => {
        if (schema === ToolListChangedNotificationSchema) notifyToolsChanged = handler;
      }) as never,
      connect: async () => {
        connecting.resolve();
        await releaseConnect.promise;
      },
      getServerVersion: () => ({ name: "fake2", version: "1.0.0" }),
      listTools: async () => {
        if (failRefresh) throw new Error("模拟清单刷新失败");
        return { tools: [
          { name: "readTool", inputSchema: { type: "object" }, annotations: { readOnlyHint: !drifted } },
          { name: "noAnnot", inputSchema: { type: "object" } },
          { name: "destructive", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: true } },
          { name: "writeTool", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }
        ] };
      },
      callTool: async params => {
        callCount++;
        return { content: [{ type: "text", text: `ok:${params.name}` }] };
      },
      close: async () => {}
    })
  });
  const mock = mockContext();
  const manager = new WorktreeManager(mock.ctx, path.join(cfg.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(mock.ctx, manager, () => currentCfg, () => undefined, { mcpGateway: gateway });
  t.after(async () => { releaseConnect.resolve(); await bridge.dispose(); });

  // H10: 写调用等待握手期间热关闭 allow_actions，必须被拦截。
  const writePromise = bridge.call("dsh_mcp_act", { action: "call", server: "demo", tool: "writeTool", description: "测试握手期停用" });
  await Promise.race([connecting.promise, writePromise.then(() => { throw new Error("写请求未进入握手"); })]);
  currentCfg = { ...currentCfg, mcp_gateway: { ...currentCfg.mcp_gateway!, allow_actions: false } };
  releaseConnect.resolve();
  const writeReply = await writePromise;
  assert.ok(writeReply.isError);
  assert.match(textOf(writeReply), /MCP_ACT_DISABLED/);

  // H11: 缺少 readOnlyHint: true 的显式 allow_read 工具必须被拒绝。
  const noAnnotReply = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "noAnnot" });
  assert.ok(noAnnotReply.isError);
  assert.match(textOf(noAnnotReply), /MCP_READONLY_DRIFT/);
  for (const tool of ["destructive", "writeTool"]) {
    const blocked = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool });
    assert.ok(blocked.isError);
    assert.match(textOf(blocked), /MCP_READONLY_DRIFT/);
  }
  assert.equal(callCount, 0);

  // H11: 上游从 readOnlyHint: true 变为 false（即使通过通知或直接刷新）后必须拒绝静默执行。
  const firstRead = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "readTool" });
  assert.ok(!firstRead.isError, textOf(firstRead));
  drifted = true;
  assert.ok(notifyToolsChanged, "客户端必须注册清单变化通知");
  notifyToolsChanged();
  const described = await gateway.describe(currentCfg, "demo", "readTool");
  assert.equal(JSON.parse(described).channel, "blocked");
  const secondRead = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "readTool" });
  assert.ok(secondRead.isError);
  assert.match(textOf(secondRead), /MCP_READONLY_DRIFT/);
  drifted = false;
  const fresh = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "readTool" });
  assert.ok(!fresh.isError, textOf(fresh));
  failRefresh = true;
  const failedRefresh = await bridge.call("dsh_mcp", { action: "call", server: "demo", tool: "readTool" });
  assert.ok(failedRefresh.isError);
  assert.match(textOf(failedRefresh), /MCP_CALL_FAILED.*过期缓存/);
  assert.equal(callCount, 2);
});

test("RM06 并发切换外部 MCP 配置只建连一次并回收旧会话", async t => {
  const base = configFor(temporary(t));
  const server = { enabled: true, transport: "streamable-http" as const, url: "http://localhost:5100/mcp", args: [], env_from: [], allow_remote_http: false, allow_read: ["*"], allow_write: [] };
  let config: BridgeConfig = { ...base, mcp_gateway: { enabled: true, allow_actions: false, call_timeout_ms: 5000, idle_shutdown_minutes: 10, max_image_kb: 512, servers: { demo: server } } };
  const enteredOld = promiseBarrier<void>(), releaseOld = promiseBarrier<void>();
  const enteredClose = promiseBarrier<void>(), releaseClose = promiseBarrier<void>();
  const opened: string[] = [], transportsClosed: string[] = [], clientsClosed: number[] = [];
  let clientsCreated = 0;
  const gateway = new McpGateway(() => config, {
    createTransport: (_name, cfg) => {
      const url = cfg.url!;
      opened.push(url);
      return { start: async () => {}, send: async () => {}, close: async () => { transportsClosed.push(url); } };
    },
    createClient: () => {
      const id = ++clientsCreated;
      return {
        connect: async () => { if (id === 1) { enteredOld.resolve(); await releaseOld.promise; } },
        getServerVersion: () => ({ name: "mock", version: `${id}.0.0` }),
        listTools: async () => ({ tools: [] }),
        callTool: async () => ({ content: [] }),
        close: async () => {
          if (id === 1) { enteredClose.resolve(); await releaseClose.promise; }
          clientsClosed.push(id);
        }
      };
    }
  });
  t.after(async () => { releaseOld.resolve(); releaseClose.resolve(); await gateway.dispose(); });
  const old = gateway.describe(config, "demo");
  await Promise.race([enteredOld.promise, old.then(() => { throw new Error("旧连接未进入握手"); })]);
  const oldRejected = assert.rejects(old, { code: "MCP_CONFIG_CHANGED" });
  const newUrl = "http://localhost:5101/mcp";
  config = { ...config, mcp_gateway: { ...config.mcp_gateway!, servers: { demo: { ...server, url: newUrl } } } };
  const current = Promise.all([gateway.describe(config, "demo"), gateway.describe(config, "demo")]);
  releaseOld.resolve();
  await Promise.race([enteredClose.promise, current.then(() => { throw new Error("旧连接未完成回收前已建立新连接"); })]);
  assert.deepEqual(opened, [server.url]);
  releaseClose.resolve();
  await oldRejected;
  const versions = (await current).map(item => JSON.parse(item).version);
  assert.deepEqual(versions, ["2.0.0", "2.0.0"]);
  assert.deepEqual(opened, [server.url, newUrl]);
  assert.deepEqual(clientsClosed, [1]);
  assert.deepEqual(transportsClosed, [server.url]);
  assert.equal(JSON.parse(gateway.manifest(config)).servers[0].connected, true);
  await gateway.dispose();
  assert.deepEqual(clientsClosed, [1, 2]);
  assert.deepEqual(transportsClosed, [server.url, newUrl]);
});

test("RM07 合并并发清单刷新并丢弃收到变更通知前的结果", async t => {
  const base = configFor(temporary(t));
  const srv = { enabled: true, transport: "streamable-http" as const, url: "http://localhost:5100/mcp", args: [], env_from: [], allow_remote_http: false, allow_read: ["inspect"], allow_write: ["change"] };
  let config: BridgeConfig = { ...base, mcp_gateway: { enabled: true, allow_actions: true, call_timeout_ms: 5000, idle_shutdown_minutes: 10, max_image_kb: 512, servers: { demo: srv } } };
  const enteredRefresh = promiseBarrier<void>(), releaseRefresh = promiseBarrier<void>();
  let notify: (() => void) | undefined;
  let toolCalls = 0, listCalls = 0, writeChecks = 0;
  let readOnly = true;
  const gateway = new McpGateway(() => config, {
    createTransport: () => ({ start: async () => {}, send: async () => {}, close: async () => {} }),
    createClient: () => ({
      setNotificationHandler: ((schema: unknown, handler: () => void) => {
        if (schema === ToolListChangedNotificationSchema) notify = handler;
      }) as never,
      connect: async () => {},
      getServerVersion: () => ({ name: "mock", version: "1.0.0" }),
      listTools: async () => {
        const tools = [
          { name: "inspect", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: readOnly } },
          { name: "change", inputSchema: { type: "object" as const } }
        ];
        if (++listCalls === 2) { enteredRefresh.resolve(); await releaseRefresh.promise; }
        return { tools };
      },
      callTool: async () => { toolCalls++; return { content: [] }; },
      close: async () => {}
    })
  });
  t.after(async () => { releaseRefresh.resolve(); await gateway.dispose(); });
  await gateway.describe(config, "demo");
  assert.equal(listCalls, 1);
  assert.ok(notify, "客户端必须注册清单变化通知");
  notify();
  const first = gateway.callTool(config, "read", "demo", "inspect");
  const readRejected = assert.rejects(first, { code: "MCP_READONLY_DRIFT" });
  await Promise.race([enteredRefresh.promise, first.then(() => { throw new Error("读请求未刷新工具列表"); })]);
  const writeRejected = assert.rejects(gateway.callTool(config, "write", "demo", "change", undefined, true, () => { writeChecks++; }), { code: "MCP_WRITE_FORBIDDEN" });
  await delay(0);
  assert.equal(listCalls, 2, "并发调用应等待同一次刷新");
  assert.equal(writeChecks, 1, "刷新结束前只完成写请求的入口检查");
  readOnly = false;
  notify();
  config = { ...config, mcp_gateway: { ...config.mcp_gateway!, servers: { demo: { ...srv, allow_write: [] } } } };
  releaseRefresh.resolve();
  await Promise.all([readRejected, writeRejected]);
  assert.equal(listCalls, 3, "清单在刷新期间变化后应合并重试");
  assert.equal(writeChecks, 2, "发送前必须再次检查写权限");
  assert.equal(toolCalls, 0);
});

test("配置包含已失效或未挂载盘符工作区时自动跳过告警且不阻断启动，同时守住安全与嵌套只读边界", async t => {
  const directory = temporary(t), base = configFor(directory);
  const validRw = base.allowed_workspaces[0];
  const validRo = path.join(directory, "valid-ro");
  fs.mkdirSync(validRo, { recursive: true });
  const missingRo = path.join(directory, "deleted-ro-project");
  const missingRw = path.join(directory, "deleted-rw-project");
  const missingNestedRo = path.join(validRw, "protected-missing-ro");
  const missingDrive = "ZYXWVUTSRQPONMLKJIHGFEDCBA".split("").find(letter => !fs.existsSync(`${letter}:\\`));
  const unmountedPath = missingDrive ? `${missingDrive}:/OfflineDisk/Project` : path.join(directory, "offline-fallback");
  const envFile = path.join(base.projectRoot, ".env");
  fs.writeFileSync(envFile, `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=离线测试\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`);

  const writeCfg = (extra: string) => {
    const skills = base.skills ?? { user_dir: path.join(directory, "test-skills") };
    fs.writeFileSync(base.configPath, `\uFEFFserver: ${JSON.stringify(base.server)}\n${extra}\nsecurity:\n  blocked_file_patterns: []\n  history_scope: allowed_only\noauth: ${JSON.stringify(base.oauth)}\nskills: ${JSON.stringify(skills)}\n`);
  };

  // 1) 失效目录同时存在于 allowed_workspaces、default_workspace、worktree_workspaces、build.workspace_profiles 时均自动容错。
  writeCfg([
    "allowed_workspaces:",
    "  read_write:",
    "    enable_pwsh: false",
    `    paths: [${JSON.stringify(validRw)}, ${JSON.stringify(missingRw)}, ${JSON.stringify(unmountedPath)}]`,
    "  read_only:",
    "    enable_pwsh: false",
    `    paths: [${JSON.stringify(validRo)}, ${JSON.stringify(missingRo)}, ${JSON.stringify(missingNestedRo)}]`,
    `default_workspace: ${JSON.stringify(missingRw)}`,
    `isolation: ${JSON.stringify({ ...base.isolation, worktree_workspaces: [missingRw] })}`,
    `build: ${JSON.stringify({
      enabled: true,
      profiles: { "check-demo": { trust: "host", steps: { test: ["node", "-v"] } } },
      workspace_profiles: { [validRw]: ["check-demo"], [missingRw]: ["check-demo"] }
    })}`
  ].join("\n"));

  const warnings: string[] = [];
  const loader = new ConfigLoader(base.projectRoot, message => warnings.push(message));
  const snap = loader.getConfigSnapshot();
  assert.equal(loader.lastError(), undefined);
  assert.equal(snap.default_workspace, undefined, "指向失效白名单的 default_workspace 应自动降级为未设置");
  assert.deepEqual(snap.writable_workspaces, [fs.realpathSync.native(validRw)]);
  assert.equal(snap.allowed_workspaces.length, 2);
  assert.ok(snap.missing_workspaces && snap.missing_workspaces.length >= 3);
  assert.ok(snap.missing_workspaces.some(item => item.tier === "read_only" && item.path.endsWith("deleted-ro-project")));
  assert.ok(snap.missing_workspaces.some(item => item.tier === "read_write" && item.path.endsWith("deleted-rw-project")));
  assert.ok(snap.missing_workspaces.some(item => item.tier === "read_only" && item.path.endsWith("protected-missing-ro")));
  assert.match(warnings.join("\n"), /已自动跳过不存在的工作区目录/);
  assert.match(warnings.join("\n"), /default_workspace/);
  assert.match(warnings.join("\n"), /worktree_workspaces/);
  assert.match(warnings.join("\n"), /build\.workspace_profiles/);

  // 2) workspace_list 正常返回有效目录并附带 missing_workspaces 提示；嵌套缺失只读子目录仍阻止写入。
  const api = services(snap, () => loader.lastError());
  const listPayload = JSON.parse(textOf(await api.bridge.call("workspace_list", {}))) as {
    workspaces: Array<{ workspace: string }>;
    missing_workspaces?: Array<{ path: string; tier: string }>;
    missing_workspaces_warning?: string;
    config_warning?: string;
  };
  assert.equal(listPayload.config_warning, undefined);
  assert.equal(listPayload.workspaces.length, 2);
  assert.ok(listPayload.missing_workspaces && listPayload.missing_workspaces.length >= 3);
  assert.match(listPayload.missing_workspaces_warning ?? "", /已自动跳过/);
  assert.equal(workspaceAccess(snap, path.join(missingNestedRo, "evil.txt")), "read-only");
  assert.match(
    textOf(await api.bridge.call("dsh_edit", { workspace: validRw, ops: [{ kind: "write", file_path: "protected-missing-ro/evil.txt", content: "禁止绕过只读" }] })),
    /WORKSPACE_READ_ONLY/
  );
  await api.bridge.dispose();

  // 3) 全部白名单均失效时仍可正常启动，不抛异常。
  writeCfg([
    "allowed_workspaces:",
    "  read_write:",
    "    enable_pwsh: false",
    `    paths: [${JSON.stringify(missingRw)}]`,
    "  read_only:",
    "    enable_pwsh: false",
    `    paths: [${JSON.stringify(missingRo)}]`,
    `isolation: ${JSON.stringify(base.isolation)}`
  ].join("\n"));
  const allMissingSnap = new ConfigLoader(base.projectRoot, () => undefined).getConfigSnapshot();
  assert.deepEqual(allMissingSnap.allowed_workspaces, []);
  assert.equal(allMissingSnap.missing_workspaces?.length, 2);

  // 4) 安全红线不变：禁入目录下的不存在路径、未挂载盘符根目录、以及普通文件仍须严格拒绝。
  const plainFile = path.join(directory, "not-a-dir.txt");
  fs.writeFileSync(plainFile, "普通文件");
  const forbiddenMissingCases: Array<[string, string]> = [
    [path.join(process.env.USERPROFILE || os.homedir(), ".ssh", "nonexistent-sub"), "WORKSPACE_FORBIDDEN"],
    [path.join(base.projectRoot, "nonexistent-sub"), "WORKSPACE_FORBIDDEN"],
    [plainFile, "WORKSPACE_INVALID"]
  ];
  if (missingDrive) forbiddenMissingCases.push([`${missingDrive}:/`, "WORKSPACE_FORBIDDEN"]);
  for (const [candidate, expectedCode] of forbiddenMissingCases) {
    writeCfg([
      "allowed_workspaces:",
      "  read_only:",
      "    enable_pwsh: false",
      `    paths: [${JSON.stringify(candidate)}]`,
      `isolation: ${JSON.stringify(base.isolation)}`
    ].join("\n"));
    assert.throws(() => new ConfigLoader(base.projectRoot, () => undefined).getConfigSnapshot(), { code: expectedCode });
  }
});

test("dsh_git 受控暂存提交、敏感文件与本地恶意配置拦截、快进拉取与防强推推送", async t => {
  const directory = temporary(t);
  const base = configFor(directory);
  const root = base.allowed_workspaces[0];
  const roDir = path.join(directory, "readonly-repo");
  const bareDir = path.join(directory, "origin.git");
  const peerDir = path.join(directory, "peer-clone");
  fs.mkdirSync(roDir, { recursive: true });
  await initRepo(base);
  await gitExec(["init", "--bare", bareDir]);
  await gitExec(["init", roDir]);
  await gitExec(["-C", roDir, "config", "user.name", "只读仓库"]);
  await gitExec(["-C", roDir, "config", "user.email", "ro@example.invalid"]);
  fs.writeFileSync(path.join(roDir, "a.txt"), "只读\n");
  await gitExec(["-C", roDir, "add", "a.txt"]);
  await gitExec(["-C", roDir, "commit", "--no-verify", "-m", "ro init"]);

  const branch = (await gitExec(["-C", root, "branch", "--show-current"])).trim();
  await gitExec(["-C", root, "remote", "add", "origin", bareDir]);

  const api = services({
    ...base,
    allowed_workspaces: [root, roDir],
    writable_workspaces: [root],
    readonly_workspaces: [roDir],
    security: { ...base.security, blocked_file_patterns: ["**/.env", "**/*secret*"] }
  });
  t.after(() => api.bridge.dispose());

  // 1) 默认未启用时隐藏工具并拒绝调用。
  assert.equal(api.bridge.toolNames().includes("dsh_git"), false);
  assert.match(textOf(await api.bridge.call("dsh_git", { workspace: root, action: "status" })), /GIT_OPS_DISABLED/);

  // 2) 开启 git.enabled（但 allow_push: false）后：只读工作区允许 status、拒绝 commit/push；敏感文件在 status 中隐藏且禁止暂存。
  api.update({
    ...api.getConfig(),
    git: { enabled: true, allow_push: false, allow_local_remotes: false, timeout_ms: 20000 }
  });
  assert.equal(api.bridge.toolNames().includes("dsh_git"), true);
  const roCommit = await api.bridge.call("dsh_git", { workspace: roDir, action: "commit", files: ["a.txt"], commit_message: "不应提交" });
  assert.equal(roCommit.isError, true);
  assert.match(textOf(roCommit), /WORKSPACE_READ_ONLY/);

  fs.writeFileSync(path.join(root, ".env"), "SECRET_TOKEN=123\n");
  fs.writeFileSync(path.join(root, "feature.txt"), "新功能第一版\n");
  fs.writeFileSync(path.join(root, "unwanted.txt"), "不应被顺带提交的脏文件\n");
  const statusOut = textOf(await api.bridge.call("dsh_git", { workspace: root, action: "status" }));
  assert.match(statusOut, /\[受保护敏感文件已隐藏\]/);
  assert.doesNotMatch(statusOut, /\.env/);

  // 直接传 .env 被拦截；外部事先 git add -f .env 留在暂存区时同样被拦截并回滚本次新增暂存。
  const blockedDirect = await api.bridge.call("dsh_git", { workspace: root, action: "commit", files: [".env"], commit_message: "试图提交密钥" });
  assert.equal(blockedDirect.isError, true);
  await gitExec(["-C", root, "add", "-f", ".env"]);
  const blockedPreStaged = await api.bridge.call("dsh_git", { workspace: root, action: "commit", files: ["feature.txt"], commit_message: "夹带外部暂存密钥" });
  assert.equal(blockedPreStaged.isError, true);
  assert.match(textOf(blockedPreStaged), /GIT_STAGED_BLOCKED/);
  const cachedAfterRollback = await gitExec(["-C", root, "diff", "--cached", "--name-only"]);
  assert.doesNotMatch(cachedAfterRollback, /feature\.txt/);
  await gitExec(["-C", root, "reset", "-q", "HEAD", "--", ".env"]);

  // 3) 植入恶意 pre-commit 钩子不应被触发；精确按 files 提交不误带 unwanted.txt；allow_push=false 时拒绝 push。
  const hookMarker = path.join(directory, "hook-pwned");
  fs.writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho pwned > "${hookMarker.replace(/\\/g, "/")}"\nexit 1\n`, { mode: 0o755 });
  const commitOk = await api.bridge.call("dsh_git", { workspace: root, action: "commit", files: ["feature.txt"], commit_message: "feat: 添加受控提交功能" });
  assert.ok(!commitOk.isError, textOf(commitOk));
  assert.equal(fs.existsSync(hookMarker), false);
  const lastLog = await gitExec(["-C", root, "log", "-n", "1", "--name-only", "--pretty=format:%s"]);
  assert.match(lastLog, /feat: 添加受控提交功能/);
  assert.match(lastLog, /feature\.txt/);
  assert.doesNotMatch(lastLog, /unwanted\.txt/);

  const pushDisabled = await api.bridge.call("dsh_git", { workspace: root, action: "push" });
  assert.equal(pushDisabled.isError, true);
  assert.match(textOf(pushDisabled), /GIT_PUSH_DISABLED/);

  // 4) 本地远端在 allow_local_remotes=false 时拒绝，开启后可完成 push、peer 推送与 pull --ff-only，且本地 .git/config 注入 core.sshCommand 时立即拦截。
  api.update({
    ...api.getConfig(),
    git: { enabled: true, allow_push: true, allow_local_remotes: false, timeout_ms: 20000 }
  });
  const localRemoteDenied = await api.bridge.call("dsh_git", { workspace: root, action: "push" });
  assert.equal(localRemoteDenied.isError, true);
  assert.match(textOf(localRemoteDenied), /GIT_REMOTE_FORBIDDEN/);

  api.update({
    ...api.getConfig(),
    git: { enabled: true, allow_push: true, allow_local_remotes: true, timeout_ms: 20000 }
  });
  const pushOk = await api.bridge.call("dsh_git", { workspace: root, action: "push" });
  assert.ok(!pushOk.isError, textOf(pushOk));

  await gitExec(["clone", bareDir, peerDir]);
  await gitExec(["-C", peerDir, "checkout", branch]);
  await gitExec(["-C", peerDir, "config", "user.name", "远端同伴"]);
  await gitExec(["-C", peerDir, "config", "user.email", "peer@example.invalid"]);
  fs.writeFileSync(path.join(peerDir, "peer.txt"), "远端新增\n");
  await gitExec(["-C", peerDir, "add", "peer.txt"]);
  await gitExec(["-C", peerDir, "commit", "--no-verify", "-m", "peer update"]);
  await gitExec(["-C", peerDir, "push", "origin", branch]);

  const pullOk = await api.bridge.call("dsh_git", { workspace: root, action: "pull" });
  assert.ok(!pullOk.isError, textOf(pullOk));
  assert.equal(fs.readFileSync(path.join(root, "peer.txt"), "utf8").trim(), "远端新增");

  // commit + push_after_commit 一回合完成提交并推到远端。
  fs.writeFileSync(path.join(root, "feature.txt"), "新功能第二版\n");
  const oneShot = await api.bridge.call("dsh_git", {
    workspace: root,
    action: "commit",
    stage_all_tracked: true,
    commit_message: "feat: 同回合提交并推送",
    push_after_commit: true
  });
  assert.ok(!oneShot.isError, textOf(oneShot));
  assert.match(textOf(oneShot), /已同步推送至 origin/);

  // 注入恶意本地 core.sshCommand 必须拒绝。
  await gitExec(["-C", root, "config", "--local", "core.sshCommand", "cmd.exe /c calc.exe"]);
  const unsafeCfg = await api.bridge.call("dsh_git", { workspace: root, action: "status" });
  assert.equal(unsafeCfg.isError, true);
  assert.match(textOf(unsafeCfg), /GIT_UNSAFE_LOCAL_CONFIG/);

  // 审计日志不得包含 commit_message 原文。
  const auditContent = fs.readFileSync(path.join(base.projectRoot, "logs", "audit.jsonl"), "utf8");
  assert.doesNotMatch(auditContent, /同回合提交并推送/);
  assert.match(auditContent, /"commit_message_bytes":/);
});

test("read_write.sandbox 支持 full_access 完全权限模式，read_only 档严格禁止 full_access", async t => {
  const directory = temporary(t);
  const base = configFor(directory);
  const gitRw = base.allowed_workspaces[0];
  const plainRw = path.join(directory, "plain-rw");
  const roDir = path.join(directory, "ro-dir");
  fs.mkdirSync(plainRw, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  await initRepo(base);

  // 1) 配置解析：read_only 配 full_access 必须报错拒绝；read_write 配 full_access 正常生效。
  const cfgRoot = path.join(directory, "cfg-test");
  fs.mkdirSync(cfgRoot, { recursive: true });
  fs.writeFileSync(
    path.join(cfgRoot, ".env"),
    `\uFEFFAUTH_MODE=oauth\nADMIN_APPROVAL_SECRET=${secret()}\nOAUTH_CLIENT_ID=沙盒测试\nOAUTH_CLIENT_SECRET=${secret()}\nSTATIC_BEARER_TOKEN=${secret()}\n`
  );
  const writeYaml = (rwSandbox?: string, roSandbox?: string) => {
    fs.writeFileSync(
      path.join(cfgRoot, "config.yaml"),
      "\uFEFF" + [
        "server:",
        '  host: "127.0.0.1"',
        "  port: 8787",
        '  public_base_url: "https://bridge.example.test"',
        "allowed_workspaces:",
        "  read_write:",
        "    enable_pwsh: true",
        ...(rwSandbox ? [`    sandbox: ${JSON.stringify(rwSandbox)}`] : []),
        `    paths: [${JSON.stringify(gitRw)}, ${JSON.stringify(plainRw)}]`,
        "  read_only:",
        "    enable_pwsh: true",
        ...(roSandbox ? [`    sandbox: ${JSON.stringify(roSandbox)}`] : []),
        `    paths: [${JSON.stringify(roDir)}]`,
        "security:",
        "  blocked_file_patterns: []",
        '  history_scope: "allowed_only"',
        "isolation:",
        `  worktree_root: ${JSON.stringify(path.join(directory, "wt-sb"))}`,
        '  branch_prefix: "task/gemini-"',
        "oauth: {}"
      ].join("\n") + "\n"
    );
  };

  writeYaml("full_access", "full_access");
  assert.throws(() => new ConfigLoader(cfgRoot, () => undefined).getConfigSnapshot(), { code: "PWSH_SANDBOX_FORBIDDEN" });

  writeYaml("full_access", undefined);
  const snap = new ConfigLoader(cfgRoot, () => undefined).getConfigSnapshot();
  assert.equal(snap.pwsh_rw_sandbox, "full_access");

  // 2) 运行时分流：可写 Git 目录与可写普通目录均以 danger-full-access 创建命令会话，只读目录仍强制 read-only。
  const api = services(snap);
  t.after(() => api.bridge.dispose());

  const listPayload = JSON.parse(textOf(await api.bridge.call("workspace_list", { include_brief: false }))) as {
    pwsh_rw_sandbox: string;
    workspaces: Array<{ workspace: string; pwsh_sandbox: string }>;
  };
  assert.equal(listPayload.pwsh_rw_sandbox, "full_access");
  assert.equal(listPayload.workspaces.find(w => normalizedPath(w.workspace) === normalizedPath(gitRw))?.pwsh_sandbox, "danger-full-access");
  assert.equal(listPayload.workspaces.find(w => normalizedPath(w.workspace) === normalizedPath(plainRw))?.pwsh_sandbox, "danger-full-access");
  assert.equal(listPayload.workspaces.find(w => normalizedPath(w.workspace) === normalizedPath(roDir))?.pwsh_sandbox, "read-only");

  api.mock.modes.length = 0;
  const rwGitOut = await api.bridge.call("dsh_pwsh", { workspace: gitRw, command: "echo ok", description: "可写Git完全权限" });
  assert.ok(!rwGitOut.isError, textOf(rwGitOut));
  assert.deepEqual(api.mock.modes, ["danger-full-access"]);

  api.mock.modes.length = 0;
  const roOut = await api.bridge.call("dsh_pwsh", { workspace: roDir, command: "echo ro", description: "只读档受限权限" });
  assert.ok(!roOut.isError, textOf(roOut));
  assert.deepEqual(api.mock.modes, ["read-only"]);
});
