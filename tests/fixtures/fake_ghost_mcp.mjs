import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const switches = new Set(process.argv.slice(2));
if (switches.has("--fail-start")) {
  process.stderr.write("模拟握手失败：内部诊断内容\n", () => process.exit(1));
} else {
  const server = new McpServer({ name: "测试用 Ghost", version: "1.0.0" });
  const transport = new StdioServerTransport();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAADUlEQVR4AQECAP3/AIAAggCBw24l4AAAAABJRU5ErkJggg==";
  const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=";
  const counts = new Map();
  const active = { read: 0, write: 0 };
  const peak = { read: 0, write: 0 };
  const text = value => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
  const common = {
    mode: z.enum(["status", "env", "images", "oversize", "crash", "error"]).optional(),
    delay_ms: z.number().int().min(0).max(15000).optional(),
    text: z.string().optional()
  };

  function register(name, readOnly, inputSchema, handler) {
    server.registerTool(name, { description: "模拟 Ghost 工具", inputSchema, annotations: { readOnlyHint: readOnly } }, async (args, extra) => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (name === "ghost_stop") return handler(args);
      const route = readOnly || name === "ghost_see" ? "read" : "write";
      active[route]++;
      peak[route] = Math.max(active[route], peak[route]);
      try {
        if (args.delay_ms) await delay(args.delay_ms, undefined, { signal: extra.signal });
        if (args.mode === "crash") process.exit(1);
        return handler(args);
      } finally { active[route]--; }
    });
  }

  const observe = args => {
    if (args.mode === "env") return text({
      keys: Object.keys(process.env).sort(),
      shell: process.env.GHOST_SHELL, focus: process.env.GHOST_FOCUS_POLICY
    });
    if (args.mode === "images" || args.mode === "oversize") {
      const image = (mimeType, data) => ({ type: "image", mimeType, data });
      const content = [image("image/png", png), image("image/jpeg", jpeg)];
      if (args.mode === "oversize") {
        const large = Buffer.alloc(200 * 1024); Buffer.from(png, "base64").copy(large);
        content.push(image("image/png", large.toString("base64")), image("image/webp", "dW52YWxpZA=="));
      }
      return { content };
    }
    if (args.mode === "error") return { ...text("\x1b[31m测试错误 C:\\机密\\文件.txt\n第二行\x1b[0m"), isError: true };
    return text({ counts: Object.fromEntries(counts), active, peak });
  };

  register("ghost_see", !switches.has("--drift"), common, observe);
  register("ghost_screenshot", true, common, args => observe({ ...args, mode: args.mode ?? "images" }));
  register("ghost_stats", true, common, observe);
  register("ghost_act", false, common, observe);
  register("ghost_desktop_type", false, { ...common, text: z.string() }, () => text("已输入测试文本。"));
  register("ghost_window", false, { op: z.enum(["list", "focus", "anchor", "state"]).optional(), include_hidden: z.boolean().optional(), name: z.string().optional() }, args => text(args));
  register("ghost_stop", false, { scope: z.literal("process") }, args => text({ scope: args.scope, active }));
  await server.connect(transport);
}
