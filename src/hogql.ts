import type { DesktopPluginOperationContext } from "@bitsentry/plugin-sdk";
import { parseJsonSafely } from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  parseIsoDate,
  readString,
} from "@bitsentry/plugin-sdk/parsers";

import {
  authHeaders,
  joinPostHogPath,
  readScalarString,
  requestPostHogJson,
} from "./http.js";

export type HogQLResponse = {
  columns: string[];
  results: unknown[][];
  hasMore: boolean;
};

export type IssuesHogQLInput = {
  projectId: string;
  searchQuery?: unknown;
  since?: unknown;
  until?: unknown;
  limit: number;
  cursor?: { timestamp: string; fingerprint: string };
};

export type EventsHogQLInput = {
  fingerprint: string;
  since?: unknown;
  until?: unknown;
  limit: number;
  cursor?: { timestamp: string; uuid: string };
};

const POSTHOG_LEVELS = new Map<string, string>([
  ["critical", "fatal"],
  ["fatal", "fatal"],
  ["error", "error"],
  ["warn", "warning"],
  ["warning", "warning"],
  ["info", "info"],
  ["log", "info"],
  ["debug", "debug"],
]);

function quoteHogQLString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

export function escapeHogQLLikePattern(value: string): string {
  return value.replace(/[\\_%]/g, (character) => `\\${character}`);
}

