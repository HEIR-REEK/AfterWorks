import { NextRequest } from 'next/server'
import { audit, consumeBucket, fail, json, requireAdmin, requireOwner, routeError } from '@/lib/guards'
import { sanitizeLine } from '@/lib/security-core'
import { TRAINING_LESSON_KINDS, type TrainingSection } from '@/lib/afterworks-data'

/**
 * /api/admin/jobs — the catalogue desk.
 *
 * Slots, pay and status are business-critical fields. Writing them from the browser meant the
 * same rules that let a worker read `jobs` also had to be *trusted* not to let them write jobs;
 * now the only writer is this route, which normalises every field (pay clamped, capacity ≥ 1,
 * slots never above capacity, categories whitelisted) and audits each change.
 */

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  // Staff need the job list to pause and reopen cards. The same payload also carries authored
  // assessment questions (including `correctIndex`), which is owner-only authoring material: keep
  // the list for staff but strip the answer key before it leaves the server.
  const guard = await requireAdmin(req)
  if (!guard.ok) return guard.response
  try {
    const firestore = await import('@/lib/firestore-admin')
    const jobs = await firestore.listJobsServer({
      status: req.nextUrl.searchParams.get('status') ?? 'all',
      pageSize: Number(req.nextUrl.searchParams.get('pageSize') ?? 100),
      search: req.nextUrl.searchParams.get('search') ?? '',
    })
    const visible =
      guard.value.role === 'owner'
        ? jobs
        : jobs.map((job) => ({ ...job, assessmentQuestions: [] }))
    return json({ ok: true, jobs: visible, count: visible.length })
  } catch (err) {
    return routeError('admin/jobs:GET', err)
  }
}

async function readBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.text()
    // A job now carries authored training sections and quiz questions, so the old 64 KB cap would
    // silently reject a legitimately long course. 512 KB still leaves generous headroom below
    // Firestore's 1 MiB document limit after sanitising.
    if (raw.length > 512_000) return null
    return JSON.parse(raw || '{}')
  } catch {
    return null
  }
}

export async function PUT(req: NextRequest) {
  // Authoring the catalogue — pay, capacity, training content — is owner authority.
  const guard = await requireOwner(req)
  if (!guard.ok) return guard.response

  const bucket = consumeBucket('admin-jobs', 30, 60_000, String(guard.value.jti).slice(0, 12))
  if (!bucket.ok) return fail(429, 'Job editing is rate limited. Please wait.', { headers: { 'Retry-After': String(bucket.retryAfterSec) } })

  const body = await readBody(req)
  if (!body) return fail(400, 'Expected a JSON body.', { code: 'bad_request' })

  const title = sanitizeLine(body.title, 120)
  if (title.length < 4) return fail(400, 'Give the job a title of at least 4 characters.', { code: 'invalid_title' })

  try {
    const firestore = await import('@/lib/firestore-admin')
    if (!firestore.isFirebaseAdminUsable()) return fail(503, 'Storage unavailable — nothing was saved.', { code: 'storage_unavailable' })

    const result = await firestore.upsertJob(
      {
        id: typeof body.id === 'string' ? sanitizeLine(body.id, 80) : undefined,
        title,
        category: String(body.category ?? 'Data Entry'),
        description: typeof body.description === 'string' ? body.description.slice(0, 4000) : '',
        responsibilities: Array.isArray(body.responsibilities)
          ? (body.responsibilities as unknown[]).map((line) => String(line))
          : [],
        payAmountUsd: Number(body.payAmountUsd ?? 0),
        estimatedMinutes: Number(body.estimatedMinutes ?? 60),
        capacity: Number(body.capacity ?? 10),
        slotsRemaining: body.slotsRemaining === undefined ? undefined : Number(body.slotsRemaining),
        trainingRequired: body.trainingRequired === true,
        // Per-job training price + authored content. Shape-checked here, depth-limited and
        // normalised by sanitizeJob() — the browser never gets to decide the real bounds.
        trainingFeeUsd: body.trainingFeeUsd === undefined ? undefined : Number(body.trainingFeeUsd),
        trainingNotes: Array.isArray(body.trainingNotes)
          ? (body.trainingNotes as Record<string, unknown>[]).map((section) => {
              const check =
                section?.check && typeof section.check === 'object'
                  ? (section.check as Record<string, unknown>)
                  : null
              const kind = String(section?.kind ?? '') as TrainingSection['kind']
              return {
                title: String(section?.title ?? ''),
                content: String(section?.content ?? ''),
                unit: String(section?.unit ?? ''),
                ...(kind && TRAINING_LESSON_KINDS.includes(kind) ? { kind } : {}),
                objective: String(section?.objective ?? ''),
                image: String(section?.image ?? ''),
                imageAlt: String(section?.imageAlt ?? ''),
                imageCaption: String(section?.imageCaption ?? ''),
                durationMinutes:
                  section?.durationMinutes === undefined || section?.durationMinutes === ''
                    ? undefined
                    : Number(section.durationMinutes),
                ...(check
                  ? {
                      check: {
                        question: String(check.question ?? ''),
                        options: Array.isArray(check.options) ? (check.options as unknown[]).map(String) : [],
                        correctIndex: Number(check.correctIndex ?? 0),
                        explanation: String(check.explanation ?? ''),
                        image: String(check.image ?? ''),
                        imageAlt: String(check.imageAlt ?? ''),
                      },
                    }
                  : {}),
              }
            })
          : [],
        assessmentQuestions: Array.isArray(body.assessmentQuestions)
          ? (body.assessmentQuestions as Record<string, unknown>[]).map((question) => ({
              question: String(question?.question ?? ''),
              options: Array.isArray(question?.options) ? (question.options as unknown[]).map(String) : [],
              correctIndex: Number(question?.correctIndex ?? 0),
              image: String(question?.image ?? ''),
              imageAlt: String(question?.imageAlt ?? ''),
              explanation: String(question?.explanation ?? ''),
            }))
          : [],
        requiresVerified: body.requiresVerified !== false,
        status: String(body.status ?? 'open'),
        closesAt: typeof body.closesAt === 'string' ? body.closesAt : undefined,
      },
      guard.value.email,
    )

    await audit({ action: 'JOB_SAVED', actorEmail: guard.value.email, details: { jobId: result.id, title }, req })
    const { clearPublicJobsCache } = await import('@/lib/public-jobs-server')
    clearPublicJobsCache()
    return json({ ok: true, ...result })
  } catch (err) {
    return routeError('admin/jobs:PUT', err)
  }
}

