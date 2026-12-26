import { stripVTControlCharacters } from "node:util";
import { BridgeError, capOutput, MAX_OUTPUT_BYTES, redact, takeUtf8 } from "./common.js";
import type { ToolContentBlock } from "./types.js";

export const GHOST_SEE_TOOLS_NATIVE = [
  "ghost_see", "ghost_find", "ghost_snapshot", "ghost_query", "ghost_assert", "ghost_screenshot",
  "ghost_stats", "ghost_focus_policy", "ghost_session_state", "ghost_desktop_windows",
  "ghost_desktop_wait_for_window", "ghost_desktop_capture", "ghost_desktop_describe"
] as const;
export const GHOST_SEE_ENUM = ["ghost_schema", "ghost_window", ...GHOST_SEE_TOOLS_NATIVE] as const;
export const GHOST_ACT_TOOLS = [
  "ghost_act", "ghost_key", "ghost_scroll", "ghost_drag", "ghost_wait", "ghost_window", "ghost_stop",
  "ghost_desktop_create", "ghost_desktop_close", "ghost_desktop_click", "ghost_desktop_scroll",
  "ghost_desktop_type", "ghost_desktop_press", "ghost_desktop_shortcut"
] as const;
export const GHOST_DENIED_TOOLS = [
  "ghost_shell", "ghost_run", "ghost_desktop_launch", "ghost_clipboard", "ghost_set_focus_policy",
  "ghost_reset", "ghost_http_get", "ghost_http_post", "ghost_browser_launch", "ghost_browser_attach",
  "ghost_browser_close", "ghost_browser_tabs", "ghost_browser_list_installed", "ghost_tab_open",
  "ghost_tab_navigate", "ghost_tab_click", "ghost_tab_type", "ghost_tab_press", "ghost_tab_text",
  "ghost_tab_eval", "ghost_tab_screenshot", "ghost_tab_describe", "ghost_tab_scroll",
  "ghost_tab_select_option", "ghost_tab_wait_for", "ghost_tab_close", "ghost_tab_find"
] as const;

export type GhostRoute = "dsh_ghost_see" | "dsh_ghost_act";
export interface GhostCall {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly mutating: boolean;
  readonly localSchema: boolean;
}
export interface GhostToolMetadata {
  readonly name: string;
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}
export interface GhostResult {
  readonly content: ToolContentBlock[];
  readonly auditExtra: { ghost_images: number; ghost_image_bytes: number; ghost_text_bytes: number; ghost_truncated: boolean };
}

const seeTools: ReadonlySet<string> = new Set(GHOST_SEE_ENUM);
const actTools: ReadonlySet<string> = new Set(GHOST_ACT_TOOLS);
const deniedTools: ReadonlySet<string> = new Set(GHOST_DENIED_TOOLS);
const windowOperations = new Set(["list", "focus", "anchor", "state"]);
const forbiddenKey = /^(save|save_?to|save_?path|output(_?path)?|out(_?(?:path|file))?|dest(ination)?|dir(ectory)?|file(_?(name|path))?|path|cwd|workdir|url|uri|command|cmd|args|exe(cutable)?|script|code|js|eval|expression)$/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function launchDenied(): never {
  throw new BridgeError("GHOST_OPERATION_DENIED", "出于沙盒安全边界，已禁止通过 Ghost 启动程序（op=launch）；请先手动打开目标窗口，或在受控工作区内使用 dsh_pwsh。");
}
export function parseGhostArguments(json?: string, tool?: string): Record<string, unknown> {
  const invalid = () => new BridgeError("GHOST_ARGUMENT_INVALID", "Ghost 参数须为 16384 字节以内的 JSON 对象，嵌套最多 6 层，属性最多 200 个。");
  if (json === undefined) return {};
  if (Buffer.byteLength(json) > 16384) throw invalid();
  if (!json.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(json) as unknown; } catch { throw invalid(); }
  if (!isObject(parsed)) throw invalid();
  if (tool === "ghost_window" && (parsed.op === "launch" || Object.keys(parsed).some(key => /^exe$/i.test(key)))) launchDenied();
  let keys = 0;
  const clean = (value: unknown, depth: number): unknown => {
    if (!isObject(value) && !Array.isArray(value)) return value;
    if (depth > 6) throw invalid();
    if (Array.isArray(value)) return value.map(item => clean(item, depth + 1));
    const entries: [string, unknown][] = [];
    for (const [key, child] of Object.entries(value)) {
      if (++keys > 200) throw invalid();
      if (forbiddenKey.test(key)) throw new BridgeError("GHOST_ARGUMENT_FORBIDDEN", "Ghost 参数包含可能用于落盘、联网或执行代码的禁用字段。");
      if (child !== "") entries.push([key, clean(child, depth + 1)]);
    }
    return Object.fromEntries(entries);
  };
  return clean(parsed, 0) as Record<string, unknown>;
}

