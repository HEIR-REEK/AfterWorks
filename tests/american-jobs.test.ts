import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

import {
  AMERICAN_JOB_ACCESS_USD,
  AMERICAN_JOB_MAX_USD,
  AMERICAN_JOB_MIN_USD,
  americanJobProblem,
  isAmericanJob,
  needsCatalogueRefresh,
} from '@/lib/american-jobs'
import { seedJobs } from '@/lib/afterworks-data'
import { seedRegionalJobs } from '@/lib/regional-jobs'
import { listingCards } from '@/lib/job-cards'
import { buildRegionalCatalogue } from '@/lib/job-regions'
import { cardAccessKind, cardAccessLabel, isAmericasRated, paidCardExplanation } from '@/lib/price-access'
import { payForRegion } from '@/lib/pay-regions'
import { normaliseJobRecord } from '@/lib/job-catalogue'
import { sanitizeJob } from '@/lib/firestore-admin'
import { planReauthor, planReprice, reauthorPublishedCards, starterJobInput } from '@/lib/job-seed'

/**
 * The platform's rule: a card that carries the "Access Americas Jobs" logic is **a job offered in
 * America** — a US client, an American rate, the $12 American access price — wherever the member is
 * standing. It used to be inferred from the price alone, so a $74 local card was called American work
 * and a $46 US-client card was re-capped to $14 in Africa and shown with American wording over
 * African money. These tests pin the corrected rule from every side.
 */

const everyCard = () => [...seedJobs(), ...seedRegionalJobs(), ...listingCards()]

/**
 * A board's *own* unpublished-sample listings, which are local work by definition.
 *
 * Every listing pays what its own region's economy pays — $46–$72 on the Americas board, and a
 * handful of $46–$62 European listings, because that is the European band's top. None of them
 * charges an access price, so none of them can be a US-client job; the American catalogue is what
 * carries the marker.
 */
function isLocalListing(card: { id?: string; trainingFeeUsd?: number; americanClient?: unknown }): boolean {
  return Boolean(card.id?.startsWith('listing-')) && Number(card.trainingFeeUsd ?? 0) === 0 && card.americanClient !== true
}

// ─── The rule itself ────────────────────────────────────────────────────────

test('American work is a client, a rate and an access price — not a price on its own', () => {
  // A US client's job at an American rate.
  assert.equal(isAmericanJob({ americanClient: true, payAmountUsd: 64 }), true)
  // The same price without the marker is a pricing accident, not American work.
  assert.equal(isAmericanJob({ payAmountUsd: 64 }), false)
  // The marker with local money is the "$12 for $14" defect: not American work either.
  assert.equal(isAmericanJob({ americanClient: true, payAmountUsd: 14 }), false)
  // And the stored string form survives the round trip.
  assert.equal(isAmericanJob({ americanClient: 'true', payAmountUsd: 50 }), true)

  assert.equal(AMERICAN_JOB_MIN_USD, 46)
  assert.equal(AMERICAN_JOB_MAX_USD, 75)
  assert.equal(AMERICAN_JOB_ACCESS_USD, 12)
})

test('every seeded card either is American work or is not, with no card in between', () => {
  const problems = everyCard().filter((card) => !isLocalListing(card)).map(americanJobProblem).filter(Boolean)
  assert.deepEqual(problems, [], 'no card may be half-American')
  // A listing is local work wherever it is: free to open, and never a client marker, because a
  // region's own economy is expressed by the listing's price and not by whose client it is.
  for (const card of listingCards()) {
    assert.equal(card.americanClient, undefined, `${card.id} is American local work, not a US-client job`)
    assert.equal(Number(card.trainingFeeUsd ?? 0), 0, 'and it is free, so it charges no access price')
  }
})

test('every paid card in the catalogue is a job offered in America', () => {
  // The platform's decision, in its words: make them "a job offered in america". So a card that
  // charges an access price is a US client's job at an American rate — there is no paid local card
  // left anywhere in the catalogue.
  const paid = everyCard().filter((card) => Number(card.trainingFeeUsd ?? 0) > 0)
  assert.ok(paid.length > 30, `expected the paid catalogue, found ${paid.length}`)
  for (const card of paid) {
    assert.equal(card.americanClient, true, `${card.id} charges a fee but is not an American job`)
    assert.ok(card.payAmountUsd >= AMERICAN_JOB_MIN_USD, `${card.id} pays $${card.payAmountUsd} for a $12 access payment`)
    assert.ok(card.payAmountUsd <= AMERICAN_JOB_MAX_USD, `${card.id} pays above the American ceiling`)
    assert.equal(card.trainingFeeUsd, AMERICAN_JOB_ACCESS_USD, `${card.id} does not charge the $12 access price`)
  }
})