export async function PATCH(req: NextRequest) {
  const guard = await requireAdmin(req)
  if (!guard.ok) return guard.response
  const body = await readBody(req)
  if (!body) return fail(400, 'Expected a JSON body.', { code: 'bad_request' })

  const jobId = sanitizeLine(body.jobId, 80)
  const status = String(body.status ?? '')
  if (!jobId) return fail(400, 'A job id is required.', { code: 'missing_id' })
  if (!['open', 'paused', 'closed'].includes(status)) return fail(400, 'Unknown job status.', { code: 'invalid_status' })
  // Staff may pause and reopen a card (day-to-day ops), but closing it is a business decision that
  // takes the opportunity away from workers. That stays with the owner, matching the capability table.
  if (status === 'closed' && guard.value.role !== 'owner') {
    return fail(403, 'Only the main administrator can close a job card.', { code: 'owner_only' })
  }

  try {
    const firestore = await import('@/lib/firestore-admin')
    await firestore.setJobStatus(jobId, status, guard.value.email)
    const { clearPublicJobsCache } = await import('@/lib/public-jobs-server')
    clearPublicJobsCache()
    return json({ ok: true, jobId, status })
  } catch (err) {
    return routeError('admin/jobs:PATCH', err)
  }
}

export async function DELETE(req: NextRequest) {
  const guard = await requireOwner(req)
  if (!guard.ok) return guard.response
  const jobId = sanitizeLine(req.nextUrl.searchParams.get('jobId'), 80)
  if (!jobId) return fail(400, 'A job id is required.', { code: 'missing_id' })

  try {
    const firestore = await import('@/lib/firestore-admin')
    await firestore.deleteJob(jobId, guard.value.email)
    await audit({ action: 'JOB_DELETED', actorEmail: guard.value.email, details: { jobId }, req })
    const { clearPublicJobsCache } = await import('@/lib/public-jobs-server')
    clearPublicJobsCache()
    return json({ ok: true, jobId })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (/active applications/i.test(message)) return fail(409, message, { code: 'job_busy' })
    return routeError('admin/jobs:DELETE', err)
  }
}

/**
 * Publish the 2026 catalogue expansion into `jobs/`.
 *
 * The sample cards are not live listings; an operator with the service account had to run a
 * script to make them real. This is the same operation behind one owner-only console button, so a
 * live deployment can be brought up without shell access. The import is idempotent (existing ids
 * are skipped unless `overwrite` is explicit) and only accepts the expansion batch.
 */
