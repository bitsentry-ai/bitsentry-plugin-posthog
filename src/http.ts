import type {
  DesktopPluginCodeActionContext,
  DesktopPluginOperationContext,
} from "@bitsentry/plugin-sdk";
import {
  PluginHttpError,
  extractJsonErrorField,
  fetchJson,
  redactText,
  resolveAllowedBaseUrl,
  resolveSameOriginUrl,
  toAbortError,
  type FetchJsonResult,
} from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readScalarString,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

export const POSTHOG_DEFAULT_BASE_URL = "https://us.posthog.com";
export const POSTHOG_EU_BASE_URL = "https://eu.posthog.com";
export const POSTHOG_PROJECT_QUERY_CONCURRENCY = 3;

const MAX_PAGINATION_PAGES = 50;

function assertValidProjectId(id: string): string {
  if (id === "." || id === "..") {
    throw new Error(`Invalid PostHog projectId: "${id}".`);
  }
  return id;
}

export function requireProjectId(value: unknown): string {
  const id = readScalarString(value);
  if (id.length === 0) {
    throw new Error("projectId is required.");
  }
  return assertValidProjectId(id);
}

export function deduplicateProjectIds(values: readonly string[]): string[] {
  return [...new Set(values.map(assertValidProjectId))];
}

export function readApiBase(auth: Record<string, unknown>): string {
  return resolveAllowedBaseUrl(auth.baseUrl ?? auth.apiBase, {
    defaultBaseUrl: POSTHOG_DEFAULT_BASE_URL,
    builtinOrigins: [POSTHOG_DEFAULT_BASE_URL, POSTHOG_EU_BASE_URL],
    envVars: ["POSTHOG_ALLOWED_BASE_URLS"],
    preservePath: true,
    allowBareEnvHosts: true,
    ignoreInvalidEnvEntries: true,
    serviceName: "PostHog",
  });
}

export function joinPostHogPath(apiBase: string, path: string): string {
  return `${apiBase}${path.startsWith("/") ? path : `/${path}`}`;
}

export function formatPostHogError(
  result: Extract<FetchJsonResult, { ok: false }>,
  secrets: readonly string[],
): string {
  if (result.status < 400) return redactText(result.error, { secrets });
  const detail = extractJsonErrorField(result.bodyText, {
    combineOAuthError: true,
    secrets,
  });
  return `PostHog API ${String(result.status)}: ${detail ?? "Unknown PostHog API error"}`;
}

export async function requestPostHogJson(
  url: string,
  accessToken: string,
  label: string,
  operation?: DesktopPluginOperationContext,
  jsonBody?: unknown,
  idempotent = false,
): Promise<unknown> {
  const secrets = [accessToken];
  const result = await fetchJson(url, {
    method: jsonBody === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    jsonBody,
    operation,
    maxRetries: 4,
    maxBackoffMs: 30_000,
    idempotent,
    secrets,
    label,
  });
  if (result.ok) {
    return result.data;
  }
  throw new PluginHttpError(result.status, formatPostHogError(result, secrets));
}

function isOutsideBasePath(
  url: string,
  apiBase: string,
  currentUrl: string,
): boolean {
  const base = new URL(apiBase).pathname.replace(/\/+$/, "");
  const path = `${new URL(url, currentUrl).pathname}/`;
  return base.length > 0 && !path.startsWith(`${base}/`);
}

function resolveNextUrl(
  next: string | null,
  apiBase: string,
  currentUrl: string,
): string | null {
  if (next === null || next.trim().length === 0) {
    return null;
  }
  try {
    return resolveSameOriginUrl(next, apiBase, {
      currentUrl,
      label: "PostHog pagination URL",
    });
  } catch (cause) {
    if (
      cause instanceof Error &&
      (cause.message.includes("outside the configured API base path") ||
        (cause.message.includes("encoded path traversal") &&
          isOutsideBasePath(next, apiBase, currentUrl)))
    ) {
      throw new Error(
        "PostHog pagination URL points outside the configured base path.",
        { cause },
      );
    }
    throw cause;
  }
}

function parsePaginatedPage(payload: unknown, entryName: string) {
  if (!isPlainRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error(
      "PostHog API returned an unexpected paginated response shape.",
    );
  }
  if (payload.next != null && typeof payload.next !== "string") {
    throw new Error("PostHog API returned an invalid pagination next URL.");
  }
  const items: Record<string, unknown>[] = [];
  for (const item of payload.results) {
    if (!isPlainRecord(item)) {
      throw new Error(
        `PostHog API returned an unexpected ${entryName} entry shape.`,
      );
    }
    items.push(item);
  }
  return {
    items,
    next: typeof payload.next === "string" ? payload.next : null,
  };
}

export async function fetchPaginatedRecords(
  context: DesktopPluginCodeActionContext,
  path: string,
  entryName: string,
): Promise<Record<string, unknown>[]> {
  const token = requireString(context.auth.accessToken, "accessToken");
  const apiBase = readApiBase(context.auth);
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let nextUrl: string | null = joinPostHogPath(apiBase, path);

  while (nextUrl !== null) {
    if (seen.has(nextUrl)) {
      throw new Error("PostHog paginator detected a repeated pagination URL.");
    }
    if (seen.size >= MAX_PAGINATION_PAGES) {
      throw new Error(
        `PostHog paginator exceeded ${String(MAX_PAGINATION_PAGES)} pages without exhausting results.`,
      );
    }
    seen.add(nextUrl);
    const cur = nextUrl;
    const payload = await requestPostHogJson(
      cur,
      token,
      "PostHog paginated response",
      context.operation,
    );
    const page = parsePaginatedPage(payload, entryName);
    out.push(...page.items);
    nextUrl = resolveNextUrl(page.next, apiBase, cur);
  }
  return out;
}

export async function mapWithConcurrencySettled<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = Array.from({
    length: items.length,
  });
  let nextIndex = 0;

  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const i = nextIndex;
      nextIndex += 1;
      if (signal?.aborted) {
        results[i] = { status: "rejected", reason: toAbortError(signal) };
        continue;
      }
      try {
        results[i] = { status: "fulfilled", value: await worker(items[i], i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };

  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.allSettled(Array.from({ length: count }, run));
  return results;
}
