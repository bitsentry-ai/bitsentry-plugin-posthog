# PostHog plugin

`@bitsentry/plugin-posthog` reads PostHog organizations, projects, issues and issue events. Its action ids, field keys and result fields are a contract with hosts and saved runbooks: add, never rename.

## Hard stops

- Query actions and `build_authorize_url` are `riskLevel: "read"`. Credential-minting OAuth POST actions (`exchange_code_for_token` and `refresh_token`) declare `riskLevel: "write"` per `@bitsentry/plugin-sdk` manifest safety rules and are never retried. Add any other write action only when a maintainer asks.
- Never call a real PostHog project unless asked. Tests in `src/plugin.spec.ts` stub `fetch`.
- Keep `accessToken`, `refreshToken`, `clientSecret` and `codeVerifier` out of logs, errors and summaries. Only the OAuth exchange and refresh actions return tokens, in `data`, for the host.
- Requests go only over HTTPS to a built-in PostHog host or one in `POSTHOG_ALLOWED_BASE_URLS` (preserving self-hosted subpaths). Redirects and cross-origin or out-of-prefix `next` pagination links are refused (`resolveSameOriginNextUrl`).
- Escape every HogQL string, LIKE pattern, or timestamp with `quoteHogQLString`, `escapeHogQLLikePattern`, or `quoteHogQLUtcDateTime64`; numbers are bounded integers before interpolation.

## Verify

CI (`ci.yml`, `knip.yml`):

```sh
pnpm install --frozen-lockfile && pnpm run format && pnpm run lint && pnpm run typecheck && pnpm test && pnpm run build && pnpm pack --dry-run && pnpm knip
```

## Commits and PRs

- `change-guardrails.yml` checks the PR title and every commit subject: lowercase `type(scope): description`, the description starting with `a-z` and using only `a-z`, `0-9`, spaces and `. ( ) / _ -`. Example: `fix(posthog): keep eu projects on the eu host`.
- Never push to `main`. Branch from the latest `origin/main` and open a draft PR only when asked. Body: `## Problem`, `## Change`, `## Verification`.
- Push a `v*` tag or run `release.yml` only when asked. Bump `version` in `package.json` and the `src/plugin.ts` descriptor together.
- No `Co-Authored-By` lines or AI attribution. Do not request reviewers or assign anyone.
