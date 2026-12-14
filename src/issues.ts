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
  rowToObject,
  runHogQLQuery,
  toIsoOrNull,
} from "./hogql.js";
import {
  POSTHOG_PROJECT_QUERY_CONCURRENCY,
  createSharedOperation,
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
  if (timestamp.length === 0 || fingerprint.length === 0) {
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

function issueLastSeenTimestamp(issue: IssueRecord): number {
  if (issue.lastSeen === null) {
    return Number.NEGATIVE_INFINITY;
  }

  const timestamp = Date.parse(issue.lastSeen);
  if (Number.isFinite(timestamp)) {
    return timestamp;
  }

  return Number.NEGATIVE_INFINITY;
}

function compareTaggedIssues(
  left: { projectId: string; issue: IssueRecord },
  right: { projectId: string; issue: IssueRecord },
): number {
  const leftTime = issueLastSeenTimestamp(left.issue);
  const rightTime = issueLastSeenTimestamp(right.issue);
  if (leftTime !== rightTime) {
    if (rightTime > leftTime) {
      return 1;
    }
    return -1;
  }

  const fingerprintOrder = left.issue.fingerprint.localeCompare(
    right.issue.fingerprint,
  );
  if (fingerprintOrder !== 0) {
    return fingerprintOrder;
  }

  return left.projectId.localeCompare(right.projectId);
}

function mergeIssuesByRecency(
  perProjectResults: readonly PerProjectIssueResult[],
  limit: number,
  failedProjects: readonly FailedProjectCursorState[] = [],
): MergedIssuesResult {
  const tagged: {
    projectId: string;
    issue: IssueRecord;
    cursor: IssueCursor | undefined;
  }[] = [];

  for (const result of perProjectResults) {
    for (const item of result.issues) {
      tagged.push({
        projectId: result.projectId,
        issue: item.issue,
        cursor: item.cursor,
      });
    }
  }

  tagged.sort(compareTaggedIssues);

  const consumedSlice = tagged.slice(0, limit);
  const nextCursors = new Map<string, IssueCursor>();
  let anyHasMore = false;

  for (const result of perProjectResults) {
    const consumedItems = consumedSlice.filter(
      (item) => item.projectId === result.projectId,
    );
    const consumedCursor = consumedItems.at(-1)?.cursor;
    const nextCursor = consumedCursor ?? result.startCursor;
    if (nextCursor !== undefined) {
      nextCursors.set(result.projectId, nextCursor);
    }
    if (consumedItems.length < result.issues.length || result.hasMore) {
      anyHasMore = true;
    }
  }

  for (const failed of failedProjects) {
    if (failed.startCursor !== undefined) {
      nextCursors.set(failed.projectId, failed.startCursor);
    }
  }

  let nextCursor: string | undefined;
  if (anyHasMore) {
    nextCursor = encodePerProjectIssueCursor(nextCursors);
  }

  return {
    issues: consumedSlice.map((item) => item.issue),
    hasMore: anyHasMore,
    nextCursor,
  };
}

async function runIssuesQuery(params: {
  accessToken: string;
  apiBase: string;
  projectId: string;
  searchQuery: string;
  since: unknown;
  until: unknown;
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
    let rowCursor: IssueCursor | undefined;
    if (fingerprint.length > 0 && timestamp.length > 0) {
      rowCursor = { timestamp, fingerprint };
    }
    const issue = buildIssueRecord(raw);
    if (issue.id.length > 0) {
      issues.push({ issue, cursor: rowCursor });
    }
  }

  return {
    issues,
    hasMore: overFetched || response.hasMore,
  };
}

function formatErrorReason(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.message;
  }
  return "Unknown PostHog query error.";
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

async function queryProjectIssues(params: {
  auth: Record<string, unknown>;
  input: Record<string, unknown>;
  searchQuery: string;
  operation?: DesktopPluginOperationContext;
}): Promise<DesktopPluginCodeActionHandlerResult> {
  const accessToken = requireString(params.auth.accessToken, "accessToken");
  const apiBase = readApiBase(params.auth);
  const projectIds = readStringArray(params.input.projectIds);
  const limit = boundedInteger(
    params.input.limit,
    DEFAULT_ISSUES_LIMIT,
    MAX_ISSUES_LIMIT,
  );
  if (projectIds.length === 0) {
    return pluginSuccess("Fetched 0 PostHog issues.", {
      issues: [],
      hasMore: false,
    });
  }

  const cursors = decodePerProjectIssueCursor(params.input.cursor);
  const shared = createSharedOperation(params.operation);

  try {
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
          since: params.input.since,
          until: params.input.until,
          limit,
          cursor: startCursor,
          operation: shared.operation,
        });
        return { projectId, startCursor, ...result };
      },
      shared.signal,
    );

    if (params.operation?.signal?.aborted === true) {
      throw toAbortError(params.operation.signal);
    }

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
      } else {
        if (projectErrors.length === 0) {
          firstFailureReason = outcome.reason;
        }
        failedProjects.push({ projectId, startCursor: cursors.get(projectId) });
        projectErrors.push({
          projectId,
          error: formatErrorReason(outcome.reason),
        });
      }
    }

    if (fulfilled.length === 0 && projectErrors.length > 0) {
      throwAllProjectsFailedError(projectErrors, firstFailureReason);
    }

    const merged = mergeIssuesByRecency(fulfilled, limit, failedProjects);
    const data: MergedIssuesResult =
      projectErrors.length > 0 ? { ...merged, projectErrors } : merged;
    let summary = `Fetched ${String(merged.issues.length)} PostHog issues.`;
    if (projectErrors.length > 0) {
      summary = `Fetched ${String(merged.issues.length)} PostHog issues (${String(projectErrors.length)} of ${String(projectIds.length)} projects failed).`;
    }

    return pluginSuccess(summary, data);
  } finally {
    shared.cleanup();
  }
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
