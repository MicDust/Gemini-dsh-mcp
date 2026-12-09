import path from "node:path";
import { OAuthCore } from "../scripts/oauth_core.mjs";
import type { ConfigProvider } from "./types.js";
export { bearerExposureDenied, constantSecretEqual, hashToken, pkceChallenge, requestOriginAllowed, validateAuthorization } from "../scripts/oauth_core.mjs";
export type { HttpInput, HttpOutput, OAuthSettings, OAuthOptions } from "../scripts/oauth_core.mjs";

// 探针与正式版共用零依赖 OAuth 内核，避免预演通过而正式鉴权规则漂移。
export function createOAuth(getConfig: ConfigProvider): OAuthCore {
  const initial = getConfig();
  return new OAuthCore({ dataDir: path.join(initial.projectRoot, "data"), getSettings: () => {
    const config = getConfig();
    return { baseUrl: config.server.public_base_url, adminSecret: config.env.adminSecret, clientId: config.env.clientId, clientSecret: config.env.clientSecret, allowedRedirectUris: config.oauth.allowed_redirect_uris, allowDynamicRegistration: config.oauth.allow_dynamic_registration, accessTokenTtlHours: config.oauth.access_token_ttl_hours };
  } });
}
