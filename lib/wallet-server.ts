/**
 * Wallet, profile-save and payout (withdrawal) server domain.
 *
 * Everything that moves money or decides whether money *may* move lives here, is called only from
 * route handlers, and re-derives its numbers from Firestore on every call. The browser contributes
 * two things to a withdrawal: how much and which saved destination — never a balance.
 *
 * Three problems this module exists to fix:
 *  1. **Clearing was copy, not code.** A completed job was credited to `pending` with a
 *     `clearedAt` timestamp 72h out, and nothing ever moved it. `getMemberWallet` settles every
 *     matured credit it sees (transactionally, idempotently) before it answers, so "available"
 *     means available even on a deployment with no scheduler.
 *  2. **There was no way to ask for money.** `submitPayoutRequest` holds the amount against the
 *     balance and queues it for a human to pay, which is how the ledger's `withdrawal` kind is
 *     supposed to come into existence.
 *  3. **Profile saves could vanish.** `/api/profile` writes the patch, re-scores completion and
 *     releases the welcome reward in the same transaction, so "I filled it in and got nothing" is
 *     no longer possible.
 */

import { FieldValue, type Firestore, type Query } from 'firebase-admin/firestore'
import { adminDb, dbOrNull, createAuditEntry, notifyUser, resolveWorkerPayoutCountry } from '@/lib/firestore-admin'
import { getExchangeRateUsdToKes, formatUsd } from '@/lib/afterworks-data'
import { site } from '@/lib/site'
import { sanitizeLine } from '@/lib/security-core'
import {
  ADMIN_SEARCH_SCAN_LIMIT,
  normaliseSearch,
  paginateSearchResults,
  payoutMatchesSearch,
} from '@/lib/admin-search'
import {
  MEMBER_PROFILE_FIELDS,
  WELCOME_BONUS_USD,
  profileCompletion,
  sanitiseProfilePatch,
  type ProfileCompletion,
} from '@/lib/profile-completion'
import { PHONE_CLAIMS_COLLECTION, assertPhoneAvailable, phoneTakenError } from '@/lib/account-uniqueness'
import { resolveWorkerRegion } from '@/lib/pay-regions'
import { withdrawalProgress, withdrawalThresholdUsd } from '@/lib/task-pay'
import {
  REFERRAL_BONUS_USD,
  applyStagedWrites,
  notifyReferralQualified,
  stageReferralBonusForCompletedProfile,
} from '@/lib/referral-server'
import {
  describeDestination,
  isPayoutMethodPayable,
  PAYOUT_METHODS,
  payoutMethodPendingNote,
  isCancellablePayoutStatus,
  isOpenPayoutStatus,
  mapPayoutRequest,
  roundUsd,
  totalWalletUsd,
  validatePayoutDestination,
  validateWithdrawalAmount,
  canTransitionPayout,
  payoutSettlementRefusal,
  requiresPayoutReference,
  PAYOUT_REASON_REQUIRED,
  type PayoutDestination,
  type PayoutDestinationState,
  type PayoutMethod,
  type PayoutQueueSummary,
  type PayoutRequestRow,
  type PayoutRequestStatus,
  type WalletEntry,
  type WalletSnapshot,
} from '@/lib/payouts'

export { WELCOME_BONUS_USD, MEMBER_PROFILE_FIELDS }

/** Thrown for conditions the member (or operator) can act on; routes map it onto a 4xx. */
export class WalletError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'wallet_error',
  ) {
    super(message)
    this.name = 'WalletError'
  }
}

const LEDGER_PAGE = 25
const PAYOUT_HISTORY_LIMIT = 12
const PAYOUT_BONUS_LEDGER = (uid: string) => `signup_bonus_${uid}`

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function toEntry(id: string, data: Record<string, unknown>): WalletEntry {
  return {
    id,
    kind: String(data.kind ?? 'earning'),
    amountUsd: roundUsd(Number(data.amountUsd ?? 0) || 0),
    status: String(data.status ?? 'pending'),
    createdAt: String(data.createdAt ?? ''),
    clearedAt: typeof data.clearedAt === 'string' ? data.clearedAt : null,
    description: String(data.description ?? ''),
    jobTitle: String(data.jobTitle ?? ''),
    applicationId: String(data.applicationId ?? ''),
    reference: String(data.reference ?? data.payoutReference ?? ''),
  }
}

/** Payout details currently on file, with the member-facing reason when they are incomplete. */
export function payoutDestinationState(data: Record<string, unknown>): PayoutDestinationState {
  // Only the three known methods are allowed through; an unrecognised stored value falls back to
  // M-Pesa for *display*, but validation below will refuse it rather than coerce it into a payout.
  const rawMethod = String(data.preferredPayoutMethod ?? 'M-Pesa')
  const method: PayoutMethod = (PAYOUT_METHODS as readonly string[]).includes(rawMethod)
    ? (rawMethod as PayoutMethod)
    : 'M-Pesa'
  const wallet = asRecord(data.wallet)
  const accountName = String(data.name ?? '').trim()
  const phone = String(data.phone ?? wallet.payoutNumber ?? '').trim()
  const bankName = String(data.bankName ?? '').trim()
  const bankBranch = String(data.bankBranch ?? '').trim()
  const bankAccountNumber = String(data.bankAccountNumber ?? '').trim()
  const paypalEmail = String(data.paypalEmail ?? '').trim()

  const check = validatePayoutDestination({
    method,
    accountName,
    phone,
    accountNumber: phone,
    bankName,
    bankBranch,
    bankAccountNumber,
    paypalEmail,
  })

  const notYetPayable = isPayoutMethodPayable(method) ? null : payoutMethodPendingNote(method)

  if (check.ok) {
    return {
      ready: true,
      method,
      label: describeDestination(check.destination),
      accountName,
      problem: null,
      notYetPayable,
    }
  }

  const label =
    method === 'PayPal'
      ? `PayPal · ${paypalEmail || 'no address saved'}`
      : method === 'Bank Transfer'
        ? `Bank transfer · ${bankName || 'bank not set'}`
        : phone
          ? `M-Pesa · ${phone}`
          : 'No payout details saved'
  return { ready: false, method, label, accountName, problem: check.error, notYetPayable }
}

// ─── Wallet snapshot ─────────────────────────────────────────────────────────

/**
 * Settles every matured `pending` credit for one member, then answers with the true numbers.
 *
 * The write is idempotent by construction: it only touches ledger rows that are still `pending`,
 * caps the amount moved at whatever the wallet still shows as pending (so a replay cannot mint
 * money), and marks those rows `cleared` in the same transaction.
 */
