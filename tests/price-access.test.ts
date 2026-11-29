/**
 * Price access — paying for a region's price tier.
 *
 * The change these tests protect: the payment stopped being "a training fee on this card" and became
 * "access to this region's prices". Two things must not slip while that changes:
 *
 *  1. the fee obeys the tier it unlocks, so a $40 Asian tier cannot be bought at an Americas price;
 *  2. the entitlement is per region and exact, so paying for Asia never opens Europe; and
 *  3. the training modules are still there — the change was to the gate, not to the course.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  PRICE_ACCESS_PURPOSE,
  UNLOCKED_PRICE_REGIONS_FIELD,
  canWorkRegionPrices,
  priceAccessBlurb,
  priceAccessFeeUsd,
  priceAccessState,
  priceTierOrder,
} from '@/lib/price-access'
import { REGION_PAY_CEILING, PAY_REGIONS } from '@/lib/pay-regions'

test('the fee for a tier is capped by that tier’s own ceiling', () => {
  for (const region of PAY_REGIONS) {
    const fee = priceAccessFeeUsd({ trainingFeeUsd: 500 }, region)
    assert.equal(fee, REGION_PAY_CEILING[region], `${region}: a fee written for another economy must be capped`)
    assert.ok(fee > 0, `${region}: an unlock is never free`)
  }
  // A deliberately cheaper price is honoured: the console is where a lower fee is set, not a floor.
  assert.equal(priceAccessFeeUsd({ trainingFeeUsd: 3 }, 'Americas'), 3)
})

test('a card that states no fee falls back to its tier’s ceiling, never to zero', () => {
  for (const region of PAY_REGIONS) {
    assert.equal(priceAccessFeeUsd({ trainingFeeUsd: 0 }, region), REGION_PAY_CEILING[region])
    assert.equal(priceAccessFeeUsd(null, region), REGION_PAY_CEILING[region])
  }
})

test('the tiers are advertised cheapest first and never include the member’s own board', () => {
  for (const own of PAY_REGIONS) {
    const order = priceTierOrder(own)
    assert.equal(order.length, PAY_REGIONS.length - 1, `${own}: three tiers to sell, not four`)
    assert.ok(!order.includes(own), `${own}: the member’s own board is not for sale`)
    // Cheapest first: the ladder the platform set (Africa < Asia < Europe < Americas).
    const fees = order.map((region) => priceAccessFeeUsd({ trainingFeeUsd: 0 }, region))
    for (let i = 1; i < fees.length; i += 1) {
      assert.ok(fees[i] >= fees[i - 1], `${own}: tiers must be listed cheapest first`)
    }
  }
})

test('an unlock is per region, exact, and deduplicated', () => {
  const state = priceAccessState({ ownRegion: 'Africa', unlockedPriceRegions: ['Asia', 'Asia', 'Europe'] })
  assert.deepEqual(state.unlocked, ['Asia', 'Europe'])
  assert.deepEqual(state.workable, ['Africa', 'Asia', 'Europe'])
  assert.equal(state.allUnlocked, false)

  // Paying for Asia does not open Europe.
  assert.equal(canWorkRegionPrices({ ownRegion: 'Africa', unlockedPriceRegions: ['Asia'] }, 'Africa'), true)
  assert.equal(canWorkRegionPrices({ ownRegion: 'Africa', unlockedPriceRegions: ['Asia'] }, 'Asia'), true)
  assert.equal(canWorkRegionPrices({ ownRegion: 'Africa', unlockedPriceRegions: ['Asia'] }, 'Europe'), false)
  assert.equal(canWorkRegionPrices({ ownRegion: 'Africa', unlockedPriceRegions: ['Asia'] }, 'Americas'), false)
})

test('a profile cannot assert a region that is not a price region', () => {
  const state = priceAccessState({
    ownRegion: 'Africa',
    unlockedPriceRegions: ['Mars', '', null, 42, 'africa', 'Americas'],
  })
  assert.deepEqual(state.unlocked, ['Americas'], 'unknown and wrong-case values are dropped, not trusted')
})

test('the member’s own region is never listed as an unlock, even if the profile says so', () => {
  const state = priceAccessState({ ownRegion: 'Europe', unlockedPriceRegions: ['Europe', 'Asia'] })
  assert.deepEqual(state.unlocked, ['Asia'], 'own region is free by default — it is not a purchase')
})

test('every region unlocked is reported as all-unlocked, and nothing is left to sell', () => {
  const state = priceAccessState({ ownRegion: 'Asia', unlockedPriceRegions: ['Africa', 'Europe', 'Americas'] })
  assert.equal(state.allUnlocked, true)
  assert.equal(state.workable.length, PAY_REGIONS.length)
})

test('the unlock blurb names the region, the price and what it buys', () => {
  const blurb = priceAccessBlurb({ region: 'Americas', ownRegion: 'Africa', feeUsd: 12 })
  assert.match(blurb, /Unlock Americas job prices for \$12\.00/)
  assert.match(blurb, /pay Americas rates/)
  assert.match(priceAccessBlurb({ region: 'Africa', ownRegion: 'Africa', feeUsd: 4 }), /no payment needed/)
})

test('the purchase marker is one constant, because three routes compare it', () => {
  const files = [
    'app/api/paystack/initialize/route.ts',
    'app/api/paystack/verify/[reference]/route.ts',
    'app/api/paystack/webhook/route.ts',
  ]
  assert.equal(PRICE_ACCESS_PURPOSE, 'price_access')
  assert.equal(UNLOCKED_PRICE_REGIONS_FIELD, 'unlockedPriceRegions')
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    assert.match(source, /priceRegion/, `${file} must carry the region`)
  }
  // The entitlement is written by the server, on the profile, under one field name.
  const admin = readFileSync('lib/firestore-admin.ts', 'utf8')
  assert.match(admin, /export async function recordPriceAccessAdmin/)
  assert.match(admin, /unlockedPriceRegions: FieldValue\.arrayUnion\(region\)/)
})

test('the training modules were not removed with the fee', () => {
  // The instruction was explicit, and this is the test that notices a later cleanup deleting them.
  const page = readFileSync('app/training/[id]/page.tsx', 'utf8')
  assert.match(page, /<TrainingModules/, 'the course still renders on the training page')
  const modules = readFileSync('components/training-modules.tsx', 'utf8')
  assert.match(modules, /export function TrainingModules/)
  // The board still carries the authored sections a module renders.
  const catalogue = readFileSync('lib/regional-jobs.ts', 'utf8')
  assert.match(catalogue, /trainingNotes/)
})

// ─── The gate itself: a priced card is not open until it is paid ────────────

test('a priced card on the member’s own board is locked until its fee is paid', async () => {
  const { unpaidCardRefusal } = await import('@/lib/job-region-gate')
  const card = { id: 'job-ke-1', title: 'Enter supplier invoices', region: 'Africa', trainingFeeUsd: 4, trainingRequired: true }

  const unpaid = unpaidCardRefusal({ card, resolvedRegion: 'Africa', paidCards: [], unlockedRegions: [] })
  assert.ok(unpaid, 'the whole point of the fee: an unpaid card is refused')
  assert.equal(unpaid!.code, 'payment_required')
  assert.match(unpaid!.message, /\$4\.00/)
  assert.match(unpaid!.message, /still locked/)

  // Paid → open. Note the unlock list is irrelevant here: this is the card's own fee.
  assert.equal(unpaidCardRefusal({ card, resolvedRegion: 'Africa', paidCards: ['job-ke-1'], unlockedRegions: [] }), null)
})

test('a card priced for another region is paid for by that region, not by the card', async () => {
  const { unpaidCardRefusal } = await import('@/lib/job-region-gate')
  const card = { id: 'job-us-7', title: 'Business Analyst', region: 'Americas', trainingFeeUsd: 12, trainingRequired: true }

  const unpaid = unpaidCardRefusal({ card, resolvedRegion: 'Africa', paidCards: [], unlockedRegions: [] })
  assert.ok(unpaid)
  assert.match(unpaid!.message, /priced for Americas/)
  assert.match(unpaid!.message, /paid once for the whole region/)

  // The region unlock is what opens it — the card's own id in paidTrainings is not enough for a
  // pre-existing member, and it must not be: they never bought the Americas tier.
  assert.equal(unpaidCardRefusal({ card, resolvedRegion: 'Africa', paidCards: [], unlockedRegions: ['Americas'] }), null)
})

test('a free card, an untrained card, and an unresolved region are never charged', async () => {
  const { unpaidCardRefusal } = await import('@/lib/job-region-gate')
  assert.equal(
    unpaidCardRefusal({ card: { id: 'a', region: 'Africa', trainingFeeUsd: 0 }, resolvedRegion: 'Africa', paidCards: [], unlockedRegions: [] }),
    null,
    'no fee, nothing to pay',
  )
  assert.equal(
    unpaidCardRefusal({ card: { id: 'b', region: 'Africa', trainingFeeUsd: 4, trainingRequired: false }, resolvedRegion: 'Africa', paidCards: [], unlockedRegions: [] }),
    null,
    'an assessment-only card has no gate even if a stale fee is stored',
  )
  // An unresolved region must NOT make a foreign-priced card free — that is the same hole one layer
  // up. It fails closed on the money, and still honours a member who has paid either way.
  assert.ok(
    unpaidCardRefusal({ card: { id: 'c', region: 'Americas', trainingFeeUsd: 12, trainingRequired: true }, resolvedRegion: null, paidCards: [], unlockedRegions: [] }),
    'a geo outage must not open another region’s priced cards',
  )
  assert.equal(
    unpaidCardRefusal({ card: { id: 'c', region: 'Americas', trainingFeeUsd: 12, trainingRequired: true }, resolvedRegion: null, paidCards: ['c'], unlockedRegions: [] }),
    null,
    'but a paid member is never locked out of what they bought',
  )
})

test('every route that can start or finish a card’s work enforces the fee', () => {
  // The bug this pins: hiding the pay block in the page left the routes open, so a priced card could
  // be worked for free by calling the API. The gate is only a gate if the server enforces it.
  const assessments = readFileSync('app/api/assessments/route.ts', 'utf8')
  assert.equal(
    (assessments.match(/unpaidCardRefusal|unpaidRefusalFor/g) ?? []).length >= 3,
    true,
    'the questions and the scoring are both paywalled',
  )
  assert.match(assessments, /code: unpaid\.code/)
  const applications = readFileSync('app/api/applications/route.ts', 'utf8')
  assert.match(applications, /unpaidCardRefusal\(/)
  assert.match(applications, /402/)
})

test('the card page gates on the fee and admits it in words', () => {
  const page = readFileSync('app/jobs/[id]/page.tsx', 'utf8')
  assert.match(page, /cardAccessKind\(/, 'one rule decides what the money buys')
  // The button text now comes from one shared label function, so every surface agrees.
  assert.match(page, /cardAccessLabel\(/, 'the job page uses the shared label')
  assert.match(page, /paymentLabel\.button/, 'and renders its button text')
  const training = readFileSync('app/training/[id]/page.tsx', 'utf8')
  assert.match(training, /const isPaid = !needsPayment/, 'the training page keeps the pay gate')
  assert.match(training, /const needsCardPayment = accessKind === 'card' && !isJobPaid\(job\.id\)/, 'a card fee gates its own card')
  assert.match(training, /\{!isPaid && \(/, 'and renders the checkout when it is unpaid')
  assert.match(training, /Access Americas Jobs/, 'the checkout names Americas access for a premium card')
})

// ─── The reused training-fee card: pay to open *this* card ───────────────────

test('a $4 card on the Africa board is a per-card charge, not a region purchase', async () => {
  const { cardAccessKind, cardAccessFeeUsd, cardAccessBlurb } = await import('@/lib/price-access')
  // The real card: a Kenyan member, an African card that used to carry a training fee.
  const card = { id: 'job-africa-invoice-entry', region: 'Africa', trainingFeeUsd: 4, trainingRequired: true }

  assert.equal(cardAccessKind({ card, ownRegion: 'Africa' }), 'card', 'pay this card, open this card')
  assert.equal(cardAccessFeeUsd(card, 'Africa'), 4, 'and it costs exactly the $4 it already shows')
  // The wording is the American-access one now, but the distinction this test exists for is intact:
  // the money buys THIS card, and it is never described as buying the board the member is standing on.
  assert.match(cardAccessBlurb({ kind: 'card', cardRegion: 'Africa', feeUsd: 4 }), /Pay \$4\.00 to access this American card/)
  assert.match(cardAccessBlurb({ kind: 'card', cardRegion: 'Africa', feeUsd: 4 }), /this card only/)

  // The whole point of the distinction: this must never be described as unlocking Africa, a board the
  // member is already standing on. That was the bug — the checkout then refused to take the money.
  assert.doesNotMatch(cardAccessBlurb({ kind: 'card', cardRegion: 'Africa', feeUsd: 4 }), /Africa job prices/)
})

test('the same card priced for another region is a region purchase', async () => {
  const { cardAccessKind, cardAccessBlurb } = await import('@/lib/price-access')
  const foreign = { region: 'Americas', trainingFeeUsd: 12, trainingRequired: true }
  assert.equal(cardAccessKind({ card: foreign, ownRegion: 'Africa' }), 'region')
  assert.match(
    cardAccessBlurb({ kind: 'region', cardRegion: 'Americas', feeUsd: 12 }),
    /Pay \$12\.00 to access Americas job prices — every card on that board, no VPN\./,
  )
})

test('a card with no fee needs no access at all, in any direction', async () => {
  const { cardAccessKind } = await import('@/lib/price-access')
  assert.equal(cardAccessKind({ card: { region: 'Africa', trainingFeeUsd: 0 }, ownRegion: 'Africa' }), 'free')
  assert.equal(cardAccessKind({ card: { region: 'Americas', trainingFeeUsd: 0 }, ownRegion: 'Africa' }), 'free')
  assert.equal(cardAccessKind({ card: null, ownRegion: 'Africa' }), 'free')
})

test('the Africa board’s six ex-training cards are American-rated and cost the American access fee', async () => {
  const { cardAccessKind, cardAccessFeeUsd } = await import('@/lib/price-access')
  const { seedRegionalJobs, PREMIUM_ACCESS_FEE_USD } = await import('@/lib/regional-jobs')
  const priced = (seedRegionalJobs() as { region?: string; trainingFeeUsd?: number; payAmountUsd?: number }[]).filter(
    (card) => card.region === 'Africa' && Number(card.trainingFeeUsd ?? 0) > 0,
  )
  assert.equal(priced.length, 6, 'the six cards that used to require a training fee')
  // The conversion: those cards now pay Americas money on the Africa board...
  for (const card of priced) {
    assert.ok((card.payAmountUsd ?? 0) >= 46, `premium card pays Americas rates, found ${card.payAmountUsd}`)
    // ...and opening one is still a per-card purchase, at the American price of access.
    assert.equal(cardAccessKind({ card: { ...card, trainingRequired: true }, ownRegion: 'Africa' }), 'card')
    assert.equal(cardAccessFeeUsd(card, 'Africa'), PREMIUM_ACCESS_FEE_USD)
  }
  assert.equal(PREMIUM_ACCESS_FEE_USD, 12, 'the Americas access price')
})

test('the checkout accepts a per-card charge on the member’s own board', () => {
  // The regression this pins: `initialize` refused *any* charge for an own-board card with
  // `price_already_open`, so the $4 could never be taken and the card never opened.
  const init = readFileSync('app/api/paystack/initialize/route.ts', 'utf8')
  assert.match(init, /cardAccessKind\(\{ card: job, ownRegion \}\)/, 'the same rule the page uses')
  assert.match(init, /perCard === 'card'/, 'the per-card branch exists')
  assert.match(init, /CARD_ACCESS_PURPOSE/, 'and it is charged as card access, not region access')
  assert.match(init, /card_already_paid/, 'a second payment for the same card is refused')
  // The own-board refusal must now only apply to the *region* branch.
  const regionBranch = init.slice(init.indexOf("// ── Region access"))
  assert.match(regionBranch, /price_already_open/, 'still no region charge for a board you are on')
  assert.doesNotMatch(init.slice(0, init.indexOf("// ── Region access")), /price_already_open/)
})

test('a per-card charge grants the card, not a region', () => {
  const verify = readFileSync('app/api/paystack/verify/[reference]/route.ts', 'utf8')
  assert.match(verify, /aw_\(tr\|ca\|px\)_/, 'the card-access reference is recognised')
  assert.match(verify, /isCardAccess/)
  assert.match(verify, /recordPaidTrainingAdmin\(uid, jobId\)/, 'a card charge writes the card, exactly as before')
  const webhook = readFileSync('app/api/paystack/webhook/route.ts', 'utf8')
  assert.match(webhook, /isCardAccess/, 'the webhook grants the same thing, so a lost redirect still opens the card')
})

// ─── The board card: the surface the member actually reads ───────────────────

test('no member-facing surface offers to "unlock training" any more', () => {
  // This is the string the platform kept seeing. The fee buys access to a card or a region's prices,
  // never a lesson, so the phrase must not survive anywhere a member can read it.
  const surfaces = [
    'components/job-card.tsx',
    'app/jobs/page.tsx',
    'app/jobs/[id]/page.tsx',
    'app/training/[id]/page.tsx',
    'app/dashboard/page.tsx',
    'components/region-tabs.tsx',
    'components/training-push.tsx',
  ]
  for (const file of surfaces) {
    const source = readFileSync(file, 'utf8')
    // Strip comments: the history of the rule is allowed to explain itself.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(code, /Unlock Training/i, `${file} still offers to unlock training`)
    assert.doesNotMatch(code, /Training Unlocked/i, `${file} still says training was unlocked`)
  }
})

test('the board card states the price of opening the card, from the shared rule', () => {
  const card = readFileSync('components/job-card.tsx', 'utf8')
  assert.match(card, /cardAccessKind\(/, 'the board card uses the same rule as the checkout and server')
  assert.match(card, /cardAccessLabel\(/, 'the board card uses the shared label')
  assert.match(card, /label\.button/, 'and renders its button text')
  // The badge is driven by whether the card is *open*, not by whether it has modules.
  assert.match(card, /cardOpen/)
  assert.doesNotMatch(card, /Payment Required — /, 'the old fee badge is gone')
})

test('a paid card reads as open on the board, before any click', async () => {
  const { cardAccessKind } = await import('@/lib/price-access')
  // The three ways a card is open, all decided by the shared rule plus the two entitlements.
  assert.equal(cardAccessKind({ card: { region: 'Africa', trainingFeeUsd: 0 }, ownRegion: 'Africa' }), 'free')
  assert.equal(cardAccessKind({ card: { region: 'Africa', trainingFeeUsd: 4 }, ownRegion: 'Africa' }), 'card')
  assert.equal(cardAccessKind({ card: { region: 'Americas', trainingFeeUsd: 12 }, ownRegion: 'Africa' }), 'region')
})

// ─── The conversion: ex-training cards at Americas rates ────────────────────

test('the six ex-training cards pay Americas rates on every board and charge Americas access', async () => {
  const { isAmericasRated, cardAccessLabel, cardAccessKind } = await import('@/lib/price-access')
  const { seedRegionalJobs, PREMIUM_ACCESS_FEE_USD } = await import('@/lib/regional-jobs')

  for (const region of ['Africa', 'Asia', 'Europe', 'Americas'] as const) {
    const premium = (seedRegionalJobs() as { region?: string; payAmountUsd?: number; trainingFeeUsd?: number }[]).filter(
      (card) => card.region === region,
    )
    assert.equal(premium.length, 6, `${region}: the six ex-training cards`)
    for (const card of premium) {
      assert.equal(isAmericasRated(card), true, `${region}: ${card.payAmountUsd} is an Americas rate`)
      assert.equal(card.trainingFeeUsd, PREMIUM_ACCESS_FEE_USD, `${region}: the Americas access price`)
    }
  }

  // What a member in Kenya reads on one of them: American pay, American access, no "open this card".
  const label = cardAccessLabel({
    kind: cardAccessKind({ card: { region: 'Africa', trainingFeeUsd: 12 }, ownRegion: 'Africa' }),
    feeUsd: PREMIUM_ACCESS_FEE_USD,
    cardRegion: 'Africa',
    americasRated: true,
    open: false,
  })
  // The platform's wording for the button, verbatim: no "pay to unlock", no price in the label.
  assert.equal(label.button, 'Access Americas Jobs')
  assert.match(label.badge, /American card/)
  assert.match(label.badge, /\$12\.00/, 'the badge states the access price')
  assert.doesNotMatch(label.button, /unlock/i, 'the retired word must not come back')
  assert.doesNotMatch(label.button, /Open This Card/i, 'an American card is not described as a local card')

  // EVERY paid card reads the same way now. The platform was explicit: the "Pay $14.00 to Open This
  // Card" wording must go, and the American access label belongs on all of them — not only on the six
  // that were converted first. A card that charges anything is an American-rate card here.
  for (const fee of [4, 12, 14, 25]) {
    const paid = cardAccessLabel({ kind: 'card', feeUsd: fee, cardRegion: 'Africa', americasRated: false, open: false })
    assert.equal(paid.button, 'Access Americas Jobs', `a $${fee} card uses the American label`)
    assert.match(paid.badge, /American card/, 'and the American badge')
    assert.doesNotMatch(paid.button, /open this card|unlock/i, 'the retired wording is gone')
  }
  // A free card is untouched: there is nothing to access and nothing to pay.
  assert.equal(cardAccessLabel({ kind: 'free', feeUsd: 0, cardRegion: 'Africa', americasRated: false, open: false }).button, 'Start')
})

test('there is no separate shop page — the price is met on the card', () => {
  // The platform's correction: use the cards, do not build another surface to sell them from.
  const init = readFileSync('app/api/paystack/initialize/route.ts', 'utf8')
  assert.doesNotMatch(init, /\/prices/, 'the checkout no longer returns to a prices page')
  const tabs = readFileSync('components/region-tabs.tsx', 'utf8')
  assert.doesNotMatch(tabs, /href="\/prices"/, 'and the locked board does not link to one')
})

// ─── Telling the member it is the American kind ─────────────────────────────

test('an American-rate card in Africa says so, quotes the African band, and names its own price', async () => {
  const { premiumRateExplanation } = await import('@/lib/price-access')
  const why = premiumRateExplanation({ americasRated: true, cardRegion: 'Africa', feeUsd: 12, ownRegion: 'Africa', payUsd: 64 })

  // The platform's order: what it is, what it pays, what it costs to access.
  assert.match(why, /This is an American job card with an American price/, 'it says what kind of card it is')
  assert.match(why, /pays the American rate — \$64\.00/, 'and quotes the rate it actually pays')
  assert.match(why, /must pay \$12\.00/, 'and the price to access it')
  assert.match(why, /opens this card only/, 'and that the money buys this card, not the board')
  assert.match(why, /\$6–\$14/, 'and what an ordinary card here pays, for contrast')
  assert.match(why, /not the Africa ones/, 'and that it is priced with the American cards')
  // The claim must be true: the African band really is $6–$14.
  const { listingCards } = await import('@/lib/job-cards')
  const africa = (listingCards() as { region?: string; payAmountUsd?: number }[])
    .filter((c) => c.region === 'Africa')
    .map((c) => c.payAmountUsd ?? 0)
  assert.ok(Math.min(...africa) >= 6 && Math.max(...africa) <= 14, 'the quoted African band holds')
})

test('no explanation is shown where an American rate is simply the local rate', async () => {
  const { premiumRateExplanation } = await import('@/lib/price-access')
  assert.equal(premiumRateExplanation({ americasRated: true, cardRegion: 'Americas', feeUsd: 12, ownRegion: 'Americas' }), '')
  assert.equal(premiumRateExplanation({ americasRated: false, cardRegion: 'Africa', feeUsd: 4, ownRegion: 'Africa' }), '')
})

test('the board card, the job page and the checkout all show the explanation', () => {
  const card = readFileSync('components/job-card.tsx', 'utf8')
  const page = readFileSync('app/jobs/[id]/page.tsx', 'utf8')
  const training = readFileSync('app/training/[id]/page.tsx', 'utf8')
  for (const [name, source] of [['board card', card], ['job page', page], ['checkout', training]] as const) {
    assert.match(source, /paidCardExplanation/, `${name}: uses the shared explanation`)
    assert.match(source, /premiumWhy/, `${name}: and renders it`)
  }
})

test('paying the American access price on an African card still opens that card only', async () => {
  const { cardAccessKind } = await import('@/lib/price-access')
  // The kind is `card`, not `region`: the server's per-card branch runs, so the money opens this
  // card and does not silently hand over the Americas board.
  assert.equal(
    cardAccessKind({ card: { region: 'Africa', trainingFeeUsd: 12 }, ownRegion: 'Africa' }),
    'card',
  )
  const init = readFileSync('app/api/paystack/initialize/route.ts', 'utf8')
  assert.match(init, /perCard === 'card'/, 'the per-card branch decides')
  assert.match(init, /card_already_paid/, 'and a card cannot be bought twice')
  // With no region bought, the region branch can never run for one of these cards.
  assert.match(init, /if \(job && !requestedRegion && perCard !== 'card'\)/)
})

// ─── The board a member actually sees ───────────────────────────────────────

test('the Africa board shows no foreign-region card and no unexplained price', async () => {
  const { buildRegionalCatalogue, arrangeBoard } = await import('@/lib/job-regions').then(async (m) => ({
    buildRegionalCatalogue: m.buildRegionalCatalogue,
    arrangeBoard: (await import('@/lib/job-cards')).arrangeBoard,
  }))
  const { seedJobs } = await import('@/lib/afterworks-data')
  const { seedRegionalJobs } = await import('@/lib/regional-jobs')
  const { listingCards } = await import('@/lib/job-cards')
  const { cardAccessKind, cardAccessFeeUsd, isAmericasRated, paidCardExplanation } = await import('@/lib/price-access')

  const catalogue = [...seedJobs(), ...seedRegionalJobs(), ...listingCards()]
  const board = buildRegionalCatalogue(catalogue, { region: 'Africa', source: 'header' })
  const cards = arrangeBoard('Africa', board.jobs) as {
    id?: string
    region?: string
    payAmountUsd: number
    trainingFeeUsd?: number
  }[]

  // 1. Nothing from another region is on the board.
  assert.deepEqual(
    cards.filter((card) => card.region && card.region !== 'Africa').map((card) => card.id),
    [],
    'another region’s card must not appear on the Africa board',
  )

  // 2. Every card above the African band is an American job, and nothing above the band is anything
  // else. The count is no longer pinned to six: the catalogue now carries a full American set on the
  // board (the 24 premium cards plus the US-client cards that used to be local), and what matters is
  // that the label and the money agree card by card.
  const above = cards.filter((card) => card.payAmountUsd > 14)
  for (const card of above) {
    assert.ok(isAmericasRated(card), `${card.id} pays $${card.payAmountUsd} without being an American job`)
  }
  assert.ok(above.length >= 6, `expected the American catalogue above the band, found ${above.length}`)
  // And the reverse direction, which is the one that produced "$12 for $14": no card may carry the
  // American access wording while paying African money.
  for (const card of cards.filter((card) => isAmericasRated(card))) {
    assert.ok(card.payAmountUsd >= 46, `${card.id} is labelled American work but pays $${card.payAmountUsd}`)
  }

  // 3. Every paid card explains its price — the complaint was a bare "pay to unlock".
  for (const card of cards) {
    const kind = cardAccessKind({ card, ownRegion: 'Africa' })
    if (kind === 'free') continue
    const why = paidCardExplanation({
      kind,
      feeUsd: cardAccessFeeUsd(card, 'Africa'),
      cardRegion: card.region || 'Africa',
      ownRegion: 'Africa',
      americasRated: isAmericasRated(card),
    })
    assert.ok(why.length > 40, `${card.id}: a paid card must say why it costs money`)
  }
})

test('the board and the payout agree on every card', async () => {
  const { buildRegionalCatalogue } = await import('@/lib/job-regions')
  const { taskRateUsd } = await import('@/lib/task-pay')
  const { seedJobs } = await import('@/lib/afterworks-data')
  const { seedRegionalJobs } = await import('@/lib/regional-jobs')
  const { listingCards } = await import('@/lib/job-cards')

  const catalogue = [...seedJobs(), ...seedRegionalJobs(), ...listingCards()]
  for (const region of ['Africa', 'Asia', 'Europe', 'Americas'] as const) {
    const board = buildRegionalCatalogue(catalogue, { region, source: 'header' })
    for (const card of board.jobs as { id?: string; payAmountUsd: number; payByRegion?: unknown; region?: string }[]) {
      const shows = card.payAmountUsd
      // The marker travels with the card into the payout rule, exactly as the server passes it — an
      // American job pays its American rate wherever the member is standing.
      const pays = taskRateUsd(card as never, region)
      assert.equal(shows, pays, `${region}/${card.id}: shows $${shows} but would pay $${pays}`)
    }
  }
})

test('the sample catalogue is priced by the same rule as the server board', async () => {
  // The bug: with no live catalogue the board rendered the seeds raw, so the Africa board showed
  // American pay on cards the server would have paid the African ceiling for.
  const { buildRegionalCatalogue, sampleCatalogueForRegion } = await import('@/lib/job-regions')
  const { seedJobs } = await import('@/lib/afterworks-data')
  const { seedRegionalJobs } = await import('@/lib/regional-jobs')
  const { listingCards } = await import('@/lib/job-cards')

  const catalogue = [...seedJobs(), ...seedRegionalJobs(), ...listingCards()]
  const priced = (cards: { id?: string; payAmountUsd: number; trainingFeeUsd?: number }[]) =>
    new Map(cards.map((card) => [card.id, `${card.payAmountUsd}/${card.trainingFeeUsd ?? 0}`]))

  for (const region of ['Africa', 'Asia', 'Europe', 'Americas'] as const) {
    const server = priced(buildRegionalCatalogue(catalogue, { region, source: 'header' }).jobs as never)
    const sample = priced(sampleCatalogueForRegion(catalogue, region) as never)
    for (const [id, figure] of server) {
      assert.equal(sample.get(id), figure, `${region}/${id}: the sample board disagrees with the server`)
    }
  }
})

test('an American-rate card pays its American rate and its fee is not capped by the local ceiling', async () => {
  const { payForRegion, trainingFeeForRegion, AMERICAS_RATE_FLOOR_USD } = await import('@/lib/pay-regions')
  const premium = { payAmountUsd: 64, payByRegion: { Africa: 64, Asia: 64, Europe: 64, Americas: 64 } }
  assert.equal(payForRegion(premium, 'Africa'), 64, 'the American rate survives the African board')
  assert.equal(trainingFeeForRegion({ trainingFeeUsd: 12, payAmountUsd: 64 }, 'Africa'), 12, 'the $12 is not cut to $12-or-ceiling')
  // An ordinary card is untouched: capped by its board, fee inside its band.
  assert.equal(payForRegion({ payAmountUsd: 55 }, 'Africa'), 14)
  assert.equal(trainingFeeForRegion({ trainingFeeUsd: 15, payAmountUsd: 14 }, 'Africa'), 14)
  assert.equal(AMERICAS_RATE_FLOOR_USD, 46)
})

test('no American card is ever priced like an African one, on any board', async () => {
  const { buildRegionalCatalogue } = await import('@/lib/job-regions')
  const { seedJobs } = await import('@/lib/afterworks-data')
  const { seedRegionalJobs, PREMIUM_ACCESS_FEE_USD } = await import('@/lib/regional-jobs')
  const { listingCards } = await import('@/lib/job-cards')
  const { taskRateUsd } = await import('@/lib/task-pay')

  const catalogue = [...seedJobs(), ...seedRegionalJobs(), ...listingCards()]
  const premium = (catalogue as { payByRegion?: unknown; trainingFeeUsd?: number; payAmountUsd?: number }[]).filter(
    (card) => card.payByRegion && Number(card.trainingFeeUsd ?? 0) > 0,
  )
  assert.equal(premium.length, 24, 'six on each of four boards')
  for (const card of premium) {
    assert.ok((card.payAmountUsd ?? 0) > 45, `an American card may not pay $${card.payAmountUsd}`)
    assert.equal(card.trainingFeeUsd, PREMIUM_ACCESS_FEE_USD, 'and always costs the American access price')
  }

  // On every board it appears on, it is shown at, and paid, its American rate — never the board's.
  for (const region of ['Africa', 'Asia', 'Europe', 'Americas'] as const) {
    const board = buildRegionalCatalogue(catalogue, { region, source: 'header' }).jobs as {
      payAmountUsd: number
      payByRegion?: unknown
    }[]
    const americans = board.filter((card) => card.payByRegion)
    assert.equal(americans.length, 6, `${region}: six American cards`)
    for (const card of americans) {
      assert.equal(card.payAmountUsd, taskRateUsd(card as never, region), `${region}: shown ≠ paid`)
      assert.ok(card.payAmountUsd > 45, `${region}: an American card dropped to $${card.payAmountUsd}`)
    }
  }
})
