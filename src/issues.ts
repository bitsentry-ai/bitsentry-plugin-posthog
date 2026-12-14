import { pluginSuccess } from "@bitsentry/plugin-sdk";
import type {
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
  DesktopPluginOperationContext,
} from "@bitsentry/plugin-sdk";
import { parseJsonSafely } from "@bitsentry/plugin-sdk/http";
import {
  boundedInteger,
  isPlainRecord,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

import {
  addTag,
  buildIssuesHogQL,
  limitRows,
  mapLevel,
  normalizeExceptionListEntries,
  parseUtcTimestamp,
  rowToObject,
  runHogQLQuery,
  toIsoOrNull,
  validateOptionalTimestampFilter,
} from "./hogql.js";
import {
  POSTHOG_PROJECT_QUERY_CONCURRENCY,
  deduplicateProjectIds,
  formatErrorReason,
  isIsolatableProjectError,
  mapWithConcurrencySettled,
  optionalNumber,
  pickFirstString,
  readApiBase,
  readScalarString,
  toAbortError,
} from "./http.js";

export const DEFAULT_ISSUES_LIMIT = 50;
const MAX_ISSUES_LIMIT = 100;

type IssueCursor = {
  timestamp: string;
  fingerprint: string;
};

type IssueRecord = {
  id: string;
  fingerprint: string;
  shortId: string | null;
  title: string;
  message: string | null;
  exceptionType: string | null;
  culprit: null;
  type: string | null;
  level: string;
  status: string;
  firstSeen: string | null;
  lastSeen: string | null;
  count: number;
  eventCount: number;
  userCount: number | null;
  platform: string | null;
  tags: [string, string][];
  project: { slug: string } | null;
  projectIdentifier: string | null;
  environment: string | null;
  metadata: Record<string, unknown>;
};

type PerProjectIssueItem = {
  issue: IssueRecord;
  cursor: IssueCursor | undefined;
  sortMicros: bigint | null;
};

type PerProjectIssueResult = {
  projectId: string;
  startCursor: IssueCursor | undefined;
  issues: PerProjectIssueItem[];
  hasMore: boolean;
};

export type ProjectQueryError = {
  projectId: string;
  error: string;
};

type FailedProjectCursorState = {
  projectId: string;
  startCursor: IssueCursor | undefined;
};

type MergedIssuesResult = {
  issues: IssueRecord[];
  hasMore: boolean;
  nextCursor: string | undefined;
  projectErrors?: ProjectQueryError[];
};

function extractIssueTitlePartsFromExceptionList(exceptionList: unknown): {
  exceptionType: string | null;
  message: string | null;
} {
  for (const record of normalizeExceptionListEntries(exceptionList)) {
    const exceptionType = pickFirstString(record.type);
    const message = pickFirstString(record.value, record.message);
    if (exceptionType !== null || message !== null) {
      return { exceptionType, message };
    }
  }

  return { exceptionType: null, message: null };
}

function namespacedIssueId(
  projectId: string | null,
  fingerprint: string,
): string {
  if (fingerprint.length === 0) {
    return "";
  }
  if (projectId !== null) {
    return `${projectId}:${fingerprint}`;
  }
  return fingerprint;
}

function issueTitle(
  exceptionType: string | null,
  message: string | null,
): string {
  if (exceptionType !== null && message !== null) {
    return `${exceptionType}: ${message}`;
  }

  return message ?? exceptionType ?? "Untitled exception";
}

function buildIssueRecord(row: Record<string, unknown>): IssueRecord {
  const fingerprint = pickFirstString(row.fingerprint, row.id) ?? "";
  const exceptionListParts = extractIssueTitlePartsFromExceptionList(
    row.exception_list,
  );
  const exceptionType = pickFirstString(
    row.exception_type,
    row.type,
    exceptionListParts.exceptionType,
  );
  const message = pickFirstString(
    row.message,
    row.exception_message,
    exceptionListParts.message,
  );
  const environment = pickFirstString(row.environment);
  const projectId = pickFirstString(row.project_id);
  const lib = pickFirstString(row.lib);
  const tags: [string, string][] = [];
  addTag(tags, "environment", environment);
  addTag(tags, "project", projectId);
  addTag(tags, "library", lib);

  const eventCount = optionalNumber(row.event_count ?? row.count) ?? 0;

  return {
    id: namespacedIssueId(projectId, fingerprint),
    fingerprint,
    shortId: fingerprint.length > 0 ? fingerprint.slice(0, 12) : null,
    title: issueTitle(exceptionType, message),
    message,
    exceptionType,
    culprit: null,
    type: exceptionType,
    level: mapLevel(row.level),
    status: "unresolved",
    firstSeen: toIsoOrNull(row.first_seen),
    lastSeen: toIsoOrNull(row.last_seen),
    count: eventCount,
    eventCount,
    userCount: optionalNumber(row.user_count),
    platform: lib,
    tags,
    project: projectId === null ? null : { slug: projectId },
    projectIdentifier: projectId,
    environment,
    metadata: row,
  };
}

function parseIssueCursorEntry(projectId: string, value: unknown): IssueCursor {
  if (!isPlainRecord(value)) {
    throw new Error(
      `Invalid PostHog issue pagination cursor for project "${projectId}".`,
    );
  }

  const timestamp = readString(value.timestamp);
  const fingerprint = readString(value.fingerprint);
  if (
    timestamp.length === 0 ||
    fingerprint.length === 0 ||
    parseUtcTimestamp(timestamp) === undefined
  ) {
    throw new Error(
      `Invalid PostHog issue pagination cursor for project "${projectId}".`,
    );
  }

  return { timestamp, fingerprint };
}

function decodePerProjectIssueCursor(
  cursor: unknown,
): Map<string, IssueCursor> {
  const out = new Map<string, IssueCursor>();
  const raw = readString(cursor);
  if (raw.length === 0) {
    return out;
  }

  const parsed = parseJsonSafely(raw, "PostHog issue cursor");
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error("Invalid PostHog issue pagination cursor.");
  }

  for (const [projectId, value] of Object.entries(parsed.value)) {
    out.set(projectId, parseIssueCursorEntry(projectId, value));
  }
  return out;
}