export function resolveGhostCall(route: GhostRoute, tool: string, args: Record<string, unknown>): GhostCall {
  if (deniedTools.has(tool) || (!seeTools.has(tool) && !actTools.has(tool))) {
    throw new BridgeError("GHOST_TOOL_DENIED", "该 Ghost 工具未获桥接授权。");
  }
  const mutating = route === "dsh_ghost_act";
  if (tool === "ghost_window") {
    if (args.op === "launch" || args.exe !== undefined) launchDenied();
    if (!mutating) {
      if ((args.op !== undefined && args.op !== "list") || Object.keys(args).some(key => key !== "op" && key !== "include_hidden")) {
        throw new BridgeError("GHOST_ROUTE_MISMATCH", "ghost_window 的窗口聚焦、锚定与状态修改需要人工确认，请改用 dsh_ghost_act。");
      }
      args = { op: "list", ...(typeof args.include_hidden === "boolean" ? { include_hidden: args.include_hidden } : {}) };
    } else if (args.op !== undefined && (typeof args.op !== "string" || !windowOperations.has(args.op))) {
      throw new BridgeError("GHOST_ARGUMENT_INVALID", "ghost_window 的 op 仅允许 list、focus、anchor 或 state。");
    }
  } else if (mutating && seeTools.has(tool)) {
    throw new BridgeError("GHOST_ROUTE_MISMATCH", "该工具属于纯只读观察工具，请改用免弹窗的 dsh_ghost_see。");
  } else if (!mutating && actTools.has(tool)) {
    throw new BridgeError("GHOST_ROUTE_MISMATCH", "该工具需要人工确认，请改用 dsh_ghost_act。");
  } else if (tool === "ghost_stop") {
    if (args.scope !== undefined && args.scope !== "process") {
      throw new BridgeError("GHOST_ARGUMENT_FORBIDDEN", "为避免中断本机其他代理的 Ghost 会话，ghost_stop 仅允许 scope=\"process\"。");
    }
    args = { scope: "process" };
  }
  return { tool, args, mutating, localSchema: tool === "ghost_schema" };
}

export function assertGhostToolContract(call: GhostCall, metadata: GhostToolMetadata | undefined): void {
  if (!metadata || metadata.name !== call.tool) {
    throw new BridgeError("GHOST_TOOL_UNAVAILABLE", "本机 Ghost 未提供所请求的工具。");
  }
  const windowList = call.tool === "ghost_window" && call.args.op === "list";
  if (!call.mutating && !windowList && metadata.annotations?.readOnlyHint !== true) {
    throw new BridgeError("GHOST_TOOL_DRIFT", "检测到本机 Ghost 工具只读契约发生漂移，已拒绝静默执行。");
  }
  const properties = metadata.inputSchema?.properties;
  if (isObject(properties) && Object.keys(properties).length > 0 && metadata.inputSchema?.additionalProperties !== true
    && Object.keys(call.args).some(key => !Object.hasOwn(properties, key))) {
    throw new BridgeError("GHOST_ARGUMENT_INVALID", capOutput("Ghost 工具不接受所给参数；允许的参数名：" + Object.keys(properties).join("、")));
  }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF = Buffer.from("RIFF");
const WEBP = Buffer.from("WEBP");
function hasImageSignature(mime: string, bytes: Buffer): boolean {
  if (mime === "image/png") return bytes.subarray(0, 8).equals(PNG);
  if (mime === "image/jpeg") return bytes.subarray(0, 3).equals(JPEG);
  return bytes.subarray(0, 4).equals(RIFF) && bytes.subarray(8, 12).equals(WEBP);
}

export function sanitizeGhostResult(raw: unknown, includeImages: boolean, maxImageKb: number): GhostResult {
  const result = isObject(raw) ? raw : {};
  const blocks = Array.isArray(result.content) ? result.content as unknown[] : [];
  if (result.isError === true) {
    const first = blocks.find(block => isObject(block) && block.type === "text" && typeof block.text === "string");
    let rawText = isObject(first) ? String(first.text) : "";
    const trimmed = rawText.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isObject(parsed)) {
          const detail = typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : "";
          if (detail) rawText = detail;
        }
      } catch { /* 非标准 JSON 错误文本回退按首个有效非括号行提取。 */ }
    }
    const firstLine = rawText.split(/[\r\n]+/).map(line => line.trim()).find(line => line && line !== "{" && line !== "}") ?? "";
    const message = redact(stripVTControlCharacters(firstLine).replace(/\0/g, "").replace(/(?:[a-z]:[\\/]|\\\\|\/Users\/|\/home\/).*/i, "[路径已隐藏]"));
    throw new BridgeError("GHOST_TOOL_FAILED", message ? capOutput(message) : "Ghost 报告工具执行失败。");
  }
  const content: ToolContentBlock[] = [];
  const notes: string[] = [];
  let images = 0, imageBytes = 0, imageIndex = 0, hidden = 0, unknown = 0, textBytes = 0, truncated = false;
  const appendText = (text: string) => {
    if (!text) return;
    const remaining = MAX_OUTPUT_BYTES - textBytes;
    const part = takeUtf8(text, remaining);
    truncated ||= part !== text;
    if (part) {
      content.push({ type: "text", text: part });
      textBytes += Buffer.byteLength(part);
    }
  };
  const source = !blocks.length && isObject(result.structuredContent)
    ? [{ type: "text", text: JSON.stringify(result.structuredContent) }] : blocks;
  for (const block of source) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      const text = redact(block.text.replace(/\0/g, ""));
      const capped = capOutput(text, "请缩小 Ghost 查询范围。");
      truncated ||= capped !== text;
      appendText(capped);
    } else if (isObject(block) && block.type === "image") {
      imageIndex++;
      if (!includeImages) { hidden++; continue; }
      const mime = block.mimeType;
      const data = typeof block.data === "string" ? block.data.replace(/\s/g, "") : "";
      const unpadded = data.replace(/=+$/, "");
      const padding = data.length - unpadded.length;
      const invalidNote = "[第 " + imageIndex + " 张截图格式无效，已省略]";
      if (typeof mime !== "string" || !["image/png", "image/jpeg", "image/webp"].includes(mime)
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || unpadded.length % 4 === 1 || (padding > 0 && data.length % 4 !== 0)) {
        notes.push(invalidNote);
        continue;
      }
      const decodedLength = Math.floor(unpadded.length * 3 / 4);
      if (images >= 4 || imageBytes + decodedLength > maxImageKb * 1024) {
        notes.push("[第 " + imageIndex + " 张截图超出大小或数量上限已省略，请缩小窗口范围或调小 max_dim]");
        truncated = true;
        continue;
      }
      const bytes = Buffer.from(data, "base64");
      if (bytes.toString("base64").replace(/=+$/, "") !== unpadded || !hasImageSignature(mime, bytes)) {
        notes.push(invalidNote);
        continue;
      }
      images++;
      imageBytes += bytes.length;
      content.push({ type: "image", mimeType: mime, data });
    } else {
      unknown++;
    }
  }
  if (hidden) notes.push("[已按 include_images=false 省略 " + hidden + " 张截图]");
  if (unknown) notes.push("[已省略 " + unknown + " 个不支持的 Ghost 输出块]");
  if (notes.length || truncated) {
    const note = capOutput([...notes, ...(truncated ? ["[部分 Ghost 输出已省略]"] : [])].join("\n"), "请缩小 Ghost 查询范围。");
    const noteBytes = Buffer.byteLength(note);
    for (let index = content.length - 1; index >= 0 && textBytes + noteBytes > MAX_OUTPUT_BYTES; index--) {
      const block = content[index];
      if (block.type !== "text") continue;
      textBytes -= Buffer.byteLength(block.text);
      const remaining = Math.max(0, MAX_OUTPUT_BYTES - noteBytes - textBytes);
      block.text = takeUtf8(block.text, remaining);
      truncated = true;
      textBytes += Buffer.byteLength(block.text);
      if (!block.text) content.splice(index, 1);
    }
    appendText(note);
  }
  if (!content.length) appendText("(无输出)");
  return { content, auditExtra: { ghost_images: images, ghost_image_bytes: imageBytes, ghost_text_bytes: textBytes, ghost_truncated: truncated } };
}

