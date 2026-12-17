export type SandboxMode = "read-only" | "workspace-write";
export type WorkspaceAccess = "read-only" | "read-write";
export interface PwshAccess {
  readonly read_write: boolean;
  readonly read_only: boolean;
}
export interface DshAgent {
  session: {
    header: { cwd: string };
    append(type: string, data: Record<string, unknown>): unknown;
  };
}
export interface AgentHandle { agent: DshAgent; dispose(): Promise<void> }
export interface JobSnapshot {
  id: string;
  kind: string;
  label: string;
  status: "running" | "stopping" | "completed" | "killed" | "failed";
  detail?: string;
  startedAt: number;
  finishedAt?: number;
}
export type DshToolResult = {
  content: Array<{ type: "text"; text: string }>;
} & ({ isError: false; value: unknown; meta?: unknown } | {
  isError: true; error: { message: string; info?: { name?: string; code?: string } };
});
export interface DshContext {
  agents: {
    create(options: {
      sessionId: string;
      meta: { cwd: string };
      setup(agentCtx: unknown, agent: DshAgent): void;
    }): Promise<AgentHandle>;
  };
  tools: {
    execute(options: {
      callId: string;
      name: "read" | "write" | "edit" | "glob" | "grep" | "pwsh";
      arguments: Record<string, unknown>;
      agent: DshAgent;
      signal: AbortSignal;
    }): Promise<DshToolResult>;
  };
  jobs: {
    attachController(label: string): () => void;
    list(caller?: DshAgent): JobSnapshot[];
    get(id: string, caller?: DshAgent): JobSnapshot;
    read(id: string, caller?: DshAgent): { text: string; snapshot: JobSnapshot };
    wait(id: string, timeoutMs: number, caller?: DshAgent, signal?: AbortSignal): Promise<JobSnapshot>;
    kill(id: string, caller?: DshAgent, reason?: string): "already-finished" | "requested";
  };
  effect(callback: () => () => void | Promise<void>): unknown;
}
export interface SkillSettings {
  readonly enabled: boolean;
  readonly user_dir: string;
  readonly workspace_skills: boolean;
}
export interface IsolationSettings {
  readonly git_mode: "in_place" | "worktree";
  readonly worktree_workspaces: readonly string[];
  readonly implicit_task_ttl_hours: number;
  readonly max_backup_total_mb: number;
  readonly max_git_snapshots_per_repo: number;
}
export interface GhostSettings {
  readonly enabled: boolean;
  readonly allow_actions: boolean;
  readonly binary: string;
  readonly call_timeout_ms: number;
  readonly idle_shutdown_minutes: number;
  readonly max_image_kb: number;
}
export interface BridgeConfig {
  readonly skills?: SkillSettings;
  readonly ghost?: GhostSettings;
  readonly projectRoot: string;
  readonly configPath: string;
  readonly server: Readonly<{ host: string; port: number; public_base_url: string }>;
  readonly allowed_workspaces: readonly string[];
  readonly writable_workspaces: readonly string[];
  readonly readonly_workspaces?: readonly string[];
  readonly default_workspace?: string;
  readonly pwsh_access?: PwshAccess;
  readonly security: Readonly<{
    blocked_file_patterns: readonly string[];
    history_scope: "allowed_only" | "all";
    enable_pwsh: boolean;
  }>;
  readonly isolation: Readonly<{ worktree_root: string; branch_prefix: string } & Partial<IsolationSettings>>;
  readonly oauth: Readonly<{
    allow_dynamic_registration: boolean;
    lock_registration_after_bind: boolean;
    unactivated_client_ttl_minutes: number;
    access_token_ttl_hours: number;
    refresh_token_ttl_days: number;
    allowed_redirect_uris: readonly string[];
    allowed_redirect_uri_patterns: readonly string[];
  }>;
  readonly env: Readonly<{
    authMode: "oauth" | "bearer";
    adminSecret: string;
    clientId: string;
    clientSecret: string;
    staticToken: string;
    dshHome: string;
  }>;
}
export type ConfigProvider = () => BridgeConfig;
export type ToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };
export interface ToolReply { content: ToolContentBlock[]; isError?: boolean }
export interface BridgeToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}
