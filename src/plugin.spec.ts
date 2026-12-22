import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertPluginManifestSafety,
  desktopCodePluginSchema,
  toPluginDescriptor,
} from "@bitsentry/plugin-sdk";
import type { DesktopPluginCodeActionContext } from "@bitsentry/plugin-sdk";
import { DEFAULT_MAX_BODY_BYTES } from "@bitsentry/plugin-sdk/http";
import { readRecord, readString } from "@bitsentry/plugin-sdk/parsers";
import {
  createJsonResponse,
  createStubFetch,
  createTestActionContext,
  createTextResponse,
} from "@bitsentry/plugin-sdk/testing";

import {
  buildIssueWhereFilters,
  escapeHogQLLikePattern,
  mapLevel,
  rowToObject,
} from "./hogql.js";
import plugin from "./plugin.js";

const ISSUE_COLUMNS = [
  "fingerprint",
  "message",
  "exception_type",
  "level",
  "lib",
  "environment",
  "event_count",
  "user_count",
  "first_seen",
  "last_seen",
  "exception_list",
  "project_id",
];

const EVENT_COLUMNS = [
  "uuid",
  "timestamp",
  "message",
  "exception_type",
  "level",
  "exception_list",
  "environment",
  "session_id",
  "current_url",
  "browser",
  "os",
  "lib",
  "person_id",
];

function action(id: string) {
  const match = plugin.actions.find((candidate) => candidate.id === id);
  if (match === undefined) {
    throw new Error(`Missing PostHog plugin action: ${id}`);
  }
  return match;
}

function makeContext(
  input: Record<string, unknown>,
  overrides?: Partial<DesktopPluginCodeActionContext>,
): DesktopPluginCodeActionContext {
  return createTestActionContext({
    pluginId: plugin.id,
    actionId: "query_issues",
    auth: {
      accessToken: "phx_test_secret_token_123456",
      baseUrl: "https://eu.posthog.com",
    },
    input,
    ...overrides,
  });
}

function readHogQLFromBody(body: string | null): string {
  const parsed: unknown = JSON.parse(body ?? "{}");
  const queryObj = readRecord(readRecord(parsed).query);
  const query = readString(queryObj.query);
  if (query.length === 0) {
    throw new Error("Missing HogQL query in request body");
  }
  return query;
}

function readDataArray(data: unknown, key: string): Record<string, unknown>[] {
  const value = readRecord(data)[key];
  if (!Array.isArray(value)) {
    throw new Error(`Expected array at data.${key}`);
  }
  return value.map((item) => readRecord(item));
}

function decodeCursorJson(data: unknown): Record<string, unknown> {
  const cursor = readString(readRecord(data).nextCursor);
  if (cursor.length === 0) {
    throw new Error("Expected non-empty nextCursor");
  }
  return readRecord(JSON.parse(cursor));
}

function makeIssueRow(overrides: {
  fingerprint: string;
  projectId: string;
  lastSeen?: string | null;
  firstSeen?: string | null;
  level?: string;
  message?: string;
  exceptionType?: string;
}): unknown[] {
  let firstSeen: string | null = "2026-05-12T04:31:56.740Z";
  if (overrides.firstSeen !== undefined) {
    firstSeen = overrides.firstSeen;
  }

  let lastSeen: string | null = "2026-05-12T04:55:40.560Z";
  if (overrides.lastSeen !== undefined) {
    lastSeen = overrides.lastSeen;
  }

  return [
    overrides.fingerprint,
    overrides.message ?? "SMTP 550 mailbox full",
    overrides.exceptionType ?? "EmailDeliveryError",
    overrides.level ?? "error",
    "python",
    "prod",
    19,
    16,
    firstSeen,
    lastSeen,
    null,
    overrides.projectId,
  ];
}

function makeEventRow(overrides: {
  uuid: string;
  timestamp?: string | null;
  level?: string;
}): unknown[] {
  let timestamp: string | null = "2026-05-12T04:55:40.560Z";
  if (overrides.timestamp !== undefined) {
    timestamp = overrides.timestamp;
  }

  return [
    overrides.uuid,
    timestamp,
    "SMTP 550 mailbox full",
    "EmailDeliveryError",
    overrides.level ?? "error",
    null,
    "prod",
    "sess-1",
    "https://app.example.com/checkout",
    "Chrome",
    "macOS",
    "python",
    "person-1",
  ];
}

