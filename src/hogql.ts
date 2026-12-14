import { RESERVED_OBJECT_KEYS } from "@bitsentry/plugin-sdk";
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
  since?: string;
  until?: string;
  limit: number;
  cursor?: { timestamp: string; fingerprint: string };
};

export type EventsHogQLInput = {
  fingerprint: string;
  since?: string;
  until?: string;
  limit: number;
  cursor?: { timestamp: string; uuid: string };
};

type ParsedUtcTimestamp = {
  isoString: string;
  clickHouseLiteral: string;
  epochMicros: bigint;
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

const TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?)?$/i;

function quoteHogQLString(value: string): string {
  return `'${value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\0/g, "\\0")}'`;
}

export function escapeHogQLLikePattern(value: string): string {
  return value.replace(/[\\_%]/g, (character) => `\\${character}`);
}

function padUtcComponent(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

function extractSubMillisecondMicros(fraction: string | undefined): number {
  if (fraction === undefined || fraction.length <= 3) {
    return 0;
  }
  const padded = fraction.slice(0, 6).padEnd(6, "0");
  return Number.parseInt(padded.slice(3, 6), 10);
}

export function parseUtcTimestamp(
  value: unknown,
): ParsedUtcTimestamp | undefined {
  if (value instanceof Date) {
    const parsedDate = parseIsoDate(value);
    if (parsedDate === undefined) {
      return undefined;
    }
    return formatParsedUtcTimestamp(parsedDate, 0);
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  const match = TIMESTAMP_PATTERN.exec(trimmed);
  if (match === null) {
    return undefined;
  }

  const datePart = match.at(1);
  if (datePart === undefined) {
    return undefined;
  }
  const timePart = match.at(2);
  const fractionPart = match.at(3);
  const zonePart = match.at(4);

  let normalizedForDate = datePart;
  if (timePart !== undefined) {
    let msFraction = "";
    if (fractionPart !== undefined) {
      msFraction = `.${fractionPart.slice(0, 3).padEnd(3, "0")}`;
    }
    const zone = zonePart ?? "Z";
    normalizedForDate = `${datePart}T${timePart}${msFraction}${zone}`;
  }

  const parsedDate = parseIsoDate(normalizedForDate);
  if (parsedDate === undefined) {
    return undefined;
  }

  const subMsMicros = extractSubMillisecondMicros(fractionPart);
  return formatParsedUtcTimestamp(parsedDate, subMsMicros);
}

function formatParsedUtcTimestamp(
  parsed: Date,
  subMsMicros: number,
): ParsedUtcTimestamp {
  const year = padUtcComponent(parsed.getUTCFullYear(), 4);
  const month = padUtcComponent(parsed.getUTCMonth() + 1);
  const day = padUtcComponent(parsed.getUTCDate());
  const hours = padUtcComponent(parsed.getUTCHours());
  const minutes = padUtcComponent(parsed.getUTCMinutes());
  const seconds = padUtcComponent(parsed.getUTCSeconds());
  const millis = padUtcComponent(parsed.getUTCMilliseconds(), 3);
  const micros = padUtcComponent(subMsMicros, 3);

  const clickHouseLiteral = `${year}-${month}-${day} ${hours}:${minutes}:${seconds}.${millis}${micros}`;
  const epochMicros = BigInt(parsed.getTime()) * 1_000n + BigInt(subMsMicros);

  return {
    isoString: parsed.toISOString(),
    clickHouseLiteral,
    epochMicros,
  };
}

export function validateOptionalTimestampFilter(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new Error(`Invalid PostHog ${fieldName} timestamp filter.`);
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (parseUtcTimestamp(trimmed) === undefined) {
    throw new Error(`Invalid PostHog timestamp filter: ${trimmed}`);
  }

  return trimmed;
}

function quoteHogQLUtcDateTime64(value: string): string {
  const parsed = parseUtcTimestamp(value);
  if (parsed === undefined) {
    throw new Error(`Invalid PostHog timestamp filter: ${value}`);
  }

  return `toDateTime64(${quoteHogQLString(parsed.clickHouseLiteral)}, 6, 'UTC')`;
}

export function buildIssueWhereFilters(searchQuery: unknown): string[] {
  const filters = [
    "event = '$exception'",
    "coalesce(toString(properties.$exception_fingerprint), '') != ''",
  ];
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
  if (input.since !== undefined) {
    filters.push(`max(timestamp) >= ${quoteHogQLUtcDateTime64(input.since)}`);
  }

  if (input.until !== undefined) {
    filters.push(`max(timestamp) <= ${quoteHogQLUtcDateTime64(input.until)}`);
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
    "coalesce(toString(uuid), '') != ''",
    `properties.$exception_fingerprint = ${quoteHogQLString(input.fingerprint)}`,
  ];
  if (input.since !== undefined) {
    filters.push(`timestamp >= ${quoteHogQLUtcDateTime64(input.since)}`);
  }

  if (input.until !== undefined) {
    filters.push(`timestamp <= ${quoteHogQLUtcDateTime64(input.until)}`);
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
    if (RESERVED_OBJECT_KEYS.has(column)) {
      continue;
    }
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
  const parsed = parseUtcTimestamp(value);
  if (parsed === undefined) {
    return null;
  }

  return parsed.isoString;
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
