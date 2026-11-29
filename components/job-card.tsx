'use client'

import Link from 'next/link'
import { Clock, Globe2, MapPin, Users, ArrowRight, CheckCircle2 } from 'lucide-react'
import { useAfterWorks } from '@/components/afterworks-provider'
import { jobHasTraining,
  formatDuration,
  formatUsd,
  trainingFeeUsdFor,
  type Job,
} from '@/lib/afterworks-data'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { cardAccessLabel, cardAccessKind, isAmericasRated, paidCardExplanation } from '@/lib/price-access'
import type { PayRegion } from '@/lib/pay-regions'

function closingLabel(closesAt: string): { text: string; urgent: boolean } {
  const ms = new Date(closesAt).getTime() - Date.now()
  const days = Math.ceil(ms / (1000 * 60 * 60 * 24))
  if (ms <= 0) return { text: 'Closed', urgent: true }
  if (days <= 1) return { text: 'Closes today', urgent: true }
  if (days <= 2) return { text: 'Closes in 2 days', urgent: true }
  return { text: `Closes in ${days} days`, urgent: false }
}

export function JobCard({ job }: { job: Job }) {
  const { getApplicationForJob, isJobPaid, unlockedPriceRegions, jobRegion } = useAfterWorks()
  const application = getApplicationForJob(job.id)
  const hasApplied = !!application
  const isPaid = isJobPaid(job.id)

  // What this card asks for, by the same rule the checkout and the server use. This card is on the
  // board the member is looking at, so a priced card here is the *per-card* kind: pay its fee, this
  // card opens. "Unlock training" is retired — the fee no longer buys a lesson.
  const ownRegion = (jobRegion?.region ?? 'Africa') as PayRegion
  const cardAccess = cardAccessKind({
    card: { region: job.region, trainingFeeUsd: job.trainingFeeUsd, trainingRequired: jobHasTraining(job) },
    ownRegion,
  })
  const regionUnlocked = Boolean(job.region && unlockedPriceRegions.includes(String(job.region)))
  // A card is open when: it costs nothing, its fee is paid, or its region is paid for.
  const cardOpen = isPaid || cardAccess === 'free' || regionUnlocked
  // The premium cards pay Americas rates wherever they sit, so their price is American-region access.
  const americasRated = isAmericasRated(job)
  const accessFee = cardAccess === 'free' ? 0 : trainingFeeUsdFor(job.trainingFeeUsd)
  const label = cardAccessLabel({ kind: cardAccess, feeUsd: accessFee, cardRegion: String(job.region ?? ''), americasRated, open: cardOpen })
  // An American-rate card listed in Africa says so, and says what an ordinary card here pays.
  // Every paid card explains itself — American-rate, own-board fee, or another region's prices.
  const premiumWhy = paidCardExplanation({
    kind: cardAccess,
    americasRated,
    cardRegion: String(job.region ?? ownRegion),
    feeUsd: accessFee,
    ownRegion: String(ownRegion),
    payUsd: Number(job.payAmountUsd ?? 0) || 0,
  })

  const closing = closingLabel(job.closesAt)
  const isClosed = job.status !== 'open' || job.slotsRemaining <= 0
  const almostFull = !isClosed && job.slotsRemaining <= 3
  const trainingFee = formatUsd(trainingFeeUsdFor(job.trainingFeeUsd))

  return (
    <div className="group flex flex-col rounded-xl border border-border bg-card p-5 transition-colors hover:border-primary/40 relative">
      <Link href={`/jobs/${job.id}`} className="absolute inset-0 z-0" aria-label="View job details" />
      
      <div className="flex items-start justify-between gap-3 relative z-10 pointer-events-none">
        <StatusBadge tone="neutral">{job.category}</StatusBadge>
        {isClosed ? (
          <StatusBadge tone="danger">Slots full</StatusBadge>
        ) : almostFull ? (
          <StatusBadge tone="warning">{job.slotsRemaining} slots left</StatusBadge>
        ) : (
          <StatusBadge tone="success">{job.slotsRemaining} slots open</StatusBadge>
        )}
      </div>

      <h3 className="mt-3 text-pretty text-base font-semibold leading-snug text-foreground group-hover:text-primary relative z-10 pointer-events-none">
        {job.title}
      </h3>
      <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-muted-foreground relative z-10 pointer-events-none">
        {job.description}
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground relative z-10 pointer-events-none">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="size-3.5" />
          {formatDuration(job.estimatedMinutes)}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Users className="size-3.5" />
          {job.capacity} workers
        </span>
        <span
          className={`inline-flex items-center gap-1.5 ${closing.urgent ? 'text-warning-foreground' : ''}`}
          suppressHydrationWarning
        >
          <MapPin className="size-3.5" />
          {closing.text}
        </span>
      </div>

      {/* The badge says whose job this is before it says anything about money. A US client's job on
          the African board used to read as local work that charges — which is exactly what the member
          objected to. The lock/graduation icons are gone from here on purpose: a course is a feature
          of the card, not a thing the payment buys. */}
      {cardAccess !== 'free' ? (
        <div className={`mt-3 inline-flex w-fit items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium relative z-10 pointer-events-none ${
          cardOpen ? 'bg-success/15 text-success' : 'bg-primary/10 text-primary border border-primary/20'
        }`}>
          {cardOpen ? <CheckCircle2 className="size-3.5" /> : <Globe2 className="size-3.5" />}
          {label.badge}
        </div>
      ) : (
        <div className="mt-3 inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-1 text-xs font-medium text-muted-foreground relative z-10 pointer-events-none">
          <CheckCircle2 className="size-3.5" />
          Free to start
        </div>
      )}

      <div className="mt-4 flex flex-col gap-4 border-t border-border pt-4 relative z-10">
        <div className="flex items-end justify-between pointer-events-none">
          <p className="font-mono text-xl font-semibold text-foreground">
            {formatUsd(job.payAmountUsd)}
          </p>
          <span className="text-xs font-medium text-primary opacity-0 transition-opacity group-hover:opacity-100 flex items-center gap-1">
            View details <ArrowRight className="size-3" />
          </span>
        </div>
        
        {premiumWhy && !cardOpen ? (
          <p className="pointer-events-none text-xs leading-relaxed text-muted-foreground">
            {premiumWhy}
          </p>
        ) : null}

        <div className="relative z-20">
          {hasApplied ? (
            <div className="flex items-center justify-center gap-2 rounded-md bg-muted/50 px-3 py-1.5 text-sm font-medium text-muted-foreground w-full border border-border">
              <CheckCircle2 className="size-4" />
              Already applied
            </div>
          ) : !cardOpen ? (
            <Button render={<Link href={`/training/${job.id}`} />} variant="default" size="sm" className="w-full gap-2">
              <Globe2 className="size-4" />
              {label.button}
            </Button>
          ) : (
            <Button render={<Link href={`/training/${job.id}`} />} variant="secondary" size="sm" className="w-full gap-2">
              <ArrowRight className="size-4" />
              {jobHasTraining(job) ? 'Open Course & Assessment' : 'Start Assessment'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