export function formatGhostSchemaSummary(tools: ReadonlyMap<string, GhostToolMetadata>): string {
  const summarize = (name: string): string => {
    const schema = tools.get(name)?.inputSchema;
    if (!tools.has(name)) return name + "：本机未提供";
    const properties = isObject(schema?.properties) ? schema.properties : {};
    const required = Array.isArray(schema?.required) ? schema.required : [];
    const parameters = Object.entries(properties).map(([key, property]) => {
      if (forbiddenKey.test(key)) return "";
      const type = isObject(property) ? property.type : undefined;
      const values = isObject(property) && Array.isArray(property.enum)
        ? property.enum.filter((item): item is string => typeof item === "string" && item.length <= 32).slice(0, 16)
        : [];
      const typeLabel = Array.isArray(type) ? type.filter(value => typeof value === "string").join("/") : typeof type === "string" ? type : "任意";
      const label = values.length ? `${typeLabel}=${values.join("|")}` : typeLabel;
      return key + "（" + label + (required.includes(key) ? "，必填" : "，可选") + "）";
    }).filter(Boolean);
    return name + "：" + (parameters.join("、") || "无已声明参数");
  };
  const readOnly = GHOST_SEE_TOOLS_NATIVE.map(name => {
    const tool = tools.get(name);
    return tool && tool.annotations?.readOnlyHint !== true ? name + "：只读声明不符，当前不可用" : summarize(name);
  });
  return capOutput(redact([
    "dsh_ghost_see（只读）",
    "ghost_schema：本地列出允许的工具和参数",
    tools.has("ghost_window") ? "ghost_window：op 固定为 list，可选 include_hidden（boolean）" : summarize("ghost_window"),
    ...readOnly, "", "dsh_ghost_act（需人工确认，且必须已启用桌面交互）",
    ...GHOST_ACT_TOOLS.map(summarize),
    "ghost_window 的 op 只允许 list、focus、anchor、state，禁止 launch 和 exe。",
    "ghost_stop 的 scope 固定为 process。"
  ].join("\n")), "请缩小 Ghost 查询范围。");
}