async function settleMaturedCredits(uid: string, entries: WalletEntry[]): Promise<{ creditedUsd: number; settledIds: string[] }> {
  const db = dbOrNull()
  if (!db) return { creditedUsd: 0, settledIds: [] }
  const now = Date.now()
  const matured = entries.filter((entry) => entry.status === 'pending' && entry.clearedAt && Date.parse(entry.clearedAt) <= now)
  const gross = roundUsd(matured.reduce((sum, entry) => sum + entry.amountUsd, 0))
  if (gross <= 0) return { creditedUsd: 0, settledIds: [] }

  const userRef = db.collection('users').doc(uid)
  let creditedUsd = 0
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef)
      if (!snap.exists) return
      const data = (snap.data() ?? {}) as Record<string, unknown>
      const wallet = asRecord(data.wallet)
      const pending = Number(wallet.pendingUsd ?? 0) || 0
      const apply = roundUsd(Math.min(pending, gross))
      if (apply <= 0) return
      creditedUsd = apply
      tx.set(
        userRef,
        {
          'wallet.pendingUsd': roundUsd(pending - apply),
          'wallet.availableUsd': roundUsd((Number(wallet.availableUsd ?? 0) || 0) + apply),
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      )
      for (const entry of matured) {
        tx.set(db.collection('wallet_ledger').doc(entry.id), { status: 'cleared', settledAt: new Date().toISOString() }, { merge: true })
      }
    })
  } catch (err) {
    console.warn('[wallet] clearing settlement skipped:', err instanceof Error ? err.message : err)
    return { creditedUsd: 0, settledIds: [] }
  }
  return { creditedUsd, settledIds: matured.map((entry) => entry.id) }
}