test('nothing priced like American work is left unmarked as local work', () => {
  // The other direction of the same rule. A card at $46+ that is not an American job would show an
  // American rate with no American access story, which is how the wording drifted the first time.
  // Restricted to the boards where $46+ can only be a US client's rate — on the Americas board it is
  // simply the local rate.
  for (const card of everyCard().filter((card) => !isLocalListing(card))) {
    if (card.payAmountUsd >= AMERICAN_JOB_MIN_USD) {
      assert.equal(card.americanClient, true, `${card.id} pays $${card.payAmountUsd} but claims no American client`)
    }
  }
})

test('a US-client job pays its American rate on every board, not the local ceiling', () => {
  // This was the bug that made the whole thing look broken: `cardForRegion()` re-capped the card to
  // the African ceiling after pricing it, so a $70 American job showed — and paid — $14 for a $12
  // payment. The rate belongs to the client's economy, not to the board it is displayed on.
  const card = { payAmountUsd: 70, trainingFeeUsd: 12, americanClient: true }
  for (const region of ['Africa', 'Americas', 'Europe', 'Asia'] as const) {
    assert.equal(payForRegion(card, region), 70, `${region}: an American job must keep its rate`)
  }
  // The board projection must not change it either.
  const board = buildRegionalCatalogue([{ ...card, id: 'job-us', title: 'US job' }], {
    region: 'Africa',
    source: 'header',
  })
  assert.equal((board.jobs[0] as { payAmountUsd: number }).payAmountUsd, 70)
  // And the band spread must never pull one into a local band.
  const spread = buildRegionalCatalogue(
    [
      { ...card, id: 'job-us', title: 'US job' },
      ...listingCards().filter((listing) => listing.region === 'Africa' && listing.payAmountUsd > 14),
    ],
    { region: 'Africa', source: 'header' },
  )
  const american = (spread.jobs as { americanClient?: boolean; payAmountUsd: number }[]).filter(
    (entry) => entry.americanClient,
  )
  for (const entry of american) assert.ok(entry.payAmountUsd >= AMERICAN_JOB_MIN_USD)
})

test('the same card reads the same on all four boards: Access Americas Jobs, $12', () => {
  const card = { id: 'job-us', payAmountUsd: 60, trainingFeeUsd: 12, americanClient: true, region: '' }
  for (const region of ['Africa', 'Americas', 'Europe', 'Asia'] as const) {
    const kind = cardAccessKind({ card, ownRegion: region })
    assert.equal(kind, 'card', `${region}: the payment opens this card`)
    const label = cardAccessLabel({ kind, feeUsd: 12, cardRegion: '', americasRated: isAmericasRated(card), open: false })
    assert.equal(label.button, 'Access Americas Jobs', `${region}: one wording everywhere`)
    assert.match(label.badge, /\$12\.00/, `${region}: and one price`)
    assert.doesNotMatch(label.button, /\$|pay|unlock/i, `${region}: no price or "pay to" in the button`)
  }
  // On the American board the card does not explain the American *rate* — that is simply the local
  // rate there — but it still has to say what the money buys, because it is a paid card.
  const onAmericas = paidCardExplanation({
    kind: 'card',
    feeUsd: 12,
    cardRegion: 'Americas',
    ownRegion: 'Americas',
    americasRated: true,
  })
  assert.match(onAmericas, /\$12\.00/)
  assert.doesNotMatch(onAmericas, /American rate —/, 'no rate comparison where it is the local rate')
  // Anywhere else it explains itself in the platform's order: what it is, what it pays, what it costs.
  const why = paidCardExplanation({ kind: 'card', feeUsd: 12, cardRegion: 'Africa', ownRegion: 'Africa', americasRated: true, payUsd: 60 })
  assert.match(why, /offered in the Americas/)
  assert.match(why, /\$60\.00/)
  assert.match(why, /\$12\.00/)
})

