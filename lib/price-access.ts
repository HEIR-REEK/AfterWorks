/**
 * Price access — paying to work a region's price tier.
 *
 * What this replaces: a member used to pay a **training fee on each card** before its material and
 * assessment opened. The platform changed the rule: the payment is now about *prices*, not lessons.
 * A member in Africa works the Africa board at African rates; to work cards priced for the Americas
 * or Asia they pay to unlock that region's price tier, once, and then those cards pay that region's
 * prices for as long as they hold that region.
 *
 * What this deliberately does **not** touch: the training modules. Every card keeps its authored
 * sections, `TrainingModules` keeps rendering them, and progress is still tracked. Only the *charge*
 * moved — it is no longer per card and no longer about training.
 *
 * Three things a reviewer should be able to see at a glance:
 *
 *  • **The member's own region is always free.** Nobody pays to work the board they are standing in.
 *  • **The fee is real money, so it obeys the region ceiling** (`trainingFeeForRegion`), exactly as
 *    card prices do. A $40 tier cannot be unlocked with a fee written for the Americas.
 *  • **An unlock is per region, held on the profile**, in `unlockedPriceRegions`, written only by the
 *    server after Paystack confirms the charge. It is never inferred from a request header: the
 *    region a member is *in* decides their own board, but the region they may *work* is what they
 *    paid for.
 */

import { trainingFeeForRegion, type PayRegion } from '@/lib/pay-regions'
import { AMERICAN_JOB_MIN_USD, isAmericanJob, needsCatalogueRefresh } from '@/lib/american-jobs'

/** The order the price tiers are advertised in: cheapest first, the member's own region excluded. */
export function priceTierOrder(own: PayRegion): PayRegion[] {
  const order: PayRegion[] = ['Africa', 'Asia', 'Europe', 'Americas']
  return order.filter((region) => region !== own)
}

/**
 * What unlocking a region's prices costs.
 *
 * The card's own fee is the starting point, capped by the tier's ceiling so a $40 Asian tier cannot
 * be sold at an Americas price. A card that states no fee at all falls back to the region's ceiling —
 * never to zero, because a free unlock is a pricing rule that quietly stops existing.
 */
export function priceAccessFeeUsd(card: { trainingFeeUsd?: number | null } | null | undefined, region: PayRegion): number {
  const stated = Number(card?.trainingFeeUsd ?? 0) || 0
  const base = stated > 0 ? stated : regionCeilingFallback(region)
  return trainingFeeForRegion({ trainingFeeUsd: base }, region)
}

/**
 * The tier's price when no card states one: its ceiling.
 *
 * Imported lazily from the same table the platform already uses, so the access fee and the pay band
 * can never disagree about what a region is worth.
 */
function regionCeilingFallback(region: PayRegion): number {
  // Kept as a literal table rather than a new export so `pay-regions.ts` stays the one money module;
  // the test suite pins these to `REGION_PAY_CEILING`.
  const ceilings: Record<PayRegion, number> = { Africa: 14, Asia: 40, Europe: 62, Americas: 75 }
  return ceilings[region]
}

export type PriceAccessState = {
  /** The region whose board the member may work for free — their own. */
  ownRegion: PayRegion
  /** Regions whose price tier has been paid for, newest first, deduplicated. */
  unlocked: PayRegion[]
  /** What the member may work right now: their own region plus every unlocked one. */
  workable: PayRegion[]
  /** True when every region is already workable — nothing left to sell. */
  allUnlocked: boolean
}

/**
 * Read a profile's `unlockedPriceRegions` into something the UI and the routes can use.
 *
 * Unknown values are dropped rather than trusted: the array is written by the server, but a profile
 * edited in the console (or written by an older build) must not be able to assert a region that does
 * not exist in the price table.
 */
export function priceAccessState(input: {
  ownRegion: PayRegion
  unlockedPriceRegions?: unknown
}): PriceAccessState {
  const known: PayRegion[] = ['Africa', 'Americas', 'Europe', 'Asia']
  const raw = Array.isArray(input.unlockedPriceRegions) ? input.unlockedPriceRegions : []
  const unlocked: PayRegion[] = []
  for (const value of raw) {
    const region = String(value ?? '').trim() as PayRegion
    if (known.includes(region) && region !== input.ownRegion && !unlocked.includes(region)) unlocked.push(region)
  }
  const workable = [input.ownRegion, ...unlocked]
  return {
    ownRegion: input.ownRegion,
    unlocked,
    workable,
    allUnlocked: unlocked.length >= known.length - 1,
  }
}

