export const DEFAULT_REDIRECT_URI_PATTERNS: readonly string[];
export function validateRedirectPattern(pattern: string): RegExp;
export interface OAuthSettings {
  baseUrl: string;
  adminSecret: string;
  clientId: string;
  clientSecret: string;
  allowedRedirectUris: readonly string[];
  allowDynamicRegistration: boolean;
  accessTokenTtlHours: number;
  lockRegistrationAfterBind?: boolean;
  unactivatedClientTtlMinutes?: number;
  refreshTokenTtlDays?: number;
  allowedRedirectUriPatterns?: readonly string[];
}
export interface HttpInput { method: string; url: string; headers: Record<string, string>; body?: Record<string, unknown> }
export interface HttpOutput { status: number; headers: Record<string, string>; body: string }
export interface OAuthClient { client_id: string; redirect_uris: string[]; client_name?: string }
export interface OAuthTokenEvent {
  grant_type: string;
  status: number;
  code: string;
}
export interface OAuthOptions {
  getSettings(): OAuthSettings;
  dataDir: string;
  probe?: boolean;
  now?(): number;
  sleep?(milliseconds: number): Promise<void>;
  onRedirect?(uri: string): void;
  onRegistration?(metadata: { redirect_uris: string[]; client_name: string }): void;
  onTokenEvent?(event: OAuthTokenEvent): void;
}
export function hashToken(value: string): string;
export function pkceChallenge(value: string): string;
export function constantSecretEqual(actual: string, expected: string): boolean;
export function bearerExposureDenied(headers: Record<string, string>): boolean;
export function buildBearerChallenge(baseUrl: string, authorization: string | undefined): string;
export function requestOriginAllowed(headers: Record<string, string>, authMode: "oauth" | "bearer", baseUrl: string, method: string, pathname: string): boolean;
export function validateAuthorization(params: Record<string, string>, client: OAuthClient | undefined, settings: OAuthSettings, probe?: boolean): string | undefined;
export class OAuthCore {
  constructor(options: OAuthOptions);
  readonly failureCount: number;
  readonly tokenFile: string;
  readonly clientFile: string;
  handle(request: HttpInput): Promise<HttpOutput>;
  authorizeBearer(authorization: string | undefined): boolean;
  dispose(): void;
}