test('paying the American access price opens that card only — never another board', () => {
  // The money is not a VPN in disguise: it buys one American job card, and `card` (not `region`)
  // is what makes the server's per-card branch run.
  for (const region of ['Africa', 'Europe', 'Asia'] as const) {
    assert.equal(cardAccessKind({ card: { region, trainingFeeUsd: 12 }, ownRegion: region }), 'card')
  }
  // A card that belongs to another board is still the region kind — the lock is separate from the
  // access price, and paying for one cannot unlock a board.
  assert.equal(cardAccessKind({ card: { region: 'Europe', trainingFeeUsd: 12 }, ownRegion: 'Africa' }), 'region')
})

// ─── The marker survives storage, the importer and the re-price ──────────────

test('the American marker survives a round trip through Firestore', () => {
  const stored = {
    title: 'Transcribe Swahili support calls for a US telecom client',
    category: 'Transcription',
    description: 'A US telecom client needs its Swahili support calls transcribed.',
    responsibilities: ['Transcribe 20 clips'],
    payAmountUsd: 46,
    trainingRequired: false,
    trainingFeeUsd: 12,
    americanClient: true,
    requiresVerified: true,
    status: 'open',
  }
  const card = normaliseJobRecord('job-audio-sw', stored)
  assert.ok(card)
  assert.equal(card.americanClient, true, 'the reader keeps the marker')
  assert.equal(isAmericanJob(card), true, 'so the access logic still applies after a real read')

  // A document that never had it stays a local card.
  const local = normaliseJobRecord('job-local', { ...stored, americanClient: undefined, payAmountUsd: 12 })
  assert.equal(local?.americanClient, undefined)
  assert.equal(isAmericanJob(local), false)
})

test('a console save neither invents nor erases the American marker', () => {
  const base = {
    title: 'Transcribe Swahili support calls for a US telecom client',
    category: 'Transcription',
    description: 'A US telecom client needs its Swahili support calls transcribed.',
    responsibilities: ['Transcribe 20 clips'],
    payAmountUsd: 46,
    estimatedMinutes: 120,
    capacity: 10,
    trainingRequired: true,
    trainingFeeUsd: 12,
    requiresVerified: true,
    status: 'open',
  } as never
  // The console has no checkbox for this, so every save arrives without it — and must keep it.
  const kept = sanitizeJob(base, { americanClient: true }) as { americanClient?: boolean }
  assert.equal(kept.americanClient, true)
  // A local card is not quietly promoted by an edit elsewhere.
  const local = sanitizeJob({ ...(base as object), payAmountUsd: 12 } as never, {}) as { americanClient?: boolean }
  assert.equal(local.americanClient, undefined)
  // An explicit value still sets it — the importer needs that.
  const set = sanitizeJob({ ...(base as object), americanClient: true } as never, null) as { americanClient?: boolean }
  assert.equal(set.americanClient, true)
})

test('the importer and the re-price both carry the marker', () => {
  const card = seedJobs().find((job) => job.americanClient === true)
  assert.ok(card, 'the catalogue has an American job to write')
  assert.equal(starterJobInput(card).americanClient, true, 'a fresh import writes it')

  // A card moved into the American catalogue has to be repaired by the re-price, which otherwise
  // compares only price and fee and would decide the card is unchanged.
  const moved = planReprice(card, { payAmountUsd: card.payAmountUsd, trainingFeeUsd: card.trainingFeeUsd }, 'owner@x')
  assert.equal(moved.unchanged, false, 'a missing marker is a difference')
  assert.equal(moved.payload?.americanClient, true)
  // And going the other way it is explicitly cleared, so nothing lingers on a local card.
  const local = seedJobs().find((job) => job.americanClient !== true && Number(job.trainingFeeUsd ?? 0) === 0)
  if (local) {
    const plan = planReprice(local, { payAmountUsd: 1, americanClient: true }, 'owner@x')
    assert.equal(plan.payload?.americanClient, false)
  }
})

// ─── The surfaces read the marker ───────────────────────────────────────────

