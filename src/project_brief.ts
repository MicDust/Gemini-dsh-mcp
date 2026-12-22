import fs from "node:fs";
import path from "node:path";
import type { BridgeConfig } from "./types.js";
import { assertFileAllowed, isWithin, normalizedPath, requireWorkspace, skillSettings, workspaceAccess } from "./config_loader.js";
import { redact, takeUtf8 } from "./common.js";
import { scanSkillCatalog } from "./skill_reader.js";

const MAX_RULE_EXCERPT_BYTES = 6 * 1024;
const MAX_BRIEF_SKILLS = 40;

export interface ProjectBrief {
  readonly workspace: string;
  readonly features: readonly string[];
  readonly has_codegraph: boolean;
  readonly npm_scripts?: readonly string[];
  readonly rules_file?: string;
  readonly rules_excerpt?: string;
}

export interface CompactSkillEntry {
  readonly name: string;
  readonly source: "user-agents" | "workspace-agents";
  readonly description: string;
}

function readSafeRuleFile(config: BridgeConfig, root: string, name: string): string | undefined {
  try {
    const file = assertFileAllowed(root, name, config, true);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
    const bytes = fs.readFileSync(file);
    if (bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0)) return undefined;
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "").trim();
    if (!text) return undefined;
    const redacted = redact(text);
    if (Buffer.byteLength(redacted) <= MAX_RULE_EXCERPT_BYTES) return redacted;
    return takeUtf8(redacted, MAX_RULE_EXCERPT_BYTES) + "\n[规范文件已截断；如需全文请用 dsh_inspect read]";
  } catch {
    return undefined;
  }
}

export function buildProjectBrief(config: BridgeConfig, workspace: string): ProjectBrief | undefined {
  let root: string;
  try {
    root = requireWorkspace(config, workspace);
  } catch {
    return undefined;
  }
  const features: string[] = [];
  const markers: Array<[string, string]> = [
    ["CMakeLists.txt", "cmake"],
    ["package.json", "node"],
    ["Cargo.toml", "rust"],
    ["pyproject.toml", "python"],
    ["project.godot", "godot"],
    ["idf_component.yml", "esp-idf"],
    ["sdkconfig", "esp-idf"],
    ["CMakePresets.json", "cmake-presets"]
  ];
  for (const [file, label] of markers) {
    if (fs.existsSync(path.join(root, file)) && !features.includes(label)) {
      features.push(label);
    }
  }
  const hasCodegraph = fs.existsSync(path.join(root, ".codegraph"));

  let npmScripts: string[] | undefined;
  try {
    const pkgPath = assertFileAllowed(root, "package.json", config, true);
    if (fs.statSync(pkgPath).isFile() && fs.statSync(pkgPath).size <= 256 * 1024) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, "")) as { scripts?: unknown };
      if (parsed.scripts && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) {
        npmScripts = Object.keys(parsed.scripts).slice(0, 20);
      }
    }
  } catch {
    // 忽略无法解析的 package.json，不阻断工作区列表返回。
  }

  let rulesFile: string | undefined;
  let rulesExcerpt: string | undefined;
  for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
    const excerpt = readSafeRuleFile(config, root, candidate);
    if (excerpt) {
      rulesFile = candidate;
      rulesExcerpt = excerpt;
      break;
    }
  }

  return {
    workspace: root,
    features,
    has_codegraph: hasCodegraph,
    ...(npmScripts?.length ? { npm_scripts: npmScripts } : {}),
    ...(rulesFile ? { rules_file: rulesFile, rules_excerpt: rulesExcerpt } : {})
  };
}

export function buildCompactSkillsCatalog(config: BridgeConfig, focusWorkspace?: string): { total: number; shown: number; skills: CompactSkillEntry[]; note?: string } | undefined {
  if (!skillSettings(config).enabled) return undefined;
  try {
    const catalog = scanSkillCatalog(config, focusWorkspace);
    const available = [...catalog.skills.values()]
      .filter(skill => skill.modelInvocable)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const shown = available.slice(0, MAX_BRIEF_SKILLS).map(skill => ({
      name: skill.name,
      source: skill.source,
      description: Array.from(redact(skill.description.replace(/\s+/g, " ").trim())).slice(0, 80).join("")
    }));
    return {
      total: available.length,
      shown: shown.length,
      skills: shown,
      ...(available.length > MAX_BRIEF_SKILLS ? { note: `共 ${available.length} 个可用技能，已展示前 ${MAX_BRIEF_SKILLS} 个；完整列表或按关键词检索请调用 dsh_skill(action="list")。` } : {})
    };
  } catch {
    return undefined;
  }
}

export function resolveFocusWorkspace(config: BridgeConfig, requested?: string): string | undefined {
  if (requested) {
    try { return requireWorkspace(config, requested); } catch { return undefined; }
  }
  if (config.default_workspace) {
    try { return requireWorkspace(config, config.default_workspace); } catch { return undefined; }
  }
  if (config.writable_workspaces.length === 1) {
    try { return requireWorkspace(config, config.writable_workspaces[0]); } catch { return undefined; }
  }
  return undefined;
}

export function findWorkspaceBuildProfiles(config: BridgeConfig, workspaceRoot: string): string[] {
  const build = config.build;
  if (!build?.enabled) return [];
  if (Object.keys(build.workspace_profiles).length === 0) {
    if (workspaceAccess(config, workspaceRoot) === "read-write") return Object.keys(build.profiles);
    return Object.entries(build.profiles).filter(([, p]) => p.trust === "sandbox").map(([k]) => k);
  }
  const names = new Set<string>();
  const target = normalizedPath(workspaceRoot);
  for (const [root, profiles] of Object.entries(build.workspace_profiles)) {
    if (normalizedPath(root) === target || isWithin(root, workspaceRoot)) {
      for (const name of profiles) if (Object.hasOwn(build.profiles, name)) names.add(name);
    }
  }
  return [...names];
}