function encodePerProjectIssueCursor(
  cursors: ReadonlyMap<string, IssueCursor>,
): string {
  return JSON.stringify(Object.fromEntries(cursors));
}

function compareCodepoints(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareHeadItems(
  leftProjectId: string,
  left: PerProjectIssueItem,
  rightProjectId: string,
  right: PerProjectIssueItem,
): number {
  if (left.sortMicros !== right.sortMicros) {
    if (left.sortMicros === null) {
      return 1;
    }
    if (right.sortMicros === null) {
      return -1;
    }
    if (right.sortMicros > left.sortMicros) {
      return 1;
    }
    return -1;
  }

  const fingerprintOrder = compareCodepoints(
    left.issue.fingerprint,
    right.issue.fingerprint,
  );
  if (fingerprintOrder !== 0) {
    return fingerprintOrder;
  }

  return compareCodepoints(leftProjectId, rightProjectId);
}

function pickNextQueueIndex(
  perProjectResults: readonly PerProjectIssueResult[],
  cursors: readonly number[],
): number {
  let bestIndex = -1;
  let bestProjectId = "";
  let bestItem: PerProjectIssueItem | undefined;

  for (const [index, result] of perProjectResults.entries()) {
    const position = cursors.at(index) ?? 0;
    const candidate = result.issues.at(position);
    if (candidate === undefined) {
      continue;
    }
    if (
      bestItem === undefined ||
      compareHeadItems(result.projectId, candidate, bestProjectId, bestItem) < 0
    ) {
      bestIndex = index;
      bestProjectId = result.projectId;
      bestItem = candidate;
    }
  }

  return bestIndex;
}

function findLastDefinedCursor(
  items: readonly PerProjectIssueItem[],
): IssueCursor | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const cursor = items.at(index)?.cursor;
    if (cursor !== undefined) {
      return cursor;
    }
  }
  return undefined;
}

