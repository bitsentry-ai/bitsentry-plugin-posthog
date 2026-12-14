import type { DesktopPluginOperationContext } from "@bitsentry/plugin-sdk";
import { parseJsonSafely } from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  parseIsoDate,
  readRecordArray,
  readScalarString,
  readString,
} from "@bitsentry/plugin-sdk/parsers";
import { RESERVED_OBJECT_KEYS } from "@bitsentry/plugin-sdk/runtime";

import { joinPostHogPath, requestPostHogJson } from "./http.js";

const TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?)?$/i;

function quoteHogQLString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\0/g, "\\0")}'`;
}

export function escapeHogQLLikePattern(value: string): string {
  return value.replace(/[\\_%]/g, (ch) => `\\${ch}`);
}

export function parseUtcTimestamp(value: unknown) {
  let parsedDate: Date | undefined;
  let subMs = 0;
  if (value instanceof Date) {
    parsedDate = parseIsoDate(value);
  } else if (typeof value === "string") {
    const match = TIMESTAMP_PATTERN.exec(value.trim());
    if (match === null) {
      return undefined;
    }
    const datePart = match[1];
    const timePart = match.at(2);
    const fractionPart = match.at(3);
    let normalized = datePart;
    if (timePart !== undefined) {
      const frac = fractionPart?.slice(0, 3).padEnd(3, "0");
      const ms = frac ? `.${frac}` : "";
      normalized = `${datePart}T${timePart}${ms}${match.at(4) ?? "Z"}`;
    }
    parsedDate = parseIsoDate(normalized);
    const microText = (fractionPart ?? "").slice(3, 6).padEnd(3, "0");
    subMs = Number.parseInt(microText, 10);
  }
  if (parsedDate === undefined) {
    return undefined;
  }
  const isoString = parsedDate.toISOString();
  const micros = String(subMs).padStart(3, "0");
  return {
    isoString,
    clickHouseLiteral: `${isoString.slice(0, 10)} ${isoString.slice(11, 23)}${micros}`,
    epochMicros: BigInt(parsedDate.getTime()) * 1_000n + BigInt(subMs),
  };
}

export function validateOptionalTimestampFilter(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value == null) {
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
    `(properties.$exception_message ILIKE ${escaped} OR properties.$exception_type ILIKE ${escaped} OR properties.$exception_fingerprint ILIKE ${escaped} OR toString(properties.$exception_list) ILIKE ${escaped})`,
  );
  return filters;
}

type HogQLBounds = { since?: string; until?: string; limit: number };

function buildTimeFilters(
  exprs: readonly [string, string, string],
  bounds: HogQLBounds,
  cursorTs?: string,
  cursorTie?: string,
): string[] {
  const [timeExpr, cursorTimeExpr, cursorTieExpr] = exprs;
  const filters: string[] = [];
  if (bounds.since !== undefined) {
    filters.push(`${timeExpr} >= ${quoteHogQLUtcDateTime64(bounds.since)}`);
  }
  if (bounds.until !== undefined) {
    filters.push(`${timeExpr} <= ${quoteHogQLUtcDateTime64(bounds.until)}`);
  }
  if (cursorTs !== undefined && cursorTie !== undefined) {
    const ts = quoteHogQLUtcDateTime64(cursorTs);
    filters.push(
      `(${cursorTimeExpr} < ${ts} OR (${cursorTimeExpr} = ${ts} AND ${cursorTieExpr} > ${quoteHogQLString(cursorTie)}))`,
    );
  }
  return filters;
}

export function buildIssuesHogQL(
  input: HogQLBounds & {
    projectId: string;
    searchQuery?: unknown;
    cursor?: { timestamp: string; fingerprint: string };
  },
): string {
  const c = input.cursor;
  const exprs = [
    "max(timestamp)",
    "last_seen",
    "properties.$exception_fingerprint",
  ] as const;
  const having = buildTimeFilters(exprs, input, c?.timestamp, c?.fingerprint);
  const havingClause = having.length ? `HAVING ${having.join(" AND ")}` : "";
  const argMax = (p: string) =>
    `argMax(properties.${p}, tuple(timestamp, uuid))`;

  return `SELECT
    properties.$exception_fingerprint AS fingerprint,
    ${argMax("$exception_message")} AS message, ${argMax("$exception_type")} AS exception_type,
    ${argMax("$exception_level")} AS level, ${argMax("$lib")} AS lib,
    ${argMax("environment")} AS environment, count() AS event_count,
    count(DISTINCT person_id) AS user_count, min(timestamp) AS first_seen,
    max(timestamp) AS last_seen, ${argMax("$exception_list")} AS exception_list,
    ${quoteHogQLString(input.projectId)} AS project_id
  FROM events
  WHERE ${buildIssueWhereFilters(input.searchQuery).join(" AND ")}
  GROUP BY properties.$exception_fingerprint
  ${havingClause}
  ORDER BY last_seen DESC, fingerprint ASC
  LIMIT ${String(input.limit + 1)}`;
}

