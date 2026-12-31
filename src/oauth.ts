import path from "node:path";
import { OAuthCore } from "../scripts/oauth_core.mjs";
import type { ConfigProvider } from "./types.js";
export { DEFAULT_REDIRECT_URI_PATTERNS, bearerExposureDenied, buildBearerChallenge, constantSecretEqual, hashToken, pkceChallenge, requestOriginAllowed, validateAuthorization, validateRedirectPattern } from "../scripts/oauth_core.mjs";
export type { HttpInput, HttpOutput, OAuthSettings, OAuthOptions, OAuthTokenEvent } from "../scripts/oauth_core.mjs";

// 探针与正式版共用零依赖 OAuth 内核，避免预演通过而正式鉴权规则漂移。
export function createOAuth(
  getConfig: ConfigProvider,
  onTokenEvent?: (event: { grant_type: string; status: number; code: string }) => void
): OAuthCore {
  const initial = getConfig();
  return new OAuthCore({ dataDir: path.join(initial.projectRoot, "data"), onTokenEvent, getSettings: () => {
    const config = getConfig();
    return {
      baseUrl: config.server.public_base_url,
      adminSecret: config.env.adminSecret,
      clientId: config.env.clientId,
      clientSecret: config.env.clientSecret,
      allowedRedirectUris: config.oauth.allowed_redirect_uris,
      allowedRedirectUriPatterns: config.oauth.allowed_redirect_uri_patterns,
      allowDynamicRegistration: config.oauth.allow_dynamic_registration,
      lockRegistrationAfterBind: config.oauth.lock_registration_after_bind,
      unactivatedClientTtlMinutes: config.oauth.unactivated_client_ttl_minutes,
      accessTokenTtlHours: config.oauth.access_token_ttl_hours,
      refreshTokenTtlDays: config.oauth.refresh_token_ttl_days
    };
  } });
}
