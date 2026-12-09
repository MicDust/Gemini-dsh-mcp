import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { BridgeConfig } from "./types.js";
import { expandPath, isBlockedFilePath, isForbiddenWorkspacePath, isWithin, realPathAllowMissing, resolveContainedPath } from "./config_loader.js";
import { BridgeError, capOutput, paginate, redact } from "./common.js";

export interface ZstdFrame { start: number; end: number }
// 仅定位帧边界，绝不把拼接流一次交给只解压首帧的同步解码器。
export function scanZstdFrames(buffer: Buffer, maxFrames = Number.MAX_SAFE_INTEGER): ZstdFrame[] {
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 1) throw new BridgeError("ZSTD_LIMIT_INVALID", "Zstd 帧数上限必须为正整数。");
  const frames: ZstdFrame[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length && frames.length < maxFrames) {
    const start = offset, magic = buffer.readUInt32LE(offset); offset += 4;
    if ((magic & 0xfffffff0) >>> 0 === 0x184d2a50) {
      if (offset + 4 > buffer.length) break;
      const size = buffer.readUInt32LE(offset); offset += 4;
      if (offset + size > buffer.length) break;
      offset += size; continue;
    }
    if (magic !== 0xfd2fb528) throw new BridgeError("ZSTD_INVALID", "历史文件包含无效 Zstd 帧魔数。");
    if (offset >= buffer.length) break;
    const descriptor = buffer[offset++];
    if (descriptor & 0x18) throw new BridgeError("ZSTD_INVALID", "Zstd 帧描述符含保留位。");
    const singleSegment = Boolean(descriptor & 0x20), checksum = Boolean(descriptor & 4);
    const contentFlag = descriptor >>> 6, dictionaryFlag = descriptor & 3;
    const dictionarySize = [0, 1, 2, 4][dictionaryFlag];
    const contentSize = contentFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][contentFlag];
    offset += (singleSegment ? 0 : 1) + dictionarySize + contentSize;
    if (offset > buffer.length) break;
    let complete = false;
    while (offset + 3 <= buffer.length) {
      const block = buffer.readUIntLE(offset, 3); offset += 3;
      const last = Boolean(block & 1), type = (block >>> 1) & 3, size = block >>> 3;
      if (type === 3 || size > 128 * 1024) throw new BridgeError("ZSTD_INVALID", "Zstd 块类型或长度无效。");
      offset += type === 1 ? 1 : size;
      if (offset > buffer.length) break;
      if (last) { offset += checksum ? 4 : 0; complete = offset <= buffer.length; break; }
    }
    if (!complete) break;
    frames.push({ start, end: offset });
  }
  return frames;
}
type JsonRecord = Record<string, unknown>;
function object(value: unknown): JsonRecord { return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {}; }
function blocks(value: unknown): JsonRecord[] { return Array.isArray(value) ? value.map(object) : []; }
function parseLines(text: string): JsonRecord[] {
  const rows = text.replace(/^\uFEFF/, "").split(/\r?\n/), result: JsonRecord[] = [];
  for (let index = 0; index < rows.length; index++) {
    if (!rows[index].trim()) continue;
    try { result.push(object(JSON.parse(rows[index]))); }
    catch { if (index !== rows.length - 1) throw new BridgeError("HISTORY_INVALID", "历史 JSONL 中间行损坏。"); }
  }
  return result;
}
export function decodeSession(buffer: Buffer, compressed: boolean, headerOnly = false): JsonRecord[] {
  if (!compressed) return parseLines(headerOnly ? buffer.toString("utf8").split("\n", 1)[0] : buffer.toString("utf8"));
  const frames = scanZstdFrames(buffer, headerOnly ? 1 : Number.MAX_SAFE_INTEGER);
  let bytes = 0;
  const chunks = frames.map(frame => {
    const decoded = zstdDecompressSync(buffer.subarray(frame.start, frame.end), { maxOutputLength: 64 * 1024 * 1024 });
    bytes += decoded.length;
    if (bytes > 128 * 1024 * 1024) throw new BridgeError("HISTORY_TOO_LARGE", "历史会话解压后过大，已停止读取。");
    return decoded;
  });
  return parseLines(Buffer.concat(chunks).toString("utf8"));
}
export interface SessionInfo { id: string; cwd: string; createdAt: number; title: string; file: string; version: number }
function realUsers(rows: JsonRecord[]): JsonRecord[] { return rows.filter(row => row.type === "user/message" && object(object(row.data).source).kind !== "plugin" && blocks(object(row.data).content).some(block => block.type === "text" ? typeof block.text === "string" && block.text.trim() : typeof block.type === "string")); }
export function sessionVisible(header: JsonRecord, config: BridgeConfig): boolean {
  if (typeof header.id !== "string" || header.id.startsWith("gemini-bridge-") || typeof header.cwd !== "string") return false;
  try {
    const cwd = realPathAllowMissing(header.cwd);
    if (isForbiddenWorkspacePath(cwd, config.projectRoot) || isBlockedFilePath(cwd, config.security.blocked_file_patterns)) return false;
    return config.security.history_scope === "all" || config.allowed_workspaces.some(root => isWithin(root, cwd));
  } catch { return false; }
}
export class HistoryReader {
  constructor(private readonly warn: (message: string) => void = console.warn) {}
  private files(config: BridgeConfig): string[] {
    const root = path.join(config.env.dshHome, "sessions");
    if (!fs.existsSync(root)) return [];
    const results: string[] = [];
    for (const project of fs.readdirSync(root, { withFileTypes: true })) {
      if (!project.isDirectory() || project.isSymbolicLink()) continue;
      const projectDir = resolveContainedPath(root, project.name, { mustExist: true });
      for (const session of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (!session.isDirectory() || session.isSymbolicLink()) continue;
        const sessionDir = resolveContainedPath(root, path.join(project.name, session.name), { mustExist: true });
        const candidates = fs.readdirSync(sessionDir).flatMap(name => {
          const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(name);
          return match ? [{ name, version: Number(match[1] || 0), compressed: Boolean(match[2]) }] : [];
        }).sort((a, b) => b.version - a.version || Number(b.compressed) - Number(a.compressed));
        if (candidates[0]) results.push(resolveContainedPath(root, path.join(project.name, session.name, candidates[0].name), { mustExist: true }));
      }
    }
    return results;
  }
  private load(file: string, headerOnly = false): JsonRecord[] {
    if (fs.statSync(file).size > 128 * 1024 * 1024) throw new BridgeError("HISTORY_TOO_LARGE", "历史压缩文件过大。");
    return decodeSession(fs.readFileSync(file), file.endsWith(".zstd"), headerOnly);
  }
  private listMetadata(file: string): JsonRecord[] {
    if (fs.statSync(file).size > 128 * 1024 * 1024) throw new BridgeError("HISTORY_TOO_LARGE", "历史文件过大。");
    if (!file.endsWith(".zstd")) {
      const descriptor = fs.openSync(file, "r");
      const rows: JsonRecord[] = [];
      let pending = "", total = 0;
      try {
        const chunk = Buffer.alloc(32 * 1024);
        // 用完整字节拼接后再解码，避免中文刚好跨读取边界而被替换。
        let bytes = Buffer.alloc(0);
        for (let read = fs.readSync(descriptor, chunk); read; read = fs.readSync(descriptor, chunk)) {
          total += read;
          if (total > 128 * 1024 * 1024) throw new BridgeError("HISTORY_TOO_LARGE", "历史会话过大。");
          bytes = Buffer.concat([bytes, chunk.subarray(0, read)]);
          const end = bytes.lastIndexOf(10);
          if (end < 0) continue;
          pending = bytes.subarray(0, end + 1).toString("utf8"); bytes = bytes.subarray(end + 1);
          rows.push(...parseLines(pending));
          if (realUsers(rows).length) return rows;
        }
        if (bytes.length) rows.push(...parseLines(bytes.toString("utf8")));
        return rows;
      } finally { fs.closeSync(descriptor); }
    }
    const buffer = fs.readFileSync(file), rows: JsonRecord[] = [];
    let text = "", size = 0;
    for (const frame of scanZstdFrames(buffer)) {
      const chunk = zstdDecompressSync(buffer.subarray(frame.start, frame.end), { maxOutputLength: 64 * 1024 * 1024 });
      size += chunk.length;
      if (size > 128 * 1024 * 1024) throw new BridgeError("HISTORY_TOO_LARGE", "历史会话解压后过大。");
      text += chunk.toString("utf8");
      const end = text.lastIndexOf("\n");
      if (end >= 0) { rows.push(...parseLines(text.slice(0, end + 1))); text = text.slice(end + 1); }
      // 列表只解压到首条真实用户消息，不为摘要展开后续长对话。
      if (realUsers(rows).length) return rows;
    }
    if (text.trim()) rows.push(...parseLines(text));
    return rows;
  }
  listSessions(config: BridgeConfig, workspaceFilter?: string): SessionInfo[] {
    const result = new Map<string, SessionInfo>();
    const filter = workspaceFilter ? realPathAllowMissing(expandPath(workspaceFilter)) : undefined;
    for (const file of this.files(config)) {
      try {
        // 首帧先排除不可见会话，再读取后续帧验证真实用户消息，避免列出纯工具会话。
        const header = this.load(file, true)[0];
        if (!header || header.type !== "session" || !sessionVisible(header, config) || filter && !isWithin(filter, String(header.cwd))) continue;
        const rows = this.listMetadata(file), users = realUsers(rows);
        if (!users.length) continue;
        const titleRow = rows.filter(row => row.type === "session/title").at(-1);
        const title = String(object(titleRow?.data).title ?? blocks(object(users[0].data).content).map(block => block.text ?? "").join(" ").slice(0, 120));
        const entry: SessionInfo = { id: String(header.id), cwd: String(header.cwd), createdAt: Number(header.createdAt || 0), title: redact(title), file, version: Number(/\.v(\d+)\./.exec(path.basename(file))?.[1] || 0) };
        if (!result.has(entry.id) || result.get(entry.id)!.version < entry.version) result.set(entry.id, entry);
      } catch { this.warn("已跳过无法安全读取或解码的历史会话；未改写原文件。"); }
    }
    return [...result.values()].sort((a, b) => b.createdAt - a.createdAt);
  }
  readSession(config: BridgeConfig, id: string, page = 1): string {
    const info = this.listSessions(config).find(item => item.id === id);
    if (!info) throw new BridgeError("HISTORY_NOT_FOUND", "会话不存在、没有真实用户消息或不在可见范围。");
    const rows = this.load(info.file), lines = [`会话：${info.id}\n标题：${info.title}\n工作区：${info.cwd}`];
    for (const row of rows) {
      const data = object(row.data);
      if (row.type === "user/message" && object(data.source).kind !== "plugin") lines.push("用户：" + blocks(data.content).filter(block => block.type === "text").map(block => String(block.text ?? "")).join("\n"));
      if (row.type === "assistant/message") lines.push("助手：" + blocks(object(data.message).content).map(block => block.type === "reasoning" ? `[思考过程已折叠，约 ${String(block.text ?? "").length} 字]` : block.type === "tool-call" ? `[调用工具: ${String(block.name)}]` : block.type === "text" ? String(block.text ?? "") : "").join("\n"));
    }
    return paginate(redact(lines.join("\n\n")), page, `继续调用 dsh_history(action="read", session_id="${id}", offset=${page * 20})`);
  }
  listText(config: BridgeConfig, limit: number, offset: number, workspaceFilter?: string): string {
    const all = this.listSessions(config, workspaceFilter);
    return capOutput(redact(JSON.stringify({ total: all.length, next_offset: offset + limit < all.length ? offset + limit : null, sessions: all.slice(offset, offset + limit).map(({ file: _file, ...entry }) => entry) }, null, 2)), `继续调用 dsh_history(action="list", offset=${offset + limit}, limit=${limit})`);
  }
}
