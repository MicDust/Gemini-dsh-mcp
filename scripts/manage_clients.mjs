import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const DEFAULT_PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TTL_MINUTES = 15;

function readJsonArray(filePath) {
  if (!fs.existsSync(filePath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`凭据索引文件 JSON 格式损坏，拒绝继续操作：${path.basename(filePath)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`凭据索引文件不是有效数组，拒绝继续操作：${path.basename(filePath)}`);
  }
  return parsed;
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, "\uFEFF" + JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(tempPath, filePath);
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
}

function readConfiguredTtlMinutes(projectRoot) {
  const configPath = path.join(projectRoot, "config.yaml");
  if (!fs.existsSync(configPath)) return DEFAULT_TTL_MINUTES;
  try {
    const lines = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
    let inOauth = false;
    for (const line of lines) {
      if (/^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(line)) {
        inOauth = /^oauth\s*:/.test(line);
        continue;
      }
      if (!inOauth) continue;
      const match = /^\s+unactivated_client_ttl_minutes\s*:\s*(\d+)\s*(?:#.*)?$/.exec(line);
      if (match) {
        const value = Number(match[1]);
        if (Number.isInteger(value) && value >= 1 && value <= 1440) return value;
      }
    }
  } catch {
    // 配置文件不可读时降级为默认值，不阻断运维管理。
  }
  return DEFAULT_TTL_MINUTES;
}

function hasPreconfiguredClientKey(projectRoot) {
  const envPath = path.join(projectRoot, ".env");
  if (!fs.existsSync(envPath)) return false;
  try {
    const text = fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*OAUTH_CLIENT_ID\s*=\s*(.*?)\s*$/.exec(line);
      if (match) {
        const raw = match[1].replace(/^(["'])(.*)\1$/, "$2").trim();
        return raw.length > 0;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function resolveDataDir(options = {}) {
  if (options.dataDir) return path.resolve(options.dataDir);
  const root = options.projectRoot ? path.resolve(options.projectRoot) : DEFAULT_PROJECT_ROOT;
  return options.phase0 ? path.join(root, "data", "phase0") : path.join(root, "data");
}

function isPendingClient(client) {
  return Object.hasOwn(client, "activated_at") && (client.activated_at === null || client.activated_at === undefined);
}

export function inspectClients(options = {}) {
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : DEFAULT_PROJECT_ROOT;
  const dataDir = resolveDataDir(options);
  const now = typeof options.now === "number" ? options.now : Date.now();
  const ttlMinutes = typeof options.ttlMinutes === "number" ? options.ttlMinutes : readConfiguredTtlMinutes(projectRoot);
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
    throw new Error("unactivated_client_ttl_minutes 必须为 1~1440 之间的整数。");
  }
  const ttlMs = ttlMinutes * 60_000;
  const rawClients = readJsonArray(path.join(dataDir, "clients.json"));
  const rawTokens = readJsonArray(path.join(dataDir, "tokens.json"));

  const clients = rawClients.map(client => {
    const clientId = String(client.client_id ?? "");
    const relatedTokens = rawTokens.filter(token => token.client_id === clientId);
    const activeRefreshTokens = relatedTokens.filter(token => Number(token.refresh_expires_at || 0) > now);
    const activeAccessTokens = relatedTokens.filter(token => Number(token.access_expires_at || 0) > now);
    const nextRefreshExpiresAt = activeRefreshTokens.length
      ? Math.max(...activeRefreshTokens.map(token => Number(token.refresh_expires_at || 0)))
      : null;

    let status;
    if (!Object.hasOwn(client, "activated_at")) {
      status = "legacy";
    } else if (client.activated_at !== null && client.activated_at !== undefined) {
      status = "activated";
    } else if (now - Number(client.created_at || 0) > ttlMs) {
      status = "expired_pending";
    } else {
      status = "pending";
    }

    return {
      client_id: clientId,
      client_name: typeof client.client_name === "string" ? client.client_name : "未命名客户端",
      status,
      created_at: typeof client.created_at === "number" ? client.created_at : null,
      activated_at: typeof client.activated_at === "number" ? client.activated_at : null,
      last_used_at: typeof client.last_used_at === "number" ? client.last_used_at : null,
      active_refresh_tokens: activeRefreshTokens.length,
      active_access_tokens: activeAccessTokens.length,
      next_refresh_expires_at: nextRefreshExpiresAt,
      redirect_uris: Array.isArray(client.redirect_uris) ? client.redirect_uris.map(String) : []
    };
  });

  const dcrLockedByBinding = clients.some(
    client => client.status === "activated" || (client.status === "legacy" && client.active_refresh_tokens > 0)
  );

  return {
    dataDir,
    ttl_minutes: ttlMinutes,
    dcr_locked_by_binding: dcrLockedByBinding,
    has_preconfigured_client: hasPreconfiguredClientKey(projectRoot),
    clients
  };
}

export function prunePendingClients(options = {}) {
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : DEFAULT_PROJECT_ROOT;
  const dataDir = resolveDataDir(options);
  const now = typeof options.now === "number" ? options.now : Date.now();
  const ttlMinutes = typeof options.ttlMinutes === "number" ? options.ttlMinutes : readConfiguredTtlMinutes(projectRoot);
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
    throw new Error("ttlMinutes 必须为 1~1440 之间的整数。");
  }
  const ttlMs = ttlMinutes * 60_000;
  const clientFile = path.join(dataDir, "clients.json");
  const tokenFile = path.join(dataDir, "tokens.json");
  const clients = readJsonArray(clientFile);
  const tokens = readJsonArray(tokenFile);

  const removedIds = [];
  const keptClients = [];
  for (const client of clients) {
    if (isPendingClient(client) && now - Number(client.created_at || 0) > ttlMs) {
      removedIds.push(String(client.client_id ?? ""));
    } else {
      keptClients.push(client);
    }
  }

  if (removedIds.length > 0) {
    const removedSet = new Set(removedIds);
    const keptTokens = tokens.filter(token => {
      if (!removedSet.has(String(token.client_id ?? ""))) return true;
      return Number(token.refresh_expires_at || 0) > now || Number(token.access_expires_at || 0) > now;
    });
    if (keptTokens.length !== tokens.length) {
      writeJsonAtomic(tokenFile, keptTokens);
    }
    writeJsonAtomic(clientFile, keptClients);
  }

  return {
    removedIds,
    remaining: keptClients.length
  };
}

export function revokeClients(options = {}) {
  const dataDir = resolveDataDir(options);
  const all = options.all === true;
  const clientId = typeof options.clientId === "string" ? options.clientId.trim() : "";
  if ((all && clientId) || (!all && !clientId)) {
    throw new Error("吊销操作必须且只能指定 clientId 或 all: true 之一。");
  }

  const tokenFile = path.join(dataDir, "tokens.json");
  const clientFile = path.join(dataDir, "clients.json");
  const tokens = readJsonArray(tokenFile);
  const clients = readJsonArray(clientFile);

  if (all) {
    const removedTokens = tokens.length;
    const removedClients = clients.length;
    // 先清 tokens.json 再清 clients.json，确保运行中的桥接服务不会出现“客户端已删但旧 access_token 仍有效”的空窗。
    if (removedTokens > 0 || fs.existsSync(tokenFile)) {
      writeJsonAtomic(tokenFile, []);
    }
    if (removedClients > 0 || fs.existsSync(clientFile)) {
      writeJsonAtomic(clientFile, []);
    }
    return { found: true, removedClients, removedTokens };
  }

  const keptTokens = tokens.filter(token => token.client_id !== clientId);
  const keptClients = clients.filter(client => client.client_id !== clientId);
  const removedTokens = tokens.length - keptTokens.length;
  const removedClients = clients.length - keptClients.length;

  if (removedTokens === 0 && removedClients === 0) {
    return { found: false, removedClients: 0, removedTokens: 0 };
  }

  if (removedTokens > 0) {
    writeJsonAtomic(tokenFile, keptTokens);
  }
  if (removedClients > 0) {
    writeJsonAtomic(clientFile, keptClients);
  }

  return { found: true, removedClients, removedTokens };
}

function formatTime(ms) {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : "-";
}

function readRequiredOptionValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (typeof next !== "string" || !next.trim() || next.startsWith("--")) {
    throw new Error(`${flagName} 缺少有效参数值，已拒绝继续执行。`);
  }
  return next;
}

function readInlineOptionValue(arg, prefix, flagName) {
  const value = arg.slice(prefix.length);
  if (!value.trim()) {
    throw new Error(`${flagName} 参数值不能为空，已拒绝继续执行。`);
  }
  return value;
}

function resolveCliTargets(flags, includeBoth) {
  if (flags.dataDir) {
    return [{ dataDir: flags.dataDir }];
  }
  if (includeBoth) {
    return [{ phase0: false }, { phase0: true }];
  }
  return [{ phase0: flags.phase0 }];
}

function parseCliArgs(argv) {
  const subcommand = argv[0];
  const flags = {
    phase0: false,
    allStores: false,
    includePhase0: false,
    json: false,
    all: false,
    clientId: "",
    dataDir: "",
    ttlMinutes: undefined
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--phase0") flags.phase0 = true;
    else if (arg === "--all-stores") flags.allStores = true;
    else if (arg === "--include-phase0") flags.includePhase0 = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--all") flags.all = true;
    else if (arg === "--client-id") {
      flags.clientId = readRequiredOptionValue(argv, i, "--client-id");
      i++;
    } else if (arg.startsWith("--client-id=")) {
      flags.clientId = readInlineOptionValue(arg, "--client-id=", "--client-id");
    } else if (arg === "--data-dir") {
      flags.dataDir = readRequiredOptionValue(argv, i, "--data-dir");
      i++;
    } else if (arg.startsWith("--data-dir=")) {
      flags.dataDir = readInlineOptionValue(arg, "--data-dir=", "--data-dir");
    } else if (arg === "--ttl-minutes") {
      const raw = readRequiredOptionValue(argv, i, "--ttl-minutes");
      i++;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed)) throw new Error("--ttl-minutes 必须为整数。");
      flags.ttlMinutes = parsed;
    } else if (arg.startsWith("--ttl-minutes=")) {
      const raw = readInlineOptionValue(arg, "--ttl-minutes=", "--ttl-minutes");
      const parsed = Number(raw);
      if (!Number.isInteger(parsed)) throw new Error("--ttl-minutes 必须为整数。");
      flags.ttlMinutes = parsed;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { subcommand, flags };
}

function printUsage() {
  console.error([
    "用法：node ./scripts/manage_clients.mjs <list|prune|revoke> [选项]",
    "  list   [--phase0] [--all-stores] [--json]",
    "  prune  [--phase0] [--ttl-minutes <n>] [--json]",
    "  revoke (--client-id <id> | --all) [--phase0] [--include-phase0] [--json]"
  ].join("\n"));
}

function printInspectText(report) {
  console.log(`凭据目录：${report.dataDir}`);
  console.log(`DCR 自动收紧状态：${report.dcr_locked_by_binding ? "已锁定（已存在绑定客户端）" : "未锁定（允许首次绑定）"}`);
  if (report.has_preconfigured_client) {
    console.log("提示：检测到 .env 中另配有预配置客户端（密钥值已隐藏）。");
  }
  if (report.clients.length === 0) {
    console.log("当前没有任何动态客户端记录。");
    return;
  }
  for (const item of report.clients) {
    console.log(
      `- [${item.status}] ${item.client_id} | 名称：${item.client_name} | 有效访问令牌：${item.active_access_tokens} | 有效刷新令牌：${item.active_refresh_tokens} | 创建：${formatTime(item.created_at)} | 激活：${formatTime(item.activated_at)} | 最近使用：${formatTime(item.last_used_at)}`
    );
  }
}

export function runCli(argv = process.argv.slice(2)) {
  try {
    const { subcommand, flags } = parseCliArgs(argv);
    if (!subcommand || !["list", "prune", "revoke"].includes(subcommand)) {
      printUsage();
      return 1;
    }

    if (subcommand === "list") {
      const targets = resolveCliTargets(flags, flags.allStores);
      const reports = targets.map(target => inspectClients({ projectRoot: DEFAULT_PROJECT_ROOT, ...target }));
      if (flags.json) {
        console.log(JSON.stringify(flags.allStores && !flags.dataDir ? reports : reports[0], null, 2));
      } else {
        for (const report of reports) printInspectText(report);
      }
      return 0;
    }

    if (subcommand === "prune") {
      const result = prunePendingClients({
        projectRoot: DEFAULT_PROJECT_ROOT,
        ...(flags.dataDir ? { dataDir: flags.dataDir } : { phase0: flags.phase0 }),
        ttlMinutes: flags.ttlMinutes
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`已清理 ${result.removedIds.length} 个过期未激活客户端，剩余 ${result.remaining} 个动态客户端。`);
      }
      return 0;
    }

    if ((flags.all && flags.clientId) || (!flags.all && !flags.clientId)) {
      console.error("参数错误：revoke 必须且只能指定 --client-id <id> 或 --all 之一。");
      return 1;
    }

    const targets = resolveCliTargets(flags, flags.includePhase0);
    const results = targets.map(target => {
      const dataDir = resolveDataDir({ projectRoot: DEFAULT_PROJECT_ROOT, ...target });
      const outcome = revokeClients({ dataDir, clientId: flags.clientId || undefined, all: flags.all });
      const after = inspectClients({ projectRoot: DEFAULT_PROJECT_ROOT, dataDir });
      return { dataDir, ...outcome, dcr_locked_by_binding: after.dcr_locked_by_binding };
    });

    const anyFound = results.some(item => item.found);
    if (!flags.all && !anyFound) {
      if (flags.json) {
        console.log(JSON.stringify(targets.length > 1 ? results : results[0], null, 2));
      } else {
        console.error(`未找到客户端 ${flags.clientId}，请先运行 npm run clients:list 查看现有客户端 ID。`);
      }
      return 2;
    }

    if (flags.json) {
      console.log(JSON.stringify(targets.length > 1 ? results : results[0], null, 2));
    } else {
      for (const item of results) {
        const lockNote = item.dcr_locked_by_binding ? "仍有其他已绑定客户端，DCR 保持锁定。" : "DCR 已自动恢复开放，可立即重新绑定。";
        console.log(`目录 ${item.dataDir}：已吊销 ${item.removedClients} 个客户端、${item.removedTokens} 条令牌。${lockNote}`);
      }
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "客户端管理脚本执行失败。");
    return 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  process.exitCode = runCli(process.argv.slice(2));
}
