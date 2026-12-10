export type ClientStatus = "activated" | "legacy" | "pending" | "expired_pending";

export interface InspectedClient {
  client_id: string;
  client_name: string;
  status: ClientStatus;
  created_at: number | null;
  activated_at: number | null;
  last_used_at: number | null;
  active_refresh_tokens: number;
  active_access_tokens: number;
  next_refresh_expires_at: number | null;
  redirect_uris: string[];
}

export interface InspectClientsOptions {
  projectRoot?: string;
  dataDir?: string;
  phase0?: boolean;
  now?: number;
  ttlMinutes?: number;
}

export interface InspectClientsResult {
  dataDir: string;
  ttl_minutes: number;
  dcr_locked_by_binding: boolean;
  has_preconfigured_client: boolean;
  clients: InspectedClient[];
}

export interface PrunePendingOptions {
  projectRoot?: string;
  dataDir?: string;
  phase0?: boolean;
  now?: number;
  ttlMinutes?: number;
}

export interface PrunePendingResult {
  removedIds: string[];
  remaining: number;
}

export interface RevokeClientsOptions {
  projectRoot?: string;
  dataDir?: string;
  phase0?: boolean;
  clientId?: string;
  all?: boolean;
}

export interface RevokeClientsResult {
  found: boolean;
  removedClients: number;
  removedTokens: number;
}

export function inspectClients(options?: InspectClientsOptions): InspectClientsResult;
export function prunePendingClients(options?: PrunePendingOptions): PrunePendingResult;
export function revokeClients(options: RevokeClientsOptions): RevokeClientsResult;
export function runCli(argv?: string[]): number;