async function readWalletEntries(uid: string): Promise<WalletEntry[]> {
  const db = dbOrNull()
  if (!db) return []
  const col = db.collection('wallet_ledger')
  try {
    const snap = await col.where('uid', '==', uid).orderBy('createdAt', 'desc').limit(LEDGER_PAGE).get()
    return snap.docs.map((doc) => toEntry(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
  } catch (err) {
    // Composite index not deployed yet (or a cold project): read a bounded page and sort here.
    console.warn('[wallet] ordered ledger read failed, falling back to a bounded scan:', err instanceof Error ? err.message : err)
    try {
      const snap = await col.where('uid', '==', uid).limit(LEDGER_PAGE * 2).get()
      return snap.docs
        .map((doc) => toEntry(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, LEDGER_PAGE)
    } catch {
      return []
    }
  }
}

async function readPayoutRequestsForUser(uid: string): Promise<PayoutRequestRow[]> {
  const db = dbOrNull()
  if (!db) return []
  const col = db.collection('payout_requests')
  try {
    const snap = await col.where('uid', '==', uid).orderBy('createdAt', 'desc').limit(PAYOUT_HISTORY_LIMIT).get()
    return snap.docs.map((doc) => mapPayoutRequest(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
  } catch (err) {
    console.warn('[wallet] payout history read fell back:', err instanceof Error ? err.message : err)
    try {
      const snap = await col.where('uid', '==', uid).limit(PAYOUT_HISTORY_LIMIT * 2).get()
      return snap.docs
        .map((doc) => mapPayoutRequest(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
        .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
        .slice(0, PAYOUT_HISTORY_LIMIT)
    } catch {
      return []
    }
  }
}

/**
 * The member's money, as the ledger sees it. One call answers: what is pending, what cleared, what
 * is held by a payout request, what can be withdrawn, where it would be sent, and the state of the
 * welcome reward.
 */
export async function getMemberWallet(uid: string): Promise<WalletSnapshot | null> {
  const db = dbOrNull()
  if (!db) return null

  const userRef = db.collection('users').doc(uid)
  const userSnap = await userRef.get()
  // A Firebase credential without a profile document (created by hand in the console, or a sign-up
  // that was interrupted before the profile write) is answered with zeros rather than a 500 — the
  // onboarding prompt then sends the member to the profile, where the first save creates it.
  const data = (userSnap.exists ? userSnap.data() : {}) as Record<string, unknown>
  const wallet = asRecord(data.wallet)

  // 1. Move anything whose clearing window has passed before reading balances.
  let entries = await readWalletEntries(uid)
  const settlement = await settleMaturedCredits(uid, entries)
  if (settlement.creditedUsd > 0) {
    const settled = new Set(settlement.settledIds)
    entries = entries.map((entry) => (settled.has(entry.id) ? { ...entry, status: 'cleared' } : entry))
  }

  const pendingUsd = roundUsd(Math.max(0, (Number(wallet.pendingUsd ?? 0) || 0) - settlement.creditedUsd))
  const availableUsd = roundUsd((Number(wallet.availableUsd ?? 0) || 0) + settlement.creditedUsd)

  // 2. Reads a second pass would be cheaper as a batch, but the SETTLEMENT above may have changed
  //    the document; the payout hold is the only value that can still be stale, and it is written
  //    only by payout routes (which re-read inside their own transaction).
  let payoutRequests = await readPayoutRequestsForUser(uid)
  const openRows = payoutRequests.filter((row) => isOpenPayoutStatus(row.status))
  const openPayout = openRows[0] ?? null
  let heldUsd = roundUsd(openRows.reduce((sum, row) => sum + row.amountUsd, 0))
  const storedHold = Number(wallet.payoutHoldUsd ?? 0) || 0

  // Self-heal a drift between the stored hold and the rows that actually hold money: if the stored
  // value is larger than the open requests justify, the member's money would silently disappear
  // from the withdrawable figure. Fix it from the rows (the truth) and log it.
  if (heldUsd !== roundUsd(storedHold) && openRows.length > 0) {
    try {
      await userRef.set({ 'wallet.payoutHoldUsd': heldUsd, updatedAt: new Date().toISOString() }, { merge: true })
    } catch {
      /* best effort — the response below still reports the row-derived value */
    }
  }
  heldUsd = roundUsd(Math.min(heldUsd, availableUsd))

  const rate = getExchangeRateUsdToKes()
  const clearedUsd = roundUsd(Math.max(0, availableUsd - heldUsd))

  // ── The withdrawal threshold, from the board itself ──────────────────────
  // The platform's rule: Africa's threshold is the sum of every card price on the Africa board, and
  // the member must be above it. The same rule is applied per region, from the same cards the board
  // renders (`buildRegionalCatalogue` prices them through `payForRegion`), so the number in the
  // wallet and the number on the board cannot disagree. A storage failure falls back to the
  // configured minimum rather than to zero: a geo or catalogue outage must not let everyone withdraw.
  const threshold = await resolveWithdrawalThreshold(uid, data)
  const progress = withdrawalProgress({ availableUsd, heldUsd, thresholdUsd: threshold.thresholdUsd })
  const bonusLedger = await db.collection('wallet_ledger').doc(PAYOUT_BONUS_LEDGER(uid)).get().catch(() => null)
  const granted = data.signupBonusGranted === true || Boolean(bonusLedger?.exists)

  const entriesWithWithdrawals = entries
  const nextClearingAt =
    entriesWithWithdrawals
      .filter((entry) => entry.status === 'pending' && entry.clearedAt)
      .map((entry) => entry.clearedAt as string)
      .sort()[0] ?? null

  return {
    pendingUsd,
    availableUsd,
    totalUsd: totalWalletUsd({ availableUsd, pendingUsd }),
    heldUsd,
    // Zero below the threshold: `withdrawableUsd` is the figure the payout route will honour.
    withdrawableUsd: progress.met ? progress.withdrawableUsd : 0,
    clearedUsd,
    withdrawalThresholdUsd: threshold.thresholdUsd,
    thresholdRegion: threshold.region,
    taskTotalUsd: threshold.taskTotalUsd,
    thresholdTaskCount: threshold.taskCount,
    thresholdShortfallUsd: progress.met ? 0 : progress.shortfallUsd,
    payoutNumber: String(wallet.payoutNumber ?? data.phone ?? ''),
    // Third and last copy of the old two-method coercion: a PayPal member's wallet summary would
    // have reported "M-Pesa", disagreeing with the destination panel on the same page.
    preferredPayoutMethod: (PAYOUT_METHODS as readonly string[]).includes(String(data.preferredPayoutMethod ?? 'M-Pesa'))
      ? (String(data.preferredPayoutMethod ?? 'M-Pesa') as PayoutMethod)
      : 'M-Pesa',
    clearingHours: site.clearingWindowHours,
    minWithdrawalUsd: site.minWithdrawalUsd,
    nextClearingAt,
    usdToKes: rate,
    availableKes: Math.round(availableUsd * rate),
    withdrawableKes: Math.round((progress.met ? progress.withdrawableUsd : 0) * rate),
    pendingKes: Math.round(pendingUsd * rate),
    entries: entriesWithWithdrawals,
    paidTrainings: Array.isArray(data.paidTrainings) ? (data.paidTrainings as string[]).filter((v) => typeof v === 'string') : [],
    qualityScore: Number(data.qualityScore ?? 100) || 100,
    jobsCompleted: Number(data.jobsCompleted ?? 0) || 0,
    accountState: String(data.accountState ?? 'active'),
    kycVerified: data.kycVerified === true,
    destination: payoutDestinationState(data),
    openPayout,
    payoutRequests,
    welcomeBonus: {
      amountUsd: WELCOME_BONUS_USD,
      granted,
      grantedAt: granted && typeof data.signupBonusGrantedAt === 'string' ? data.signupBonusGrantedAt : null,
      pendingFromStaff: data.welcomeBonusPending === true && !granted,
    },
    asOf: new Date().toISOString(),
  }
}

/**
 * The withdrawal threshold for one member, from their own region's board.
 *
 * Deliberately computed, not configured: the platform asked for the sum of the board's card prices,
 * so the board is the source. The region comes from the same resolution the payout uses
 * (`verifiedCountry`, then the payout destination, then the declared country) — not from the request
 * IP, because a member must not be able to lower their own threshold by changing where they connect.
 *
 * Every failure path returns the configured minimum. Raising a threshold wrongly would trap a
 * member's money; but returning 0 would pay out on an empty catalogue, which is the worse mistake.
 */
async function resolveWithdrawalThreshold(
  uid: string,
  data: Record<string, unknown>,
): Promise<{ thresholdUsd: number; region: string; taskTotalUsd: number; taskCount: number }> {
  const fallback = site.minWithdrawalUsd
  try {
    const region = resolveWorkerRegion({
      verifiedCountry: data.verifiedCountry,
      // Exported from the same module that owns the region tables, so there is one resolution path.
      payoutCountry: await resolveWorkerPayoutCountry(uid),
      declaredCountry: data.country,
    }).region
    // Every card the member's board actually renders — including the 46 legacy Kenyan cards, which
    // arrived without a region and used to be invisible here while sitting on the board. The set is
    // built through the same region filter the board route uses, so "what you can see" and "what you
    // must save" are the same list by construction, not by coincidence.
    const { seedJobs } = await import('@/lib/afterworks-data')
    const { seedRegionalJobs } = await import('@/lib/regional-jobs')
    const { listingCards } = await import('@/lib/job-cards')
    const { buildRegionalCatalogue } = await import('@/lib/job-regions')
    const board = buildRegionalCatalogue([...seedJobs(), ...seedRegionalJobs(), ...listingCards()], {
      region: region as never,
      source: 'header',
    })
    const result = withdrawalThresholdUsd(board.jobs as never, region as never, fallback)
    return {
      thresholdUsd: result.thresholdUsd,
      region,
      taskTotalUsd: result.taskTotalUsd,
      taskCount: board.jobs.length,
    }
  } catch (err) {
    console.warn('[wallet] withdrawal threshold fell back to the configured minimum:', err)
    return { thresholdUsd: fallback, region: 'Africa', taskTotalUsd: 0, taskCount: 0 }
  }
}

// ─── Profile save (+ the welcome reward it can release) ──────────────────────

/**
 * The inert profile document shared by public sign-up, console onboarding and first profile save.
 *
 * One rule governs every key here: **defaults only**. The caller layers the member's patch and the
 * derived values on top, so anything this function emits can be overwritten but never overwrite.
 *
 * The wallet is written as leaf paths rather than a nested `wallet` object on purpose. The same
 * write also carries `wallet.payoutNumber` and `wallet.availableUsd`, and Firestore refuses a
 * request that addresses both a field and a path inside it ("Cannot update field 'wallet' and
 * 'wallet.payoutNumber' in the same write"), so a nested object here made the *first* save of a
 * member with no document fail outright — or, once the empties landed, take the values with it.
 */
function blankProfileDocument(uid: string, patch: Record<string, unknown>): Record<string, unknown> {
  const now = new Date().toISOString()
  return {
    uid,
    name: '',
    email: typeof patch.email === 'string' ? patch.email : '',
    location: '',
    country: 'Kenya',
    memberSince: new Date().toLocaleString('en-US', { month: 'short', year: 'numeric' }),
    qualityScore: 100,
    jobsCompleted: 0,
    kycVerified: false,
    accountState: 'active',
    role: 'user',
    isAdmin: false,
    bio: '',
    skills: [],
    languages: [],
    preferredPayoutMethod: 'M-Pesa',
    paidTrainings: [],
    'wallet.pendingUsd': 0,
    'wallet.availableUsd': 0,
    'wallet.payoutNumber': '',
    'wallet.payoutHoldUsd': 0,
    signupBonusGranted: false,
    createdAt: now,
  }
}

/**
 * The document one profile save writes — and the ordering rule that makes it correct.
 *
 * Exported because the order is the bug that was reported ("I click save and it deletes the
 * contents of the fields"), and a rule that important deserves a test rather than a comment:
 *
 *   1. inert defaults, and only when there is no document yet (an account created by console
 *      onboarding, a phone claim, or an interrupted sign-up);
 *   2. the member's patch, on top — never underneath;
 *   3. the derived values the caller adds afterwards (the payout handle, the welcome reward), which
 *      must be able to overwrite a default of zero.
 *
 * The wallet defaults are leaf paths (`wallet.availableUsd`), never a nested `wallet` object: the
 * same write addresses `wallet.payoutNumber` and `wallet.availableUsd`, and Firestore refuses a
 * request that covers both a field and a path inside it.
 */
export function buildProfileUpdate(input: {
  uid: string
  exists: boolean
  patch: Record<string, unknown>
  now?: string
}): Record<string, unknown> {
  const updates: Record<string, unknown> = input.exists ? {} : blankProfileDocument(input.uid, input.patch)
  Object.assign(updates, input.patch)
  updates.updatedAt = input.now ?? new Date().toISOString()
  return updates
}

export type SaveProfileResult = {
  ok: true
  saved: string[]
  dropped: string[]
  completion: ProfileCompletion
  /** Present only when this save released the reward. */
  grantedBonus: { amountUsd: number } | null
  wallet: { pendingUsd: number; availableUsd: number }
  /** True when the member had already been paid the reward before this save. */
  bonusAlreadyGranted: boolean
  /**
   * The referral this save released, when the member was themselves referred and this save is what
   * took their profile to 100%. The bonus goes to the *referrer*, not to this member — this is
   * only so the UI can say "you unlocked $3 for the person who invited you".
   */
  releasedReferral: { referrerName: string; bonusUsd: number } | null
}

/**
 * Saves the member's profile fields and, if the save takes the profile to 100%, credits the
 * welcome reward in the same transaction — so the congratulations popup can fire immediately and
 * truthfully (the client is told the money was already written, not asked to claim it).
 *
 * The same transaction also releases any referral bonus this completion earned for the member's
 * referrer. That is the whole trigger for the referral program, so it has to live here rather
 * than on a separate "claim" endpoint: a separate endpoint is a thing a member can skip, race, or
 * have credited twice, and "I completed my profile and my friend never got paid" is exactly the
 * failure the platform already fixed once for the welcome reward.
 *
 * Idempotent: the welcome reward is keyed by `signup_bonus_<uid>` and the referral bonus by
 * `referral_bonus_<referredUid>` in `wallet_ledger`, so a double-submit, a retry, or a replayed
 * transaction cannot pay either of them twice.
 */
export async function saveMemberProfile(
  uid: string,
  input: Record<string, unknown>,
  {
    actorEmail,
    /**
     * Test seam. The transaction this function opens is bound by Firestore's read-before-write
     * rule, and the rule is only observable against something that enforces it — the tests drive
     * this path with an in-memory Firestore that does (see
     * `tests/profile-save-transaction.test.ts`). Passed as a parameter rather than read from a
     * module global so production always gets `adminDb()`.
     */
    db: injectedDb,
  }: { actorEmail?: string; db?: Firestore } = {},
): Promise<SaveProfileResult> {
  const db = injectedDb ?? adminDb()
  const { patch, dropped } = sanitiseProfilePatch(input, { method: input.preferredPayoutMethod })
  if (Object.keys(patch).length === 0) {
    const existing = await db.collection('users').doc(uid).get()
    const completion = profileCompletion((existing.data() ?? {}) as Record<string, unknown>)
    throw new WalletError(
      dropped.length ? 'Those fields cannot be changed from the app.' : 'Nothing to save yet — fill in at least one field.',
      400,
      completion.complete ? 'nothing_to_save' : 'empty_patch',
    )
  }

  // "One phone number, one account" is enforced *before* the transaction opens, because the check
  // is a query against other people's documents and a transaction that reads a collection it is
  // not going to write is both slower and easier to deadlock. The canonical value it returns
  // replaces whatever was typed, so the document stores E.164 and the comparison key, not prose.
  let phoneResolution: { e164: string; country: string; key: string } | null = null
  if (typeof patch.phone === 'string' && patch.phone.trim()) {
    const countryHint = String(patch.phoneCountry ?? input.phoneCountry ?? 'KE')
    phoneResolution = await assertPhoneAvailable({ raw: patch.phone, country: countryHint, exceptUid: uid })
    patch.phone = phoneResolution.e164
    patch.phoneCountry = phoneResolution.country
  }

  const userRef = db.collection('users').doc(uid)
  const ledgerRef = db.collection('wallet_ledger').doc(PAYOUT_BONUS_LEDGER(uid))
  const claimRef = phoneResolution ? db.collection(PHONE_CLAIMS_COLLECTION).doc(phoneResolution.key) : null

  const result = await db.runTransaction(async (tx) => {
    // ─── Phase 1: every read this transaction will ever make ───────────────────
    //
    // Firestore rejects a transaction that reads after it has written ("Firestore transactions
    // require all reads to be executed before all writes"), and the rejection is a FAILED_PRECONDITION
    // that reaches the member as a 500 — which is exactly what a profile save with a phone number
    // used to do. So the two halves are explicit, and anything that decides *and* writes (the
    // referral bonus) returns writes to be applied in phase 2 rather than applying them itself.
    const [userSnap, ledgerSnap] = await Promise.all([tx.get(userRef), tx.get(ledgerRef)])
    const current = (userSnap.exists ? userSnap.data() : {}) as Record<string, unknown>
    const wallet = asRecord(current.wallet)
    const merged: Record<string, unknown> = { ...current, ...patch }
    const completion = profileCompletion(merged)

    // Serialise the phone claim. The query above gives a good answer and good error copy, but two
    // members saving at the same instant can both pass it; the claim document is the one thing
    // that cannot be both-wrong, because the second transaction to commit conflicts and re-reads.
    let previousClaimKey = ''
    if (claimRef) {
      const claimSnap = await tx.get(claimRef)
      const owner = claimSnap.exists ? String((claimSnap.data() ?? {}).uid ?? '') : ''
      if (owner && owner !== uid) throw phoneTakenError()
      const heldKey = String(current.phoneKey ?? '')
      previousClaimKey = heldKey && heldKey !== phoneResolution!.key ? heldKey : ''
    }

    // The referral bonus is *staged* here — read now, written below — because the phone claim
    // above may have to be written before the profile document is, and a read issued after that
    // write would fail the whole transaction. It credits the *referrer's* pending balance and
    // writes their statement line; this member's own balance is untouched by it.
    const staged = completion.complete ? await stageReferralBonusForCompletedProfile(tx, uid) : null
    const releasedReferral =
      staged?.applied && staged.referrerUid
        ? { referrerName: staged.referrerName || 'the person who referred you', bonusUsd: REFERRAL_BONUS_USD }
        : null

    // ─── Phase 2: every write ─────────────────────────────────────────────────
    const now = new Date().toISOString()
    // Defaults first, patch second, derived values third — see `buildProfileUpdate`. This used to be
    // `{ ...patch }` followed by `Object.assign(updates, blankProfileDocument(...))` for a document
    // that did not exist, so the blanks overwrote the member's own save (location, country, bio,
    // skills, languages, payout method all written empty) and the page redrew as an empty form.
    const updates = buildProfileUpdate({ uid, exists: userSnap.exists, patch, now })
    if (actorEmail) updates.lastModifiedBy = actorEmail
    if (phoneResolution) updates.phoneKey = phoneResolution.key
    // The payout handle follows the phone number the member typed, so a first payout does not ask
    // for the same detail twice.
    if (typeof patch.phone === 'string' && patch.phone.trim()) updates['wallet.payoutNumber'] = patch.phone.trim()

    if (claimRef) {
      tx.set(claimRef, { uid, key: phoneResolution!.key, claimedAt: now }, { merge: true })
      // Release the number this member just gave up, so a correction is not a permanent loss.
      if (previousClaimKey) tx.delete(db.collection(PHONE_CLAIMS_COLLECTION).doc(previousClaimKey))
    }

    // The referrer's balance, statement line and the attribution flip, decided during the reads
    // above. Applying them here keeps "the profile is complete" and "the referral is paid" atomic.
    if (staged?.writes.length) applyStagedWrites(tx, staged.writes)

    const alreadyGranted = current.signupBonusGranted === true || ledgerSnap.exists
    let grantedBonus: { amountUsd: number } | null = null
    let availableUsd = Number(wallet.availableUsd ?? 0) || 0

    if (completion.complete && !alreadyGranted) {
      grantedBonus = { amountUsd: WELCOME_BONUS_USD }
      availableUsd = roundUsd(availableUsd + WELCOME_BONUS_USD)
      updates['wallet.availableUsd'] = availableUsd
      updates.signupBonusGranted = true
      updates.signupBonusGrantedAt = now
      updates.welcomeBonusPending = false
      tx.set(ledgerRef, {
        id: PAYOUT_BONUS_LEDGER(uid),
        uid,
        kind: 'signup_bonus',
        status: 'cleared',
        amountUsd: WELCOME_BONUS_USD,
        currency: 'USD',
        description: 'Completed your profile',
        createdAt: now,
        clearedAt: now,
        createdBy: 'system:profile-completion',
      })
    }

    // The inert defaults (when there was no document) are already at the bottom of `updates`, with
    // the patch and every derived value layered on top — see the comment where `updates` is built.
    tx.set(userRef, updates, { merge: true })
    return {
      completion,
      grantedBonus,
      alreadyGranted,
      releasedReferral,
      wallet: {
        pendingUsd: roundUsd(Number(wallet.pendingUsd ?? 0) || 0),
        availableUsd: roundUsd(availableUsd),
      },
    }
  })

  await createAuditEntry(
    result.grantedBonus ? 'PROFILE_COMPLETED_REWARD_GRANTED' : 'PROFILE_UPDATED',
    {
      uid,
      fields: Object.keys(patch),
      dropped,
      completion: result.completion.percent,
      rewardUsd: result.grantedBonus?.amountUsd,
      releasedReferralUsd: result.releasedReferral?.bonusUsd,
    },
    actorEmail || `member:${uid}`,
  )

  // The transaction has committed by now, so the money is real; telling the referrer about it is
  // a courtesy that must never be able to fail the save that earned it.
  if (result.releasedReferral) await notifyReferralQualified(uid).catch(() => {})

  return {
    ok: true,
    saved: Object.keys(patch),
    dropped,
    completion: result.completion,
    grantedBonus: result.grantedBonus,
    wallet: result.wallet,
    bonusAlreadyGranted: result.alreadyGranted,
    releasedReferral: result.releasedReferral,
  }
}

// ─── Welcome reward ──────────────────────────────────────────────────────────

export type GrantBonusResult = {
  granted: boolean
  amountUsd: number
  completion: ProfileCompletion
  /** Why the reward was not paid — phrased for whoever asked. */
  reason: string | null
}

/**
 * Pays the welcome reward exactly once.
 *
 * `actor` describes who asked, and it decides the rule:
 *  • `member`  — requires a 100% profile (the member cannot self-grant);
 *  • `operator` — allows an operator to pay a member they onboarded even when a field is missing
 *    (the operator knows why), but never a second time.
 */
export async function grantWelcomeBonus(input: {
  uid: string
  actor: string
  actorKind: 'member' | 'operator'
  amountUsd?: number
  reason?: string
}): Promise<GrantBonusResult> {
  const db = adminDb()
  const amount = roundUsd(input.amountUsd ?? WELCOME_BONUS_USD)
  if (!(amount > 0) || amount > 500) throw new WalletError('That reward amount is not allowed.', 400, 'invalid_amount')

  const userRef = db.collection('users').doc(input.uid)
  const ledgerRef = db.collection('wallet_ledger').doc(PAYOUT_BONUS_LEDGER(input.uid))

  const outcome = await db.runTransaction(async (tx) => {
    const [userSnap, ledgerSnap] = await Promise.all([tx.get(userRef), tx.get(ledgerRef)])
    if (!userSnap.exists) throw new WalletError('No such member.', 404, 'member_missing')
    const data = (userSnap.data() ?? {}) as Record<string, unknown>
    const completion = profileCompletion(data)

    if (data.signupBonusGranted === true || ledgerSnap.exists) {
      return { granted: false, completion, reason: 'The welcome reward has already been paid to this account.' }
    }
    if (input.actorKind === 'member' && !completion.complete) {
      return {
        granted: false,
        completion,
        reason: `Finish your profile to claim the reward — still missing: ${completion.missingLabels.join(', ')}.`,
      }
    }

    const wallet = asRecord(data.wallet)
    const now = new Date().toISOString()
    tx.set(
      userRef,
      {
        'wallet.availableUsd': roundUsd((Number(wallet.availableUsd ?? 0) || 0) + amount),
        signupBonusGranted: true,
        signupBonusGrantedAt: now,
        welcomeBonusPending: false,
        updatedAt: now,
      },
      { merge: true },
    )
    tx.set(ledgerRef, {
      id: PAYOUT_BONUS_LEDGER(input.uid),
      uid: input.uid,
      kind: 'signup_bonus',
      status: 'cleared',
      amountUsd: amount,
      currency: 'USD',
      description: input.actorKind === 'operator' ? 'Welcome reward (added by support)' : 'Completed your profile',
      createdAt: now,
      clearedAt: now,
      createdBy: input.actor,
      reason: input.reason ? sanitizeLine(input.reason, 200) : undefined,
    })
    return { granted: true, completion, reason: null as string | null }
  })

  if (outcome.granted) {
    await createAuditEntry(
      'WELCOME_BONUS_GRANTED',
      { uid: input.uid, amountUsd: amount, by: input.actorKind, reason: input.reason?.slice(0, 200) },
      input.actor,
    )
    if (input.actorKind === 'operator') {
      await notifyUser(input.uid, {
        title: `Welcome reward added — ${formatUsd(amount)}`,
        body: 'Our team added your welcome reward to your available balance. Complete your profile if you have not already.',
        tone: 'success',
        link: '/wallet',
      })
    }
  }

  return { granted: outcome.granted, amountUsd: amount, completion: outcome.completion, reason: outcome.reason }
}

// ─── Payout requests (member side) ───────────────────────────────────────────

export type SubmitPayoutResult = {
  request: PayoutRequestRow
  wallet: { pendingUsd: number; availableUsd: number; heldUsd: number; withdrawableUsd: number }
}

/**
 * Places a hold on part of the member's available balance and queues a payout for review.
 *
 * The open-request guard document (`payout_open/{uid}`) is written in the same transaction as the
 * request, so two parallel taps — or a retry over a flaky connection — cannot open two payouts
 * against the same balance: the second transaction finds the guard row and refuses.
 */
export async function submitPayoutRequest(input: { uid: string; amountUsd: number; actorEmail: string }): Promise<SubmitPayoutResult> {
  const db = adminDb()
  const uid = input.uid

  // Settle anything matured first, so a member withdrawing the moment their clearing window ends is
  // not told "nothing is withdrawable yet".
  await getMemberWallet(uid).catch(() => null)

  const userRef = db.collection('users').doc(uid)
  const guardRef = db.collection('payout_open').doc(uid)
  const requestRef = db.collection('payout_requests').doc()

  const outcome = await db.runTransaction(async (tx) => {
    const [userSnap, guardSnap] = await Promise.all([tx.get(userRef), tx.get(guardRef)])
    if (!userSnap.exists) throw new WalletError('Your profile record could not be found. Contact support.', 404, 'profile_missing')
    const data = (userSnap.data() ?? {}) as Record<string, unknown>
    const wallet = asRecord(data.wallet)

    if (guardSnap.exists) {
      throw new WalletError(
        'You already have a payout request in progress. Cancel it or wait for it to be paid before requesting another.',
        409,
        'payout_already_open',
      )
    }
    if (data.kycVerified !== true) {
      throw new WalletError('Verify your identity (KYC) before withdrawing. It takes a few minutes from your profile page.', 403, 'kyc_required')
    }
    const accountState = String(data.accountState ?? 'active')
    if (accountState !== 'active') {
      throw new WalletError(
        `Withdrawals are paused on this account (${accountState.replace(/_/g, ' ')}). Contact support if this is unexpected.`,
        403,
        'account_restricted',
      )
    }

    const destinationCheck = validatePayoutDestination({
      method: data.preferredPayoutMethod,
      accountName: data.name,
      phone: data.phone ?? wallet.payoutNumber,
      accountNumber: data.phone ?? wallet.payoutNumber,
      bankName: data.bankName,
      bankBranch: data.bankBranch,
      bankAccountNumber: data.bankAccountNumber,
      paypalEmail: data.paypalEmail,
    })
    if (!destinationCheck.ok) {
      throw new WalletError(`${destinationCheck.error} Add your payout details on the profile page.`, 400, 'destination_incomplete')
    }
    // The destination may be recorded and still not be payable yet. Refuse here, before any money
    // is held: a request that takes the amount out of `availableUsd` and can never be sent would
    // sit in the console until someone refunded it by hand.
    if (!isPayoutMethodPayable(destinationCheck.destination.method)) {
      throw new WalletError(
        payoutMethodPendingNote(destinationCheck.destination.method) ??
          'That payout method is not available yet.',
        400,
        'method_not_payable',
      )
    }

    const availableUsd = roundUsd(Number(wallet.availableUsd ?? 0) || 0)
    const heldUsd = roundUsd(Number(wallet.payoutHoldUsd ?? 0) || 0)
    // Two gates, checked in the order the member meets them: the board-derived threshold first (their
    // earnings are not withdrawable at all until they clear it), then the per-request minimum.
    const threshold = await resolveWithdrawalThreshold(uid, data)
    const progress = withdrawalProgress({ availableUsd, heldUsd, thresholdUsd: threshold.thresholdUsd })
    if (!progress.met) {
      throw new WalletError(
        `Your earnings stay in your balance until they reach $${threshold.thresholdUsd.toFixed(2)} — the total of the ${threshold.region} board’s task prices, plus $1. ` +
          `You have $${progress.withdrawableUsd.toFixed(2)} saved, so $${progress.shortfallUsd.toFixed(2)} to go.`,
        400,
        'below_withdrawal_threshold',
      )
    }
    const amountCheck = validateWithdrawalAmount(Number(input.amountUsd), progress.withdrawableUsd, site.minWithdrawalUsd)
    if (!amountCheck.ok) throw new WalletError(amountCheck.error, 400, 'invalid_amount')

    const amountUsd = amountCheck.amountUsd
    const rate = getExchangeRateUsdToKes()
    const now = new Date().toISOString()
    const payoutBy = new Date(Date.now() + 24 * 3600_000).toISOString()
    const row = {
      id: requestRef.id,
      uid,
      email: String(data.email ?? input.actorEmail ?? ''),
      name: String(data.name ?? ''),
      amountUsd,
      amountKes: Math.round(amountUsd * rate),
      usdToKes: rate,
      status: 'pending' as PayoutRequestStatus,
      method: destinationCheck.destination.method,
      accountName: destinationCheck.destination.accountName,
      accountNumber: destinationCheck.destination.accountNumber,
      bankName: destinationCheck.destination.bankName,
      bankBranch: destinationCheck.destination.bankBranch,
      bankAccountNumber: destinationCheck.destination.bankAccountNumber,
      paypalEmail: destinationCheck.destination.paypalEmail,
      destinationLabel: describeDestination(destinationCheck.destination),
      requestedAt: now,
      createdAt: now,
      updatedAt: now,
      payoutBy,
      history: [{ status: 'pending', at: now, by: `member:${uid}` }],
      source: 'member-app',
    }

    tx.set(
      userRef,
      {
        'wallet.availableUsd': roundUsd(availableUsd - amountUsd),
        'wallet.payoutHoldUsd': roundUsd(heldUsd + amountUsd),
        updatedAt: now,
      },
      { merge: true },
    )
    tx.set(requestRef, row)
    tx.set(guardRef, { uid, requestId: requestRef.id, amountUsd, createdAt: now })
    return {
      row,
      // `pendingUsd` is untouched by a withdrawal (the hold comes out of *available*), but it is
      // returned too so a caller that renders the response cannot show the clearing balance as zero.
      wallet: {
        pendingUsd: roundUsd(Number(wallet.pendingUsd ?? 0) || 0),
        availableUsd: roundUsd(availableUsd - amountUsd),
        heldUsd: roundUsd(heldUsd + amountUsd),
      },
    }
  })

  await createAuditEntry(
    'PAYOUT_REQUESTED',
    {
      uid,
      requestId: outcome.row.id,
      amountUsd: outcome.row.amountUsd,
      amountKes: outcome.row.amountKes,
      method: outcome.row.method,
      destination: outcome.row.destinationLabel,
    },
    input.actorEmail,
  )

  await notifyUser(uid, {
    title: `Withdrawal requested — ${formatUsd(outcome.row.amountUsd)}`,
    body: `${site.payoutSla} You will see it move to "Paid" once the transfer is sent.`,
    tone: 'info',
    link: '/wallet',
  })

  return {
    request: mapPayoutRequest(outcome.row.id, outcome.row as unknown as Record<string, unknown>),
    wallet: {
      pendingUsd: outcome.wallet.pendingUsd,
      availableUsd: outcome.wallet.availableUsd,
      heldUsd: outcome.wallet.heldUsd,
      withdrawableUsd: roundUsd(Math.max(0, outcome.wallet.availableUsd - outcome.wallet.heldUsd)),
    },
  }
}

/** Cancels a request the member no longer wants, releasing the hold back to their balance. */
export async function cancelPayoutRequest(input: { uid: string; requestId: string }): Promise<{ request: PayoutRequestRow; releasedUsd: number }> {
  return settlePayoutRequest({
    requestId: input.requestId,
    to: 'cancelled',
    actorEmail: `member:${input.uid}`,
    reason: 'Cancelled by the member',
    expectUid: input.uid,
  })
}

// ─── Payout requests (queue, admin side) ─────────────────────────────────────

export type PayoutListResult = {
  rows: PayoutRequestRow[]
  nextCursor: string | null
  hasMore: boolean
  pageSize: number
  summary: PayoutQueueSummary
  degraded?: string
}

function matchesSearch(row: PayoutRequestRow, search: string): boolean {
  if (!search) return true
  return (
    row.email.toLowerCase().includes(search) ||
    row.name.toLowerCase().includes(search) ||
    row.uid.toLowerCase().includes(search) ||
    row.requestedAt.toLowerCase().includes(search) ||
    row.destination.accountNumber.toLowerCase().includes(search) ||
    row.payoutReference.toLowerCase().includes(search)
  )
}

/** Backs the console queue and the member's own history (via `uid`). */
export async function listPayoutRequests(opts: {
  uid?: string
  status?: string
  search?: string
  pageSize?: number
  cursor?: string | null
  withSummary?: boolean
}): Promise<PayoutListResult> {
  const db = dbOrNull()
  const pageSize = Math.min(100, Math.max(5, opts.pageSize ?? 25))
  if (!db) {
    return { rows: [], nextCursor: null, hasMore: false, pageSize, summary: emptySummary(), degraded: 'Admin SDK unavailable' }
  }
  const search = normaliseSearch(opts.search)
  const col = db.collection('payout_requests')

  // Search is server-side across a bounded window, not a filter of the page already returned.
  // The cursor is an offset scoped to this query, so switching status or search starts at row 1.
  if (search) {
    try {
      let query: Query = col.orderBy('createdAt', 'desc')
      if (opts.uid) query = query.where('uid', '==', opts.uid)
      if (opts.status && opts.status !== 'all') query = query.where('status', '==', opts.status)
      const snap = await query.limit(ADMIN_SEARCH_SCAN_LIMIT).get()
      const matches = snap.docs
        .map((doc) => mapPayoutRequest(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
        .filter((row) => payoutMatchesSearch(row, search))
      const page = paginateSearchResults(matches, {
        scope: `payouts|${opts.uid ?? 'all'}|${opts.status ?? 'all'}|${search}`,
        pageSize,
        cursor: opts.cursor,
      })
      return {
        rows: page.rows,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        pageSize,
        summary: opts.withSummary === false ? emptySummary() : await getPayoutQueueSummary(),
        ...(snap.size >= ADMIN_SEARCH_SCAN_LIMIT
          ? {
              degraded: `Searched the most recent ${ADMIN_SEARCH_SCAN_LIMIT.toLocaleString('en-US')} requests. Narrow the query if the request is not listed.`,
            }
          : {}),
      }
    } catch (err) {
      console.warn('[payouts] search read failed, falling back to a page scan:', err instanceof Error ? err.message : err)
    }
  }

  let rows: PayoutRequestRow[] = []
  let degraded: string | undefined
  try {
    let query = col.orderBy('createdAt', 'desc') as ReturnType<typeof col.orderBy>
    if (opts.uid) query = query.where('uid', '==', opts.uid) as typeof query
    if (opts.status && opts.status !== 'all') query = query.where('status', '==', opts.status) as typeof query
    if (opts.cursor) query = query.startAfter(opts.cursor) as typeof query
    const snap = await query.limit(pageSize + 1).get()
    rows = snap.docs.map((doc) => mapPayoutRequest(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
  } catch (err) {
    degraded = 'Ordered payout read failed (composite index missing?), so this page is a bounded scan.'
    console.warn('[payouts] ordered read failed:', err instanceof Error ? err.message : err)
    let query = col.limit(pageSize * 2) as ReturnType<typeof col.limit>
    if (opts.uid) query = query.where('uid', '==', opts.uid) as unknown as ReturnType<typeof col.limit>
    try {
      const snap = await query.get()
      rows = snap.docs
        .map((doc) => mapPayoutRequest(doc.id, (doc.data() ?? {}) as Record<string, unknown>))
        .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
    } catch (err2) {
      console.error('[payouts] fallback read failed:', err2)
      rows = []
    }
  }

  const hasMore = rows.length > pageSize
  if (hasMore) rows = rows.slice(0, pageSize)
  if (search) rows = rows.filter((row) => matchesSearch(row, search))

  return {
    rows,
    nextCursor: hasMore && rows.length ? rows[rows.length - 1]!.requestedAt : null,
    hasMore,
    pageSize,
    summary: opts.withSummary === false ? emptySummary() : await getPayoutQueueSummary(),
    ...(degraded ? { degraded } : {}),
  }
}

function emptySummary(): PayoutQueueSummary {
  return { pending: 0, approved: 0, processing: 0, paid: 0, rejected: 0, failed: 0, cancelled: 0, heldUsd: 0, paidUsd: 0, oldestPendingAt: null }
}

async function countOrFallback(build: () => Query, fallbackLimit = 400): Promise<number> {
  try {
    // Aggregation count: one query, not N document reads.
    const snap = await build().count().get()
    return snap.data().count
  } catch {
    try {
      const snap = await build().limit(fallbackLimit).get()
      return snap.size
    } catch {
      return 0
    }
  }
}

/** Queue health for the console header: how much is waiting, and how much is being held. */
export async function getPayoutQueueSummary(): Promise<PayoutQueueSummary> {
  const db = dbOrNull()
  if (!db) return emptySummary()
  const col = db.collection('payout_requests')
  const statuses: PayoutRequestStatus[] = ['pending', 'approved', 'processing', 'paid', 'rejected', 'failed', 'cancelled']

  const counts = await Promise.all(statuses.map((status) => countOrFallback(() => col.where('status', '==', status))))
  const summary = emptySummary()
  statuses.forEach((status, index) => {
    summary[status] = counts[index] ?? 0
  })

  try {
    const openSnap = await col.where('status', 'in', ['pending', 'approved', 'processing']).select('amountUsd', 'createdAt').limit(400).get()
    openSnap.forEach((doc) => {
      const data = (doc.data() ?? {}) as Record<string, unknown>
      summary.heldUsd = roundUsd(summary.heldUsd + (Number(data.amountUsd ?? 0) || 0))
      const at = String(data.createdAt ?? '')
      if (at && (!summary.oldestPendingAt || at < summary.oldestPendingAt)) summary.oldestPendingAt = at
    })
  } catch {
    /* counts still stand */
  }

  try {
    const paidSnap = await col.where('status', '==', 'paid').select('amountUsd').limit(400).get()
    paidSnap.forEach((doc) => {
      const data = (doc.data() ?? {}) as Record<string, unknown>
      summary.paidUsd = roundUsd(summary.paidUsd + (Number(data.amountUsd ?? 0) || 0))
    })
  } catch {
    /* counts still stand */
  }

  return summary
}

export type PayoutTransitionInput = {
  requestId: string
  to: PayoutRequestStatus
  actorEmail: string
  reason?: string
  payoutReference?: string
  /** When set, the caller must own the request (member-initiated cancellations). */
  expectUid?: string
}

/**
 * The single money-moving transition for a payout request, used by the console buttons and by the
 * member's own cancel.
 *
 * Guarantees:
 *  • the state machine in `lib/payouts.ts` is enforced (no "paid" after "rejected");
 *  • `paid` debits the held amount and writes the provider reference into the ledger;
 *  • `rejected` / `failed` / `cancelled` release the hold back to the member's available balance;
 *  • the open-request guard is removed exactly once, on the move out of the open states, so the
 *    member can request again immediately;
 *  • every move is audited with the actor and (for money leaving) the reference.
 */
export async function settlePayoutRequest(input: PayoutTransitionInput): Promise<{ request: PayoutRequestRow; releasedUsd: number; debitedUsd: number; fromStatus: PayoutRequestStatus }> {
  const db = adminDb()
  const requestRef = db.collection('payout_requests').doc(input.requestId)

  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(requestRef)
    if (!snap.exists) throw new WalletError('That payout request no longer exists.', 404, 'payout_missing')
    const row = mapPayoutRequest(snap.id, (snap.data() ?? {}) as Record<string, unknown>)
    if (input.expectUid && row.uid !== input.expectUid) {
      throw new WalletError('That payout request belongs to another account.', 403, 'payout_not_yours')
    }
    if (row.status === input.to) return { row, releasedUsd: 0, debitedUsd: 0, fromStatus: row.status, noop: true }
    if (!canTransitionPayout(row.status, input.to)) {
      throw new WalletError(
        `A ${row.status.replace(/_/g, ' ')} request cannot be moved to ${input.to.replace(/_/g, ' ')}.`,
        409,
        'invalid_transition',
      )
    }
    // A legal transition is not necessarily a *possible* one. PayPal is stored on the wallet but
    // has no disbursement integration, and the console only hides the button — the API has to
    // refuse too, or a request could be marked paid by hand-carried JSON and the member's USD
    // would never leave the building. Refused before the ledger is touched, inside the same
    // transaction, so no partial write survives.
    const settlementRefusal = payoutSettlementRefusal(input.to, row.method)
    if (settlementRefusal) throw new WalletError(settlementRefusal, 409, 'method_not_payable')
    if (input.expectUid && !isCancellablePayoutStatus(row.status)) {
      throw new WalletError('This payout is already being sent and can no longer be cancelled.', 409, 'payout_not_cancellable')
    }
    if ((PAYOUT_REASON_REQUIRED as readonly string[]).includes(input.to) && !(input.reason ?? '').trim()) {
      throw new WalletError('Add a short reason so the member knows what happened.', 400, 'reason_required')
    }
    if (requiresPayoutReference(input.to) && !(input.payoutReference ?? '').trim()) {
      throw new WalletError('Add the provider reference (M-Pesa code or bank reference) before marking it paid.', 400, 'reference_required')
    }

    const userRef = db.collection('users').doc(row.uid)
    const guardRef = db.collection('payout_open').doc(row.uid)
    const [userSnap, guardSnap] = await Promise.all([tx.get(userRef), tx.get(guardRef)])
    const data = (userSnap.data() ?? {}) as Record<string, unknown>
    const wallet = asRecord(data.wallet)
    const availableUsd = roundUsd(Number(wallet.availableUsd ?? 0) || 0)
    const heldUsd = roundUsd(Number(wallet.payoutHoldUsd ?? 0) || 0)

    const now = new Date().toISOString()
    const note = sanitizeLine(input.reason ?? '', 200)
    const reference = sanitizeLine(input.payoutReference ?? '', 60)
    const updates: Record<string, unknown> = {
      status: input.to,
      updatedAt: now,
      history: FieldValue.arrayUnion({ status: input.to, at: now, by: input.actorEmail, note: note || undefined }),
    }

    let releasedUsd = 0
    let debitedUsd = 0

    if (input.to === 'approved' || input.to === 'processing') {
      updates.reviewedBy = input.actorEmail
      updates.reviewedAt = now
    }

    if (input.to === 'paid') {
      debitedUsd = roundUsd(Math.min(row.amountUsd, heldUsd || row.amountUsd))
      updates.paidAt = now
      updates.payoutReference = reference
      updates.reviewedBy = input.actorEmail
      updates.reviewedAt = now
      tx.set(
        userRef,
        { 'wallet.payoutHoldUsd': roundUsd(Math.max(0, heldUsd - row.amountUsd)), updatedAt: now },
        { merge: true },
      )
      // The member's statement line. `pending` balances and cleared credits keep their own rows;
      // this is the money leaving, written once per request id.
      tx.set(db.collection('wallet_ledger').doc(`payout_${row.id}`), {
        id: `payout_${row.id}`,
        uid: row.uid,
        kind: 'withdrawal',
        status: 'cleared',
        amountUsd: row.amountUsd,
        amountKes: row.amountKes,
        currency: 'USD',
        payoutRequestId: row.id,
        method: row.method,
        destinationLabel: row.destinationLabel,
        reference,
        description: `Withdrawal to ${row.destinationLabel}`,
        createdAt: now,
        clearedAt: now,
        createdBy: input.actorEmail,
      })
    }

    if ((['rejected', 'failed', 'cancelled'] as string[]).includes(input.to)) {
      releasedUsd = roundUsd(Math.min(row.amountUsd, Math.max(0, heldUsd)))
      if (releasedUsd > 0) {
        tx.set(
          userRef,
          {
            'wallet.availableUsd': roundUsd(availableUsd + releasedUsd),
            'wallet.payoutHoldUsd': roundUsd(Math.max(0, heldUsd - releasedUsd)),
            updatedAt: now,
          },
          { merge: true },
        )
      }
      if (input.to === 'rejected') updates.reason = note
      if (input.to === 'failed') updates.failureReason = note
      if (input.to === 'cancelled') updates.cancelledAt = now
    }

    tx.set(requestRef, updates, { merge: true })

    // Release the "one open request" guard only when the request leaves the open states *and* the
    // guard still points at this request (an older request settling must not unlock a newer one).
    const openAfter = isOpenPayoutStatus(input.to)
    const guardRequestId = guardSnap.exists ? String(((guardSnap.data() ?? {}) as Record<string, unknown>).requestId ?? '') : ''
    if (!openAfter && guardSnap.exists && (!guardRequestId || guardRequestId === row.id)) {
      tx.delete(guardRef)
    }

    return {
      row: mapPayoutRequest(row.id, { ...(snap.data() ?? {}), ...updates, history: [...row.history, { status: input.to, at: now, by: input.actorEmail, note: note || undefined }] }),
      releasedUsd,
      debitedUsd,
      fromStatus: row.status,
      noop: false,
    }
  })

  if (outcome.noop) return { request: outcome.row, releasedUsd: 0, debitedUsd: 0, fromStatus: outcome.fromStatus }

  await createAuditEntry(
    `PAYOUT_${input.to.toUpperCase()}`,
    {
      requestId: input.requestId,
      uid: outcome.row.uid,
      amountUsd: outcome.row.amountUsd,
      releasedUsd: outcome.releasedUsd,
      debitedUsd: outcome.debitedUsd,
      reference: input.payoutReference ? sanitizeLine(input.payoutReference, 60) : undefined,
      reason: input.reason?.slice(0, 200),
      by: input.actorEmail,
    },
    input.actorEmail,
  )

  // Tell the member, in their own words.
  const amount = formatUsd(outcome.row.amountUsd)
  const messages: Partial<Record<PayoutRequestStatus, { title: string; body: string; tone: 'success' | 'info' | 'warning' | 'danger' }>> = {
    approved: { title: `Withdrawal ${amount} approved`, body: 'It is queued for the next payout run. No action needed.', tone: 'success' },
    processing: { title: `Withdrawal ${amount} is on its way`, body: 'The transfer is with the provider. Mobile money usually lands within minutes.', tone: 'info' },
    paid: {
      title: `Withdrawal ${amount} paid`,
      body: `Sent to ${outcome.row.destinationLabel}${input.payoutReference ? ` · ref ${sanitizeLine(input.payoutReference, 40)}` : ''}.`,
      tone: 'success',
    },
    rejected: {
      title: `Withdrawal ${amount} was not approved`,
      body: `${input.reason ? `${sanitizeLine(input.reason, 180)}. ` : ''}The money is back in your available balance.`,
      tone: 'warning',
    },
    failed: {
      title: `Withdrawal ${amount} could not be sent`,
      body: `${input.reason ? `${sanitizeLine(input.reason, 180)}. ` : ''}The provider rejected the transfer, so the money is back in your available balance.`,
      tone: 'danger',
    },
    cancelled: { title: `Withdrawal ${amount} cancelled`, body: 'The money is back in your available balance.', tone: 'info' },
  }
  const message = messages[input.to]
  if (message) await notifyUser(outcome.row.uid, { ...message, link: '/wallet' })

  return { request: outcome.row, releasedUsd: outcome.releasedUsd, debitedUsd: outcome.debitedUsd, fromStatus: outcome.fromStatus }
}
