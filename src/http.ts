import type { DesktopPluginOperationContext } from "@bitsentry/plugin-sdk";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  fetchJson,
  formatRedactedHttpError,
  parseAllowedBaseUrls,
  parseJsonSafely,
  validateBaseUrl,
} from "@bitsentry/plugin-sdk/http";
import type { FetchJsonResult } from "@bitsentry/plugin-sdk/http";
import { isPlainRecord, readString } from "@bitsentry/plugin-sdk/parsers";

export const POSTHOG_DEFAULT_BASE_URL = "https://us.posthog.com";
export const POSTHOG_EU_BASE_URL = "https://eu.posthog.com";
export const POSTHOG_DEFAULT_LOCATION = "us";
export const POSTHOG_PROJECT_QUERY_CONCURRENCY = 3;

const POSTHOG_MAX_PAGINATION_PAGES = 50;
const POSTHOG_MAX_BACKOFF_MS = 30_000;
const POSTHOG_DEFAULT_MAX_RETRIES = 4;
const POSTHOG_BUILTIN_ALLOWED_ORIGINS = [
  POSTHOG_DEFAULT_BASE_URL,
  POSTHOG_EU_BASE_URL,
];
const POSTHOG_ALLOWED_BASE_URLS_ENV = "POSTHOG_ALLOWED_BASE_URLS";
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c)/i;

class PostHogHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PostHogHttpError";
    this.status = status;
  }
}

export type PostHogJsonRequestOptions = {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  jsonBody?: unknown;
  operation?: DesktopPluginOperationContext;
  timeoutMs?: number;
  maxBytes?: number;
  maxRetries?: number;
  idempotent?: boolean;
  secrets?: readonly string[];
  label?: string;
};

type PaginatedResponse = {
  results: unknown[];
  next: string | null;
};

export function readScalarString(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    const normalized = value.trim();
    if (normalized.length > 0) {
      return normalized;
    }
  }

  if (
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  ) {
    return String(value);
  }

  return fallback;
}

export function requireProjectId(value: unknown): string {
  const normalized = readScalarString(value);
  if (normalized.length === 0) {
    throw new Error("projectId is required.");
  }
  if (normalized === "." || normalized === "..") {
    throw new Error(`Invalid PostHog projectId: "${normalized}".`);
  }
  return normalized;
}

export function deduplicateProjectIds(values: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rawId of values) {
    if (rawId === "." || rawId === "..") {
      throw new Error(`Invalid PostHog projectId: "${rawId}".`);
    }
    if (!seen.has(rawId)) {
      seen.add(rawId);
      unique.push(rawId);
    }
  }
  return unique;
}

export function pickFirstString(...values: readonly unknown[]): string | null {
  for (const value of values) {
    const normalized = readScalarString(value);
    if (normalized.length > 0) {
      return normalized;
    }
  }

  return null;
}

export function optionalNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function readPostHogAllowedBaseUrlsEnv(): string {
  const envValue = process.env[POSTHOG_ALLOWED_BASE_URLS_ENV];
  return readString(envValue);
}

function readExtraAllowedOrigins(): string[] {
  const rawEnv = readPostHogAllowedBaseUrlsEnv();
  if (rawEnv.length === 0) {
    return [];
  }

  const allowed: string[] = [];
  for (const rawEntry of rawEnv.split(",")) {
    const entry = rawEntry.trim();
    if (entry.length === 0) {
      continue;
    }
    const candidate = entry.includes("://") ? entry : `https://${entry}`;
    try {
      allowed.push(...parseAllowedBaseUrls(candidate));
    } catch {
      continue;
    }
  }

  return allowed;
}

function formatNormalizedBaseUrl(validated: URL): string {
  if (validated.pathname === "/") {
    return validated.origin;
  }
  return `${validated.origin}${validated.pathname}`;
}

function resolvePostHogBaseUrl(baseUrl: unknown): string {
  const normalized = readScalarString(baseUrl, POSTHOG_DEFAULT_BASE_URL);
  const parsed = validateBaseUrl(normalized, { preservePath: true });

  try {
    const builtinValidated = validateBaseUrl(normalized, {
      allowedOrigins: POSTHOG_BUILTIN_ALLOWED_ORIGINS,
      preservePath: true,
    });
    return formatNormalizedBaseUrl(builtinValidated);
  } catch {
    const extraOrigins = readExtraAllowedOrigins();
    const allowedOrigins = [
      ...POSTHOG_BUILTIN_ALLOWED_ORIGINS,
      ...extraOrigins,
    ];
    try {
      const validated = validateBaseUrl(normalized, {
        allowedOrigins,
        preservePath: true,
      });
      return formatNormalizedBaseUrl(validated);
    } catch (error) {
      const pathSuffix = parsed.pathname === "/" ? "" : parsed.pathname;
      throw new Error(
        `PostHog base URL "${parsed.host.toLowerCase()}${pathSuffix}" is not in the allowlist. Set ${POSTHOG_ALLOWED_BASE_URLS_ENV} to whitelist self-hosted instances.`,
        { cause: error },
      );
    }
  }
}

export function readApiBase(auth: Record<string, unknown>): string {
  return resolvePostHogBaseUrl(auth.baseUrl ?? auth.apiBase);
}