test('the card, the job page and the checkout all branch on the card, not on its board', () => {
  for (const file of ['components/job-card.tsx', 'app/jobs/[id]/page.tsx', 'app/training/[id]/page.tsx']) {
    const source = readFileSync(file, 'utf8')
    assert.match(source, /isAmericasRated\(/, `${file}: uses the shared rule`)
  }
  // The checkout used to hide "Access Americas Jobs" from a member already standing on the Americas
  // board, so the same card read differently depending on where it was seen.
  const training = readFileSync('app/training/[id]/page.tsx', 'utf8')
  assert.doesNotMatch(training, /americasRated && ownRegion !== 'Americas'/, 'no board-based branching')
})

test('the console can show an operator which cards are American jobs', () => {
  // The re-price preview is where a card changes catalogue, so the marker is shown there.
  const page = readFileSync('app/admin/jobs/page.tsx', 'utf8')
  assert.match(page, /American job/)
  // And the editor can set it, since it is the one field that decides the access logic.
  assert.match(page, /americanClient/)
})

// ─── The wording: American work, and no "training" anywhere ───────────────────

test('a paid card is described as an American job, never as local work that charges', () => {
  // The complaint, in the member's words: "we are telling them to pay for jobs in africa in african
  // board and yet its supposed to be jobs in america in african board". So the badge names the
  // client's region first, and the sentence says the job is offered in the Americas.
  const label = cardAccessLabel({ kind: 'card', feeUsd: 12, cardRegion: 'Africa', americasRated: true, open: false })
  assert.equal(label.badge, 'American job · pay $12.00 to access')
  assert.equal(label.button, 'Access Americas Jobs')

  const why = paidCardExplanation({
    kind: 'card',
    feeUsd: 12,
    cardRegion: 'Africa',
    ownRegion: 'Africa',
    americasRated: true,
    payUsd: 46,
  })
  assert.match(why, /offered in the Americas/, 'it says where the job is offered')
  assert.match(why, /American client's work/, 'and whose work it is')
  assert.match(why, /access to other regions' jobs/, 'and what the payment buys')
  assert.doesNotMatch(why, /training/i, 'the payment is never called training')
  assert.doesNotMatch(why, /Open This Card/i)

  // A local band is only quoted where one is defined — the African band must not appear on an Asian
  // card, which is what happened when the fallback was `LOCAL_BOARD_BAND.Africa`.
  const asia = paidCardExplanation({
    kind: 'card',
    feeUsd: 12,
    cardRegion: 'Asia',
    ownRegion: 'Asia',
    americasRated: true,
    payUsd: 52,
  })
  assert.doesNotMatch(asia, /\$6–\$14/, 'no African band above Asian work')
})

test('every card that states a price says whose job it is', () => {
  // A card title has to carry its client, or the card reads as local work again — which is exactly
  // what "Transcribe African customer support calls" did while charging American rates.
  const american = everyCard().filter((card) => card.americanClient === true)
  assert.ok(american.length >= 40, `expected the American catalogue, found ${american.length}`)
  for (const card of american) {
    assert.match(card.title, /\bUS\b|American/i, `${card.id} does not name its American client: ${card.title}`)
    assert.ok(card.title.length <= 90, `${card.id} title is too long to scan: ${card.title}`)
  }
})

test('no member-facing payment copy calls the access payment training', () => {
  // The platform's instruction: "remove all 'training' words, replace them with 'access other
  // regions'". A course is still a course; the money is access.
  const surfaces = [
    'components/job-card.tsx',
    'app/jobs/[id]/page.tsx',
    'app/training/[id]/page.tsx',
    'app/work/[id]/page.tsx',
    'components/training-push.tsx',
    'app/jobs/page.tsx',
  ]
  for (const file of surfaces) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(
      source,
      /training payment|Pay .{0,12}to Start Training|Training & Assessment|Start Training|training fee/i,
      `${file}: still calls the access payment training`,
    )
  }
  // And the actions a paid surface offers use the shared wording.
  const priceAccess = readFileSync('lib/price-access.ts', 'utf8')
  assert.match(priceAccess, /CARD_ACCESS_ACTION = 'Access other regions'/)
})

// ─── The stale document: why the board still read "African" ───────────────────

test('a card marked American whose stored price is below the American floor is not for sale', () => {
  // The live board showed "$11.76 — American job, pay $12.00 to access": a $12 payment for under $12
  // of work. No copy change fixes that; it needs the catalogue written over it. So the card asks for
  // a refresh instead of a payment, and no checkout is offered.
  const stale = { payAmountUsd: 11.76, trainingFeeUsd: 12, americanClient: true }
  assert.equal(needsCatalogueRefresh(stale), true)
  assert.equal(cardAccessKind({ card: stale, ownRegion: 'Africa' }), 'refresh')

  const label = cardAccessLabel({ kind: 'refresh', feeUsd: 12, cardRegion: 'Africa', americasRated: true, open: false })
  assert.match(label.badge, /Being re-priced/)
  assert.equal(label.button, 'Not available yet')
  assert.doesNotMatch(label.button, /Access Americas Jobs/, 'nothing is offered for sale on a stale card')

  // A card at its American price is sold normally.
  assert.equal(needsCatalogueRefresh({ payAmountUsd: 56, trainingFeeUsd: 12, americanClient: true }), false)
  assert.equal(cardAccessKind({ card: { payAmountUsd: 56, trainingFeeUsd: 12, americanClient: true }, ownRegion: 'Africa' }), 'card')
  // A free card is untouched by any of this.
  assert.equal(needsCatalogueRefresh({ payAmountUsd: 8, trainingFeeUsd: 0 }), false)
})

test('a US-client title never names the board it is shown on', () => {
  // "Transcribe African customer support calls" under an "American job" badge is the confusion the
  // platform reported twice. The queue may be in Africa; the title names the client, not the region.
  const boards = ['Africa', 'Americas', 'Europe', 'Asia'] as const
  for (const region of boards) {
    for (const card of seedRegionalJobs().filter((c) => c.region === region)) {
      assert.doesNotMatch(
        card.title,
        /African|European|Asian|Americas /,
        `${region}/${card.id} names the board in its title: ${card.title}`,
      )
      assert.match(card.title, /\bUS\b/, `${region}/${card.id} does not name its American client`)
    }
  }
  // And the four boards are still four different sets of clients, not one title copied four times.
  const titles = boards.map((region) =>
    seedRegionalJobs()
      .filter((c) => c.region === region)
      .map((c) => c.title)
      .sort()
      .join('|'),
  )
  assert.equal(new Set(titles).size, 4, 'the four boards must not carry identical titles')
})

test('a re-author writes copy, course and price — and never what the operator owns', async () => {
  // The gap this closes: the importer skips existing ids and the re-price never touches copy, so a
  // stale title could only be fixed by hand, card by card, in a console that cannot be scripted.
  const card = seedRegionalJobs().find((c) => c.id === 'job-africa-call-transcription')!
  const stale = {
    title: 'Transcribe African customer support calls',
    description: 'Ten recorded support calls from a African call centre…',
    payAmountUsd: 11.76,
    trainingFeeUsd: 12,
    trainingRequired: true,
    americanClient: true,
    capacity: 40,
    slotsRemaining: 7,
    status: 'paused',
    region: 'Africa',
    closesAt: '2026-12-20T00:00:00.000Z',
  }
  const plan = planReauthor(card, stale, { content: true, actorEmail: 'owner@x' })
  assert.equal(plan.unchanged, false)
  const payload = plan.payload!
  assert.equal(payload.title, card.title)
  assert.equal(payload.payAmountUsd, card.payAmountUsd)
  for (const owned of ['capacity', 'slotsRemaining', 'status', 'region', 'closesAt']) {
    assert.equal(owned in payload, false, `a re-author must not rewrite ${owned}`)
  }
  // The course and the assessment travel with the card: a rewritten card keeps a full assessment.
  assert.ok(Array.isArray(payload.assessmentQuestions))
  assert.equal(payload.updatedBy, 'owner@x')

  // Prices only, for a caller that wants the commercial refresh without touching words.
  const pricesOnly = planReauthor(card, stale, { content: false })
  assert.equal('title' in (pricesOnly.payload ?? {}), false)
  assert.equal(pricesOnly.payload?.payAmountUsd, card.payAmountUsd)

  // Idempotent: a card that already matches is not written at all.
  const current = planReauthor(card, starterJobInput(card) as unknown as Record<string, unknown>, { content: true })
  assert.equal(current.unchanged, true)

  // And it is still restricted to catalogue ids.
  await assert.rejects(
    () => reauthorPublishedCards({ ids: ['job-not-a-catalogue-card'], dryRun: true }),
    (err: unknown) => (err as Error & { code?: string }).code === 'unknown_ids',
  )
})

test('the console exposes the copy refresh, with a preview before it writes', () => {
  const page = readFileSync('app/admin/jobs/page.tsx', 'utf8')
  assert.match(page, /Refresh card copy/)
  assert.match(page, /adminApi\.reauthorCatalogue\(\{ dryRun \}\)/)
  const route = readFileSync('app/api/admin/jobs/route.ts', 'utf8')
  assert.match(route, /action === 'reauthor'/)
  assert.match(route, /JOB_CATALOGUE_REAUTHORED/)
})