function consumeMergedQueues(
  perProjectResults: readonly PerProjectIssueResult[],
  limit: number,
): { mergedIssues: IssueRecord[]; positions: number[] } {
  const positions = Array.from({ length: perProjectResults.length }, () => 0);
  const mergedIssues: IssueRecord[] = [];

  while (mergedIssues.length < limit) {
    const chosenIndex = pickNextQueueIndex(perProjectResults, positions);
    if (chosenIndex < 0) {
      break;
    }
    const currentPos = positions.at(chosenIndex) ?? 0;
    const item = perProjectResults.at(chosenIndex)?.issues.at(currentPos);
    if (item === undefined) {
      break;
    }
    mergedIssues.push(item.issue);
    positions[chosenIndex] = currentPos + 1;
  }

  return { mergedIssues, positions };
}

function mergeIssuesByRecency(
  perProjectResults: readonly PerProjectIssueResult[],
  limit: number,
  failedProjects: readonly FailedProjectCursorState[] = [],
): MergedIssuesResult {
  const { mergedIssues, positions } = consumeMergedQueues(
    perProjectResults,
    limit,
  );
  const nextCursors = new Map<string, IssueCursor>();
  let anyHasMore = false;

  for (const [index, result] of perProjectResults.entries()) {
    const consumedCount = positions.at(index) ?? 0;
    const consumedCursor = findLastDefinedCursor(
      result.issues.slice(0, consumedCount),
    );
    const nextCursor = consumedCursor ?? result.startCursor;
    if (nextCursor !== undefined) {
      nextCursors.set(result.projectId, nextCursor);
    }
    if (consumedCount < result.issues.length || result.hasMore) {
      anyHasMore = true;
    }
  }

  for (const failed of failedProjects) {
    if (failed.startCursor !== undefined) {
      nextCursors.set(failed.projectId, failed.startCursor);
    }
  }

  if (anyHasMore && mergedIssues.length === 0 && nextCursors.size === 0) {
    anyHasMore = false;
  }

  let nextCursor: string | undefined;
  if (anyHasMore) {
    nextCursor = encodePerProjectIssueCursor(nextCursors);
  }

  return {
    issues: mergedIssues,
    hasMore: anyHasMore,
    nextCursor,
  };
}

async function runIssuesQuery(params: {
  accessToken: string;
  apiBase: string;
  projectId: string;
  searchQuery: string;
  since: string | undefined;
  until: string | undefined;
  limit: number;
  cursor: IssueCursor | undefined;
  operation?: DesktopPluginOperationContext;
}): Promise<{ issues: PerProjectIssueItem[]; hasMore: boolean }> {
  const response = await runHogQLQuery({
    accessToken: params.accessToken,
    apiBase: params.apiBase,
    projectId: params.projectId,
    hogQL: buildIssuesHogQL({
      projectId: params.projectId,
      searchQuery: params.searchQuery,
      since: params.since,
      until: params.until,
      limit: params.limit,
      cursor: params.cursor,
    }),
    operation: params.operation,
  });

  const rawRows = response.results;
  const overFetched = rawRows.length > params.limit;
  const usableRows = limitRows(rawRows, params.limit);
  const issues: PerProjectIssueItem[] = [];

  for (const row of usableRows) {
    const raw = rowToObject(row, response.columns);
    const fingerprint = readScalarString(raw.fingerprint);
    const timestamp = readScalarString(raw.last_seen);
    const parsedTimestamp = parseUtcTimestamp(timestamp);
    let rowCursor: IssueCursor | undefined;
    if (fingerprint.length > 0 && parsedTimestamp !== undefined) {
      rowCursor = { timestamp, fingerprint };
    }
    const issue = buildIssueRecord(raw);
    if (issue.id.length > 0) {
      issues.push({
        issue,
        cursor: rowCursor,
        sortMicros: parsedTimestamp?.epochMicros ?? null,
      });
    }
  }

  return {
    issues,
    hasMore: overFetched || response.hasMore,
  };
}

function throwAllProjectsFailedError(
  projectErrors: readonly ProjectQueryError[],
  firstReason: unknown,
): never {
  if (projectErrors.length === 1 && firstReason instanceof Error) {
    throw firstReason;
  }

  const details = projectErrors
    .map((entry) => `${entry.projectId}: ${entry.error}`)
    .join("; ");
  throw new Error(`All PostHog project issue queries failed: ${details}`);
}