/** True when the member may work (and earn from) cards priced for this region. */
export function canWorkRegionPrices(
  state: { ownRegion: PayRegion; unlockedPriceRegions?: unknown },
  region: PayRegion,
): boolean {
  return priceAccessState(state).workable.includes(region)
}

/**
 * The one-line reason a locked region cannot be worked, for the card panel and the route refusal.
 *
 * Names the region and the price, because the member's next question is always "how much, and where".
 */
export function priceAccessBlurb(input: {
  region: PayRegion
  ownRegion: PayRegion
  feeUsd: number
}): string {
  if (input.region === input.ownRegion) return 'Included with your own board — no payment needed.'
  return `Unlock ${input.region} job prices for $${input.feeUsd.toFixed(2)} and its cards pay ${input.region} rates.`
}

/**
 * The marker written to a payment row for this kind of charge.
 *
 * Kept as a constant because three places compare it — initialize, verify and the webhook — and a
 * typo in one of them is a charge that never unlocks anything.
 */
export const PRICE_ACCESS_PURPOSE = 'price_access'

/** The profile field the entitlement lands in. */
export const UNLOCKED_PRICE_REGIONS_FIELD = 'unlockedPriceRegions'

// ─── Which kind of access a card needs ───────────────────────────────────────

/**
 * What a card asks for before it opens. One rule, three answers, no overlap.
 *
 *  • `free`   — the card states no fee. Nothing to pay (most of every board).
 *  • `card`   — the card states a fee and sits on a board the member already works. **This is the
 *               old training-fee card**, reused exactly as it was: pay *that card's* price, and that
 *               card opens. The platform's words: "if you want to open that card you need to pay".
 *  • `region` — the card is priced for another region. Paying the *region's* tier opens every card
 *               on that board — the "access another region's prices without a VPN" rule.
 *
 * Why this exists as one function: the two cases were being collapsed into `region`, so a Kenyan
 * member opening a $4 African card was told to "unlock Africa prices" — a board they were already
 * standing on — and the checkout then refused to take the money. The fee had nothing to attach to.
 */
export type CardAccessKind = 'free' | 'card' | 'region' | 'refresh'

export function cardAccessKind(input: {
  card: {
    region?: unknown
    trainingFeeUsd?: unknown
    trainingRequired?: unknown
    payAmountUsd?: unknown
    americanClient?: unknown
  } | null | undefined
  /** The region whose board this member works by default (their own). */
  ownRegion: PayRegion
}): CardAccessKind {
  const fee = Number(input.card?.trainingFeeUsd ?? 0) || 0
  if (fee <= 0) return 'free'
  // The card is marked American but its stored price is below the American floor — the live
  // "$11.76 for $12.00" state. Nothing may be sold against a contradictory card: the member would
  // pay the access price for less than it buys. The board asks for a catalogue refresh instead.
  if (needsCatalogueRefresh(input.card)) return 'refresh'
  const cardRegion = String(input.card?.region ?? '').trim()
  // A global card, or one on the member's own board, is paid for card by card.
  if (cardRegion === '' || cardRegion === input.ownRegion) return 'card'
  return 'region'
}

/**
 * The price of opening one card — the reused training fee.
 *
 * Capped by the board's ceiling like every other charge into the platform (`REGION_PAY_CEILING`), so
 * a fee written for the Americas cannot be charged for an African card. Never zero for a priced card:
 * "pay nothing to open a paid card" is the bug this whole file exists to prevent.
 */
export function cardAccessFeeUsd(
  card: { trainingFeeUsd?: number | null } | null | undefined,
  region: PayRegion,
): number {
  const stated = Number(card?.trainingFeeUsd ?? 0) || 0
  if (stated <= 0) return 0
  return trainingFeeForRegion({ trainingFeeUsd: stated }, region)
}

/** The marker written on a per-card access charge, distinct from a whole-region purchase. */
export const CARD_ACCESS_PURPOSE = 'card_access'

/**
 * What the money is called in every sentence a member reads: **access to other regions' jobs**.
 *
 * The platform's instruction was to delete "training" from the payment copy and replace it with
 * "access other regions". The modules a card carries are still called a course; the charge is not.
 * Kept in one place so the card, the job page, the checkout and the wallet cannot drift apart — the
 * wording drifted three times before because each surface phrased the same charge its own way.
 */
