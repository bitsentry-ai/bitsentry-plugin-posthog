import type {
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
  DesktopPluginOperationContext,
} from "@bitsentry/plugin-sdk";
import {
  PluginHttpError,
  parseJsonSafely,
  toAbortError,
} from "@bitsentry/plugin-sdk/http";
import {
  boundedInteger,
  isPlainRecord,
  pickFirstString,
  readOptionalNumber,
  readOptionalRecord,
  readScalarString,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";
import { pluginSuccess } from "@bitsentry/plugin-sdk/runtime";

import {
  buildEventsHogQL,
  buildIssuesHogQL,
  fetchHogQLPage,
  mapLevel,
  normalizeExceptionListEntries,
  parseUtcTimestamp,
  toIsoOrNull,
  validateOptionalTimestampFilter,
} from "./hogql.js";
import {
  POSTHOG_PROJECT_QUERY_CONCURRENCY,
  deduplicateProjectIds,
  mapWithConcurrencySettled,
  readApiBase,
} from "./http.js";

export const DEFAULT_QUERY_LIMIT = 50;
const MAX_QUERY_LIMIT = 100;

type IssueCursor = { timestamp: string; fingerprint: string };
type EventCursor = { timestamp: string; uuid: string };
type ProjectError = { projectId: string; error: string };
type FailedCursor<C> = { projectId: string; startCursor: C | undefined };

function optStr(...values: readonly unknown[]): string | null {
  return pickFirstString(...values) ?? null;
}

function buildTags(entries: readonly [string, string | null][]) {
  return entries.filter((e): e is [string, string] => e[1] !== null);
}

function decodeProjectCursorMap<T>(
  cursor: unknown,
  kind: "issue" | "event",
  idKey: "fingerprint" | "uuid",
  build: (timestamp: string, id: string) => T,
): Map<string, T> {
  const out = new Map<string, T>();
  const raw = readString(cursor);
  if (raw.length === 0) {
    return out;
  }
  const parsed = parseJsonSafely(raw, `PostHog ${kind} cursor`);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error(`Invalid PostHog ${kind} pagination cursor.`);
  }
  for (const [projectId, value] of Object.entries(parsed.value)) {
    const entry = isPlainRecord(value) ? value : undefined;
    const ts = readString(entry?.timestamp);
    const id = readString(entry?.[idKey]);
    if (!ts || !id || parseUtcTimestamp(ts) === undefined) {
      throw new Error(
        `Invalid PostHog ${kind} pagination cursor for project "${projectId}".`,
      );
    }
    out.set(projectId, build(ts, id));
  }
  return out;
}

function readQueryParams(context: DesktopPluginCodeActionContext) {
  return {
    accessToken: requireString(context.auth.accessToken, "accessToken"),
    apiBase: readApiBase(context.auth),
    limit: boundedInteger(
      context.input.limit,
      DEFAULT_QUERY_LIMIT,
      MAX_QUERY_LIMIT,
    ),
    since: validateOptionalTimestampFilter(context.input.since, "since"),
    until: validateOptionalTimestampFilter(context.input.until, "until"),
  };
}

function throwAllFailed(
  kind: "issue" | "event",
  errors: readonly ProjectError[],
  firstReason: unknown,
): never {
  if (errors.length === 1 && firstReason instanceof Error) {
    throw firstReason;
  }
  const details = errors.map((e) => `${e.projectId}: ${e.error}`).join("; ");
  throw new Error(`All PostHog project ${kind} queries failed: ${details}`);
}

async function runAcrossProjects<C, R>(
  kind: "issue" | "event",
  projectIds: readonly string[],
  cursors: ReadonlyMap<string, C>,
  queryProject: (projectId: string, startCursor: C | undefined) => Promise<R>,
  operation?: DesktopPluginOperationContext,
) {
  const settled = await mapWithConcurrencySettled(
    projectIds,
    POSTHOG_PROJECT_QUERY_CONCURRENCY,
    (projectId) => queryProject(projectId, cursors.get(projectId)),
    operation?.signal,
  );
  if (operation?.signal?.aborted === true) {
    throw toAbortError(operation.signal);
  }

  const fulfilled: R[] = [];
  const failedProjects: FailedCursor<C>[] = [];
  const projectErrors: ProjectError[] = [];
  let firstFailure: unknown;

  for (const [index, outcome] of settled.entries()) {
    const projectId = projectIds[index];
    if (outcome.status === "fulfilled") {
      fulfilled.push(outcome.value);
      continue;
    }
    const reason: unknown = outcome.reason;
    const isolatable =
      reason instanceof PluginHttpError &&
      (reason.status === 403 || reason.status === 404);
    if (!isolatable) {
      if (reason instanceof Error) {
        throw reason;
      }
      throw new Error("Unknown PostHog query error.");
    }
    firstFailure ??= reason;
    failedProjects.push({ projectId, startCursor: cursors.get(projectId) });
    projectErrors.push({ projectId, error: reason.message });
  }

  if (fulfilled.length === 0 && projectErrors.length > 0) {
    throwAllFailed(kind, projectErrors, firstFailure);
  }
  return { fulfilled, failedProjects, projectErrors };
}

