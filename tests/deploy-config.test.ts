import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

/**
 * The deploy is now Render, and these are the four things that were wrong in the last hosting setup.
 *
 * Cloudflare's build failed before running on every commit, so merged changes never shipped; the copy
 * on the live site was months behind what the repo said. These assertions are the cheap version of
 * noticing that: the build command, the start command, the static-file copy and the health check are
 * all pinned, and the config has to agree with `package.json`.
 */

const yaml = readFileSync('render.yaml', 'utf8')
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
const startScript = readFileSync('scripts/start-standalone.mjs', 'utf8')

test('the start command runs the standalone server, and that script exists', () => {
  assert.equal(pkg.scripts['start:render'], 'node scripts/start-standalone.mjs')
  assert.match(startScript, /\.next\/standalone\/server\.js/, 'it starts the traced server')
})

test('the standalone build is what gets built — not the default output', () => {
  // `NEXT_OUTPUT_STANDALONE=1` is what makes `next build` emit `.next/standalone` at all.
  assert.match(yaml, /NEXT_OUTPUT_STANDALONE/, 'the blueprint sets standalone output')
  assert.match(yaml, /buildCommand:.*npm run build/, 'and builds with the same command CI runs')
  const plan = readFileSync('next.config.js', 'utf8')
  assert.match(plan, /NEXT_OUTPUT_STANDALONE/, 'next.config.js honours it')
})

test('the static files are copied into the standalone tree, or the site has no CSS', () => {
  // next build does not copy these; forgetting it is a deploy that renders unstyled HTML.
  assert.match(startScript, /join\(root, 'public'\)/, 'public/ is copied')
  assert.match(startScript, /\.next', 'static'\)/, '.next/static is copied')
  const docker = readFileSync('Dockerfile', 'utf8')
  assert.match(docker, /\.next\/static/, 'and the image carries it too')
  assert.match(docker, /\/app\/public/, 'with public/')
})

test('the health check points at the honest endpoint, and geo has a source', () => {
  assert.match(yaml, /healthCheckPath: \/api\/health/)
  // Render sends no country header. Without a lookup the board falls back to the profile picker,
  // which is a real behaviour change from Cloudflare's CF-IPCountry.
  assert.match(yaml, /GEOIP_LOOKUP_URL/, 'the blueprint configures the country lookup')
  assert.match(yaml, /TRUST_PROXY_HEADERS/, 'and trusts the forwarded client IP')
})

test('no secret is committed in the blueprint', () => {
  // Every credential is `sync: false`, which makes Render prompt for it in the dashboard.
  for (const key of ['FIREBASE_PRIVATE_KEY', 'PAYSTACK_SECRET_KEY', 'ADMIN_SESSION_SECRET']) {
    // Match the entry (`- key: NAME`), not the documentation comment that also names it.
    const entry = yaml.indexOf(`- key: ${key}`)
    assert.ok(entry > 0, `${key} is listed as an env var`)
    assert.match(yaml.slice(entry, entry + 120), /sync: false/, `${key} is not committed`)
  }
})

test('the blueprint runs on the free instance type, and nothing paid-only is declared', () => {
  // The point of the move was to stop paying for a deploy that did not work. `plan: starter` is $7 a
  // month; the free instance type is $0 and is a real web service.
  assert.match(yaml, /plan: free/, 'the service must not require payment to deploy')
  assert.doesNotMatch(yaml, /plan: (starter|standard|pro)/, 'no paid instance type')
  // `maxShutdownDelaySeconds` is a paid-instance setting; leaving it in makes the blueprint invalid
  // on the free type rather than graceful.
  assert.doesNotMatch(yaml, /maxShutdownDelaySeconds/)
})

test('the public job page never calls a paid card free', async () => {
  // The live /work/ page said "The course is free" for a card that charges $12 to open. It read
  // `trainingRequired` and stopped there, so every paid card was advertised as free on the one
  // surface that needs no sign-in to read.
  const page = readFileSync('app/work/[id]/page.tsx', 'utf8')
  const section = page.slice(page.indexOf('Requirements and application flow'), page.indexOf('Pass the job assessment'))
  assert.match(section, /trainingFeeUsd/, 'the flow must read the fee')
  assert.match(section, /charges \$\{formatUsd\(job\.trainingFeeUsd\)\}/, 'and state it when there is one')

  // The rule itself, exercised: a card with a fee says so; a card without one is free.
  const describe = (job: { trainingRequired: boolean; trainingFeeUsd?: number }) => {
    if (!job.trainingRequired) return 'no course'
    if (job.trainingFeeUsd && job.trainingFeeUsd > 0) return `charges ${job.trainingFeeUsd}`
    return 'The course is free'
  }
  assert.match(describe({ trainingRequired: true, trainingFeeUsd: 12 }), /charges 12/)
  assert.doesNotMatch(describe({ trainingRequired: true, trainingFeeUsd: 12 }), /free/)
  assert.match(describe({ trainingRequired: true }), /free/)
})