export const CARD_ACCESS_NAME = 'Access other regions'
/** How the charge reads mid-sentence. */
export const CARD_ACCESS_PHRASE = 'access to other regions jobs'
/** The verb a button or a heading uses. */
export const CARD_ACCESS_ACTION = 'Access other regions'

/**
 * How to describe the charge, for the checkout and the card button.
 *
 * The two sentences are deliberately different, because the two things are: one buys a card, the
 * other buys a whole board's prices. Confusing them is what made "unlock Africa prices" appear to a
 * member already on the Africa board.
 */
export function cardAccessBlurb(input: { kind: CardAccessKind; cardRegion: string; feeUsd: number }): string {
  // A paid card on the member's own board is an American-rate card: the fee is the American access
  // price, and the wording says so. "Pay $X to open this card" is retired everywhere.
  if (input.kind === 'card') {
    return `Pay $${input.feeUsd.toFixed(2)} to access this American card — it opens this card only.`
  }
  if (input.kind === 'region') {
    return `Pay $${input.feeUsd.toFixed(2)} to access ${input.cardRegion} job prices — every card on that board, no VPN.`
  }
  return 'Nothing to pay on this card.'
}

/**
 * True when a card pays Americas money, wherever it sits on the board.
 *
 * The premium cards — the six per board that used to charge a training fee — were converted to
 * Americas rates, so a member in Kenya sees an American-rated card on the African board. That is
 * exactly what they asked to see, and the labels have to say it: "access Americas jobs", not "open
 * this card", because the money buys American-region access, not a local card.
 */
export const AMERICAS_RATE_FLOOR_USD = AMERICAN_JOB_MIN_USD

/**
 * Whether this card is American work — an American client's job, at an American rate.
 *
 * The decision moved from "does it pay >= $46" to the card's own flag (`lib/american-jobs.ts`),
 * because price is a pricing fact and the access wording is a statement about the client. Requiring
 * both is what stops a $74 local card from being called American work and a flagged card from
 * carrying the American wording over a local rate.
 */
export function isAmericasRated(card: { payAmountUsd?: unknown; americanClient?: unknown } | null | undefined): boolean {
  return isAmericanJob(card as { americanClient?: unknown; payAmountUsd?: unknown } | null | undefined)
}

/**
 * The two strings a card shows for its payment, whichever surface renders it.
 *
 * One function so the board card, the job page and the training page cannot describe the same price
 * differently — which is the failure that produced three rounds of wrong wording.
 */
export function cardAccessLabel(input: {
  kind: CardAccessKind
  feeUsd: number
  cardRegion: string
  americasRated: boolean
  open: boolean
}): { badge: string; button: string } {
  const fee = `$${input.feeUsd.toFixed(2)}`
  if (input.open) {
    return {
      badge: input.americasRated ? 'American-rate card unlocked ✓' : 'Card unlocked ✓',
      button: 'Continue',
    }
  }
  if (input.kind === 'free') return { badge: '', button: 'Start' }
  if (input.kind === 'refresh') {
    return { badge: 'Being re-priced — opening shortly', button: 'Not available yet' }
  }
  if (input.americasRated) {
    // A job offered in America. The badge leads with what the card *is* — American — because the
    // complaint was that a card on the African board read as African work that charges money: the
    // member saw a local job with a fee instead of a US job they could buy into. The button's wording
    // is the platform's, exactly: "Access Americas Jobs" — no "pay to unlock", no price in the label
    // (the badge states the $12 above it, and the checkout states it again).
    return { badge: `American job · pay ${fee} to access`, button: 'Access Americas Jobs' }
  }
  if (input.kind === 'region') {
    return { badge: `Pay ${fee} to access ${input.cardRegion} prices`, button: `Pay ${fee} to Access ${input.cardRegion} Prices` }
  }
  // EVERY paid card on the member's own board is a job offered in America, so every one of them uses
  // the same button and the same badge. "Pay $14.00 to Open This Card" is retired, and so is any
  // badge that describes the price without saying whose job it is.
  return { badge: `American job · pay ${fee} to access`, button: 'Access Americas Jobs' }
}