function padUtcComponent(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

function quoteHogQLUtcDateTime64(value: string): string {
  const parsed = parseIsoDate(value);
  if (parsed === undefined) {
    throw new Error(`Invalid PostHog timestamp filter: ${value}`);
  }

  const formatted =
    `${String(parsed.getUTCFullYear())}-${padUtcComponent(parsed.getUTCMonth() + 1)}-${padUtcComponent(parsed.getUTCDate())} ` +
    `${padUtcComponent(parsed.getUTCHours())}:${padUtcComponent(parsed.getUTCMinutes())}:${padUtcComponent(parsed.getUTCSeconds())}.` +
    `${padUtcComponent(parsed.getUTCMilliseconds(), 3)}000`;

  return `toDateTime64(${quoteHogQLString(formatted)}, 6, 'UTC')`;
}

export function buildIssueWhereFilters(searchQuery: unknown): string[] {
  const filters = ["event = '$exception'"];
  const query = readString(searchQuery);
  if (query.length === 0) {
    return filters;
  }

  const escaped = quoteHogQLString(`%${escapeHogQLLikePattern(query)}%`);
  filters.push(
    "(" +
      `properties.$exception_message ILIKE ${escaped} ` +
      `OR properties.$exception_type ILIKE ${escaped} ` +
      `OR properties.$exception_fingerprint ILIKE ${escaped} ` +
      `OR toString(properties.$exception_list) ILIKE ${escaped}` +
      ")",
  );
  return filters;
}

function buildHavingClause(input: IssuesHogQLInput): string {
  const filters: string[] = [];
  const since = readString(input.since);
  if (since.length > 0) {
    filters.push(`max(timestamp) >= ${quoteHogQLUtcDateTime64(since)}`);
  }

  const until = readString(input.until);
  if (until.length > 0) {
    filters.push(`max(timestamp) <= ${quoteHogQLUtcDateTime64(until)}`);
  }

  if (input.cursor !== undefined) {
    const cursorTimestamp = quoteHogQLUtcDateTime64(input.cursor.timestamp);
    filters.push(
      `(last_seen < ${cursorTimestamp} OR ` +
        `(last_seen = ${cursorTimestamp} AND ` +
        `properties.$exception_fingerprint > ${quoteHogQLString(input.cursor.fingerprint)}))`,
    );
  }

  if (filters.length === 0) {
    return "";
  }

  return `HAVING ${filters.join(" AND ")}`;
}

export function buildIssuesHogQL(input: IssuesHogQLInput): string {
  return `SELECT
      properties.$exception_fingerprint AS fingerprint,
      argMax(properties.$exception_message, tuple(timestamp, uuid)) AS message,
      argMax(properties.$exception_type, tuple(timestamp, uuid)) AS exception_type,
      argMax(properties.$exception_level, tuple(timestamp, uuid)) AS level,
      argMax(properties.$lib, tuple(timestamp, uuid)) AS lib,
      argMax(properties.environment, tuple(timestamp, uuid)) AS environment,
      count() AS event_count,
      count(DISTINCT person_id) AS user_count,
      min(timestamp) AS first_seen,
      max(timestamp) AS last_seen,
      argMax(properties.$exception_list, tuple(timestamp, uuid)) AS exception_list,
      ${quoteHogQLString(input.projectId)} AS project_id
    FROM events
    WHERE ${buildIssueWhereFilters(input.searchQuery).join(" AND ")}
    GROUP BY properties.$exception_fingerprint
    ${buildHavingClause(input)}
    ORDER BY last_seen DESC, fingerprint ASC
    LIMIT ${String(input.limit + 1)}`;
}

export function buildEventsHogQL(input: EventsHogQLInput): string {
  const filters = [
    "event = '$exception'",
    `properties.$exception_fingerprint = ${quoteHogQLString(input.fingerprint)}`,
  ];
  const since = readString(input.since);
  if (since.length > 0) {
    filters.push(`timestamp >= ${quoteHogQLUtcDateTime64(since)}`);
  }

  const until = readString(input.until);
  if (until.length > 0) {
    filters.push(`timestamp <= ${quoteHogQLUtcDateTime64(until)}`);
  }

  if (input.cursor !== undefined) {
    const cursorTimestamp = quoteHogQLUtcDateTime64(input.cursor.timestamp);
    filters.push(
      `(timestamp < ${cursorTimestamp} OR ` +
        `(timestamp = ${cursorTimestamp} AND uuid > ${quoteHogQLString(input.cursor.uuid)}))`,
    );
  }

  return `SELECT
      uuid,
      timestamp,
      properties.$exception_message AS message,
      properties.$exception_type AS exception_type,
      properties.$exception_level AS level,
      properties.$exception_list AS exception_list,
      properties.environment AS environment,
      properties.$session_id AS session_id,
      properties.$current_url AS current_url,
      properties.$browser AS browser,
      properties.$os AS os,
      properties.$lib AS lib,
      person_id
    FROM events
    WHERE ${filters.join(" AND ")}
    ORDER BY timestamp DESC, uuid ASC
    LIMIT ${String(input.limit + 1)}`;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function isRowMatrix(value: unknown): value is unknown[][] {
  return Array.isArray(value) && value.every((row) => Array.isArray(row));
}

function parseHogQLResponse(payload: unknown): HogQLResponse {
  if (
    !isPlainRecord(payload) ||
    !isStringArray(payload.columns) ||
    !isRowMatrix(payload.results)
  ) {
    throw new Error("PostHog HogQL API returned an unexpected response shape.");
  }

  return {
    columns: payload.columns,
    results: payload.results,
    hasMore: payload.hasMore === true || payload.has_more === true,
  };
}

export function rowToObject(
  row: readonly unknown[],
  columns: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [index, column] of columns.entries()) {
    out[column] = row[index];
  }
  return out;
}

export async function runHogQLQuery(params: {
  accessToken: string;
  apiBase: string;
  projectId: string;
  hogQL: string;
  operation?: DesktopPluginOperationContext;
}): Promise<HogQLResponse> {
  const url = joinPostHogPath(
    params.apiBase,
    `/api/projects/${encodeURIComponent(params.projectId)}/query/`,
  );
  const payload = await requestPostHogJson(url, {
    method: "POST",
    headers: authHeaders(params.accessToken),
    jsonBody: {
      query: { kind: "HogQLQuery", query: params.hogQL },
    },
    idempotent: true,
    operation: params.operation,
    secrets: [params.accessToken],
    label: "PostHog HogQL response",
  });

  return parseHogQLResponse(payload);
}

export function toIsoOrNull(value: unknown): string | null {
  const parsed = parseIsoDate(value);
  if (parsed === undefined) {
    return null;
  }

  return parsed.toISOString();
}

export function mapLevel(value: unknown): string {
  const normalized = readScalarString(value).toLowerCase();
  return POSTHOG_LEVELS.get(normalized) ?? "error";
}

export function normalizeExceptionListEntries(
  exceptionList: unknown,
): Record<string, unknown>[] {
  if (Array.isArray(exceptionList)) {
    return exceptionList.filter((item): item is Record<string, unknown> =>
      isPlainRecord(item),
    );
  }

  if (isPlainRecord(exceptionList)) {
    if (Array.isArray(exceptionList.values)) {
      return exceptionList.values.filter(
        (item): item is Record<string, unknown> => isPlainRecord(item),
      );
    }
    return [exceptionList];
  }

  if (typeof exceptionList === "string" && exceptionList.trim().length > 0) {
    const parsed = parseJsonSafely(exceptionList);
    if (parsed.ok) {
      return normalizeExceptionListEntries(parsed.value);
    }
  }

  return [];
}

export function addTag(
  tags: [string, string][],
  name: string,
  value: string | null,
): void {
  if (value !== null) {
    tags.push([name, value]);
  }
}

export function limitRows<T>(rows: readonly T[], limit: number): T[] {
  if (rows.length > limit) {
    return rows.slice(0, limit);
  }

  return [...rows];
}
