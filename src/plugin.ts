import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  pluginSuccess,
} from "@bitsentry/plugin-sdk";
import type {
  DesktopCodePlugin,
  DesktopPluginBuildDataSourceAuthContext,
  DesktopPluginBuildDataSourceProbeAuthContext,
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
  DesktopPluginPersistedDataSourceSetup,
  DesktopPluginResolveDataSourceSetupContext,
} from "@bitsentry/plugin-sdk";
import {
  isPlainRecord,
  readRecord,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

import { DEFAULT_EVENTS_LIMIT, listIssueEvents } from "./events.js";
import {
  POSTHOG_DEFAULT_BASE_URL,
  POSTHOG_DEFAULT_LOCATION,
  POSTHOG_EU_BASE_URL,
  authHeaders,
  fetchAllPaginated,
  joinPostHogPath,
  readApiBase,
  readScalarString,
  requestPostHogJson,
  requireProjectId,
} from "./http.js";
import { DEFAULT_ISSUES_LIMIT, listIssues, queryIssues } from "./issues.js";
import {
  buildAuthorizeUrl,
  exchangeCodeForToken,
  refreshToken,
} from "./oauth.js";

function inferPostHogLocation(baseUrl: unknown): string {
  const normalized = readString(baseUrl);
  if (normalized.length === 0) {
    return POSTHOG_DEFAULT_LOCATION;
  }

  try {
    const host = new URL(normalized).host.toLowerCase();
    if (host === "eu.posthog.com") {
      return "eu";
    }
    if (host === "us.posthog.com") {
      return "us";
    }
  } catch {
    return "self_hosted";
  }

  return "self_hosted";
}

function readPostHogLocation(location: unknown, baseUrl: unknown): string {
  const normalized = readString(location).toLowerCase();
  if (
    normalized === "us" ||
    normalized === "eu" ||
    normalized === "self_hosted"
  ) {
    return normalized;
  }

  return inferPostHogLocation(baseUrl);
}

function resolvePostHogSetupBaseUrl(
  location: string,
  baseUrl: unknown,
): string {
  if (location === "eu") {
    return POSTHOG_EU_BASE_URL;
  }
  if (location === "us") {
    return POSTHOG_DEFAULT_BASE_URL;
  }

  const selfHostedBaseUrl = readString(baseUrl);
  if (selfHostedBaseUrl.length === 0) {
    throw new Error("PostHog base URL is required for self-hosted location");
  }

  return selfHostedBaseUrl;
}

function resolvePostHogErrorSourceSetup(
  context: DesktopPluginResolveDataSourceSetupContext,
): DesktopPluginPersistedDataSourceSetup {
  const setupValues = readRecord(context.setupValues);
  const authToken = readString(setupValues.authToken);
  const location = readPostHogLocation(
    setupValues.location,
    setupValues.baseUrl,
  );
  const baseUrl = resolvePostHogSetupBaseUrl(location, setupValues.baseUrl);
  const orgSlug = readString(setupValues.orgSlug);
  const projectIds = readStringArray(setupValues.projectIds);
  const configuration: Record<string, unknown> = {
    location,
    baseUrl,
  };
  if (orgSlug.length > 0) {
    configuration.orgSlug = orgSlug;
  }
  if (projectIds.length > 0) {
    configuration.projectIds = projectIds;
  }

  return {
    accessTokenRef: authToken.length > 0 ? authToken : undefined,
    configuration,
  };
}

function buildPostHogErrorSourceAuthFromParts(
  accessTokenRef: unknown,
  configuration: unknown,
): Record<string, unknown> {
  const config = readRecord(configuration);
  const auth: Record<string, unknown> = { ...config };
  const accessToken = readString(accessTokenRef);
  if (accessToken.length > 0) {
    auth.accessToken = accessToken;
  }

  return auth;
}

function buildPostHogErrorSourceAuth(
  context: DesktopPluginBuildDataSourceAuthContext,
): Record<string, unknown> {
  return buildPostHogErrorSourceAuthFromParts(
    context.source.accessTokenRef,
    context.source.configuration,
  );
}

function buildPostHogErrorSourceProbeAuth(
  context: DesktopPluginBuildDataSourceProbeAuthContext,
): Record<string, unknown> {
  return buildPostHogErrorSourceAuthFromParts(
    context.persistedSetup.accessTokenRef,
    context.persistedSetup.configuration,
  );
}

async function listOrganizations(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const apiBase = readApiBase(auth);
  const rows = await fetchAllPaginated(
    joinPostHogPath(apiBase, "/api/organizations/"),
    apiBase,
    accessToken,
    operation,
  );
  const organizations = rows.map((item) => {
    if (!isPlainRecord(item)) {
      throw new Error(
        "PostHog API returned an unexpected organization entry shape.",
      );
    }
    const slug = readScalarString(item.id, readScalarString(item.slug));
    return {
      slug,
      name: readScalarString(item.name, readScalarString(item.slug, slug)),
    };
  });

  return pluginSuccess(
    `Fetched ${String(organizations.length)} PostHog organizations.`,
    organizations,
  );
}

async function listProjects(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const apiBase = readApiBase(auth);
  const url = new URL(joinPostHogPath(apiBase, "/api/projects/"));
  const orgSlug = readString(input.orgSlug);
  if (orgSlug.length > 0) {
    url.searchParams.set("organization_id", orgSlug);
  }

  const rows = await fetchAllPaginated(
    url.toString(),
    apiBase,
    accessToken,
    operation,
  );
  const projects = rows.map((item) => {
    if (!isPlainRecord(item)) {
      throw new Error(
        "PostHog API returned an unexpected project entry shape.",
      );
    }
    const id = readScalarString(item.id);
    return {
      id,
      slug: id,
      name: readScalarString(item.name, id),
      organizationId: readScalarString(item.organization),
    };
  });

  return pluginSuccess(
    `Fetched ${String(projects.length)} PostHog projects.`,
    projects,
  );
}

async function getProject(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const projectId = requireProjectId(input.projectId);
  const apiBase = readApiBase(auth);
  const payload = await requestPostHogJson(
    joinPostHogPath(apiBase, `/api/projects/${encodeURIComponent(projectId)}/`),
    {
      method: "GET",
      headers: authHeaders(accessToken),
      operation,
      secrets: [accessToken],
      label: "PostHog project response",
    },
  );
  if (!isPlainRecord(payload)) {
    throw new Error(
      "PostHog API returned an unexpected project response shape.",
    );
  }

  const id = readScalarString(payload.id, projectId);
  return pluginSuccess(`Fetched PostHog project ${id}.`, {
    id,
    slug: id,
    name: readScalarString(payload.name, id),
    organizationId: readScalarString(payload.organization),
  });
}

const plugin: DesktopCodePlugin = {
  type: "data_source",
  id: "posthog",
  name: "PostHog",
  version: "0.1.0",
  description:
    "Queries PostHog organizations, projects, exception issues, and events.",
  metadata: {
    contractVersion: CURRENT_PLUGIN_CONTRACT_VERSION,
    dataSource: {
      sourceType: "posthog",
      setupFields: [
        {
          key: "authToken",
          label: "PostHog personal API key",
          required: true,
          control: "password",
        },
        {
          key: "location",
          label: "Location",
          description: "Choose the PostHog region for this project.",
          required: true,
          control: "select",
          defaultValue: POSTHOG_DEFAULT_LOCATION,
          options: [
            { label: "US", value: "us" },
            { label: "EU", value: "eu" },
            { label: "Self-hosted", value: "self_hosted" },
          ],
        },
        {
          key: "baseUrl",
          label: "Self-hosted PostHog base URL",
          description: "Only required when location is self-hosted.",
          placeholder: POSTHOG_DEFAULT_BASE_URL,
          required: false,
          control: "text",
        },
        {
          key: "orgSlug",
          label: "Organization ID",
          required: false,
          control: "text",
        },
        {
          key: "projectIds",
          label: "Project IDs",
          placeholder: "177710\n177711",
          required: true,
          control: "multiline_list",
        },
      ],
      oauth: {
        envClientIdName: "POSTHOG_OAUTH_CLIENT_ID",
        envClientSecretName: "POSTHOG_OAUTH_CLIENT_SECRET",
        envRedirectUriName: "POSTHOG_OAUTH_REDIRECT_URI",
        defaultRedirectUri: "http://127.0.0.1:48174/oauth/posthog/callback",
        scopes: ["organization:read", "project:read", "query:read"],
        publicClient: true,
      },
    },
  },
  dataSource: {
    resolveSetup: resolvePostHogErrorSourceSetup,
    buildAuth: buildPostHogErrorSourceAuth,
    buildProbeAuth: buildPostHogErrorSourceProbeAuth,
  },
  auth: {
    fields: [
      {
        key: "accessToken",
        label: "PostHog personal API key",
        type: "string",
        required: false,
        secret: true,
      },
      {
        key: "baseUrl",
        label: "PostHog base URL",
        type: "string",
        required: false,
        defaultValue: POSTHOG_DEFAULT_BASE_URL,
      },
    ],
  },
  actions: [
    {
      id: "build_authorize_url",
      title: "Build PostHog OAuth authorize URL",
      description: "Build the PostHog OAuth PKCE authorize URL.",
      riskLevel: "read",
      fields: [
        {
          key: "clientId",
          label: "Client ID",
          type: "string",
          required: true,
        },
        {
          key: "redirectUri",
          label: "Redirect URI",
          type: "string",
          required: true,
        },
        {
          key: "scopes",
          label: "Scopes",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "state",
          label: "State",
          type: "string",
          required: true,
        },
        {
          key: "codeChallenge",
          label: "Code challenge",
          type: "string",
          required: true,
        },
      ],
      execute: buildAuthorizeUrl,
    },
    {
      id: "exchange_code_for_token",
      title: "Exchange PostHog OAuth code",
      description: "Exchange a PostHog OAuth authorization code for tokens.",
      riskLevel: "write",
      fields: [
        {
          key: "clientId",
          label: "Client ID",
          type: "string",
          required: true,
        },
        {
          key: "clientSecret",
          label: "Client secret",
          type: "string",
          required: false,
          defaultValue: "",
          secret: true,
        },
        {
          key: "code",
          label: "Code",
          type: "string",
          required: true,
          secret: true,
        },
        {
          key: "redirectUri",
          label: "Redirect URI",
          type: "string",
          required: true,
        },
        {
          key: "codeVerifier",
          label: "Code verifier",
          type: "string",
          required: true,
          secret: true,
        },
      ],
      execute: exchangeCodeForToken,
    },
    {
      id: "refresh_token",
      title: "Refresh PostHog OAuth token",
      description: "Refresh a PostHog OAuth access token.",
      riskLevel: "write",
      fields: [
        {
          key: "clientId",
          label: "Client ID",
          type: "string",
          required: true,
        },
        {
          key: "clientSecret",
          label: "Client secret",
          type: "string",
          required: false,
          defaultValue: "",
          secret: true,
        },
        {
          key: "refreshToken",
          label: "Refresh token",
          type: "string",
          required: true,
          secret: true,
        },
      ],
      execute: refreshToken,
    },
    {
      id: "list_organizations",
      title: "List PostHog organizations",
      description: "List organizations accessible to a PostHog token.",
      riskLevel: "read",
      fields: [],
      execute: listOrganizations,
    },
    {
      id: "list_projects",
      title: "List PostHog projects",
      description:
        "List PostHog projects, optionally scoped to an organization.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization ID",
          type: "string",
          required: false,
        },
      ],
      execute: listProjects,
    },
    {
      id: "get_project",
      title: "Get PostHog project",
      description: "Fetch one PostHog project by project ID.",
      riskLevel: "read",
      fields: [
        {
          key: "projectId",
          label: "Project ID",
          type: "string",
          required: true,
        },
      ],
      execute: getProject,
    },
    {
      id: "query_issues",
      title: "Query PostHog exception issues",
      description: "Search exception fingerprints with HogQL.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization ID",
          type: "string",
          required: false,
        },
        {
          key: "projectIds",
          label: "Project IDs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "query",
          label: "Search query",
          type: "string",
          required: false,
          defaultValue: "",
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_ISSUES_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
      ],
      execute: queryIssues,
    },
    {
      id: "list_issues",
      title: "List PostHog exception issues",
      description:
        "List exception fingerprints bounded by last-seen timestamps.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization ID",
          type: "string",
          required: false,
        },
        {
          key: "projectIds",
          label: "Project IDs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_ISSUES_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
        {
          key: "since",
          label: "Since",
          type: "string",
          required: false,
        },
        {
          key: "until",
          label: "Until",
          type: "string",
          required: false,
        },
      ],
      execute: listIssues,
    },
    {
      id: "list_issue_events",
      title: "List PostHog issue events",
      description: "List exception events for one fingerprint.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization ID",
          type: "string",
          required: false,
        },
        {
          key: "issueId",
          label: "Issue ID",
          type: "string",
          required: true,
        },
        {
          key: "projectIds",
          label: "Project IDs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_EVENTS_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
        {
          key: "since",
          label: "Since",
          type: "string",
          required: false,
        },
        {
          key: "until",
          label: "Until",
          type: "string",
          required: false,
        },
      ],
      execute: listIssueEvents,
    },
  ],
};

export { plugin };
export default plugin;
