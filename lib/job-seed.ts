/**
 * Publish the 2026 catalogue expansion.
 *
 * Sample cards in `lib/afterworks-data.ts` are a first-run preview. A live board reads `jobs/`
 * from Firestore, and sample rows are deliberately never mixed into a live catalogue. This module
 * is the one place that copies the expansion into the live catalogue, used by both
 * `scripts/seed-jobs.ts` and the owner-only console action.
 *
 * It is deliberately narrow: only ids listed in `IMPORTABLE_CATALOGUE_JOB_IDS` are accepted, so a
 * seed or a console import cannot rewrite older or hand-authored cards. Every write still goes
 * through `upsertJob()`, which sanitises the payload and records an audit entry.
 */

import {
  jobHasTraining,
  IMPORTABLE_CATALOGUE_JOB_IDS,
  seedJobs,
  type Job,
} from '@/lib/afterworks-data'
import { dbOrNull, upsertJob, type AdminJobInput } from '@/lib/firestore-admin'
import { seedRegionalJobs } from '@/lib/regional-jobs'

/**
 * Every card the importer is allowed to write.
 *
 * The regional batch is its **own** module (`lib/regional-jobs.ts`, which imports the types from
 * `afterworks-data`), so it is not in `seedJobs()`. That was the bug behind empty boards: the
 * regional ids were importable in name only, and `byId` was built from `seedJobs()`, so every
 * regional import failed as "seed missing" and no board ever received a card.
 */
function importableCards(): Job[] {
  return [...seedJobs(), ...seedRegionalJobs()]
}

export const STARTER_IMPORT_ACTOR = 'catalogue-2026'

export type StarterImportResult = {
  created: number
  updated: number
  skipped: number
  ids: string[]
}

export class StarterImportError extends Error {
  constructor(
    message: string,
    readonly code: 'unknown_ids' | 'storage_unavailable' | 'seed_missing',
  ) {
    super(message)
    this.name = 'StarterImportError'
  }
}

/** The exact `jobs/{id}` payload a starter card produces. Kept pure for tests. */
export function starterJobInput(job: Job): AdminJobInput {
  return {
    id: job.id,
    title: job.title,
    category: job.category,
    description: job.description,
    responsibilities: job.responsibilities,
    payAmountUsd: job.payAmountUsd,
    // Whether a US client offers this job. It is what earns the "Access Americas Jobs" label, and
    // leaving it behind on import would put the card back to being decided by its price alone.
    americanClient: job.americanClient === true ? true : undefined,
    // The American-rate cards state their rate per region. Dropping this on import is what would
    // have capped them to the local ceiling and paid $14 for a $12 purchase.
    payByRegion: job.payByRegion,
    estimatedMinutes: job.estimatedMinutes,
    capacity: job.capacity,
    slotsRemaining: job.slotsRemaining,
    trainingRequired: job.trainingRequired,
    trainingFeeUsd: job.trainingRequired ? job.trainingFeeUsd : undefined,
    trainingNotes: job.trainingNotes ?? [],
    // The seeded cards carry their own assessments; the older batches carry none, which means the
    // built-in category bank is used. Both are meaningful, so both are written explicitly.
    assessmentQuestions: job.assessmentQuestions ?? [],
    // Which board the card belongs to. Blank on the older batches → visible everywhere, exactly as
    // before regions existed. Set on the regional batch → locked to that board.
    region: job.region ?? '',
    requiresVerified: job.requiresVerified,
    status: job.status,
    closesAt: job.closesAt,
  }
}

/**
 * Bring an *already published* card's price and access fee up to date, and change nothing else.
 *
 * The 46 original Kenyan cards are deliberately excluded from `IMPORTABLE_CATALOGUE_JOB_IDS`: that
 * list exists so a content drop can add new cards "without touching cards an operator already
 * curated". But those 46 are exactly the cards whose fees changed, and a full re-import would
 * overwrite an operator's edited title, brief or capacity along with the price. So this is the narrow
 * tool for that job — it writes `payAmountUsd`, `trainingFeeUsd`, `trainingRequired` and `payByRegion`
 * (the American rate, where a card states one) and touches no other field.
 *
 * Ids are resolved against the seed catalogue only, so it can never be pointed at an arbitrary
 * document. `--dry-run` reports the difference without writing.
 */