type PageSummary<C> = {
  items: readonly unknown[];
  hasMore: boolean;
  nextCursors: ReadonlyMap<string, C>;
};

function emptyPage(pluralKind: "issues" | "events") {
  return pluginSuccess(`Fetched 0 PostHog ${pluralKind}.`, {
    [pluralKind]: [],
    hasMore: false,
  });
}

function finalizeQueryResult<C>(
  pluralKind: "issues" | "events",
  page: PageSummary<C>,
  outcome: {
    failedProjects: readonly FailedCursor<C>[];
    projectErrors: readonly ProjectError[];
  },
  totalProjects: number,
): DesktopPluginCodeActionHandlerResult {
  const cursors = new Map(page.nextCursors);
  for (const failed of outcome.failedProjects) {
    if (failed.startCursor !== undefined) {
      cursors.set(failed.projectId, failed.startCursor);
    }
  }
  const hasMore = page.hasMore && (page.items.length > 0 || cursors.size > 0);
  let nextCursor: string | undefined;
  if (hasMore) {
    nextCursor = JSON.stringify(Object.fromEntries(cursors));
  }
  const data: Record<string, unknown> = {
    [pluralKind]: page.items,
    hasMore,
    nextCursor,
  };
  let summary = `Fetched ${String(page.items.length)} PostHog ${pluralKind}.`;
  if (outcome.projectErrors.length > 0) {
    data.projectErrors = outcome.projectErrors;
    summary = `Fetched ${String(page.items.length)} PostHog ${pluralKind} (${String(outcome.projectErrors.length)} of ${String(totalProjects)} projects failed).`;
  }
  return pluginSuccess(summary, data);
}

function buildIssueRecord(row: Record<string, unknown>) {
  const fingerprint = pickFirstString(row.fingerprint, row.id) ?? "";
  const firstEx = normalizeExceptionListEntries(row.exception_list).find(
    (item) => optStr(item.type, item.value, item.message) !== null,
  );
  const exceptionType = optStr(row.exception_type, row.type, firstEx?.type);
  const message = optStr(
    row.message,
    row.exception_message,
    firstEx?.value,
    firstEx?.message,
  );
  const environment = optStr(row.environment);
  const projectId = optStr(row.project_id);
  const lib = optStr(row.lib);
  const eventCount = readOptionalNumber(row.event_count ?? row.count) ?? 0;
  const id =
    fingerprint && projectId ? `${projectId}:${fingerprint}` : fingerprint;
  const fallbackTitle = message ?? exceptionType ?? "Untitled exception";
  const title =
    exceptionType && message ? `${exceptionType}: ${message}` : fallbackTitle;

  return {
    id,
    fingerprint,
    shortId: fingerprint.length > 0 ? fingerprint.slice(0, 12) : null,
    title,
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
    userCount: readOptionalNumber(row.user_count) ?? null,
    platform: lib,
    tags: buildTags([
      ["environment", environment],
      ["project", projectId],
      ["library", lib],
    ]),
    project: projectId === null ? null : { slug: projectId },
    projectIdentifier: projectId,
    environment,
    metadata: row,
  };
}

type IssueItem = {
  projectId: string;
  issue: ReturnType<typeof buildIssueRecord>;
  cursor: IssueCursor | undefined;
  sortMicros: bigint | null;
};

