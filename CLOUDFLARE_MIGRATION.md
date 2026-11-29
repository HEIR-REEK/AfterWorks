# Cloudflare: removed

This app no longer deploys to Cloudflare Workers. The config, the build tooling and the dependencies
were deleted on 2026-11-29.

## Why

Workers Builds had been failing on **every** commit, at 0 seconds — before any build step ran — so no
change merged to `main` ever reached the live site. The site kept serving a build from before those
changes. `npm run cf:build` succeeded locally every time, which is why the failure looked like "a
known flaky check" for several pulls instead of what it was: **a deploy that never happened**.

The migration itself also carried permanent costs for no benefit at this stage:

- `lib/firestore-rest.ts` exists only because firebase-admin's gRPC transport cannot run in workerd.
- The email logo is bundled by `scripts/embed-email-logo.mjs` because `node:fs` is unavailable.
- `lib/cloud-benchmark.ts` and its tests measure workerd's CPU limits.

## What replaced it

Nothing app-specific: this is a standard Next.js app. `npm run build && npm run start` runs it on any
Node host (Render, Railway, Fly, a VPS — see `DEPLOYMENT.md`).

## What was kept, and why

`lib/geo-country.ts` still reads `CF-IPCountry`. That is **not** a Cloudflare dependency: the header
is one of five the resolver accepts (`X-Vercel-IP-Country`, `CloudFront-Viewer-Country`,
`X-Amz-Cf-Ipcountry`, `X-Geo-Country`), and a deployment with none of them falls back to the country
picker on the member's profile. Removing it would have degraded region detection for no gain.

The same is true of `TRUST_PROXY_HEADERS`, `cf-connecting-ip` in `lib/security-core.ts` and the
`Vary` list in `app/api/jobs/board/route.ts` — all generic proxy handling.

## If Cloudflare is ever wanted again

`git show cdca6f2:wrangler.jsonc` and `open-next.config.ts` still exist in history; restore them,
re-add `@opennextjs/cloudflare` and `wrangler`, and restore the `cf:*` scripts. The blocking issue to
solve first is the one that caused this: the Workers Build failed before running, so the build
command and root directory in the dashboard must be verified against the repo.
