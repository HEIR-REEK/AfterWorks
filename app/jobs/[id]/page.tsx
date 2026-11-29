'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  GraduationCap,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Users,
} from 'lucide-react'
import { useAfterWorks, useJobDetail } from '@/components/afterworks-provider'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import {
  APPLICATION_LABELS,
  APPLICATION_TONE,
  formatDuration,
  formatUsd,
  jobHasTraining,
  trainingFeeUsdFor,
  Application,
} from '../../../lib/afterworks-data'
import {
  CARD_ACCESS_ACTION,
  cardAccessBlurb,
  cardAccessKind,
  cardAccessLabel,
  isAmericasRated,
  paidCardExplanation,
} from '@/lib/price-access'
import type { PayRegion } from '@/lib/pay-regions'

import { use } from 'react'

export default function JobDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params)
  const router = useRouter()
  const { getApplicationForJob, isJobPaid, worker, unlockedPriceRegions, jobRegion } = useAfterWorks()
  const [error, setError] = useState<string | null>(null)
  const [isApplying, setIsApplying] = useState(false)

  // Reads the card from the live catalogue, and re-reads the document when the tab regains focus
  // so a price, slot count or status changed in the console is what this page shows.
  const { job, checking } = useJobDetail(id)
  const application = getApplicationForJob(id) as Application | null
  const isPaid = job ? isJobPaid(job.id) : false

  if (!job) {
    return (
      <div className="flex flex-col items-center gap-4 py-20 text-center">
        {checking ? (
          <>
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
            <p className="text-sm text-muted-foreground">Loading this job card…</p>
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">This job could not be found.</p>
            <Button render={<Link href="/jobs" />} variant="outline">
              Back to jobs
            </Button>
          </>
        )}
      </div>
    )
  }

  const isClosed = job.status !== 'open' || job.slotsRemaining <= 0
  const filled = job.capacity - job.slotsRemaining
  const fillPct = Math.round((filled / job.capacity) * 100)
  const trainingFee = formatUsd(trainingFeeUsdFor(job.trainingFeeUsd))
  // A card has a fee because it has training. No authored sections → assessment-only, free.
  const hasTraining = jobHasTraining(job)
  const trainingRequired = hasTraining
  // The region this card belongs to, and whether the member has paid to work it. A card priced for
  // another region is the new gate: the money is the way in, not a VPN.
  const cardRegion = String((job as { region?: string }).region ?? '')
  const ownRegion = String(jobRegion?.region ?? '')
  const cardFeeUsd = Number(job.trainingFeeUsd ?? 0) || 0
  // Two kinds of paid card, decided by one rule (`cardAccessKind`), so this page and the checkout
  // cannot disagree about what the money buys:
  //  • 'card'   — the per-card access payment: pay it, this card opens. Your own board.
  //  • 'region' — priced for another region: pay that board's prices and its cards open.
  const accessKind = cardAccessKind({
    card: { region: cardRegion, trainingFeeUsd: cardFeeUsd, trainingRequired: hasTraining },
    ownRegion: (ownRegion || 'Africa') as PayRegion,
  })
  const needsCardPayment = accessKind === 'card' && !isPaid
  const needsUnlock = accessKind === 'region' && !unlockedPriceRegions.includes(cardRegion)
  const needsPayment = needsCardPayment || needsUnlock
  const accessLabel = cardAccessBlurb({ kind: accessKind, cardRegion, feeUsd: cardFeeUsd })
  // One label for every surface: the premium (Americas-rated) cards say "Access Americas Jobs", which
  // is what the money buys; a local card says "Open This Card".
  // The same sentence the board card shows, so the member reads it before they ever reach checkout.
  const premiumWhy = paidCardExplanation({
    kind: accessKind,
    americasRated: isAmericasRated(job),
    cardRegion: cardRegion || String(ownRegion || 'Africa'),
    feeUsd: cardFeeUsd,
    ownRegion: String(ownRegion || 'Africa'),
    payUsd: Number(job.payAmountUsd ?? 0) || 0,
  })
  const paymentLabel = cardAccessLabel({
    kind: accessKind,
    feeUsd: cardFeeUsd,
    cardRegion,
    americasRated: isAmericasRated(job),
    open: isPaid || unlockedPriceRegions.includes(cardRegion),
  })

  async function handleApply() {
    setError(null)
    // A price unlock may be paid before identity verification — that is the whole point of the
    // checkout on the training page. What verification gates is access to the training material
    // and the assessment, plus the application itself (which the server also enforces).
    if (!worker.kycVerified && (!trainingRequired || isPaid)) {
      setError(
        trainingRequired
          ? 'Your payment is confirmed. Request identity verification in Profile to open this card’s course and task.'
          : 'Identity verification is required before taking the assessment.',
      )
      return
    }
    
    setIsApplying(true)
    router.push(`/training/${job!.id}`)
  }

  return (
    <div className="flex flex-col gap-6">
      <Link
        href="/jobs"
        className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        Back to jobs
      </Link>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Main */}
        <div className="min-w-0 flex flex-col gap-6 lg:col-span-2">
          <div className="min-w-0 rounded-2xl border border-border bg-card p-5 sm:p-6">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone="neutral">{job.category}</StatusBadge>
              {isClosed ? (
                <StatusBadge tone="danger">Slots full</StatusBadge>
              ) : job.slotsRemaining <= 3 ? (
                <StatusBadge tone="warning">{job.slotsRemaining} slots left</StatusBadge>
              ) : (
                <StatusBadge tone="success">{job.slotsRemaining} slots open</StatusBadge>
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                Posted {job.postedAgo}
              </span>
            </div>

            <h1 className="mt-4 text-pretty text-2xl font-semibold leading-tight">
              {job.title}
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
              {job.description}
            </p>

            <h2 className="mt-6 text-sm font-semibold">What you&apos;ll do</h2>
            <ul className="mt-2 flex flex-col gap-2">
              {job.responsibilities.map((r: string) => (
                <li key={r} className="flex items-start gap-2 text-sm text-muted-foreground">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                  {r}
                </li>
              ))}
            </ul>
          </div>

          <div className="min-w-0 rounded-2xl border border-border bg-card p-5 sm:p-6">
            <h2 className="text-sm font-semibold">Requirements & Flow</h2>
            <ul className="mt-3 flex flex-col gap-3 text-sm">
              <li className="flex items-start gap-2.5 text-muted-foreground">
                {worker.kycVerified ? (
                  <>
                    <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" />
                    <div>
                      <span>Identity Verification — <strong className="text-success font-medium">Verified</strong></span>
                    </div>
                  </>
                ) : (
                  <>
                    <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                    <div>
                      <span>Identity Verification — <strong className="text-warning font-medium">Action required</strong></span>
                      {hasTraining ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          The course and the task are free. What costs money is working another region’s prices — your own board is included. Identity verification is what unlocks the course and the task.
                        </p>
                      ) : null}
                    </div>
                  </>
                )}
              </li>
              {hasTraining ? (
                <li className="flex items-start gap-2.5 text-muted-foreground">
                  <GraduationCap className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div>
                    <span>
                      Step 1: Pay {trainingFee} to access other regions' jobs → Step 2: Request verification → Step 3: Course → Step 4: Assessment → Apply for Job Card
                    </span>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {isPaid && worker.kycVerified ? (
                        <strong className="text-success font-medium">✓ Payment confirmed. Access to other regions' jobs is open — this card's course and assessment are unlocked.</strong>
                      ) : isPaid ? (
                        <strong className="text-warning font-medium">Payment confirmed. Request identity verification in Profile to open this card’s course and task.</strong>
                      ) : (
                        <span>
                          {isAmericasRated(job)
                            ? `This job is offered in the Americas, not on your local board. Paying ${trainingFee} gives you access to other regions' jobs and opens this card.`
                            : `Paying ${trainingFee} gives you access to other regions' jobs and opens this card.`}{' '}
                          You can pay before identity verification; the course and assessment open only after the check is approved for this job card.
                        </span>
                      )}
                    </p>
                  </div>
                </li>
              ) : (
                <li className="flex items-start gap-2.5 text-muted-foreground">
                  <GraduationCap className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div>
                    <span>Step 1: Request verification → Step 2: Assessment → Apply for Job Card</span>
                    <p className="mt-1 text-xs text-muted-foreground">
                      This card is free to open. Once your identity is verified you go straight to the applied assessment (80% pass) before you can apply.
                    </p>
                  </div>
                </li>
              )}
            </ul>
          </div>
        </div>

        {/* Sidebar */}
        <aside className="min-w-0 flex flex-col gap-4 lg:sticky lg:top-24 lg:h-fit">
          <div className="min-w-0 rounded-2xl border border-border bg-card p-5 sm:p-6">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Payment on completion
            </p>
            <p className="mt-1 font-mono text-3xl font-semibold">
              {formatUsd(job.payAmountUsd)}
            </p>

            <dl className="mt-5 flex flex-col gap-3 text-sm">
              <div className="flex items-center justify-between">
                <dt className="flex items-center gap-2 text-muted-foreground">
                  <Clock className="size-4" /> Estimated time
                </dt>
                <dd className="font-medium">{formatDuration(job.estimatedMinutes)}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="flex items-center gap-2 text-muted-foreground">
                  <Users className="size-4" /> Slots filled
                </dt>
                <dd className="font-medium">
                  {filled} / {job.capacity}
                </dd>
              </div>
            </dl>

            <div className="mt-3">
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${fillPct}%` }}
                />
              </div>
            </div>

            {hasTraining && (
              <div className={`mt-4 flex items-start gap-2 rounded-lg p-3 text-xs ${
                isPaid ? 'bg-success/15 text-success border border-success/30' : 'bg-accent text-accent-foreground'
              }`}>
                <GraduationCap className="mt-0.5 size-4 shrink-0" />
                <span>
                  {isPaid && worker.kycVerified
                    ? "Payment detected! Access to other regions' jobs is open, and this card's course and assessment are unlocked."
                    : isPaid
                      ? 'Payment confirmed. Request identity verification in Profile to open this card’s course and task.'
                      : `Opening this card costs ${trainingFee} — the payment for access to other regions' jobs. You can pay before identity verification; the course and assessment open once the check is approved.`}
                </span>
              </div>
            )}

            <div className="mt-5">
              {application ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                  <span className="text-xs text-muted-foreground">
                    Your application status
                  </span>
                  <StatusBadge tone={APPLICATION_TONE[application.status]}>
                    {APPLICATION_LABELS[application.status]}
                  </StatusBadge>
                  <Button
                    render={<Link href="/applications" />}
                    variant="outline"
                    className="mt-1 w-full"
                  >
                    Track application
                  </Button>
                </div>
              ) : !worker.kycVerified ? (
                hasTraining && !isPaid ? (
                  <div className="flex flex-col gap-2">
                    <Button
                      onClick={handleApply}
                      disabled={isClosed || isApplying}
                      size="lg"
                      className="w-full gap-2 whitespace-normal px-3 text-center leading-snug"
                    >
                      {isApplying && <Loader2 className="size-4 animate-spin" />}
                      {isApplying
                        ? 'Redirecting...'
                        : isClosed
                          ? 'Slots full'
                          : needsPayment
                            ? paymentLabel.button
                            : `Pay ${trainingFee} to ${CARD_ACCESS_ACTION}`}
                    </Button>
                    <Button
                      render={<Link href="/profile" />}
                      variant="outline"
                      size="sm"
                      className="w-full gap-1.5 border-warning/40 text-warning hover:bg-warning/10"
                    >
                      <ShieldAlert className="size-4" />
                      Request verification in Profile
                    </Button>
                    <p className="text-center text-xs text-muted-foreground">
                      {premiumWhy
                        ? `${premiumWhy} The course and task open once your identity review is approved.`
                        : needsUnlock
                          ? `This card belongs to the ${cardRegion} board. Paying ${trainingFee} gives you access to other regions' jobs — no VPN needed — and the course and task open once your identity review is approved.`
                          : needsCardPayment
                            ? `This card costs ${trainingFee} to open. Paying it gives you access to other regions' jobs and opens this card's course and its paid task; both unlock once your identity review is approved.`
                            : `Paying ${trainingFee} gives you access to other regions' jobs and opens this card's course and its paid task. Payment can be made now; both open once your identity review is approved.`}
                    </p>
                  </div>
                ) : (
                  <Button
                    render={<Link href="/profile" />}
                    size="lg"
                    className="w-full gap-2 whitespace-normal px-3 text-center leading-snug"
                  >
                    <ShieldAlert className="size-4" />
                    {hasTraining ? 'Request verification to open this card' : 'Request verification to take the assessment'}
                  </Button>
                )
              ) : (
                <Button
                  onClick={handleApply}
                  disabled={isClosed || isApplying}
                  size="lg"
                  className="w-full gap-2 whitespace-normal px-3 text-center leading-snug"
                >
                  {isApplying && <Loader2 className="size-4 animate-spin" />}
                  {isApplying
                    ? 'Redirecting...'
                    : isClosed
                      ? 'Slots full'
                      : needsUnlock
                        ? `Pay ${trainingFee} to Access ${cardRegion} Prices`
                        : needsCardPayment
                          ? paymentLabel.button
                          : hasTraining
                            ? isPaid
                              ? 'Open Course & Assessment'
                              : paymentLabel.button
                            : 'Take Assessment to Apply'}
                </Button>
              )}

              {error && (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-destructive">
                  <AlertCircle className="size-3.5" />
                  {error}
                </p>
              )}

              {!application && !isClosed && (
                <p className="mt-3 text-center text-xs text-muted-foreground">
                  No charge to submit an application. A card that shows a fee must be paid before it opens: that
                  payment is for access to other regions’ jobs, and it opens this card. Your saved professional
                  details are attached automatically.
                </p>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  )
}
