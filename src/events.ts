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
  readOptionalRecord,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

import {
  addTag,
  buildEventsHogQL,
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
  pickFirstString,
  readApiBase,
  readScalarString,
  toAbortError,
} from "./http.js";
import type { ProjectQueryError } from "./issues.js";

export const DEFAULT_EVENTS_LIMIT = 50;
const MAX_EVENTS_LIMIT = 100;

type EventCursor = {
  timestamp: string;
  uuid: string;
};

type ExceptionEntryValue = {
  type: string | null;
  value: string | null;
  stacktrace: Record<string, unknown> | null;
  mechanism: Record<string, unknown> | null;
};

type ExceptionEntry = {
  type: "exception";
  data: {
    values: ExceptionEntryValue[];
  };
};

type EventRecord = {
  id: string;
  eventID: string;
  dateCreated: string | null;
  level: string;
  message: string | null;
  entries: ExceptionEntry[];
  tags: [string, string][];
  contexts: Record<string, unknown>;
  user: { id: string } | null;
  request: { url: string } | null;
  environment: string | null;
  release: null;
  serverName: null;
  transaction: null;
  platform: string | null;
};

type PerProjectEventsResult = {
  projectId: string;
  startCursor: EventCursor | undefined;
  events: EventRecord[];
  nextCursor: EventCursor | undefined;
  hasMore: boolean;
};

function extractIssueFingerprint(issueId: string): {
  projectId?: string;
  fingerprint: string;
} {
  const colonIndex = issueId.indexOf(":");
  if (colonIndex < 0) {
    return { fingerprint: issueId };
  }

  const projectId = issueId.slice(0, colonIndex);
  const fingerprint = issueId.slice(colonIndex + 1).trim();
  if (fingerprint.length === 0) {
    throw new Error("issueId must include a non-empty fingerprint.");
  }

  return {
    projectId,
    fingerprint,
  };
}

function buildExceptionEntries(
  exceptionList: unknown,
  fallbackType: string | null,
  fallbackValue: string | null,
): ExceptionEntry[] {
  const entries = normalizeExceptionListEntries(exceptionList);
  if (entries.length > 0) {
    return [
      {
        type: "exception",
        data: {
          values: entries.map((item) => ({
            type: pickFirstString(item.type) ?? fallbackType,
            value: pickFirstString(item.value, item.message) ?? fallbackValue,
            stacktrace: readOptionalRecord(item.stacktrace) ?? null,
            mechanism: readOptionalRecord(item.mechanism) ?? null,
          })),
        },
      },
    ];
  }

  if (fallbackType !== null || fallbackValue !== null) {
    return [
      {
        type: "exception",
        data: {
          values: [
            {
              type: fallbackType,
              value: fallbackValue,
              stacktrace: null,
              mechanism: null,
            },
          ],
        },
      },
    ];
  }

  return [];
}

function addNamedContext(
  contexts: Record<string, unknown>,
  name: string,
  value: string | null,
): void {
  if (value !== null) {
    contexts[name] = { name: value };
  }
}

function buildEventRecord(row: Record<string, unknown>): EventRecord {
  const eventId = pickFirstString(row.uuid, row.id) ?? "";
  const exceptionType = pickFirstString(row.exception_type);
  const message = pickFirstString(row.message);
  const environment = pickFirstString(row.environment);
  const sessionId = pickFirstString(row.session_id);
  const currentUrl = pickFirstString(row.current_url);
  const browser = pickFirstString(row.browser);
  const os = pickFirstString(row.os);
  const lib = pickFirstString(row.lib);
  const personId = pickFirstString(row.person_id);
  const contexts: Record<string, unknown> = {};
  addNamedContext(contexts, "browser", browser);
  addNamedContext(contexts, "os", os);
  if (sessionId !== null) {
    contexts.session = { session_id: sessionId };
  }

  const tags: [string, string][] = [];
  addTag(tags, "environment", environment);
  addTag(tags, "session_id", sessionId);
  addTag(tags, "library", lib);

  return {
    id: eventId,
    eventID: eventId,
    dateCreated: toIsoOrNull(row.timestamp),
    level: mapLevel(row.level),
    message,
    entries: buildExceptionEntries(row.exception_list, exceptionType, message),
    tags,
    contexts,
    user: personId === null ? null : { id: personId },
    request: currentUrl === null ? null : { url: currentUrl },
    environment,
    release: null,
    serverName: null,
    transaction: null,
    platform: lib,
  };
}

