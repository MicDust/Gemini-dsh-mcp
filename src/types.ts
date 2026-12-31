export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type PwshSandboxPolicy = "restricted" | "full_access";
export type WorkspaceAccess = "read-only" | "read-write";
export interface MissingWorkspaceEntry {
  readonly path: string;
  readonly tier: "read_write" | "read_only";
}
export interface PwshAccess {
  readonly read_write: boolean;
  readonly read_only: boolean;
}
export interface DshAgent {
  readonly id: string;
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
  owner?: string;
  outputLimitBytes?: number;
  status: "running" | "stopping" | "completed" | "killed" | "failed";
  progress?: string;
  detail?: string;
  exitCode?: number;
  startedAt: number;
  finishedAt?: number;
  output?: {
    readonly total: number;
    readonly earliest: number;
    readonly spillPaths?: readonly string[];
  };
}
export interface DshJobChunk {
  readonly at: number;
  readonly text: string;
  readonly channel?: "stdout" | "stderr" | "log";
  readonly gapBefore?: true;
}
export interface DshJobRead {
  readonly chunks: readonly DshJobChunk[];
  readonly lossy: boolean;
  readonly result?: string;
  readonly job: JobSnapshot;
}
export type DshToolName = "read" | "write" | "edit" | "apply_patch" | "glob" | "grep" | "pwsh";
export interface DshToolCallBlock {
  readonly type: "tool-call";
  readonly id: string;
  readonly name: DshToolName;
  readonly arguments: string;
}
export interface DshToolBatchInput {
  readonly calls: readonly DshToolCallBlock[];
  readonly signal: AbortSignal;
  readonly maxParallelToolCalls?: number;
  readonly agent?: DshAgent;
}
export interface DshToolCallResult {
  readonly callId: string;
  readonly result: DshToolResult;
}
export interface DshToolBatchResult {
  readonly results: readonly DshToolCallResult[];
  readonly additionalContexts?: readonly unknown[];
  readonly concluded?: boolean;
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
    execute(input: DshToolBatchInput): Promise<DshToolBatchResult>;
  };
  jobs: {
    attachController(label: string): () => void;
    list(caller?: string): JobSnapshot[];
    get(id: string, caller?: string): JobSnapshot;
    read(id: string, caller?: string): DshJobRead;
    readAt?(id: string, from: number, caller?: string): { readonly chunks: readonly DshJobChunk[]; readonly next: number; readonly lossy: boolean };
    wait(id: string, timeoutMs: number, caller?: string, signal?: AbortSignal): Promise<JobSnapshot>;
    kill(id: string, caller?: string, reason?: string): "already-finished" | "requested";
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
export type BuildStepName = "configure" | "build" | "test" | "clean";
export interface BuildProfileConfig {
  readonly trust: "host" | "sandbox";
  readonly description?: string;
  readonly workdir_rel: string;
  readonly msvc_arch?: "x64" | "x86" | "arm64";
  readonly env_script?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly outputs: readonly string[];
  readonly allow_target: boolean;
  readonly steps: Readonly<Partial<Record<BuildStepName, readonly string[]>>>;
}
export interface BuildSettings {
  readonly enabled: boolean;
  readonly default_foreground_ms: number;
  readonly max_concurrent: number;
  readonly profiles: Readonly<Record<string, BuildProfileConfig>>;
  readonly workspace_profiles: Readonly<Record<string, readonly string[]>>;
}
export interface GitSettings {
  readonly enabled: boolean;
  readonly allow_push: boolean;
  readonly allow_local_remotes: boolean;
  readonly timeout_ms: number;
}
export interface McpServerConfig {
  readonly enabled: boolean;
  readonly transport: "stdio" | "streamable-http";
  readonly description?: string;
  readonly command?: string;
  readonly args: readonly string[];
  readonly env_from: readonly string[];
  readonly url?: string;
  readonly allow_remote_http: boolean;
  readonly allow_read: readonly string[];
  readonly allow_write: readonly string[];
}
export interface McpGatewaySettings {
  readonly enabled: boolean;
  readonly allow_actions: boolean;
  readonly call_timeout_ms: number;
  readonly idle_shutdown_minutes: number;
  readonly max_image_kb: number;
  readonly servers: Readonly<Record<string, McpServerConfig>>;
}
export interface TaskVerificationState {
  readonly status: "unverified" | "verified" | "failed";
  readonly updatedAt: number;
  readonly profile?: string;
  readonly step?: string;
  readonly summary?: string;
}
export interface BridgeConfig {
  readonly skills?: SkillSettings;
  readonly ghost?: GhostSettings;
  readonly build?: BuildSettings;
  readonly git?: GitSettings;
  readonly mcp_gateway?: McpGatewaySettings;
  readonly projectRoot: string;
  readonly configPath: string;
  readonly server: Readonly<{ host: string; port: number; public_base_url: string }>;
  readonly allowed_workspaces: readonly string[];
  readonly writable_workspaces: readonly string[];
  readonly readonly_workspaces?: readonly string[];
  readonly missing_workspaces?: readonly MissingWorkspaceEntry[];
  readonly default_workspace?: string;
  readonly pwsh_access?: PwshAccess;
  readonly pwsh_rw_sandbox?: PwshSandboxPolicy;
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