export function buildEventsHogQL(
  input: HogQLBounds & {
    fingerprint: string;
    cursor?: { timestamp: string; uuid: string };
  },
): string {
  const c = input.cursor;
  const exprs = ["timestamp", "timestamp", "uuid"] as const;
  const filters = [
    "event = '$exception'",
    "coalesce(toString(uuid), '') != ''",
    `properties.$exception_fingerprint = ${quoteHogQLString(input.fingerprint)}`,
    ...buildTimeFilters(exprs, input, c?.timestamp, c?.uuid),
  ];

  return `SELECT
    uuid, timestamp, properties.$exception_message AS message,
    properties.$exception_type AS exception_type, properties.$exception_level AS level,
    properties.$exception_list AS exception_list, properties.environment AS environment,
    properties.$session_id AS session_id, properties.$current_url AS current_url,
    properties.$browser AS browser, properties.$os AS os, properties.$lib AS lib, person_id
  FROM events
  WHERE ${filters.join(" AND ")}
  ORDER BY timestamp DESC, uuid ASC
  LIMIT ${String(input.limit + 1)}`;
}

export function rowToObject(
  row: readonly unknown[],
  columns: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [index, column] of columns.entries()) {
    if (!RESERVED_OBJECT_KEYS.has(column)) {
      out[column] = row[index];
    }
  }
  return out;
}

export async function fetchHogQLPage(
  params: { accessToken: string; apiBase: string; limit: number },
  projectId: string,
  hogQL: string,
  operation?: DesktopPluginOperationContext,
) {
  const path = `/api/projects/${encodeURIComponent(projectId)}/query/`;
  const url = joinPostHogPath(params.apiBase, path);
  const body = { query: { kind: "HogQLQuery", query: hogQL } };
  const payload = await requestPostHogJson(
    url,
    params.accessToken,
    "PostHog HogQL response",
    operation,
    body,
    true,
  );

  if (
    !isPlainRecord(payload) ||
    !Array.isArray(payload.columns) ||
    !payload.columns.every((c): c is string => typeof c === "string") ||
    !Array.isArray(payload.results) ||
    !payload.results.every((r): r is unknown[] => Array.isArray(r))
  ) {
    throw new Error("PostHog HogQL API returned an unexpected response shape.");
  }

  const { columns, results } = payload;
  const rows = results
    .slice(0, params.limit)
    .map((r) => rowToObject(r, columns));
  const hasMore =
    results.length > params.limit ||
    payload.hasMore === true ||
    payload.has_more === true;
  return { rows, hasMore };
}

export function toIsoOrNull(value: unknown): string | null {
  return parseUtcTimestamp(value)?.isoString ?? null;
}

const LEVEL_MAP = new Map<string, string>([
  ["critical", "fatal"],
  ["fatal", "fatal"],
  ["warn", "warning"],
  ["warning", "warning"],
  ["info", "info"],
  ["log", "info"],
  ["debug", "debug"],
]);

export function mapLevel(value: unknown): string {
  return LEVEL_MAP.get(readScalarString(value).toLowerCase()) ?? "error";
}

export function normalizeExceptionListEntries(
  list: unknown,
): Record<string, unknown>[] {
  if (Array.isArray(list)) {
    return readRecordArray(list);
  }
  if (isPlainRecord(list)) {
    return Array.isArray(list.values) ? readRecordArray(list.values) : [list];
  }
  if (typeof list === "string" && list.trim().length > 0) {
    const parsed = parseJsonSafely(list);
    if (parsed.ok) {
      return normalizeExceptionListEntries(parsed.value);
    }
  }
  return [];
}
