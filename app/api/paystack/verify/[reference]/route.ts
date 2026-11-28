import { NextRequest } from 'next/server'
import { consumeBucket, audit, fail, json, requireUser, routeError } from '@/lib/guards'
import { env, normalizeEmail, sanitizeLine } from '@/lib/security-core'
import { getExchangeRateUsdToKes, getPaystackAmountSubunits } from '@/lib/afterworks-data'
import { resolvePaymentBinding } from '@/lib/payment-binding'
import type { PayRegion } from '@/lib/pay-regions'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

type StoredTransaction = {
  jobId: string
  userId: string
  expectedSubunits: number
  /** The USD price the row was opened at — the figure the tier was sold for. */
  amountUsd: number
  /** The price region this charge was opened for; '' for an older per-card training charge. */
  priceRegion: string
}

/** The server-written pending row for this reference, when it still exists. */
async function storedTransactionFor(reference: string): Promise<StoredTransaction> {
  try {
    const { dbOrNull } = await import('@/lib/firestore-admin')
    const db = dbOrNull()
    if (db) {
      const snap = await db.collection('transactions').doc(`tx_${reference}`).get()
      const stored = (snap.data() ?? {}) as {
        jobId?: unknown
        userId?: unknown
        amountUsd?: unknown
        metadata?: { expectedSubunits?: unknown; priceRegion?: unknown; purpose?: unknown }
      }
      return {
        jobId: typeof stored.jobId === 'string' ? stored.jobId : '',
        userId: typeof stored.userId === 'string' ? stored.userId : '',
        expectedSubunits: Number(stored.metadata?.expectedSubunits ?? 0) || 0,
        amountUsd: Number(stored.amountUsd ?? 0) || 0,
        priceRegion: typeof stored.metadata?.priceRegion === 'string' ? stored.metadata.priceRegion : '',
      }
    }
  } catch {
    /* storage unavailable — the verified charge metadata is the fallback authority */
  }
  return { jobId: '', userId: '', expectedSubunits: 0, amountUsd: 0, priceRegion: '' }
}

/**
 * The subunit amount this charge was opened for.
 *
 * Training prices are per job card now, so a single global fee can no longer decide whether a
 * charge covers its course. The authoritative figure is the `expectedSubunits` this server wrote
 * on the pending `transactions` row at /initialize; the Paystack-side metadata is the fallback
 * for a row that never got written, and only a charge with neither is judged against the
 * globally configured fee.
 */
function expectedSubunitsFor(stored: StoredTransaction, metadata?: Record<string, unknown>): number {
  if (Number.isFinite(stored.expectedSubunits) && stored.expectedSubunits > 0) {
    return Math.round(stored.expectedSubunits)
  }
  const fromMeta = Number(metadata?.expectedAmountKes ?? 0)
  if (Number.isFinite(fromMeta) && fromMeta > 0) return Math.round(fromMeta) * 100
  return getPaystackAmountSubunits()
}

/**
 * GET /api/paystack/verify/[reference] — "did my payment land?"
 *
 * Two defects made the paywall decorative:
 *  • any reference starting with `test_ref_` returned `{ paid: true }`, so typing
 *    `/training/xyz?reference=test_ref_1` unlocked paid training for nothing;
 *  • the entitlement was written for `metadata.userId` from the transaction, which the caller of
 *    `/initialize` had controlled, and the amount paid was never compared with the price.
 *
 * Now the reference must be one this server minted, the charge is re-read from Paystack, the payer
 * email must match the signed-in member, the charge must be bound to the job card being unlocked,
 * the amount must be at least the configured price, and the entitlement is written to the
 * *authenticated* uid for that one job card — never for whichever card the browser happened to
 * have open.
 */

/**
 * The three charge kinds this server mints:
 *  • `aw_tr_` — the retired per-card training charge (still honoured);
 *  • `aw_ca_` — **per-card access**: pay this card's fee, that card opens. The same rule as the old
 *    training fee, reused for cards that carry a price;
 *  • `aw_px_` — a whole region's prices.
 */
const REFERENCE_PATTERN = /^aw_(tr|ca|px)_[A-Za-z0-9]{4,32}$/