function compareIssueItems(left: IssueItem, right: IssueItem): number {
  if (left.sortMicros !== right.sortMicros) {
    if (left.sortMicros === null) {
      return 1;
    }
    if (right.sortMicros === null) {
      return -1;
    }
    return right.sortMicros > left.sortMicros ? 1 : -1;
  }
  if (left.issue.fingerprint !== right.issue.fingerprint) {
    return left.issue.fingerprint < right.issue.fingerprint ? -1 : 1;
  }
  if (left.projectId !== right.projectId) {
    return left.projectId < right.projectId ? -1 : 1;
  }
  return 0;
}

function pickNextIssueQueue(
  results: readonly { issues: IssueItem[] }[],
  positions: readonly number[],
): number {
  let bestIndex = -1;
  let bestItem: IssueItem | undefined;
  for (let i = 0; i < results.length; i += 1) {
    const pos = positions[i];
    if (pos >= results[i].issues.length) {
      continue;
    }
    const candidate = results[i].issues[pos];
    if (bestItem === undefined || compareIssueItems(candidate, bestItem) < 0) {
      bestIndex = i;
      bestItem = candidate;
    }
  }
  return bestIndex;
}

function mergeIssuesByRecency(
  results: readonly {
    projectId: string;
    startCursor: IssueCursor | undefined;
    issues: IssueItem[];
    hasMore: boolean;
  }[],
  limit: number,
) {
  const positions = results.map(() => 0);
  const items: Record<string, unknown>[] = [];
  const cursors = new Map<string, IssueCursor>();

  while (items.length < limit) {
    const index = pickNextIssueQueue(results, positions);
    if (index === -1) {
      break;
    }
    const item = results[index].issues[positions[index]];
    positions[index] += 1;
    items.push(item.issue);
    if (item.cursor !== undefined) {
      cursors.set(item.projectId, item.cursor);
    }
  }

  const nextCursors = new Map<string, IssueCursor>();
  let hasMore = false;
  for (const [index, r] of results.entries()) {
    const cursor = cursors.get(r.projectId) ?? r.startCursor;
    if (cursor !== undefined) {
      nextCursors.set(r.projectId, cursor);
    }
    if (positions[index] < r.issues.length || r.hasMore) {
      hasMore = true;
    }
  }
  return { items, hasMore, nextCursors };
}

function buildIssueItem(
  projectId: string,
  raw: Record<string, unknown>,
): IssueItem | undefined {
  const issue = buildIssueRecord(raw);
  if (issue.id.length === 0) {
    return undefined;
  }
  const fp = readScalarString(raw.fingerprint);
  const ts = readScalarString(raw.last_seen);
  const parsedTs = parseUtcTimestamp(ts);
  const cursor =
    fp && parsedTs ? { timestamp: ts, fingerprint: fp } : undefined;
  return {
    projectId,
    issue,
    cursor,
    sortMicros: parsedTs?.epochMicros ?? null,
  };
}

async function queryProjectIssues(
  context: DesktopPluginCodeActionContext,
  searchQuery: string,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { input, operation } = context;
  const params = readQueryParams(context);
  const projectIds = deduplicateProjectIds(readStringArray(input.projectIds));
  const cursors = decodeProjectCursorMap(
    input.cursor,
    "issue",
    "fingerprint",
    (timestamp, fingerprint) => ({ timestamp, fingerprint }),
  );
  if (projectIds.length === 0) {
    return emptyPage("issues");
  }

  const outcome = await runAcrossProjects(
    "issue",
    projectIds,
    cursors,
    async (projectId, cursor) => {
      const hogQL = buildIssuesHogQL({
        ...params,
        projectId,
        searchQuery,
        cursor,
      });
      const page = await fetchHogQLPage(params, projectId, hogQL, operation);
      const issues = page.rows
        .map((raw) => buildIssueItem(projectId, raw))
        .filter((item): item is IssueItem => item !== undefined);
      return { projectId, startCursor: cursor, issues, hasMore: page.hasMore };
    },
    operation,
  );

  const merged = mergeIssuesByRecency(outcome.fulfilled, params.limit);
  return finalizeQueryResult("issues", merged, outcome, projectIds.length);
}

export async function queryIssues(context: DesktopPluginCodeActionContext) {
  return queryProjectIssues(context, readString(context.input.query));
}

export async function listIssues(context: DesktopPluginCodeActionContext) {
  return queryProjectIssues(context, "");
}

