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
  // The live /work/ page once advertised a card that charges $12 to open as "free". It read
  // `trainingRequired` and stopped there, so paid cards went out free on the one surface that needs
  // no sign-in to read.
  const page = readFileSync('app/work/[id]/page.tsx', 'utf8')
  const section = page.slice(page.indexOf('Requirements and application flow'), page.indexOf('Pass the job assessment'))
  assert.match(section, /trainingFeeUsd/, 'the flow must read the fee')
  assert.match(section, /Opening this card costs \$\{formatUsd\(job\.trainingFeeUsd\)\}/, 'and state it when there is one')
  assert.match(section, /access to other regions' jobs/, 'and say what the payment buys')
  // The wording the platform retired: a paid card was being advertised as a free course.
  assert.doesNotMatch(section, /The course is free/)

  // The rule itself, exercised: a card with a fee says so; a card without one is free.
  const describe = (job: { trainingFeeUsd?: number }) =>
    job.trainingFeeUsd && job.trainingFeeUsd > 0 ? `Opening this card costs ${job.trainingFeeUsd}` : 'Free to open'
  assert.match(describe({ trainingFeeUsd: 12 }), /costs 12/)
  assert.doesNotMatch(describe({ trainingFeeUsd: 12 }), /free/i, 'a paid card is never advertised as free')
  assert.match(describe({}), /Free to open/)
})

// ─── Live-data fixes: the importer, and the $14 wall ────────────────────────

test('importing a card keeps its per-region rates', async () => {
  // Seen live: the board showed $10 and $11 with a $4 fee while the code says $52–$72 and $12. The
  // admin path never wrote `payByRegion`, so the American rates could not reach Firestore — and an
  // imported premium card would have been capped to the local ceiling and paid $14 for a $12 purchase.
  const { starterJobInput } = await import('@/lib/job-seed')
  const { sanitizeJob, sanitizePayByRegion } = await import('@/lib/firestore-admin')
  const { seedRegionalJobs } = await import('@/lib/regional-jobs')
  const { payForRegion } = await import('@/lib/pay-regions')

  const card = (seedRegionalJobs() as { id: string; payAmountUsd: number; payByRegion?: unknown }[]).find((c) =>
    c.id.includes('africa-invoice'),
  )!
  const doc = sanitizeJob(starterJobInput(card as never)) as { payByRegion?: Record<string, number> }
  assert.ok(doc.payByRegion, 'the document carries the table')
  assert.equal(payForRegion(doc as never, 'Africa'), card.payAmountUsd, 'and pays what the card says in Africa')

  // Only real regions survive; junk keys and non-positive amounts are dropped.
  assert.deepEqual(sanitizePayByRegion({ Africa: 52, Mars: 10, Asia: -1 }), { payByRegion: { Africa: 52 } })
  assert.deepEqual(sanitizePayByRegion({}), {}, 'no table means the scalar rule, as before')
})

test('the Africa board does not put every card on the $14 ceiling', async () => {
  const { buildRegionalCatalogue } = await import('@/lib/job-regions')
  const { seedJobs } = await import('@/lib/afterworks-data')
  const { seedRegionalJobs } = await import('@/lib/regional-jobs')
  const { listingCards } = await import('@/lib/job-cards')

  const board = buildRegionalCatalogue([...seedJobs(), ...seedRegionalJobs(), ...listingCards()], {
    region: 'Africa',
    source: 'header',
  }).jobs as { payAmountUsd: number; payByRegion?: unknown; americanClient?: unknown }[]
  // The African band is about African work. American jobs are a separate set at American rates and
  // are checked on their own (they must never be spread into this band — see listing-cards.test.ts).
  const plain = board.filter((card) => !card.payByRegion && card.americanClient !== true)

  // The complaint: 44 different cards all showed $14. Now they spread across the band.
  const atCeiling = plain.filter((card) => card.payAmountUsd === 14).length
  assert.ok(atCeiling <= 5, `${atCeiling} cards are stacked on $14`)
  assert.ok(new Set(plain.map((card) => card.payAmountUsd)).size >= 20, 'prices are distinguishable')
  // And the band still holds.
  assert.ok(Math.min(...plain.map((card) => card.payAmountUsd)) >= 6, 'nothing below the $6 floor')
  assert.ok(Math.max(...plain.map((card) => card.payAmountUsd)) <= 14, 'nothing above the African ceiling')

  // The American cards keep their stated rate; the spread must not touch them.
  for (const card of board.filter((c) => c.payByRegion)) {
    assert.ok(card.payAmountUsd > 45, 'an American card is never spread into the African band')
  }
})

// ─── The admin side: editing must not erase, and the originals must be re-priceable ─────────────