function parseEventCursorEntry(projectId: string, value: unknown): EventCursor {
  if (!isPlainRecord(value)) {
    throw new Error(
      `Invalid PostHog event pagination cursor for project "${projectId}".`,
    );
  }

  const timestamp = readString(value.timestamp);
  const uuid = readString(value.uuid);
  if (
    timestamp.length === 0 ||
    uuid.length === 0 ||
    parseUtcTimestamp(timestamp) === undefined
  ) {
    throw new Error(
      `Invalid PostHog event pagination cursor for project "${projectId}".`,
    );
  }

  return { timestamp, uuid };
}

function decodePerProjectEventCursor(
  cursor: unknown,
): Map<string, EventCursor> {
  const out = new Map<string, EventCursor>();
  const raw = readString(cursor);
  if (raw.length === 0) {
    return out;
  }

  const parsed = parseJsonSafely(raw, "PostHog event cursor");
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error("Invalid PostHog event pagination cursor.");
  }

  for (const [projectId, value] of Object.entries(parsed.value)) {
    out.set(projectId, parseEventCursorEntry(projectId, value));
  }
  return out;
}

function encodePerProjectEventCursor(
  cursors: ReadonlyMap<string, EventCursor>,
): string {
  return JSON.stringify(Object.fromEntries(cursors));
}

