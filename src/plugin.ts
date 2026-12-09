import path from "node:path";
import type { DshContext } from "./types.js";
import { ConfigLoader } from "./config_loader.js";
import { WorktreeManager } from "./worktree_manager.js";
import { ToolBridge } from "./tool_bridge.js";
import { startHttpServer } from "./http_server.js";

export const name = "gemini-bridge";
export const inject = ["agents", "tools", "jobs"];
export async function apply(ctx: DshContext, _pluginConfig?: Record<string, unknown>): Promise<void> {
  const loader = new ConfigLoader();
  const config = loader.getConfigSnapshot();
  const detachController = ctx.jobs.attachController("gemini-bridge");
  const manager = new WorktreeManager(ctx, path.join(config.projectRoot, "data", "tasks.json"));
  const bridge = new ToolBridge(ctx, manager, loader.getConfigSnapshot, loader.lastError);
  let httpServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    const failures: unknown[] = [];
    bridge.stopAccepting();
    try { await httpServer?.close(); } catch (error) { failures.push(error); }
    try { await bridge.dispose(); } catch (error) { failures.push(error); }
    try { detachController(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, "桥接服务部分资源未能正常释放。");
  };
  ctx.effect(() => dispose);
  try {
    await manager.recover(config);
    httpServer = await startHttpServer(loader.getConfigSnapshot, bridge);
    console.info("桥接服务已绑定本机回环地址；远程命令默认关闭，工具会话仅在内存运行。");
  } catch (error) {
    try { await dispose(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "启动失败且资源清理不完整。"); }
    throw error;
  }
}