test('an admin save that does not touch the rate table keeps it', async () => {
  // Seen live: re-opening a $52 card in the console and saving it (title edit, no rate field) wiped
  // `payByRegion`, and the card silently fell back to the local ceiling — an American card paying
  // $14. The console has no per-region inputs, so *every* save sends `payByRegion: undefined`.
  const { sanitizeJob } = await import('@/lib/firestore-admin')
  const base = {
    title: 'Transcribe regional call recordings',
    category: 'Transcription',
    description: 'Transcribe twenty short recordings with timestamps.',
    responsibilities: ['Keep timestamps', 'Flag unclear audio'],
    payAmountUsd: 52,
    estimatedMinutes: 120,
    capacity: 25,
    slotsRemaining: 25,
    trainingRequired: true,
    trainingFeeUsd: 12,
    requiresVerified: true,
    status: 'open',
  } as never
  const stored = { payAmountUsd: 52, trainingFeeUsd: 12, payByRegion: { Africa: 52, Asia: 52, Europe: 52, Americas: 52 } }

  const kept = sanitizeJob(base, stored) as { payByRegion?: Record<string, number> }
  assert.deepEqual(kept.payByRegion, stored.payByRegion, 'an untouched save keeps the American rates')

  // An explicit empty table still means "no table", and an explicit table still replaces it.
  const cleared = sanitizeJob({ ...(base as object), payByRegion: {} } as never, stored) as { payByRegion?: unknown }
  assert.equal(cleared.payByRegion, undefined)
  const replaced = sanitizeJob({ ...(base as object), payByRegion: { Africa: 60 } } as never, stored) as {
    payByRegion?: unknown
  }
  assert.deepEqual(replaced.payByRegion, { Africa: 60 })
})

test('re-pricing a card writes prices and nothing an operator edited', async () => {
  // The 46 original cards sit outside the import batch on purpose, so a content drop never clobbers
  // a curated card — and that left them pinned to their old price with no way to correct them.
  // `repricePublishedCards()` is the narrow fix; this pins that it stays narrow.
  const { planReprice } = await import('@/lib/job-seed')
  const { seedJobs } = await import('@/lib/afterworks-data')

  const original = seedJobs().find((job) => job.trainingRequired === true && job.trainingFeeUsd === 12)
  assert.ok(original, 'a $12 legacy card exists to re-price')
  assert.equal(original.payByRegion, undefined, 'a legacy card carries a scalar price, not a table')

  const stale = {
    title: 'A title the operator reworded by hand',
    description: 'A brief the operator rewrote.',
    capacity: 3,
    payAmountUsd: 80,
    trainingFeeUsd: 25,
  }
  const plan = planReprice(original, stale, 'owner@afterworks.test')
  assert.equal(plan.unchanged, false)
  const payload = plan.payload!
  // `americanClient` is part of a re-price by design: the access logic follows the marker, so a card
  // moved into the American catalogue has to carry it. Everything an operator writes by hand —
  // title, brief, capacity, region — is still absent.
  assert.deepEqual(Object.keys(payload).sort(), [
    'americanClient',
    'payAmountUsd',
    'trainingFeeUsd',
    'trainingRequired',
    'updatedAt',
    'updatedBy',
  ])
  assert.equal(payload.payAmountUsd, original.payAmountUsd)
  assert.equal(payload.trainingFeeUsd, 12, 'the legacy fee normalises to the American access price')
  assert.equal(payload.updatedBy, 'owner@afterworks.test')
  assert.equal('title' in payload, false, 'a re-price never rewrites content')
  assert.equal('capacity' in payload, false)

  // A card already at its catalogue price is not written at all, so the button is safe to re-run.
  const clean = planReprice(
    original,
    { payAmountUsd: original.payAmountUsd, trainingFeeUsd: 12, americanClient: original.americanClient === true },
    'owner@afterworks.test',
  )
  assert.equal(clean.unchanged, true)
  assert.equal(clean.payload, undefined)

  // A premium card brings its table with it, so re-pricing cannot drop the American rates.
  const premium = seedJobs().find((job) => job.payByRegion && Object.keys(job.payByRegion).length > 0)
  if (premium) {
    const premiumPlan = planReprice(premium, { payAmountUsd: 14 }, 'owner@afterworks.test')
    assert.deepEqual(premiumPlan.payload?.payByRegion, premium.payByRegion)
  }

  // And a card that is not seeded — an operator's own — is refused rather than silently invented.
  const { repricePublishedCards } = await import('@/lib/job-seed')
  await assert.rejects(
    () => repricePublishedCards({ ids: ['job-not-in-the-catalogue'], dryRun: true }),
    (err: unknown) => (err as Error & { code?: string }).code === 'unknown_ids',
  )
})

test('the console exposes the re-price, with a preview before it writes', async () => {
  // The dry run is the whole safety model: an operator sees the list of cards and the before/after
  // prices, then confirms. A button that wrote on first click would be a price change nobody read.
  const page = readFileSync('app/admin/jobs/page.tsx', 'utf8')
  assert.match(page, /Re-price live cards/)
  assert.match(page, /adminApi\.repriceCatalogue\(\{ dryRun \}\)/)
  assert.match(page, /Preview the changes/)
  // Owner-only, like the import beside it: the nearest enclosing guard above the button is `isOwner`.
  const buttonAt = page.indexOf('Re-price live cards')
  assert.ok(buttonAt > 0)
  const guard = page.lastIndexOf('{isOwner && (', buttonAt)
  assert.ok(guard > 0, 'the re-price button sits inside an owner guard')
  // That guard opens on a `<Button>` and nothing else, so the button is the first thing in it.
  assert.match(page.slice(guard, buttonAt), /^\{isOwner && \(\s*<Button/)

  const route = readFileSync('app/api/admin/jobs/route.ts', 'utf8')
  assert.match(route, /action === 'reprice'/)
  assert.match(route, /JOB_CATALOGUE_REPRICED/)
  assert.match(route, /clearPublicJobsCache\(\)/, 'the public card page is not left stale')

  const client = readFileSync('lib/admin.ts', 'utf8')
  assert.match(client, /repriceCatalogue/)
})