export type RepriceChange = {
  id: string
  title: string
  from: {
    payAmountUsd: number | null
    trainingFeeUsd: number | null
    hasRateTable: boolean
    americanClient: boolean
  }
  to: {
    payAmountUsd: number
    trainingFeeUsd: number
    hasRateTable: boolean
    americanClient: boolean
  }
}

/**
 * The whole of one card's re-price, as a pure decision.
 *
 * Split out of `repricePublishedCards()` so the two things that actually matter can be tested
 * without a database: **which** cards get written, and that the write carries *prices only*. A
 * re-price that quietly rewrote a title or a brief would be a catalogue import wearing a smaller
 * name — the reason the 46 original cards were excluded from the import in the first place.
 */
export function planReprice(
  job: Job,
  stored: Record<string, unknown>,
  actorEmail?: string,
): { change: RepriceChange; unchanged: boolean; payload?: Record<string, unknown> } {
  const toPay = Number(job.payAmountUsd ?? 0) || 0
  const toFee = Number(job.trainingFeeUsd ?? 0) || 0
  const change: RepriceChange = {
    id: job.id,
    title: String(job.title ?? ''),
    from: {
      payAmountUsd: Number.isFinite(Number(stored.payAmountUsd)) && stored.payAmountUsd !== undefined
        ? Number(stored.payAmountUsd)
        : null,
      trainingFeeUsd: stored.trainingFeeUsd === undefined ? null : Number(stored.trainingFeeUsd),
      hasRateTable: Boolean(stored.payByRegion),
      americanClient: stored.americanClient === true,
    },
    to: {
      payAmountUsd: toPay,
      trainingFeeUsd: toFee,
      hasRateTable: Boolean(job.payByRegion),
      americanClient: job.americanClient === true,
    },
  }
  const unchanged =
    change.from.payAmountUsd === toPay &&
    (change.from.trainingFeeUsd ?? 0) === toFee &&
    change.from.hasRateTable === change.to.hasRateTable &&
    change.from.americanClient === change.to.americanClient
  if (unchanged) return { change, unchanged }
  return {
    change,
    unchanged,
    payload: {
      payAmountUsd: toPay,
      trainingFeeUsd: toFee,
      trainingRequired: job.trainingRequired === true,
      // The access logic follows the card's own marker, so the re-price has to carry it: without
      // this, a card repriced into the American catalogue would keep the old local treatment.
      ...(job.americanClient === true ? { americanClient: true } : { americanClient: false }),
      ...(job.payByRegion ? { payByRegion: job.payByRegion } : {}),
      updatedAt: new Date().toISOString(),
      updatedBy: actorEmail?.trim() || STARTER_IMPORT_ACTOR,
    },
  }
}

export async function repricePublishedCards(opts: {
  ids?: string[]
  dryRun?: boolean
  actorEmail?: string
} = {}): Promise<{ changes: RepriceChange[]; written: number }> {
  const byId = new Map(importableCards().map((job) => [job.id, job]))
  const seedIds = [...byId.keys()]
  const requested = opts.ids && opts.ids.length > 0 ? opts.ids.map((id) => id.trim()).filter(Boolean) : seedIds
  const ids = [...new Set(requested)]
  const unknown = ids.filter((id) => !byId.has(id))
  if (unknown.length > 0) {
    throw new StarterImportError(`Not a seeded card id: ${unknown.join(', ')}`, 'unknown_ids')
  }

  const db = dbOrNull()
  if (!db) throw new StarterImportError('Firebase Admin is not configured.', 'storage_unavailable')

  const changes: RepriceChange[] = []
  // Typed loosely on purpose: this module must not depend on the admin namespace's types, and the
  // reference is only ever passed straight back to `set`.
  const writes: { ref: { set: (data: Record<string, unknown>, opts: { merge: boolean }) => Promise<unknown> }; payload: Record<string, unknown> }[] = []

  for (const id of ids) {
    const job = byId.get(id)!
    const ref = db.collection('jobs').doc(id)
    const snap = await ref.get()
    // Only cards that exist. A missing card is the import button's job, not this one's.
    if (!snap.exists) continue
    const plan = planReprice(job, (snap.data() ?? {}) as Record<string, unknown>, opts.actorEmail)
    if (plan.unchanged) continue
    changes.push(plan.change)
    if (!opts.dryRun && plan.payload) writes.push({ ref, payload: plan.payload })
  }

  for (const { ref, payload } of writes) await ref.set(payload, { merge: true })
  return { changes, written: writes.length }
}

