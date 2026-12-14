import { pluginSuccess } from "@bitsentry/plugin-sdk";
import type {
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
} from "@bitsentry/plugin-sdk";
import {
  isPlainRecord,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

import {
  joinPostHogPath,
  optionalNumber,
  readApiBase,
  requestPostHogJson,
} from "./http.js";

type PostHogTokenData = {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
};

function normalizeTokenResponse(payload: unknown): PostHogTokenData {
  if (!isPlainRecord(payload)) {
    throw new Error("PostHog OAuth response did not include an access token.");
  }

  const accessToken = readString(payload.access_token);
  if (accessToken.length === 0) {
    throw new Error("PostHog OAuth response did not include an access token.");
  }

  const response: PostHogTokenData = { accessToken };
  const refreshTokenValue = readString(payload.refresh_token);
  if (refreshTokenValue.length > 0) {
    response.refreshToken = refreshTokenValue;
  }

  const expiresIn = optionalNumber(payload.expires_in);
  if (expiresIn !== null) {
    response.expiresIn = expiresIn;
  }

  const scope = readString(payload.scope);
  if (scope.length > 0) {
    response.scope = scope;
  }

  return response;
}

export function buildAuthorizeUrl(
  context: DesktopPluginCodeActionContext,
): DesktopPluginCodeActionHandlerResult {
  const { auth, input } = context;
  const url = new URL(joinPostHogPath(readApiBase(auth), "/oauth/authorize/"));
  url.searchParams.set("client_id", requireString(input.clientId, "clientId"));
  url.searchParams.set("response_type", "code");
  url.searchParams.set(
    "redirect_uri",
    requireString(input.redirectUri, "redirectUri"),
  );
  url.searchParams.set("scope", readStringArray(input.scopes).join(" "));
  url.searchParams.set("state", requireString(input.state, "state"));
  url.searchParams.set(
    "code_challenge",
    requireString(input.codeChallenge, "codeChallenge"),
  );
  url.searchParams.set("code_challenge_method", "S256");

  return pluginSuccess("Built PostHog OAuth authorize URL.", {
    authUrl: url.toString(),
  });
}

export async function exchangeCodeForToken(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const code = requireString(input.code, "code");
  const redirectUri = requireString(input.redirectUri, "redirectUri");
  const codeVerifier = requireString(input.codeVerifier, "codeVerifier");
  const clientId = requireString(input.clientId, "clientId");
  const clientSecret = readString(input.clientSecret);

  const payload = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    client_id: clientId,
  });
  if (clientSecret.length > 0) {
    payload.set("client_secret", clientSecret);
  }

  const secrets = [code, codeVerifier, clientSecret].filter(
    (secret) => secret.length > 0,
  );
  const data = await requestPostHogJson(
    joinPostHogPath(readApiBase(auth), "/oauth/token/"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: payload.toString(),
      idempotent: false,
      maxRetries: 0,
      operation,
      secrets,
      label: "PostHog OAuth token response",
    },
  );

  return pluginSuccess(
    "Exchanged PostHog OAuth code.",
    normalizeTokenResponse(data),
  );
}

export async function refreshToken(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const refreshTokenValue = requireString(input.refreshToken, "refreshToken");
  const clientId = requireString(input.clientId, "clientId");
  const clientSecret = readString(input.clientSecret);

  const payload = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshTokenValue,
    client_id: clientId,
  });
  if (clientSecret.length > 0) {
    payload.set("client_secret", clientSecret);
  }

  const secrets = [refreshTokenValue, clientSecret].filter(
    (secret) => secret.length > 0,
  );
  const data = await requestPostHogJson(
    joinPostHogPath(readApiBase(auth), "/oauth/token/"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: payload.toString(),
      idempotent: false,
      maxRetries: 0,
      operation,
      secrets,
      label: "PostHog OAuth refresh response",
    },
  );

  return pluginSuccess(
    "Refreshed PostHog OAuth token.",
    normalizeTokenResponse(data),
  );
}
