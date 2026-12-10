import type { IsolationSettings } from "./types.js";

export interface ReapCandidate { id: string; lastActiveAt: number; bytes: number; protected: boolean }
// 只计算选择结果；白名单、后台作业和任务锁由调用方在执行时重新检查。
export function planReap(candidates: readonly ReapCandidate[], settings: IsolationSettings, now: number): string[] {
  const selected = new Set<string>(), ttl = settings.implicit_task_ttl_hours * 3_600_000;
  let remaining = candidates.reduce((sum, task) => sum + task.bytes, 0);
  const ordered = [...candidates].sort((a, b) => a.lastActiveAt - b.lastActiveAt || a.id.localeCompare(b.id));
  const select = (task: ReapCandidate) => { selected.add(task.id); remaining -= task.bytes; };
  for (const task of ordered) if (!task.protected && now - task.lastActiveAt >= ttl) select(task);
  const limit = settings.max_backup_total_mb * 1024 * 1024;
  if (remaining > limit) {
    for (const task of ordered) {
      if (remaining <= limit * 0.9) break;
      if (!task.protected && !selected.has(task.id)) select(task);
    }
  }
  return [...selected];
}