/** The band an ordinary card on the member's own board pays — the figure the premium card beats. */
export const LOCAL_BOARD_BAND: Record<string, { min: number; max: number; kind: 'a month' | 'an hour' }> = {
  Africa: { min: 6, max: 14, kind: 'an hour' },
}

/**
 * Why *any* paid card costs what it costs — the general case, which was the complaint.
 *
 * The premium cards got an explanation last round; every other card that charges a fee still just
 * said "Pay $14.00 to open this card" and left the member to guess. A price with no reason reads as a
 * charge, so each kind of card now states its own case:
 *
 *  • American-rate  → it is an American-priced card living on this board (see below).
 *  • own board      → a one-off fee for this card's course and task, opening this card only.
 *  • another region → the fee buys that region's prices.
 *
 * Returns '' only when there is genuinely nothing to buy.
 */
export function paidCardExplanation(input: {
  kind: CardAccessKind
  feeUsd: number
  cardRegion: string
  ownRegion: string
  americasRated: boolean
  /** The card's own rate, so the American-rate sentence can quote it. */
  payUsd?: number
}): string {
  if (input.kind === 'free' || !(input.feeUsd > 0)) return ''
  if (input.kind === 'refresh') {
    return (
      'This card is being updated to its American rate, so it cannot be opened yet. It will reopen ' +
      'at the American price within the hour — nothing has been charged.'
    )
  }
  const premium = premiumRateExplanation({
    americasRated: input.americasRated,
    cardRegion: input.cardRegion,
    feeUsd: input.feeUsd,
    ownRegion: input.ownRegion,
    payUsd: input.payUsd,
  })
  if (premium) return premium
  const fee = `$${input.feeUsd.toFixed(2)}`
  if (input.kind === 'region') {
    return (
      `This card is priced for ${input.cardRegion}, not ${input.ownRegion}. ` +
      `One payment of ${fee} opens ${input.cardRegion} job prices — every card on that board — for good. No VPN needed.`
    )
  }
  // A paid card on the member's own board. The button says "Access Americas Jobs", so the sentence
  // must say the same thing — a card that reads one way and explains itself another is how the
  // wording drifted in the first place. It never calls the card local work: the money buys access to
  // the other region's jobs, and this card is one of them.
  return (
    `This job is offered in the Americas, not on your local board — it is listed here so you can see it and ` +
    `buy into it. Paying ${fee} gives you access to other regions' jobs and opens this card. ` +
    `Most cards on your board cost nothing to open.`
  )
}

/**
 * Why an American-rated card is sitting in Africa, in the member's words rather than ours.
 *
 * The platform's instruction: the member must be told these are American-priced job cards, that the
 * American rate needs the American access payment even though the card is listed in Africa, and that
 * paying it opens that card only. Written once so the card, the job page and the checkout cannot
 * explain it three different ways.
 *
 * Returns '' when no explanation is needed — a card that is not American-rated, or one sitting on the
 * Americas board where an American rate is simply the local rate.
 */
export function premiumRateExplanation(input: {
  americasRated: boolean
  cardRegion: string
  feeUsd: number
  ownRegion: string
  /** The card's own rate, quoted in the sentence so it names a number instead of a category. */
  payUsd?: number
}): string {
  if (!input.americasRated) return ''
  if (input.cardRegion === 'Americas' || input.ownRegion === 'Americas') return ''
  // Only quote a local band where one is actually defined. The fallback used to print the African
  // band above an Asian card — a number that is simply not true on that board.
  const band = LOCAL_BOARD_BAND[input.ownRegion]
  const fee = `$${input.feeUsd.toFixed(2)}`
  // The platform's wording, in its order: say whose job it is, say what it pays, then say what it
  // costs to access. The rate figure is passed in, so the sentence quotes the card's real price
  // instead of talking about "the American rate" in the abstract.
  //
  // The distinction the member drew, and this sentence has to carry: this is **an American job shown
  // on the African board**, not an African job that charges. Nothing here may suggest the work
  // belongs to the local market.
  const pay = input.payUsd && input.payUsd > 0 ? ` It pays $${input.payUsd.toFixed(2)}.` : ''
  return (
    `This job is offered in the Americas: an American client's work, listed on this board so you can buy into it.${pay} ` +
    `Paying ${fee} gives you access to other regions' jobs and opens this card.` +
    (band ? ` Ordinary ${input.ownRegion} cards pay $${band.min}–$${band.max} ${band.kind}.` : '')
  )
}