describe("PostHog plugin package", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("satisfies plugin-sdk 0.2.0 schema and manifest safety invariants", () => {
    const parsed = desktopCodePluginSchema.parse(plugin);
    const descriptor = toPluginDescriptor(parsed);
    expect(() => {
      assertPluginManifestSafety(descriptor);
    }).not.toThrow();

    expect(action("exchange_code_for_token").riskLevel).toBe("write");
    expect(action("refresh_token").riskLevel).toBe("write");
    expect(action("build_authorize_url").riskLevel).toBe("read");
    expect(action("query_issues").riskLevel).toBe("read");
    expect(action("list_issue_events").riskLevel).toBe("read");
  });

  it("executes query_issues through plugin-owned HogQL", async () => {
    const stubFetch = createStubFetch([
      {
        status: 200,
        json: {
          columns: ISSUE_COLUMNS,
          results: [
            makeIssueRow({
              fingerprint: "fp-1",
              projectId: "177710",
            }),
          ],
        },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    const result = await action("query_issues").execute(
      makeContext({
        orgSlug: "org-1",
        projectIds: ["177710"],
        query: "mailbox",
        limit: 2,
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      status: 200,
      data: {
        hasMore: false,
        issues: [
          {
            id: "177710:fp-1",
            title: "EmailDeliveryError: SMTP 550 mailbox full",
            projectIdentifier: "177710",
            environment: "prod",
          },
        ],
      },
    });

    const call = stubFetch.calls[0];
    expect(call.url).toBe("https://eu.posthog.com/api/projects/177710/query/");
    expect(call.headers.get("authorization")).toBe(
      "Bearer phx_test_secret_token_123456",
    );
    expect(call.headers.get("content-type")).toBe("application/json");
    expect(call.redirect).toBe("error");
    expect(readHogQLFromBody(call.body)).not.toContain("OFFSET");
  });

  it("uses keyset cursors for subsequent issue pages", async () => {
    const stubFetch = createStubFetch([
      {
        status: 200,
        json: {
          columns: ISSUE_COLUMNS,
          results: [],
        },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await action("query_issues").execute(
      makeContext({
        projectIds: ["177710"],
        cursor: JSON.stringify({
          "177710": {
            timestamp: "2026-05-12T04:55:40.560Z",
            fingerprint: "fp-1",
          },
        }),
      }),
    );

    const query = readHogQLFromBody(stubFetch.calls[0].body);
    expect(query).toContain("last_seen < toDateTime64");
    expect(query).toContain("properties.$exception_fingerprint >");
    expect(query).not.toContain("OFFSET");
  });

  it("preserves startCursor instead of advancing to lastRawCursor when consumed === 0", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-a/")) {
        return createJsonResponse({
          columns: ISSUE_COLUMNS,
          results: [
            makeIssueRow({
              fingerprint: "a-1",
              projectId: "proj-a",
              lastSeen: "2026-05-12T10:00:00.000Z",
            }),
            makeIssueRow({
              fingerprint: "a-2",
              projectId: "proj-a",
              lastSeen: "2026-05-12T09:00:00.000Z",
            }),
          ],
        });
      }
      return createJsonResponse({
        columns: ISSUE_COLUMNS,
        results: [
          makeIssueRow({
            fingerprint: "b-1",
            projectId: "proj-b",
            lastSeen: "2026-05-12T11:00:00.000Z",
          }),
          makeIssueRow({
            fingerprint: "b-2",
            projectId: "proj-b",
            lastSeen: "2026-05-12T10:30:00.000Z",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const startCursorA = {
      timestamp: "2026-05-12T12:00:00.000Z",
      fingerprint: "a-0",
    };

    const pageWithStartCursor = await action("query_issues").execute(
      makeContext({
        projectIds: ["proj-a", "proj-b"],
        limit: 2,
        cursor: JSON.stringify({ "proj-a": startCursorA }),
      }),
    );

    expect(pageWithStartCursor.ok).toBe(true);
    const issues = readDataArray(pageWithStartCursor.data, "issues");
    expect(issues.map((issue) => issue.id)).toEqual([
      "proj-b:b-1",
      "proj-b:b-2",
    ]);
    expect(readRecord(pageWithStartCursor.data).hasMore).toBe(true);
    const decodedNext = decodeCursorJson(pageWithStartCursor.data);
    expect(decodedNext["proj-a"]).toEqual(startCursorA);
    expect(decodedNext["proj-b"]).toEqual({
      timestamp: "2026-05-12T10:30:00.000Z",
      fingerprint: "b-2",
    });

    const pageWithoutStartCursor = await action("query_issues").execute(
      makeContext({
        projectIds: ["proj-a", "proj-b"],
        limit: 2,
      }),
    );
    const decodedNoStart = decodeCursorJson(pageWithoutStartCursor.data);
    expect(decodedNoStart["proj-a"]).toBeUndefined();
    expect(decodedNoStart["proj-b"]).toEqual({
      timestamp: "2026-05-12T10:30:00.000Z",
      fingerprint: "b-2",
    });
  });

  it("preserves project cursor when an issue page returns zero rows while another project has more", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-a/")) {
        return createJsonResponse({
          columns: ISSUE_COLUMNS,
          results: [],
        });
      }
      return createJsonResponse({
        columns: ISSUE_COLUMNS,
        results: [
          makeIssueRow({
            fingerprint: "b-1",
            projectId: "proj-b",
            lastSeen: "2026-05-12T11:00:00.000Z",
          }),
          makeIssueRow({
            fingerprint: "b-2",
            projectId: "proj-b",
            lastSeen: "2026-05-12T10:00:00.000Z",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const cursorA = {
      timestamp: "2026-05-12T08:00:00.000Z",
      fingerprint: "a-last",
    };

    const result = await action("query_issues").execute(
      makeContext({
        projectIds: ["proj-a", "proj-b"],
        limit: 1,
        cursor: JSON.stringify({ "proj-a": cursorA }),
      }),
    );

    expect(readRecord(result.data).hasMore).toBe(true);
    expect(decodeCursorJson(result.data)).toMatchObject({
      "proj-a": cursorA,
      "proj-b": {
        timestamp: "2026-05-12T11:00:00.000Z",
        fingerprint: "b-1",
      },
    });
  });

  it("preserves project cursors when list_issue_events returns zero rows for one project", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-a/")) {
        return createJsonResponse({
          columns: EVENT_COLUMNS,
          results: [],
        });
      }
      return createJsonResponse({
        columns: EVENT_COLUMNS,
        results: [
          makeEventRow({
            uuid: "ev-b-1",
            timestamp: "2026-05-12T11:00:00.000Z",
          }),
          makeEventRow({
            uuid: "ev-b-2",
            timestamp: "2026-05-12T10:00:00.000Z",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const cursorA = {
      timestamp: "2026-05-12T08:00:00.000Z",
      uuid: "ev-a-last",
    };

    const result = await action("list_issue_events").execute(
      makeContext(
        {
          issueId: "fp-shared",
          projectIds: ["proj-a", "proj-b"],
          limit: 1,
          cursor: JSON.stringify({ "proj-a": cursorA }),
        },
        { actionId: "list_issue_events" },
      ),
    );

    expect(result.ok).toBe(true);
    const events = readDataArray(result.data, "events");
    expect(events.map((event) => event.id)).toEqual(["ev-b-1"]);
    expect(readRecord(result.data).hasMore).toBe(true);
    expect(decodeCursorJson(result.data)).toEqual({
      "proj-a": cursorA,
      "proj-b": {
        timestamp: "2026-05-12T11:00:00.000Z",
        uuid: "ev-b-1",
      },
    });
  });

  it("isolates per-project 403 errors so sibling projects still succeed", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-forbidden/")) {
        return createJsonResponse(
          { detail: "You do not have permission to access this project." },
          403,
        );
      }
      return createJsonResponse({
        columns: ISSUE_COLUMNS,
        results: [
          makeIssueRow({
            fingerprint: "fp-ok",
            projectId: "proj-ok",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const result = await action("query_issues").execute(
      makeContext({
        projectIds: ["proj-forbidden", "proj-ok"],
        limit: 5,
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      status: 200,
      summary: "Fetched 1 PostHog issues (1 of 2 projects failed).",
      data: {
        hasMore: false,
        issues: [{ id: "proj-ok:fp-ok" }],
        projectErrors: [
          {
            projectId: "proj-forbidden",
            error:
              "PostHog API 403: You do not have permission to access this project.",
          },
        ],
      },
    });
  });

  it("surfaces real PostHog error messages when all project queries fail", async () => {
    const stubFetch = createStubFetch([
      {
        status: 401,
        json: { detail: "Invalid personal API key." },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await expect(
      action("query_issues").execute(makeContext({ projectIds: ["177710"] })),
    ).rejects.toThrow("PostHog API 401: Invalid personal API key.");
  });

  it("does not retry OAuth exchange_code_for_token or refresh_token on 429 or 5xx", async () => {
    const exchangeFetch = createStubFetch([
      {
        status: 503,
        json: { error_description: "Upstream temporary outage" },
      },
    ]);
    vi.stubGlobal("fetch", exchangeFetch);

    await expect(
      action("exchange_code_for_token").execute(
        makeContext(
          {
            clientId: "client-1",
            clientSecret: "super-secret-value",
            code: "one-time-auth-code",
            redirectUri: "http://127.0.0.1:48174/oauth/posthog/callback",
            codeVerifier: "pkce-verifier-secret",
          },
          { actionId: "exchange_code_for_token" },
        ),
      ),
    ).rejects.toThrow("PostHog API 503: Upstream temporary outage");
    expect(exchangeFetch.calls).toHaveLength(1);

    const refreshFetch = createStubFetch([
      {
        status: 429,
        headers: { "retry-after": "1" },
        json: { error_description: "Rate limited" },
      },
    ]);
    vi.stubGlobal("fetch", refreshFetch);

    await expect(
      action("refresh_token").execute(
        makeContext(
          {
            clientId: "client-1",
            clientSecret: "super-secret-value",
            refreshToken: "rotating-refresh-token",
          },
          { actionId: "refresh_token" },
        ),
      ),
    ).rejects.toThrow("PostHog API 429: Rate limited");
    expect(refreshFetch.calls).toHaveLength(1);
  });

  it("returns null instead of fabricating current timestamps when timestamps are missing", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-missing/")) {
        return createJsonResponse({
          columns: ISSUE_COLUMNS,
          results: [
            makeIssueRow({
              fingerprint: "fp-missing-ts",
              projectId: "proj-missing",
              firstSeen: null,
              lastSeen: null,
            }),
          ],
        });
      }
      if (call.url.includes("/projects/proj-real/")) {
        return createJsonResponse({
          columns: ISSUE_COLUMNS,
          results: [
            makeIssueRow({
              fingerprint: "fp-real-ts",
              projectId: "proj-real",
              firstSeen: "2026-05-01T00:00:00.000Z",
              lastSeen: "2026-05-02T00:00:00.000Z",
            }),
          ],
        });
      }
      return createJsonResponse({
        columns: EVENT_COLUMNS,
        results: [
          makeEventRow({
            uuid: "ev-missing-ts",
            timestamp: null,
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const issueResult = await action("query_issues").execute(
      makeContext({ projectIds: ["proj-missing", "proj-real"], limit: 5 }),
    );
    const issues = readDataArray(issueResult.data, "issues");

    expect(issues.map((item) => item.fingerprint)).toEqual([
      "fp-real-ts",
      "fp-missing-ts",
    ]);
    expect(issues[1]).toMatchObject({
      fingerprint: "fp-missing-ts",
      firstSeen: null,
      lastSeen: null,
    });

    const eventResult = await action("list_issue_events").execute(
      makeContext(
        { issueId: "177710:fp-missing-ts", limit: 5 },
        { actionId: "list_issue_events" },
      ),
    );
    const events = readDataArray(eventResult.data, "events");
    expect(events[0]).toMatchObject({
      id: "ev-missing-ts",
      dateCreated: null,
    });
  });

  it("preserves URL subpaths for self-hosted PostHog instances across API and OAuth actions", async () => {
    vi.stubEnv(
      "POSTHOG_ALLOWED_BASE_URLS",
      "https://self-hosted.posthog.internal/posthog",
    );
    const stubFetch = createStubFetch([
      {
        status: 200,
        json: { columns: ISSUE_COLUMNS, results: [] },
      },
      {
        status: 200,
        json: { access_token: "phx_oauth_token" },
      },
      {
        status: 200,
        json: {
          results: [{ id: 1, name: "Org" }],
          next: "https://self-hosted.posthog.internal/other-app/api/organizations/?page=2",
        },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    const selfHostedAuth = {
      accessToken: "phx_test_secret_token_123456",
      baseUrl: "https://self-hosted.posthog.internal/posthog/",
    };

    const authorizeResult = await action("build_authorize_url").execute(
      makeContext(
        {
          clientId: "cid",
          redirectUri: "http://127.0.0.1:48174/oauth/posthog/callback",
          scopes: ["query:read"],
          state: "state-1",
          codeChallenge: "challenge-1",
        },
        { actionId: "build_authorize_url", auth: selfHostedAuth },
      ),
    );
    expect(readString(readRecord(authorizeResult.data).authUrl)).toMatch(
      /^https:\/\/self-hosted\.posthog\.internal\/posthog\/oauth\/authorize\/\?/,
    );

    await action("query_issues").execute(
      makeContext({ projectIds: ["177710"] }, { auth: selfHostedAuth }),
    );
    expect(stubFetch.calls[0].url).toBe(
      "https://self-hosted.posthog.internal/posthog/api/projects/177710/query/",
    );

    await action("exchange_code_for_token").execute(
      makeContext(
        {
          clientId: "cid",
          code: "code-1",
          redirectUri: "http://127.0.0.1:48174/oauth/posthog/callback",
          codeVerifier: "verifier-1",
        },
        { actionId: "exchange_code_for_token", auth: selfHostedAuth },
      ),
    );
    expect(stubFetch.calls[1].url).toBe(
      "https://self-hosted.posthog.internal/posthog/oauth/token/",
    );

    await expect(
      action("list_organizations").execute(
        makeContext(
          {},
          { actionId: "list_organizations", auth: selfHostedAuth },
        ),
      ),
    ).rejects.toThrow("outside the configured base path");
  });

  it("maps exception levels safely without prototype lookups", () => {
    expect(mapLevel("constructor")).toBe("error");
    expect(mapLevel("__proto__")).toBe("error");
    expect(mapLevel("toString")).toBe("error");
    expect(mapLevel("critical")).toBe("fatal");
    expect(mapLevel("WARN")).toBe("warning");
    expect(mapLevel("log")).toBe("info");
    expect(mapLevel("debug")).toBe("debug");
  });

  it("escapes HogQL LIKE wildcards and does not strip Markdown code fences from search input", async () => {
    expect(escapeHogQLLikePattern("50%_done\\ok")).toBe("50\\%\\_done\\\\ok");

    const filters = buildIssueWhereFilters("```sql\n50%_foo\n```");
    expect(filters[2]).toContain("ILIKE '%```sql\n50\\\\%\\\\_foo\n```%'");

    const stubFetch = createStubFetch([
      {
        status: 200,
        json: { columns: ISSUE_COLUMNS, results: [] },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await action("query_issues").execute(
      makeContext({
        projectIds: ["177710"],
        query: "`50%_error`",
      }),
    );

    const query = readHogQLFromBody(stubFetch.calls[0].body);
    expect(query).toContain("ILIKE '%`50\\\\%\\\\_error`%'");
  });

  it("fails loudly on malformed JSON, HTML 200 responses, oversized bodies, and unexpected shapes", async () => {
    const stubFetch = createStubFetch([
      createTextResponse("<html><body>Login</body></html>", 200, {
        "content-type": "text/html",
      }),
      createTextResponse("{invalid json", 200, {
        "content-type": "application/json",
      }),
      createTextResponse("x", 200, {
        "content-length": String(DEFAULT_MAX_BODY_BYTES + 1),
      }),
      createJsonResponse({ results: "not-an-array" }, 200),
      createJsonResponse({ columns: ["fingerprint", 123], results: [] }, 200),
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await expect(
      action("get_project").execute(
        makeContext({ projectId: "177710" }, { actionId: "get_project" }),
      ),
    ).rejects.toThrow("returned HTML instead of JSON");

    await expect(
      action("get_project").execute(
        makeContext({ projectId: "177710" }, { actionId: "get_project" }),
      ),
    ).rejects.toThrow("returned invalid JSON");

    await expect(
      action("get_project").execute(
        makeContext({ projectId: "177710" }, { actionId: "get_project" }),
      ),
    ).rejects.toThrow("exceeded maximum allowed size");

    await expect(
      action("list_projects").execute(
        makeContext({}, { actionId: "list_projects" }),
      ),
    ).rejects.toThrow("unexpected paginated response shape");

    await expect(
      action("query_issues").execute(makeContext({ projectIds: ["177710"] })),
    ).rejects.toThrow("unexpected response shape");
  });

  it("honors HTTP-date Retry-After headers on retryable requests", async () => {
    const retryAt = new Date(Date.now() + 20).toUTCString();
    const stubFetch = createStubFetch([
      {
        status: 429,
        headers: { "retry-after": retryAt },
        json: { detail: "Too many requests" },
      },
      {
        status: 200,
        json: { id: 177710, name: "Production", organization: "org-1" },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    const result = await action("get_project").execute(
      makeContext({ projectId: "177710" }, { actionId: "get_project" }),
    );

    expect(result).toMatchObject({
      ok: true,
      status: 200,
      data: {
        id: "177710",
        slug: "177710",
        name: "Production",
        organizationId: "org-1",
      },
    });
    expect(stubFetch.calls).toHaveLength(2);
  });

  it("aborts an in-flight HogQL request when the parent operation is cancelled", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: string, request?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          requestSignal = request?.signal ?? undefined;
          requestSignal?.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = action("query_issues").execute(
      makeContext(
        { projectIds: ["177710"] },
        { operation: { signal: controller.signal } },
      ),
    );

    await vi.waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    controller.abort();

    await expect(result).rejects.toThrow();
    expect(requestSignal?.aborted).toBe(true);
  });

  it("bounds concurrent per-project HogQL queries", async () => {
    let activeRequests = 0;
    let peakRequests = 0;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          activeRequests += 1;
          peakRequests = Math.max(peakRequests, activeRequests);
          setTimeout(() => {
            activeRequests -= 1;
            resolve(createJsonResponse({ columns: [], results: [] }));
          }, 5);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      action("query_issues").execute(
        makeContext({ projectIds: ["one", "two", "three", "four"], limit: 1 }),
      ),
    ).resolves.toMatchObject({ ok: true, status: 200 });

    expect(peakRequests).toBeLessThanOrEqual(3);
  });

  it("rejects unallowlisted custom PostHog origins", async () => {
    await expect(
      action("query_issues").execute(
        makeContext(
          { orgSlug: "org-1", projectIds: ["177710"] },
          {
            auth: {
              accessToken: "phx-token",
              baseUrl: "https://self-hosted.posthog.internal",
            },
          },
        ),
      ),
    ).rejects.toThrow(
      'PostHog base URL "self-hosted.posthog.internal" is not in the allowlist',
    );
  });

  it("allows self-hosted PostHog origins from the env allowlist", async () => {
    vi.stubEnv(
      "POSTHOG_ALLOWED_BASE_URLS",
      "https://self-hosted.posthog.internal",
    );
    const stubFetch = createStubFetch([
      {
        status: 200,
        json: { columns: ISSUE_COLUMNS, results: [] },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await expect(
      action("query_issues").execute(
        makeContext(
          { orgSlug: "org-1", projectIds: ["177710"] },
          {
            auth: {
              accessToken: "phx-token",
              baseUrl: "https://self-hosted.posthog.internal",
            },
          },
        ),
      ),
    ).resolves.toMatchObject({ ok: true, status: 200 });

    expect(stubFetch.calls[0].url).toBe(
      "https://self-hosted.posthog.internal/api/projects/177710/query/",
    );
  });

  it("preserves ClickHouse byte order for mixed-case fingerprints at tied timestamps", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-a/")) {
        return createJsonResponse({
          columns: ISSUE_COLUMNS,
          results: [
            makeIssueRow({
              fingerprint: "Zeta",
              projectId: "proj-a",
              lastSeen: "2026-05-12T10:00:00.000Z",
            }),
            makeIssueRow({
              fingerprint: "alpha",
              projectId: "proj-a",
              lastSeen: "2026-05-12T10:00:00.000Z",
            }),
          ],
        });
      }
      return createJsonResponse({
        columns: ISSUE_COLUMNS,
        results: [
          makeIssueRow({
            fingerprint: "b-1",
            projectId: "proj-b",
            lastSeen: "2026-05-12T11:00:00.000Z",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const result = await action("query_issues").execute(
      makeContext({ projectIds: ["proj-a", "proj-b"], limit: 2 }),
    );
    const issues = readDataArray(result.data, "issues");
    expect(issues.map((issue) => issue.id)).toEqual([
      "proj-b:b-1",
      "proj-a:Zeta",
    ]);
    expect(decodeCursorJson(result.data)).toMatchObject({
      "proj-a": {
        timestamp: "2026-05-12T10:00:00.000Z",
        fingerprint: "Zeta",
      },
    });
  });

  it("preserves microsecond cursor precision and treats offset-less ClickHouse timestamps as UTC", async () => {
    const stubFetch = createStubFetch([
      {
        status: 200,
        json: {
          columns: EVENT_COLUMNS,
          results: [
            makeEventRow({
              uuid: "ev-1",
              timestamp: "2026-05-12 04:55:40.560789",
            }),
          ],
        },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    const result = await action("list_issue_events").execute(
      makeContext(
        {
          issueId: "177710:fp-1",
          cursor: JSON.stringify({
            "177710": {
              timestamp: "2026-05-12 04:55:40.560789",
              uuid: "ev-0",
            },
          }),
        },
        { actionId: "list_issue_events" },
      ),
    );

    const query = readHogQLFromBody(stubFetch.calls[0].body);
    expect(query).toContain(
      "toDateTime64('2026-05-12 04:55:40.560789', 6, 'UTC')",
    );
    const events = readDataArray(result.data, "events");
    expect(events[0].dateCreated).toBe("2026-05-12T04:55:40.560Z");
  });

  it("throws on transient 5xx project failures instead of returning partial ok: true", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-down/")) {
        return createJsonResponse({ detail: "Temporary outage" }, 500);
      }
      return createJsonResponse({
        columns: ISSUE_COLUMNS,
        results: [
          makeIssueRow({
            fingerprint: "fp-ok",
            projectId: "proj-ok",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    await expect(
      action("query_issues").execute(
        makeContext({
          projectIds: ["proj-down", "proj-ok"],
          limit: 5,
        }),
      ),
    ).rejects.toThrow("PostHog API 500: Temporary outage");
  });

  it("preserves a 403 project's startCursor while sibling projects paginate", async () => {
    const stubFetch = createStubFetch((call) => {
      if (call.url.includes("/projects/proj-forbidden/")) {
        return createJsonResponse({ detail: "Forbidden" }, 403);
      }
      return createJsonResponse({
        columns: ISSUE_COLUMNS,
        results: [
          makeIssueRow({
            fingerprint: "ok-1",
            projectId: "proj-ok",
            lastSeen: "2026-05-12T11:00:00.000Z",
          }),
          makeIssueRow({
            fingerprint: "ok-2",
            projectId: "proj-ok",
            lastSeen: "2026-05-12T10:00:00.000Z",
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", stubFetch);

    const startCursor = {
      timestamp: "2026-05-12T09:00:00.000Z",
      fingerprint: "prev-fp",
    };

    const result = await action("query_issues").execute(
      makeContext({
        projectIds: ["proj-forbidden", "proj-ok"],
        limit: 1,
        cursor: JSON.stringify({ "proj-forbidden": startCursor }),
      }),
    );

    expect(result.ok).toBe(true);
    expect(decodeCursorJson(result.data)).toMatchObject({
      "proj-forbidden": startCursor,
      "proj-ok": {
        timestamp: "2026-05-12T11:00:00.000Z",
        fingerprint: "ok-1",
      },
    });
  });

  it("rejects cross-origin, credentialed, encoded-traversal, looping, and 3xx pagination responses", async () => {
    vi.stubEnv(
      "POSTHOG_ALLOWED_BASE_URLS",
      "https://self-hosted.posthog.internal/posthog",
    );
    const auth = {
      accessToken: "phx_test_secret_token_123456",
      baseUrl: "https://self-hosted.posthog.internal/posthog",
    };

    const stubFetch = createStubFetch([
      createJsonResponse({
        results: [],
        next: "https://evil.example/posthog/api/organizations/?page=2",
      }),
      createJsonResponse({
        results: [],
        next: "https://user:pass@self-hosted.posthog.internal/posthog/api/organizations/?page=2",
      }),
      createJsonResponse({
        results: [],
        next: "https://self-hosted.posthog.internal/posthog/%2e%2e/admin/tokens",
      }),
      createJsonResponse({
        results: [],
        next: "https://self-hosted.posthog.internal/posthog/api/org%2fadmin",
      }),
      createJsonResponse({
        results: [],
        next: "https://self-hosted.posthog.internal/posthog/api/organizations/",
      }),
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      }),
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations", auth }),
      ),
    ).rejects.toThrow("cross-origin");

    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations", auth }),
      ),
    ).rejects.toThrow("embedded credentials");

    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations", auth }),
      ),
    ).rejects.toThrow("outside the configured base path");

    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations", auth }),
      ),
    ).rejects.toThrow("encoded path traversal");

    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations", auth }),
      ),
    ).rejects.toThrow("repeated pagination URL");

    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations", auth }),
      ),
    ).rejects.toThrow("redirects are not allowed");
  });

  it("redacts OAuth secrets echoed in PostHog error responses", async () => {
    const stubFetch = createStubFetch([
      {
        status: 400,
        json: {
          error_description:
            "Rejected code=secret-auth-code verifier=secret-pkce-verifier secret=secret-client-val",
        },
      },
    ]);
    vi.stubGlobal("fetch", stubFetch);

    let thrownMessage = "";
    try {
      await action("exchange_code_for_token").execute(
        makeContext(
          {
            clientId: "client-1",
            clientSecret: "secret-client-val",
            code: "secret-auth-code",
            redirectUri: "http://127.0.0.1:48174/oauth/posthog/callback",
            codeVerifier: "secret-pkce-verifier",
          },
          { actionId: "exchange_code_for_token" },
        ),
      );
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error);
    }

    expect(thrownMessage).toContain("PostHog API 400:");
    expect(thrownMessage).not.toContain("secret-auth-code");
    expect(thrownMessage).not.toContain("secret-pkce-verifier");
    expect(thrownMessage).not.toContain("secret-client-val");
  });

  it("never repeats an answer that is not a PostHog error", async () => {
    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createTextResponse("Denied: client_id=client-1&scope=all", 401),
        createTextResponse("Denied: GET /api/organizations/", 401),
      ]),
    );

    await expect(
      action("refresh_token").execute(
        makeContext(
          { clientId: "client-1", refreshToken: "refresh-token-value" },
          { actionId: "refresh_token" },
        ),
      ),
    ).rejects.toThrow(/^PostHog API 401: Unknown PostHog API error$/);
    await expect(
      action("list_organizations").execute(
        makeContext({}, { actionId: "list_organizations" }),
      ),
    ).rejects.toThrow(/^PostHog API 401: Unknown PostHog API error$/);
  });

  it("never shows an access token that has a line break in it", async () => {
    await expect(
      action("list_organizations").execute(
        makeContext(
          {},
          {
            actionId: "list_organizations",
            auth: { accessToken: "wrapped-key\n998877" },
          },
        ),
      ),
    ).rejects.toThrow(/^(?!.*998877).*\[REDACTED\]/s);
  });

  it("validates cursors, timestamps, projectIds, and issueIds upfront before firing HTTP requests", async () => {
    const stubFetch = createStubFetch([
      createJsonResponse({ columns: ISSUE_COLUMNS, results: [] }),
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await expect(
      action("query_issues").execute(
        makeContext({ projectIds: ["proj-a"], cursor: "{not-json" }),
      ),
    ).rejects.toThrow("Invalid PostHog issue pagination cursor");

    await expect(
      action("query_issues").execute(
        makeContext({
          projectIds: ["proj-a", "proj-b"],
          cursor: JSON.stringify({
            "proj-a": { timestamp: "not-a-date", fingerprint: "fp-1" },
          }),
        }),
      ),
    ).rejects.toThrow(
      'Invalid PostHog issue pagination cursor for project "proj-a"',
    );

    await expect(
      action("list_issues").execute(
        makeContext({ projectIds: ["proj-a"], since: 12345 }),
      ),
    ).rejects.toThrow("Invalid PostHog since timestamp filter");

    await expect(
      action("list_issue_events").execute(
        makeContext({ issueId: "177710:" }, { actionId: "list_issue_events" }),
      ),
    ).rejects.toThrow("non-empty fingerprint");

    await expect(
      action("get_project").execute(
        makeContext({ projectId: ".." }, { actionId: "get_project" }),
      ),
    ).rejects.toThrow('Invalid PostHog projectId: ".."');

    expect(stubFetch.calls).toHaveLength(0);
  });

  it("deduplicates projectIds, keeps US/EU working despite malformed env entries, and guards rowToObject against __proto__", async () => {
    vi.stubEnv(
      "POSTHOG_ALLOWED_BASE_URLS",
      "not a valid url, https://ok.example",
    );
    const stubFetch = createStubFetch([
      createJsonResponse({ columns: ISSUE_COLUMNS, results: [] }),
    ]);
    vi.stubGlobal("fetch", stubFetch);

    await action("query_issues").execute(
      makeContext({ projectIds: ["177710", "177710"] }),
    );
    expect(stubFetch.calls).toHaveLength(1);

    const row = rowToObject(
      [{ polluted: true }, "fp-1"],
      ["__proto__", "fingerprint"],
    );
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(row.fingerprint).toBe("fp-1");
  });
});