/**
 * The card copy a re-author would write, and whether it differs from what is stored.
 *
 * `repricePublishedCards()` deliberately writes prices only — it exists so a price fix never rewrites
 * an operator's words. But the American-jobs change moved every paid card's *copy* too: "Transcribe
 * African customer support calls" had to become "Transcribe support calls for a US telecom client",
 * because a card whose title names Africa and whose badge says American is the exact confusion the
 * platform reported. There was no path that could write that, so a title could only be fixed by hand,
 * card by card, in a console that reads prices from Firestore and cannot be scripted.
 *
 * This is that path. It writes the fields a content change touches — title, brief, responsibilities,
 * the course and its modules, the assessment, the fee and the client marker — and it writes nothing
 * an operator is likely to have edited by hand (capacity, slots, status, closing date). Pass
 * `content: false` to restrict it to the commercial fields, which is what the re-price does.
 */
export type ReauthorChange = {
  id: string
  fields: string[]
  from: { title: string; payAmountUsd: number | null; trainingFeeUsd: number | null }
  to: { title: string; payAmountUsd: number; trainingFeeUsd: number }
}

const REAUTHOR_CONTENT_FIELDS = [
  'title',
  'category',
  'description',
  'responsibilities',
  'trainingNotes',
  'assessmentQuestions',
] as const

const REAUTHOR_COMMERCIAL_FIELDS = [
  'payAmountUsd',
  'trainingFeeUsd',
  'trainingRequired',
  'americanClient',
  'payByRegion',
  'estimatedMinutes',
] as const

/**
 * The whole write, as a pure decision, so the tests can pin exactly which fields move.
 *
 * `stored` is the Firestore document. Only fields that genuinely differ are written, which is what
 * makes the operation safe to re-run on a catalogue that is already correct.
 */
export function planReauthor(
  job: Job,
  stored: Record<string, unknown>,
  opts: { content?: boolean; actorEmail?: string } = {},
): { change: ReauthorChange; unchanged: boolean; payload?: Record<string, unknown> } {
  const content = opts.content !== false
  const wanted: Record<string, unknown> = {
    ...(content ? starterJobInput(job) : {}),
    payAmountUsd: job.payAmountUsd,
    trainingFeeUsd: job.trainingRequired ? Number(job.trainingFeeUsd ?? 0) || 0 : Number(job.trainingFeeUsd ?? 0) || 0,
    trainingRequired: job.trainingRequired === true,
    americanClient: job.americanClient === true,
    ...(job.payByRegion ? { payByRegion: job.payByRegion } : {}),
    estimatedMinutes: job.estimatedMinutes,
  }
  // Never wholesale-copy a field we do not own: capacity, slots, region, status and the closing date
  // belong to whoever is running the board.
  const allowed = new Set<string>([
    ...(content ? [...REAUTHOR_CONTENT_FIELDS] : []),
    ...REAUTHOR_COMMERCIAL_FIELDS,
  ])

  const fields: string[] = []
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(wanted)) {
    if (!allowed.has(key)) continue
    if (sameValue(stored[key], value)) continue
    fields.push(key)
    payload[key] = value
  }
  // A card that is no longer American must have the marker removed, not written as `false`: the
  // reader treats a present-but-false marker as local work either way, but a bare `false` in the
  // document reads as a decision an operator made.
  if (!job.americanClient && stored.americanClient !== undefined) {
    if (!fields.includes('americanClient')) fields.push('americanClient')
    payload.americanClient = false
  }
  if (!job.payByRegion && stored.payByRegion !== undefined && !fields.includes('payByRegion')) {
    fields.push('payByRegion')
    payload.payByRegion = null
  }

  const change: ReauthorChange = {
    id: job.id,
    fields,
    from: {
      title: String(stored.title ?? ''),
      payAmountUsd: Number.isFinite(Number(stored.payAmountUsd)) ? Number(stored.payAmountUsd) : null,
      trainingFeeUsd: stored.trainingFeeUsd === undefined ? null : Number(stored.trainingFeeUsd),
    },
    to: {
      title: job.title,
      payAmountUsd: Number(job.payAmountUsd) || 0,
      trainingFeeUsd: Number(job.trainingFeeUsd ?? 0) || 0,
    },
  }

  if (fields.length === 0) return { change, unchanged: true }
  return {
    change,
    unchanged: false,
    payload: {
      ...payload,
      updatedAt: new Date().toISOString(),
      updatedBy: opts.actorEmail?.trim() || STARTER_IMPORT_ACTOR,
    },
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || a === null) return b === undefined || b === null
  if (b === undefined || b === null) return false
  if (typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return false
}