export async function POST(req: NextRequest) {
  const guard = await requireOwner(req)
  if (!guard.ok) return guard.response

  const bucket = consumeBucket('admin-jobs-import', 5, 60_000, String(guard.value.jti).slice(0, 12))
  if (!bucket.ok) {
    return fail(429, 'Catalogue imports are limited to five per minute.', {
      headers: { 'Retry-After': String(bucket.retryAfterSec) },
    })
  }

  let body: Record<string, unknown> = {}
  try {
    const raw = await req.text()
    if (raw.length > 16_000) return fail(413, 'Payload is too large.', { code: 'payload_too_large' })
    body = JSON.parse(raw || '{}') as Record<string, unknown>
  } catch {
    return fail(400, 'Expected a JSON body.', { code: 'bad_request' })
  }

  const ids = Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : undefined
  const overwrite = body.overwrite === true
  // `action: 'reprice'` is the narrow sibling of a full import: it brings every published card's
  // price and access fee up to date and leaves an operator's edited title, brief and capacity alone.
  // Needed because the 46 original cards are deliberately not in the import batch, and a full
  // re-import would overwrite hand-curated content along with the price.
  const action = String(body.action ?? 'import')

  // `action: 'reauthor'` is the full catalogue refresh: copy, course, assessment, price and client
  // marker. The re-price beside it is the narrow version that never touches an operator's words;
  // this one exists because the American-jobs change moved the copy as well as the price, and until
  // it existed a stale title could only be corrected by hand, card by card.
  if (action === 'reauthor') {
    try {
      const { reauthorPublishedCards } = await import('@/lib/job-seed')
      const dryRun = body.dryRun === true
      const content = body.content !== false
      const result = await reauthorPublishedCards({ ids, dryRun, content, actorEmail: guard.value.email })
      await audit({
        action: dryRun ? 'JOB_CATALOGUE_REAUTHOR_PREVIEWED' : 'JOB_CATALOGUE_REAUTHORED',
        actorEmail: guard.value.email,
        details: {
          written: result.written,
          changed: result.changes.length,
          content,
          ids: result.changes.map((c) => c.id),
        },
        req,
      })
      if (!dryRun) {
        const { clearPublicJobsCache } = await import('@/lib/public-jobs-server')
        clearPublicJobsCache()
      }
      return json({ ok: true, dryRun, written: result.written, changes: result.changes })
    } catch (err) {
      if (err instanceof Error && err.name === 'StarterImportError') {
        const code = (err as Error & { code?: string }).code ?? 'reauthor_failed'
        return fail(code === 'storage_unavailable' ? 503 : 400, err.message, { code })
      }
      return routeError('admin/jobs:POST', err)
    }
  }

  if (action === 'reprice') {
    try {
      const { repricePublishedCards } = await import('@/lib/job-seed')
      const dryRun = body.dryRun === true
      const result = await repricePublishedCards({ ids, dryRun, actorEmail: guard.value.email })
      await audit({
        action: dryRun ? 'JOB_CATALOGUE_REPRICE_PREVIEWED' : 'JOB_CATALOGUE_REPRICED',
        actorEmail: guard.value.email,
        details: { written: result.written, changed: result.changes.length, ids: result.changes.map((c) => c.id) },
        req,
      })
      if (!dryRun) {
        const { clearPublicJobsCache } = await import('@/lib/public-jobs-server')
        clearPublicJobsCache()
      }
      return json({ ok: true, dryRun, written: result.written, changes: result.changes })
    } catch (err) {
      if (err instanceof Error && err.name === 'StarterImportError') {
        const code = (err as Error & { code?: string }).code ?? 'reprice_failed'
        return fail(code === 'storage_unavailable' ? 503 : 400, err.message, { code })
      }
      return routeError('admin/jobs:POST', err)
    }
  }

  try {
    const { importStarterJobs } = await import('@/lib/job-seed')
    const result = await importStarterJobs({ ids, overwrite, actorEmail: guard.value.email })
    await audit({
      action: 'JOB_CATALOGUE_IMPORTED',
      actorEmail: guard.value.email,
      details: { created: result.created, updated: result.updated, skipped: result.skipped, ids: result.ids },
      req,
    })
    const { clearPublicJobsCache } = await import('@/lib/public-jobs-server')
    clearPublicJobsCache()
    return json({ ok: true, ...result })
  } catch (err) {
    if (err instanceof Error && err.name === 'StarterImportError') {
      const code = (err as Error & { code?: string }).code ?? 'import_failed'
      return fail(code === 'storage_unavailable' ? 503 : 400, err.message, { code })
    }
    return routeError('admin/jobs:POST', err)
  }
}
