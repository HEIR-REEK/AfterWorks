/**
 * American-client job cards — the fact that travels with the card, not a guess made from its price.
 *
 * The platform's rule, in its words: a card that needs the "Access Americas Jobs" payment is not a
 * local card with an American price on it — it **is** a job offered in America. A US client posts the
 * work, the work is priced at the American rate ($46–$72), opening it costs the American access price
 * ($12), and it is shown in the American section of every board so a member in Africa can still see it
 * and still buy it.
 *
 * That used to be inferred from price alone (`isAmericasRated()` is `payAmountUsd >= 46`), which left
 * three cards resting on a coincidence: a Swahili transcription card at $18 and a Kikuyu subtitling
 * card at $74 both ran the American access logic, but one of them did not *look* American and the
 * other was labelled local work at an American price. Price is a pricing decision; this flag is a
 * statement about the client. Both are now required, and this module is the only place that decides.
 *
 * The module deliberately imports nothing from the catalogue, so `Job` can reference it without a
 * cycle, and every surface (board, card, job page, checkout, console) reads the same two functions.
 */

/** The marker written on the `jobs/{id}` document. Named for the client, not the price. */
export const AMERICAN_CLIENT_FIELD = 'americanClient'

/** The American rate band a card offered in America must sit inside. */
export const AMERICAN_JOB_MIN_USD = 46
export const AMERICAN_JOB_MAX_USD = 75

/**
 * The access price for one American card in USD.
 *
 * Distinct from `trainingFeeUsd` in one respect only: it is a *fixed* platform price rather than a
 * per-card training fee, so a card cannot drift to $14 or $25 by being re-authored. The card's stored
 * fee still has to equal it — see `americanJobProblem()` — so the charge on checkout and the figure on
 * the card can never disagree.
 */
export const AMERICAN_JOB_ACCESS_USD = 12

/** What an operator or the catalogue says about a card's client. Junk falls to "not American". */
export function isAmericanClientFlag(raw: unknown): boolean {
  if (raw === true) return true
  // Accept the stored string form too: Firestore round trips a boolean cleanly, but a hand-edited
  // document (or an operator's CSV import) can arrive as "true".
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'true'
}

export type AmericanJobFields = {
  /** Stored as a boolean; `unknown` because it arrives from Firestore and from the console. */
  americanClient?: unknown
  payAmountUsd?: unknown
  trainingFeeUsd?: unknown
}

/**
 * True when the "Access Americas Jobs" logic belongs on this card: it is an American client's job.
 *
 * Price is **checked, not trusted**: a card flagged American but sitting outside the American band is
 * not treated as American work, because showing "Access Americas Jobs" over a $10 rate would be the
 * original complaint again — the wrong money behind the American wording. The audit test
 * (`americanJobProblem`) reports exactly that case so it gets fixed rather than displayed.
 */
export function isAmericanJob(card: AmericanJobFields | null | undefined): boolean {
  if (!card) return false
  if (!isAmericanClientFlag(card.americanClient)) return false
  const pay = Number(card.payAmountUsd ?? 0) || 0
  return pay >= AMERICAN_JOB_MIN_USD
}

/**
 * Whether a card says it is American work without being priced like it — the state that produced
 * "$12.60 card with a $14.00 fee". Returns `null` for a card that is fine, or a one-line reason.
 *
 * Used by the tests as a catalogue-wide audit and by nothing at runtime: a bad card is a data defect,
 * not something the board should paper over.
 */
export function americanJobProblem(card: AmericanJobFields & { id?: string }): string | null {
  const flagged = isAmericanClientFlag(card.americanClient)
  const pay = Number(card.payAmountUsd ?? 0) || 0
  const fee = Number(card.trainingFeeUsd ?? 0) || 0
  if (!flagged) {
    // Not American work — it must therefore not be priced in the American band, or the board would
    // show an American rate on a card with no American access story.
    if (pay >= AMERICAN_JOB_MIN_USD) {
      return `${card.id ?? 'card'}: paid $${pay.toFixed(2)} but is not marked as an American client's job`
    }
    return null
  }
  if (pay < AMERICAN_JOB_MIN_USD || pay > AMERICAN_JOB_MAX_USD) {
    return `${card.id ?? 'card'}: an American job must pay $${AMERICAN_JOB_MIN_USD}–$${AMERICAN_JOB_MAX_USD}, found $${pay.toFixed(2)}`
  }
  if (fee !== AMERICAN_JOB_ACCESS_USD) {
    return `${card.id ?? 'card'}: an American job opens for $${AMERICAN_JOB_ACCESS_USD}.00, found a $${fee.toFixed(2)} charge`
  }
  return null
}

/**
 * Whether the stored card is safe to sell as it stands.
 *
 * The live board showed "$11.76 — American job, pay $12.00 to access": a $12 payment for under $12 of
 * work. That state is not a wording problem, it is a card whose stored price contradicts its stored
 * access fee, and no amount of copy fixes it — it needs the catalogue written over it.
 *
 * The board cannot rewrite Firestore, so it does the next honest thing: a card in that state asks
 * for a refresh instead of a payment. `cardAccessKind()` returns `refresh` for it, no checkout is
 * offered, and the operator sees the list in the console.
 */
export function needsCatalogueRefresh(card: {
  americanClient?: unknown
  payAmountUsd?: unknown
  trainingFeeUsd?: unknown
} | null | undefined): boolean {
  if (!card) return false
  if (!isAmericanClientFlag(card.americanClient)) return false
  const pay = Number(card.payAmountUsd ?? 0) || 0
  const fee = Number(card.trainingFeeUsd ?? 0) || 0
  // A card whose own marker says American work but whose price is below the American floor cannot be
  // sold: the member would pay the access price for less than it buys.
  return fee > 0 && pay < AMERICAN_JOB_MIN_USD
}