export function joinPostHogPath(apiBase: string, path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${apiBase}${normalizedPath}`;
}

export function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
}

function extractPostHogErrorMessage(
  result: Extract<FetchJsonResult, { ok: false }>,
  secrets?: readonly string[],
): string {
  if (result.status < 400) {
    return result.error;
  }

  const bodyText = result.bodyText ?? "";
  if (bodyText.length > 0) {
    const parsed = parseJsonSafely(bodyText);
    if (parsed.ok && isPlainRecord(parsed.value)) {
      const detail = pickFirstString(
        parsed.value.detail,
        parsed.value.error_description,
        parsed.value.error,
        parsed.value.message,
      );
      if (detail !== null) {
        return formatRedactedHttpError(result.status, detail, {
          secrets,
        }).replace(/^HTTP /, "PostHog API ");
      }
    }
  }

  return result.error.replace(/^HTTP /, "PostHog API ");
}

export async function requestPostHogJson(
  url: string,
  options: PostHogJsonRequestOptions,
): Promise<unknown> {
  const result = await fetchJson(url, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    jsonBody: options.jsonBody,
    operation: options.operation,
    timeoutMs: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BODY_BYTES,
    maxRetries: options.maxRetries ?? POSTHOG_DEFAULT_MAX_RETRIES,
    baseBackoffMs: 250,
    maxBackoffMs: POSTHOG_MAX_BACKOFF_MS,
    idempotent: options.idempotent,
    secrets: options.secrets,
    label: options.label ?? "PostHog API response",
  });

  if (!result.ok) {
    throw new PostHogHttpError(
      extractPostHogErrorMessage(result, options.secrets),
      result.status,
    );
  }

  return result.data;
}

export function isIsolatableProjectError(reason: unknown): boolean {
  return (
    reason instanceof PostHogHttpError &&
    (reason.status === 403 || reason.status === 404)
  );
}

export function formatErrorReason(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.message;
  }
  return "Unknown PostHog query error.";
}

function parsePaginatedResponse(payload: unknown): PaginatedResponse {
  if (!isPlainRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error(
      "PostHog API returned an unexpected paginated response shape.",
    );
  }

  if (
    payload.next !== undefined &&
    payload.next !== null &&
    typeof payload.next !== "string"
  ) {
    throw new Error("PostHog API returned an invalid pagination next URL.");
  }

  return {
    results: payload.results,
    next: typeof payload.next === "string" ? payload.next : null,
  };
}

function resolveSameOriginNextUrl(
  nextUrl: string | null,
  apiBase: string,
  currentUrl?: string,
): string | null {
  if (nextUrl === null || nextUrl.trim().length === 0) {
    return null;
  }

  const base = new URL(apiBase);
  const basePath = base.pathname.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(nextUrl, currentUrl ?? `${apiBase}/`);
  } catch (error) {
    throw new Error("PostHog API returned an invalid pagination URL.", {
      cause: error,
    });
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Refusing to follow non-HTTPS PostHog pagination URL.");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      "Refusing to follow PostHog pagination URL containing embedded credentials.",
    );
  }

  if (parsed.origin !== base.origin) {
    throw new Error("Refusing to follow cross-origin PostHog pagination URL.");
  }

  if (ENCODED_TRAVERSAL_PATTERN.test(parsed.pathname)) {
    throw new Error(
      "Refusing to follow PostHog pagination URL with encoded path traversal.",
    );
  }

  if (
    basePath.length > 0 &&
    parsed.pathname !== basePath &&
    !parsed.pathname.startsWith(`${basePath}/`)
  ) {
    throw new Error(
      "Refusing to follow PostHog pagination URL outside the configured base path.",
    );
  }

  return parsed.toString();
}

export async function fetchAllPaginated(
  initialUrl: string,
  apiBase: string,
  accessToken: string,
  operation?: DesktopPluginOperationContext,
): Promise<unknown[]> {
  const out: unknown[] = [];
  const seenUrls = new Set<string>();
  let nextUrl: string | null = initialUrl;
  let pageCount = 0;

  while (nextUrl !== null) {
    if (seenUrls.has(nextUrl)) {
      throw new Error("PostHog paginator detected a repeated pagination URL.");
    }
    seenUrls.add(nextUrl);

    if (pageCount >= POSTHOG_MAX_PAGINATION_PAGES) {
      throw new Error(
        `PostHog paginator exceeded ${String(POSTHOG_MAX_PAGINATION_PAGES)} pages without exhausting results.`,
      );
    }
    pageCount += 1;

    const currentUrl = nextUrl;
    const payload = await requestPostHogJson(currentUrl, {
      method: "GET",
      headers: authHeaders(accessToken),
      operation,
      secrets: [accessToken],
      label: "PostHog paginated response",
    });
    const parsed = parsePaginatedResponse(payload);
    out.push(...parsed.results);
    nextUrl = resolveSameOriginNextUrl(parsed.next, apiBase, currentUrl);
  }

  return out;
}

export function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return new Error(signal.reason);
  }
  return new Error("Operation cancelled.");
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
  if (items.length === 0) {
    return results;
  }

  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (signal?.aborted) {
        results[currentIndex] = {
          status: "rejected",
          reason: toAbortError(signal),
        };
        continue;
      }
      const item = items.at(currentIndex);
      if (item === undefined) {
        results[currentIndex] = {
          status: "rejected",
          reason: new Error("Missing concurrency queue item."),
        };
        continue;
      }
      try {
        const value = await worker(item, currentIndex);
        results[currentIndex] = { status: "fulfilled", value };
      } catch (reason) {
        results[currentIndex] = { status: "rejected", reason };
      }
    }
  };

  const workers = Array.from({ length: workerCount }, () => runWorker());
  await Promise.allSettled(workers);
  return results;
}