function collectIssueQueryOutcomes(
  projectIds: readonly string[],
  settled: readonly PromiseSettledResult<PerProjectIssueResult>[],
  cursors: ReadonlyMap<string, IssueCursor>,
) {
  const fulfilled: PerProjectIssueResult[] = [];
  const failedProjects: FailedProjectCursorState[] = [];
  const projectErrors: ProjectQueryError[] = [];
  let firstFailureReason: unknown;

  for (const [index, outcome] of settled.entries()) {
    const projectId = projectIds.at(index);
    if (projectId === undefined) {
      continue;
    }
    if (outcome.status === "fulfilled") {
      fulfilled.push(outcome.value);
      continue;
    }
    if (!isIsolatableProjectError(outcome.reason)) {
      if (outcome.reason instanceof Error) {
        throw outcome.reason;
      }
      throw new Error(formatErrorReason(outcome.reason));
    }
    if (projectErrors.length === 0) {
      firstFailureReason = outcome.reason;
    }
    failedProjects.push({ projectId, startCursor: cursors.get(projectId) });
    projectErrors.push({
      projectId,
      error: formatErrorReason(outcome.reason),
    });
  }

  return { fulfilled, failedProjects, projectErrors, firstFailureReason };
}

async function queryProjectIssues(params: {
  auth: Record<string, unknown>;
  input: Record<string, unknown>;
  searchQuery: string;
  operation?: DesktopPluginOperationContext;
}): Promise<DesktopPluginCodeActionHandlerResult> {
  const accessToken = requireString(params.auth.accessToken, "accessToken");
  const apiBase = readApiBase(params.auth);
  const projectIds = deduplicateProjectIds(
    readStringArray(params.input.projectIds),
  );
  const limit = boundedInteger(
    params.input.limit,
    DEFAULT_ISSUES_LIMIT,
    MAX_ISSUES_LIMIT,
  );
  const cursors = decodePerProjectIssueCursor(params.input.cursor);
  const since = validateOptionalTimestampFilter(params.input.since, "since");
  const until = validateOptionalTimestampFilter(params.input.until, "until");

  if (projectIds.length === 0) {
    return pluginSuccess("Fetched 0 PostHog issues.", {
      issues: [],
      hasMore: false,
    });
  }

  const settled = await mapWithConcurrencySettled(
    projectIds,
    POSTHOG_PROJECT_QUERY_CONCURRENCY,
    async (projectId): Promise<PerProjectIssueResult> => {
      const startCursor = cursors.get(projectId);
      const result = await runIssuesQuery({
        accessToken,
        apiBase,
        projectId,
        searchQuery: params.searchQuery,
        since,
        until,
        limit,
        cursor: startCursor,
        operation: params.operation,
      });
      return { projectId, startCursor, ...result };
    },
    params.operation?.signal,
  );

  if (params.operation?.signal?.aborted === true) {
    throw toAbortError(params.operation.signal);
  }

  const collected = collectIssueQueryOutcomes(projectIds, settled, cursors);
  if (collected.fulfilled.length === 0 && collected.projectErrors.length > 0) {
    throwAllProjectsFailedError(
      collected.projectErrors,
      collected.firstFailureReason,
    );
  }

  const merged = mergeIssuesByRecency(
    collected.fulfilled,
    limit,
    collected.failedProjects,
  );
  const data: MergedIssuesResult = { ...merged };
  let summary = `Fetched ${String(merged.issues.length)} PostHog issues.`;
  if (collected.projectErrors.length > 0) {
    data.projectErrors = collected.projectErrors;
    summary = `Fetched ${String(merged.issues.length)} PostHog issues (${String(collected.projectErrors.length)} of ${String(projectIds.length)} projects failed).`;
  }

  return pluginSuccess(summary, data);
}

export async function queryIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  return queryProjectIssues({
    auth: context.auth,
    input: context.input,
    searchQuery: readString(context.input.query),
    operation: context.operation,
  });
}

export async function listIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  return queryProjectIssues({
    auth: context.auth,
    input: context.input,
    searchQuery: "",
    operation: context.operation,
  });
}