function buildExceptionEntries(
  exceptionList: unknown,
  type: string | null,
  value: string | null,
) {
  const values = normalizeExceptionListEntries(exceptionList).map((item) => ({
    type: pickFirstString(item.type) ?? type,
    value: pickFirstString(item.value, item.message) ?? value,
    stacktrace: readOptionalRecord(item.stacktrace) ?? null,
    mechanism: readOptionalRecord(item.mechanism) ?? null,
  }));
  if (values.length === 0 && (type !== null || value !== null)) {
    values.push({ type, value, stacktrace: null, mechanism: null });
  }
  return values.length > 0 ? [{ type: "exception", data: { values } }] : [];
}

function buildEventRecord(row: Record<string, unknown>) {
  const eventId = pickFirstString(row.uuid, row.id) ?? "";
  const message = optStr(row.message);
  const environment = optStr(row.environment);
  const sessionId = optStr(row.session_id);
  const lib = optStr(row.lib);
  const browser = pickFirstString(row.browser);
  const os = pickFirstString(row.os);
  const personId = pickFirstString(row.person_id);
  const currentUrl = pickFirstString(row.current_url);

  const contexts: Record<string, unknown> = {
    ...(browser ? { browser: { name: browser } } : {}),
    ...(os ? { os: { name: os } } : {}),
    ...(sessionId ? { session: { session_id: sessionId } } : {}),
  };

  return {
    id: eventId,
    eventID: eventId,
    dateCreated: toIsoOrNull(row.timestamp),
    level: mapLevel(row.level),
    message,
    entries: buildExceptionEntries(
      row.exception_list,
      optStr(row.exception_type),
      message,
    ),
    tags: buildTags([
      ["environment", environment],
      ["session_id", sessionId],
      ["library", lib],
    ]),
    contexts,
    user: personId ? { id: personId } : null,
    request: currentUrl ? { url: currentUrl } : null,
    environment,
    release: null,
    serverName: null,
    transaction: null,
    platform: lib,
  };
}

function extractIssueFingerprint(issueId: string) {
  const idx = issueId.indexOf(":");
  if (idx < 0) {
    return { fingerprint: issueId };
  }
  const fingerprint = issueId.slice(idx + 1).trim();
  if (fingerprint.length === 0) {
    throw new Error("issueId must include a non-empty fingerprint.");
  }
  return { projectId: issueId.slice(0, idx), fingerprint };
}

export async function listIssueEvents(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { input, operation } = context;
  const params = readQueryParams(context);
  const issueId = requireString(input.issueId, "issueId");
  const cursors = decodeProjectCursorMap(
    input.cursor,
    "event",
    "uuid",
    (timestamp, uuid) => ({ timestamp, uuid }),
  );
  const { projectId: scopedProjectId, fingerprint } =
    extractIssueFingerprint(issueId);
  let projectIds = deduplicateProjectIds(readStringArray(input.projectIds));
  if (scopedProjectId !== undefined && scopedProjectId.length > 0) {
    projectIds = deduplicateProjectIds([scopedProjectId]);
  }
  if (projectIds.length === 0) {
    return emptyPage("events");
  }

  const outcome = await runAcrossProjects(
    "event",
    projectIds,
    cursors,
    async (projectId, cursor) => {
      const hogQL = buildEventsHogQL({ ...params, fingerprint, cursor });
      const page = await fetchHogQLPage(params, projectId, hogQL, operation);
      const events: ReturnType<typeof buildEventRecord>[] = [];
      let nextCursor: EventCursor | undefined;
      for (const raw of page.rows) {
        const ts = readScalarString(raw.timestamp);
        const uuid = readScalarString(raw.uuid);
        if (ts && uuid && parseUtcTimestamp(ts) !== undefined) {
          nextCursor = { timestamp: ts, uuid };
        }
        const event = buildEventRecord(raw);
        if (event.id.length > 0) {
          events.push(event);
        }
      }
      return {
        projectId,
        startCursor: cursor,
        events,
        nextCursor,
        hasMore: page.hasMore,
      };
    },
    operation,
  );

  const nextCursors = new Map<string, EventCursor>();
  for (const r of outcome.fulfilled) {
    const preserved = r.nextCursor ?? r.startCursor;
    if (preserved !== undefined) {
      nextCursors.set(r.projectId, preserved);
    }
  }
  const page = {
    items: outcome.fulfilled.flatMap((r) => r.events),
    hasMore: outcome.fulfilled.some((r) => r.hasMore),
    nextCursors,
  };
  return finalizeQueryResult("events", page, outcome, projectIds.length);
}