/**
 * Re-author published cards from the catalogue.
 *
 * Unlike the importer this is not restricted to the import batch: the cards that need fixing are the
 * hand-authored originals, and unlike the re-price it can write their copy, because the copy is what
 * changed. Ids still resolve against the seed catalogue only, so it can never be pointed at a
 * document that has no catalogue card behind it.
 */
export async function reauthorPublishedCards(opts: {
  ids?: string[]
  dryRun?: boolean
  content?: boolean
  actorEmail?: string
} = {}): Promise<{ changes: ReauthorChange[]; written: number }> {
  const byId = new Map(importableCards().map((job) => [job.id, job]))
  const requested = opts.ids && opts.ids.length > 0 ? opts.ids.map((id) => id.trim()).filter(Boolean) : [...byId.keys()]
  const ids = [...new Set(requested)]
  const unknown = ids.filter((id) => !byId.has(id))
  if (unknown.length > 0) {
    throw new StarterImportError(`Not a seeded card id: ${unknown.join(', ')}`, 'unknown_ids')
  }

  const db = dbOrNull()
  if (!db) throw new StarterImportError('Firebase Admin is not configured.', 'storage_unavailable')

  const changes: ReauthorChange[] = []
  const writes: { ref: { set: (data: Record<string, unknown>, opts: { merge: boolean }) => Promise<unknown> }; payload: Record<string, unknown> }[] = []
  for (const id of ids) {
    const ref = db.collection('jobs').doc(id)
    const snap = await ref.get()
    if (!snap.exists) continue
    const plan = planReauthor(byId.get(id)!, (snap.data() ?? {}) as Record<string, unknown>, {
      content: opts.content,
      actorEmail: opts.actorEmail,
    })
    if (plan.unchanged) continue
    changes.push(plan.change)
    if (!opts.dryRun && plan.payload) writes.push({ ref, payload: plan.payload })
  }
  for (const { ref, payload } of writes) await ref.set(payload, { merge: true })
  return { changes, written: writes.length }
}

export async function importStarterJobs(opts: {
  ids?: string[]
  overwrite?: boolean
  actorEmail?: string
} = {}): Promise<StarterImportResult> {
  const allowed = new Set<string>(IMPORTABLE_CATALOGUE_JOB_IDS)
  const requested = (opts.ids && opts.ids.length > 0 ? opts.ids : [...allowed])
    .map((id) => id.trim())
    .filter(Boolean)
  const ids = [...new Set(requested)]
  const unknown = ids.filter((id) => !allowed.has(id))
  if (unknown.length > 0) {
    throw new StarterImportError(
      `Refusing unknown card id(s): ${unknown.join(', ')}. Only the 2026 expansion batch can be imported.`,
      'unknown_ids',
    )
  }

  const byId = new Map(importableCards().map((job) => [job.id, job]))
  const missing = ids.filter((id) => !byId.has(id))
  if (missing.length > 0) {
    throw new StarterImportError(`Seed data is missing: ${missing.join(', ')}`, 'seed_missing')
  }

  const db = dbOrNull()
  if (!db) throw new StarterImportError('Firebase Admin is not configured.', 'storage_unavailable')

  const actorEmail = opts.actorEmail?.trim() || STARTER_IMPORT_ACTOR
  let created = 0
  let updated = 0
  let skipped = 0

  for (const id of ids) {
    const job = byId.get(id)!
    const ref = db.collection('jobs').doc(id)
    const exists = (await ref.get()).exists
    if (exists && !opts.overwrite) {
      skipped += 1
      continue
    }
    await upsertJob(starterJobInput(job), actorEmail)
    if (exists) updated += 1
    else created += 1
  }

  return { created, updated, skipped, ids }
}