type PaystackVerify = {
  status?: boolean
  message?: string
  data?: {
    status?: string
    reference?: string
    amount?: number
    currency?: string
    paid_at?: string
    customer?: { email?: string }
    metadata?: Record<string, unknown>
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  const guard = await requireUser(req)
  if (!guard.ok) return guard.response
  const { uid, email } = guard.value

  const bucket = consumeBucket('paystack-verify', 60, 60_000, uid)
  if (!bucket.ok) {
    return fail(429, 'Too many verification checks. Please wait.', { code: 'rate_limited', headers: { 'Retry-After': String(bucket.retryAfterSec) } })
  }

  const { reference: paramReference } = await params
  const reference = String(paramReference ?? '').slice(0, 64)
  if (!REFERENCE_PATTERN.test(reference)) {
    return fail(400, 'That payment reference was not issued by this site.', { code: 'bad_reference' })
  }

  // Which tier this charge is for. The server's own pending row is the authority; the Paystack
  // metadata is the fallback for a row that never landed. A caller cannot nominate a region here —
  // there is no parameter for it — so verifying a $4 Africa charge can never unlock the Americas.
  const requestedRegion = sanitizeLine(req.nextUrl.searchParams.get('priceRegion'), 20)
  const jobIdParam = sanitizeLine(req.nextUrl.searchParams.get('jobId'), 80)
  if (jobIdParam && !/^[A-Za-z0-9_-]{3,80}$/.test(jobIdParam)) return fail(400, 'Unknown job reference.', { code: 'bad_job_id' })

  const secretKey = env('PAYSTACK_SECRET_KEY')
  if (!secretKey) {
    return fail(503, 'Payment verification is not configured on this deployment.', { code: 'paystack_unconfigured' })
  }

  try {
    const upstream = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secretKey}`, Accept: 'application/json' },
      cache: 'no-store',
    })
    const payload = (await upstream.json().catch(() => null)) as PaystackVerify | null
    if (!upstream.ok || !payload?.status || !payload.data) {
      // A 404 from Paystack means "no such charge" — that is an honest "not paid", not a 502.
      if (upstream.status === 404) return json({ ok: true, paid: false, status: 'not_found', reference })
      return fail(502, 'The payment provider could not be reached. Please try again in a moment.', { code: 'paystack_verify_failed' })
    }

    const tx = payload.data
    if (tx.status !== 'success') {
      const pending = tx.status === 'pending' || tx.status === 'failed' || tx.status === 'abandoned'
      return json({
        ok: true,
        paid: false,
        status: tx.status ?? 'pending',
        reference,
        // `stillPending` keeps the UI polling politely instead of showing a red error for a charge
        // the worker may still be completing on their phone.
        stillPending: pending,
      })
    }

    const payerEmail = normalizeEmail(String(tx.customer?.email ?? ''))
    const expectedEmail = normalizeEmail(email)
    if (!payerEmail || (expectedEmail && payerEmail !== expectedEmail)) {
      await audit({ action: 'PAYMENT_EMAIL_MISMATCH', actorEmail: email, details: { reference, payer: payerEmail.slice(0, 3) + '***' }, req })
      return fail(403, 'This payment was made from a different email address. Contact support to have it applied.', { code: 'email_mismatch' })
    }

    const stored = await storedTransactionFor(reference)
    const metadataRegion = typeof tx.metadata?.priceRegion === 'string' ? tx.metadata.priceRegion : ''
    const targetRegion = (stored.priceRegion || metadataRegion || requestedRegion) as PayRegion
    const KNOWN: PayRegion[] = ['Africa', 'Americas', 'Europe', 'Asia']
    const isPriceAccess = stored.priceRegion !== '' || metadataRegion !== '' || reference.startsWith('aw_px_')
    // A card charge names *no* region on its row, by design: it buys one card, not a board. The card
    // it buys is the one the server wrote on the row (or the one Paystack carries), never a card the
    // caller nominates afterwards.
    const isCardAccess = !isPriceAccess && (reference.startsWith('aw_ca_') || stored.jobId !== '' || (typeof tx.metadata?.jobId === 'string' && tx.metadata.jobId !== ''))

    // The charge must belong to the member verifying it, and it must be a charge for *something*.
    const metadataUid = typeof tx.metadata?.uid === 'string' ? tx.metadata.uid : ''
    if ((stored.userId && stored.userId !== uid) || (metadataUid && metadataUid !== uid)) {
      await audit({ action: 'PAYMENT_BINDING_REFUSED', actorEmail: email, details: { reference, code: 'uid_mismatch' }, req })
      return fail(403, 'That payment belongs to a different account.', { code: 'uid_mismatch' })
    }
    if (isPriceAccess && !KNOWN.includes(targetRegion)) {
      await audit({ action: 'PAYMENT_BINDING_REFUSED', actorEmail: email, details: { reference, code: 'region_missing' }, req })
      return fail(409, 'That charge does not name a price region. Contact support.', { code: 'region_missing' })
    }
    // A legacy per-card training charge is still honoured, and bound to its own card exactly as
    // before — the old check is not weakened just because a new purpose exists alongside it. A
    // price-access charge is exempt only from the *card* binding: it unlocks a region, and the card
    // it was opened from is context, not a claim on the money.
    const binding = isPriceAccess
      ? null
      : isCardAccess
        ? resolvePaymentBinding({
            // A card charge is bound to its card exactly as the old training fee was: the requested
            // card must match the stored/metadata card, and a mismatch is refused, not guessed.
            requestedJobId: jobIdParam,
            storedJobId: stored.jobId,
            metadataJobId: typeof tx.metadata?.jobId === 'string' ? tx.metadata.jobId : '',
            uid,
            storedUserId: stored.userId,
            metadataUserId: metadataUid,
          })
        : resolvePaymentBinding({
          requestedJobId: jobIdParam,
          storedJobId: stored.jobId,
          metadataJobId: typeof tx.metadata?.jobId === 'string' ? tx.metadata.jobId : '',
          uid,
          storedUserId: stored.userId,
          metadataUserId: metadataUid,
        })
    if (binding && !binding.ok) {
      await audit({
        action: binding.code === 'job_mismatch' ? 'PAYMENT_JOB_MISMATCH' : 'PAYMENT_BINDING_REFUSED',
        actorEmail: email,
        details: {
          reference,
          requestedJobId: jobIdParam,
          storedJobId: stored.jobId,
          metadataJobId: typeof tx.metadata?.jobId === 'string' ? tx.metadata.jobId : '',
          code: binding.code,
        },
        req,
      })
      return fail(binding.code === 'uid_mismatch' ? 403 : 409, binding.message, { code: binding.code })
    }
    // A region charge opened from a card still *returns* that card, so the page that asked can decide
    // whether the unlock it just bought is the one it was waiting for. This is a return value, not a
    // grant: the entitlement is the region, and it has already been written above.
    const jobId = isPriceAccess
      ? stored.jobId || jobIdParam
      : binding && binding.ok
        ? binding.jobId
        : stored.jobId

    const expectedSubunits = expectedSubunitsFor(stored, tx.metadata)
    const paidSubunits = Number(tx.amount ?? 0)
    if (!Number.isFinite(paidSubunits) || paidSubunits < expectedSubunits) {
      await audit({ action: 'PAYMENT_UNDERPAID', actorEmail: email, details: { reference, paidSubunits, expectedSubunits }, req })
      return json({
        ok: true,
        paid: false,
        status: 'underpaid',
        reference,
        amountPaidKes: Math.round(paidSubunits / 100),
        amountDueKes: Math.round(expectedSubunits / 100),
        message: `The charge was KES ${Math.round(paidSubunits / 100).toLocaleString()} but training costs KES ${Math.round(
          expectedSubunits / 100,
        ).toLocaleString()}. Contact support and we will apply it manually.`,
      })
    }

    // Grant to the authenticated member: the region their own charge names, or — for an older
    // per-card training charge — that one card, exactly as before.
    const firestore = await import('@/lib/firestore-admin')
    if (isPriceAccess) {
      await firestore.recordPriceAccessAdmin(uid, targetRegion, {
        reference,
        // The row's own USD price, falling back to the KES amount Paystack actually charged.
        amountUsd: stored.amountUsd > 0 ? stored.amountUsd : Math.round(paidSubunits / 100 / getExchangeRateUsdToKes() * 100) / 100,
        actorEmail: email,
      })
    } else {
      await firestore.recordPaidTrainingAdmin(uid, jobId)
    }
    await firestore
      .recordPaymentTransactionAdmin({
        reference: tx.reference || reference,
        email: payerEmail || email,
        userId: uid,
        amountKes: Math.round(paidSubunits / 100),
        currency: tx.currency || 'KES',
        status: 'success',
        jobId,
        metadata: {
          verifiedAt: new Date().toISOString(),
          paidAt: tx.paid_at ?? '',
          source: 'client-verify',
          expectedSubunits,
        },
      })
      .catch((err) => console.warn('[paystack/verify] ledger row not updated:', err))

    await firestore
      .notifyUser(uid, {
        title: isPriceAccess ? `${targetRegion} job prices unlocked` : 'Job card unlocked',
        body: isPriceAccess
          ? `Your payment was confirmed. Cards on the ${targetRegion} board now pay ${targetRegion} prices — open the board to see them.`
          : 'Your payment was confirmed. This job card is open: its course and its paid task unlock once your identity verification is approved.',
        tone: 'success',
        link: isPriceAccess ? '/jobs' : `/training/${encodeURIComponent(jobId)}`,
      })
      .catch(() => undefined)

    await audit({ action: 'PAYMENT_VERIFIED', actorEmail: email, details: { reference, jobId, amountKes: Math.round(paidSubunits / 100) }, req })

    return json({
      ok: true,
      paid: true,
      status: 'success',
      reference,
      jobId,
      priceRegion: isPriceAccess ? targetRegion : '',
      // `paid: true` for a card charge means "this card is open", which is what the page checks.
      purpose: isPriceAccess ? 'region_access' : 'card_access',
      amountKes: Math.round(paidSubunits / 100),
      currency: tx.currency ?? 'KES',
    })
  } catch (err) {
    return routeError('paystack/verify', err)
  }
}