async function runEventsQuery(params: {
  accessToken: string;
  apiBase: string;
  projectId: string;
  fingerprint: string;
  since: string | undefined;
  until: string | undefined;
  limit: number;
  cursor: EventCursor | undefined;
  operation?: DesktopPluginOperationContext;
}): Promise<{
  events: EventRecord[];
  nextCursor: EventCursor | undefined;
  hasMore: boolean;
}> {
  const response = await runHogQLQuery({
    accessToken: params.accessToken,
    apiBase: params.apiBase,
    projectId: params.projectId,
    hogQL: buildEventsHogQL({
      fingerprint: params.fingerprint,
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
  let nextCursor: EventCursor | undefined;
  const events: EventRecord[] = [];

  for (const row of usableRows) {
    const raw = rowToObject(row, response.columns);
    const timestamp = readScalarString(raw.timestamp);
    const uuid = readScalarString(raw.uuid);
    if (
      timestamp.length > 0 &&
      uuid.length > 0 &&
      parseUtcTimestamp(timestamp) !== undefined
    ) {
      nextCursor = { timestamp, uuid };
    }
    const event = buildEventRecord(raw);
    if (event.id.length > 0) {
      events.push(event);
    }
  }

  return {
    events,
    nextCursor,
    hasMore: overFetched || response.hasMore,
  };
}

function throwAllEventQueriesFailed(
  projectErrors: readonly ProjectQueryError[],
  firstReason: unknown,
): never {
  if (projectErrors.length === 1 && firstReason instanceof Error) {
    throw firstReason;
  }

  const details = projectErrors
    .map((entry) => `${entry.projectId}: ${entry.error}`)
    .join("; ");
  throw new Error(`All PostHog project event queries failed: ${details}`);
}

function rethrowIfNonIsolatable(reason: unknown): void {
  if (isIsolatableProjectError(reason)) {
    return;
  }
  if (reason instanceof Error) {
    throw reason;
  }
  throw new Error(formatErrorReason(reason));
}

function collectEventQueryOutcomes(
  projectIds: readonly string[],
  settled: readonly PromiseSettledResult<PerProjectEventsResult>[],
  cursors: ReadonlyMap<string, EventCursor>,
) {
  const events: EventRecord[] = [];
  const nextCursors = new Map<string, EventCursor>();
  const projectErrors: ProjectQueryError[] = [];
  let hasMore = false;
  let fulfilledCount = 0;
  let firstFailureReason: unknown;

  for (const [index, outcome] of settled.entries()) {
    const projectId = projectIds.at(index);
    if (projectId === undefined) {
      continue;
    }
    if (outcome.status === "fulfilled") {
      fulfilledCount += 1;
      events.push(...outcome.value.events);
      hasMore = hasMore || outcome.value.hasMore;
      const preservedCursor =
        outcome.value.nextCursor ?? outcome.value.startCursor;
      if (preservedCursor !== undefined) {
        nextCursors.set(projectId, preservedCursor);
      }
      continue;
    }
    rethrowIfNonIsolatable(outcome.reason);
    firstFailureReason ??= outcome.reason;
    projectErrors.push({
      projectId,
      error: formatErrorReason(outcome.reason),
    });
    const startCursor = cursors.get(projectId);
    if (startCursor !== undefined) {
      nextCursors.set(projectId, startCursor);
    }
  }

  if (hasMore && events.length === 0 && nextCursors.size === 0) {
    hasMore = false;
  }

  return {
    events,
    nextCursors,
    projectErrors,
    hasMore,
    fulfilledCount,
    firstFailureReason,
  };
}

function formatEventsSummary(
  eventCount: number,
  failedCount: number,
  totalProjects: number,
): string {
  if (failedCount > 0) {
    return `Fetched ${String(eventCount)} PostHog events (${String(failedCount)} of ${String(totalProjects)} projects failed).`;
  }
  return `Fetched ${String(eventCount)} PostHog events.`;
}

export async function listIssueEvents(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const apiBase = readApiBase(auth);
  const issueId = requireString(input.issueId, "issueId");
  const limit = boundedInteger(
    input.limit,
    DEFAULT_EVENTS_LIMIT,
    MAX_EVENTS_LIMIT,
  );
  const cursors = decodePerProjectEventCursor(input.cursor);
  const since = validateOptionalTimestampFilter(input.since, "since");
  const until = validateOptionalTimestampFilter(input.until, "until");
  const { projectId: scopedProjectId, fingerprint } =
    extractIssueFingerprint(issueId);
  let projectIds = deduplicateProjectIds(readStringArray(input.projectIds));
  if (scopedProjectId !== undefined && scopedProjectId.length > 0) {
    projectIds = deduplicateProjectIds([scopedProjectId]);
  }

  if (projectIds.length === 0) {
    return pluginSuccess("Fetched 0 PostHog events.", {
      events: [],
      hasMore: false,
    });
  }

  const settled = await mapWithConcurrencySettled(
    projectIds,
    POSTHOG_PROJECT_QUERY_CONCURRENCY,
    async (projectId): Promise<PerProjectEventsResult> => {
      const startCursor = cursors.get(projectId);
      const result = await runEventsQuery({
        accessToken,
        apiBase,
        projectId,
        fingerprint,
        since,
        until,
        limit,
        cursor: startCursor,
        operation,
      });
      return { projectId, startCursor, ...result };
    },
    operation?.signal,
  );

  if (operation?.signal?.aborted === true) {
    throw toAbortError(operation.signal);
  }

  const collected = collectEventQueryOutcomes(projectIds, settled, cursors);
  if (collected.fulfilledCount === 0 && collected.projectErrors.length > 0) {
    throwAllEventQueriesFailed(
      collected.projectErrors,
      collected.firstFailureReason,
    );
  }

  let nextCursor: string | undefined;
  if (collected.hasMore) {
    nextCursor = encodePerProjectEventCursor(collected.nextCursors);
  }

  const data: Record<string, unknown> = {
    events: collected.events,
    hasMore: collected.hasMore,
    nextCursor,
  };
  if (collected.projectErrors.length > 0) {
    data.projectErrors = collected.projectErrors;
  }

  return pluginSuccess(
    formatEventsSummary(
      collected.events.length,
      collected.projectErrors.length,
      projectIds.length,
    ),
    data,
  );
}
