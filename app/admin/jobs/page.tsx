'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Briefcase,
  Check,
  Eye,
  GraduationCap,
  HelpCircle,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings2,
  StickyNote,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { adminApi, useAdminSession, type AdminJobRow } from '@/lib/admin'
import { AdminCard, Field, ReasonDialog, inputClass, useToasts } from '@/components/admin-ui'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/status-badge'
import { jobHasTraining,
  assessmentPassMark,
  formatUsd,
  trainingFeeKesFor,
  trainingFeeUsdFor,
  BUILT_IN_QUESTION_COUNT,
  JOB_CATEGORY_LIST,
  TRAINING_LESSON_KINDS,
  type JobCategory,
  type TrainingLessonKind,
} from '@/lib/afterworks-data'
import { getBuiltInTrainingCourse } from '@/lib/training-curriculum'
import { JOB_REGION_LIST } from '@/lib/job-regions'
import { cn } from '@/lib/utils'

/**
 * Job catalogue.
 *
 * The catalogue used to be published by writing `jobs/{id}` straight from the browser, with a
 * client-side `confirm()` and no authorisation beyond a token in localStorage. It now goes through
 * `/api/admin/jobs`, where the payload is validated and normalised server-side (pay bounds, capacity,
 * category whitelist, slot accounting) and every write is attributed and audited.
 *
 * The editor also authors the learning experience attached to a card: the per-job training price,
 * the training sections workers step through, and the assessment questions they answer. Empty
 * notes/questions fall back to the built-in per-category content.
 */

type DraftCheck = {
  question: string
  options: [string, string, string, string]
  correctIndex: number
  explanation: string
  image: string
  imageAlt: string
}
type DraftSection = {
  title: string
  content: string
  /** Chapter grouping shown in the course map, e.g. "Unit 2 · Method & standards". */
  unit: string
  /** Concept, scenario, lab or checkpoint. */
  kind: TrainingLessonKind
  /** Measurable outcome shown at the top of the lesson. */
  objective: string
  image: string
  imageAlt: string
  imageCaption: string
  /** Blank means "estimate from the lesson length", the same fallback the reader uses. */
  durationMinutes: string
  /** Optional end-of-lesson check; the next lesson unlocks only after it is passed. */
  check: DraftCheck | null
}
type DraftQuestion = {
  question: string
  options: [string, string, string, string]
  correctIndex: number
  image: string
  imageAlt: string
  explanation: string
}

const EMPTY: Draft = {
  title: '',
  category: 'Data Entry',
  region: '',
  description: '',
  responsibilities: '',
  payAmountUsd: 40,
  estimatedMinutes: 90,
  capacity: 10,
  slotsRemaining: 10,
  trainingRequired: false,
  americanClient: false,
  trainingFeeUsd: trainingFeeUsdFor(),
  trainingNotes: [],
  assessmentQuestions: [],
  requiresVerified: true,
  status: 'open',
  closesAt: '',
}

const EMPTY_CHECK: DraftCheck = {
  question: '',
  options: ['', '', '', ''],
  correctIndex: 0,
  explanation: '',
  image: '',
  imageAlt: '',
}

function courseCategory(value: string): JobCategory {
  return (JOB_CATEGORY_LIST as readonly string[]).includes(value) ? (value as JobCategory) : 'Data Entry'
}

const EMPTY_SECTION: DraftSection = {
  title: '',
  content: '',
  unit: '',
  kind: 'concept',
  objective: '',
  image: '',
  imageAlt: '',
  imageCaption: '',
  durationMinutes: '',
  check: null,
}

const EMPTY_QUESTION: DraftQuestion = {
  question: '',
  options: ['', '', '', ''],
  correctIndex: 0,
  image: '',
  imageAlt: '',
  explanation: '',
}

type Draft = {
  id?: string
  title: string
  category: string
  /** Which region's board this card belongs to. Blank = every region. */
  region: string
  description: string
  responsibilities: string
  payAmountUsd: number
  estimatedMinutes: number
  capacity: number
  slotsRemaining: number
  trainingRequired: boolean
  /** A US client's job: American rate, $12 access, "Access Americas Jobs" on every board. */
  americanClient: boolean
  trainingFeeUsd: number
  trainingNotes: DraftSection[]
  assessmentQuestions: DraftQuestion[]
  requiresVerified: boolean
  status: string
  closesAt: string
}

const STATUSES = ['open', 'paused', 'closed'] as const

export default function AdminJobsPage() {
  const session = useAdminSession()
  const { push, toasts } = useToasts()
  // Authoring (create/edit/delete, pay, training content) is owner authority; staff can still
  // pause or reopen a card when operations require it. The API enforces the same split.
  const isOwner = session.role === 'owner'

  const [jobs, setJobs] = useState<AdminJobRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<string>('all')
  // Which board's catalogue to inspect. `all` is the flat status list the desk has always shown;
  // a region narrows it to that board, so "does Europe have cards?" is answerable without reading
  // a small grey label on every row. `global` means the cards open to every board.
  const [board, setBoard] = useState<string>('all')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<Draft | null>(null)
  // Which kind of card this is, as chosen in the editor. A training card has modules and a fee; an
  // assessment-only card has neither. The modules of a training card are the authored sections when
  // there are any and the built-in coursebook when there are not, so "training card" means "has
  // modules" rather than "the admin remembered to write some".
  const editingHasTraining = editing?.trainingRequired === true
  const editingTrainingCount = (editing?.trainingNotes ?? []).filter(
    (section) => section.title.trim() !== '' || section.content.trim() !== '',
  ).length
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<AdminJobRow | null>(null)
  const [confirmImport, setConfirmImport] = useState(false)
  const [importing, setImporting] = useState(false)
  const [confirmReauthor, setConfirmReauthor] = useState(false)
  const [reauthoring, setReauthoring] = useState(false)
  const [reauthorPreview, setReauthorPreview] = useState<
    | {
        id: string
        fields: string[]
        from: { title: string; payAmountUsd: number | null }
        to: { title: string; payAmountUsd: number }
      }[]
    | null
  >(null)
  const [confirmReprice, setConfirmReprice] = useState(false)
  const [repricing, setRepricing] = useState(false)
  const [repricePreview, setRepricePreview] = useState<
    {
      id: string
      title: string
      from: { payAmountUsd: number | null; trainingFeeUsd: number | null; americanClient: boolean }
      to: { payAmountUsd: number; trainingFeeUsd: number; americanClient: boolean }
    }[]
  | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const id = setTimeout(() => setSearch(searchInput.trim()), 350)
    return () => clearTimeout(id)
  }, [searchInput])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await adminApi.jobs({
        ...(filter === 'all' ? {} : { status: filter }),
        ...(search ? { search } : {}),
      })
      setJobs(data.jobs)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the catalogue.')
    } finally {
      setLoading(false)
    }
  }, [filter, search])

  useEffect(() => {
    if (session.status === 'authorized') void load()
  }, [session.status, load])

  /**
   * The rows on screen. This is a *view* of the loaded catalogue, not a second fetch: the region is
   * already on every document, so filtering here cannot disagree with what the board serves.
   */
  const boardRows = useMemo(() => {
    if (board === 'all') return jobs
    if (board === 'global') return jobs.filter((job) => !job.region)
    return jobs.filter((job) => job.region === board)
  }, [board, jobs])

  /** How many cards each board actually has, so an empty board is visible before it is opened. */
  const boardCounts = useMemo(() => {
    const counts: Record<string, number> = { global: 0 }
    for (const region of JOB_REGION_LIST) counts[region] = 0
    for (const job of jobs) {
      if (!job.region) counts.global += 1
      else if (job.region in counts) counts[job.region] += 1
    }
    return counts
  }, [jobs])

  const totals = useMemo(
    () => ({
      slots: jobs.reduce((sum, job) => sum + job.capacity, 0),
      filled: jobs.reduce((sum, job) => sum + (job.capacity - job.slotsRemaining), 0),
      openValue: jobs.filter((job) => job.status === 'open').reduce((sum, job) => sum + job.payAmountUsd * job.slotsRemaining, 0),
    }),
    [jobs],
  )

  const openEditor = (job?: AdminJobRow) => {
    if (!job) {
      setEditing({ ...EMPTY })
      return
    }
    setEditing({
      id: job.id,
      title: job.title,
      category: job.category,
      region: job.region ?? '',
      description: job.description,
      responsibilities: (job.responsibilities ?? []).join('\n'),
      payAmountUsd: job.payAmountUsd,
      estimatedMinutes: job.estimatedMinutes,
      capacity: job.capacity,
      slotsRemaining: job.slotsRemaining,
      trainingRequired: jobHasTraining(job),
      americanClient: job.americanClient === true,
      trainingFeeUsd: job.trainingFeeUsd && job.trainingFeeUsd > 0 ? job.trainingFeeUsd : 10,
      trainingNotes: (job.trainingNotes ?? []).map((section) => ({
        title: section.title,
        content: section.content,
        unit: section.unit ?? '',
        kind: section.kind ?? 'concept',
        objective: section.objective ?? '',
        image: section.image ?? '',
        imageAlt: section.imageAlt ?? '',
        imageCaption: section.imageCaption ?? '',
        durationMinutes: section.durationMinutes ? String(section.durationMinutes) : '',
        check: section.check
          ? {
              question: section.check.question,
              options: [
                section.check.options?.[0] ?? '',
                section.check.options?.[1] ?? '',
                section.check.options?.[2] ?? '',
                section.check.options?.[3] ?? '',
              ],
              correctIndex: section.check.correctIndex ?? 0,
              explanation: section.check.explanation ?? '',
              image: section.check.image ?? '',
              imageAlt: section.check.imageAlt ?? '',
            }
          : null,
      })),
      assessmentQuestions: (job.assessmentQuestions ?? []).map((question) => ({
        question: question.question,
        options: [question.options?.[0] ?? '', question.options?.[1] ?? '', question.options?.[2] ?? '', question.options?.[3] ?? ''] as [string, string, string, string],
        correctIndex: question.correctIndex ?? 0,
        image: question.image ?? '',
        imageAlt: question.imageAlt ?? '',
        explanation: question.explanation ?? '',
      })),
      requiresVerified: job.requiresVerified,
      status: job.status,
      closesAt: job.closesAt ? toLocalDate(job.closesAt) : '',
    })
  }

  const updateSection = (index: number, patch: Partial<DraftSection>) => {
    if (!editing) return
    setEditing({
      ...editing,
      trainingNotes: editing.trainingNotes.map((section, i) =>
        i === index ? { ...section, ...patch } : section,
      ),
    })
  }

  const updateCheck = (index: number, patch: Partial<DraftCheck>) => {
    if (!editing) return
    const section = editing.trainingNotes[index]
    if (!section?.check) return
    updateSection(index, { check: { ...section.check, ...patch } })
  }

  /** Copy the full 12-lesson built-in coursebook into the editor, ready to edit and save. */
  const loadBuiltInCourse = () => {
    if (!editing) return
    const hasContent = editing.trainingNotes.some(
      (section) => section.title.trim() || section.content.trim(),
    )
    if (
      hasContent &&
      !window.confirm(
        'Replace the current training notes with the built-in coursebook for this category? Unsaved edits will be lost.',
      )
    ) {
      return
    }
    const course = getBuiltInTrainingCourse(courseCategory(editing.category))
    setEditing({
      ...editing,
      trainingNotes: course.modules.map((section) => ({
        title: section.title,
        content: section.content,
        unit: section.unit ?? '',
        kind: section.kind ?? 'concept',
        objective: section.objective ?? '',
        image: section.image ?? '',
        imageAlt: section.imageAlt ?? '',
        imageCaption: section.imageCaption ?? '',
        durationMinutes: section.durationMinutes ? String(section.durationMinutes) : '',
        check: section.check
          ? {
              question: section.check.question,
              options: [
                section.check.options[0] ?? '',
                section.check.options[1] ?? '',
                section.check.options[2] ?? '',
                section.check.options[3] ?? '',
              ],
              correctIndex: section.check.correctIndex ?? 0,
              explanation: section.check.explanation ?? '',
              image: section.check.image ?? '',
              imageAlt: section.check.imageAlt ?? '',
            }
          : null,
      })),
    })
    push('success', `Loaded the built-in ${editing.category} coursebook — ${course.modules.length} lessons. Save to publish it.`)
  }

  const save = async () => {
    if (!editing) return

    // ── Validate the learning content before it leaves the browser ──────────
    const fee = Number(editing.trainingFeeUsd)
    if (editingHasTraining && !(Number.isFinite(fee) && fee >= 0.0001 && fee <= 1000)) {
      push('error', 'A card with a course requires an access fee between $0.0001 and $1,000 — amounts under $1 are fine, the KES charge is rounded. Remove every module to make it a free assessment-only card.')
      return
    }
    const cleanedQuestions = editing.assessmentQuestions.map((question, index) => {
      const options = question.options.map((option) => option.trim())
      const chosen = options[question.correctIndex] ?? ''
      const filled = options.filter(Boolean)
      if (!question.question.trim() || filled.length < 2 || !chosen) {
        throw new Error(
          `Question ${index + 1} is incomplete — it needs text, at least two answer options, and the correct answer must be one of the filled options.`,
        )
      }
      return {
        question: question.question.trim(),
        options: filled,
        // The saved options are the non-empty ones, so re-point the correct answer at its new index.
        correctIndex: options.slice(0, question.correctIndex).filter(Boolean).length,
        ...(question.image.trim() ? { image: question.image.trim() } : {}),
        ...(question.image.trim() && question.imageAlt.trim() ? { imageAlt: question.imageAlt.trim() } : {}),
        ...(question.explanation.trim() ? { explanation: question.explanation.trim() } : {}),
      }
    })

    const cleanedNotes = editing.trainingNotes
      .filter((section) => section.title.trim() || section.content.trim())
      .map((section, index) => {
        const duration = Number(section.durationMinutes)
        if (
          section.durationMinutes.trim() &&
          (!Number.isFinite(duration) || duration < 1 || duration > 120)
        ) {
          throw new Error(`Section ${index + 1}: reading time must be between 1 and 120 minutes, or left blank to estimate.`)
        }
        const kind: TrainingLessonKind = TRAINING_LESSON_KINDS.includes(section.kind)
          ? section.kind
          : 'concept'
        let check:
          | {
              question: string
              options: string[]
              correctIndex: number
              explanation?: string
              image?: string
              imageAlt?: string
            }
          | undefined
        if (section.check) {
          const options = section.check.options.map((option) => option.trim())
          const chosen = options[section.check.correctIndex] ?? ''
          const filled = options.filter(Boolean)
          if (!section.check.question.trim() || filled.length < 2 || !chosen) {
            throw new Error(
              `Section ${index + 1}: the quick check needs a question, at least two answer options, and the correct answer must be one of the filled options.`,
            )
          }
          check = {
            question: section.check.question.trim(),
            options: filled,
            correctIndex: options.slice(0, section.check.correctIndex).filter(Boolean).length,
            ...(section.check.explanation.trim() ? { explanation: section.check.explanation.trim() } : {}),
            ...(section.check.image.trim() ? { image: section.check.image.trim() } : {}),
            ...(section.check.image.trim() && section.check.imageAlt.trim()
              ? { imageAlt: section.check.imageAlt.trim() }
              : {}),
          }
        }
        return {
          title: section.title.trim() || 'Untitled section',
          content: section.content.trim(),
          ...(section.unit.trim() ? { unit: section.unit.trim() } : {}),
          ...(section.kind !== 'concept' ? { kind } : {}),
          ...(section.objective.trim() ? { objective: section.objective.trim() } : {}),
          ...(section.image.trim() ? { image: section.image.trim() } : {}),
          ...(section.image.trim() && section.imageAlt.trim() ? { imageAlt: section.imageAlt.trim() } : {}),
          ...(section.image.trim() && section.imageCaption.trim() ? { imageCaption: section.imageCaption.trim() } : {}),
          ...(section.durationMinutes.trim() ? { durationMinutes: Math.round(duration) } : {}),
          ...(check ? { check } : {}),
        }
      })

    setSaving(true)
    try {
      const result = await adminApi.saveJob({
        id: editing.id,
        title: editing.title,
        category: editing.category,
        region: editing.region,
        description: editing.description,
        responsibilities: editing.responsibilities.split('\n').map((line) => line.trim()).filter(Boolean),
        payAmountUsd: Number(editing.payAmountUsd),
        estimatedMinutes: Number(editing.estimatedMinutes),
        capacity: Number(editing.capacity),
        slotsRemaining: Number(editing.slotsRemaining),
        trainingRequired: editing.trainingRequired === true,
        americanClient: editing.americanClient === true,
        trainingFeeUsd: editing.trainingRequired === true ? fee : 0,
        trainingNotes: cleanedNotes,
        assessmentQuestions: cleanedQuestions,
        requiresVerified: editing.requiresVerified,
        status: editing.status,
        closesAt: editing.closesAt ? new Date(editing.closesAt).toISOString() : undefined,
      })
      // Worker dashboards are fed by a live listener on `jobs`, so a save lands there within about a
      // second (a poll covers blocked sockets). Saying so turns "did my edit go through?" into a
      // non-question for whoever made the change.
      push(
        'success',
        editing.id
          ? `Saved ${result.id}. Open worker dashboards show this within a second.`
          : `Published as ${result.id}. Workers can see it immediately.`,
      )
      setEditing(null)
      await load()
    } catch (err) {
      push('error', err instanceof Error ? err.message : 'The catalogue rejected this job.')
    } finally {
      setSaving(false)
    }
  }

  const setStatus = async (job: AdminJobRow, status: string) => {
    setBusy(true)
    try {
      await adminApi.setJobStatus({ jobId: job.id, status })
      push('success', `${job.title} is now ${status}.`)
      await load()
    } catch (err) {
      push('error', err instanceof Error ? err.message : 'Could not change that status.')
    } finally {
      setBusy(false)
    }
  }

  const builtInCourse = editing ? getBuiltInTrainingCourse(courseCategory(editing.category)) : null
  const authoredSections =
    editing?.trainingNotes.filter((section) => section.title.trim() || section.content.trim()) ?? []
  const courseSections: Array<DraftSection | NonNullable<typeof builtInCourse>['modules'][number]> =
    authoredSections.length > 0 ? authoredSections : (builtInCourse?.modules ?? [])
  const courseUnits = new Set(courseSections.map((section) => section.unit?.trim() || 'Course lessons')).size
  const courseChecks = courseSections.filter((section) => section.check).length
  const courseFigures = courseSections.reduce(
    (total, section) => total + (section.image ? 1 : 0) + (section.check?.image ? 1 : 0),
    0,
  )
  const courseMinutes = courseSections.reduce(
    (total, section) => total + (Number(section.durationMinutes) || 0),
    0,
  )
  const questionCount =
    (editing?.assessmentQuestions.length ?? 0) > 0
      ? editing!.assessmentQuestions.length
      : BUILT_IN_QUESTION_COUNT

  return (
    <div className="flex flex-col gap-4">
      {toasts}

      <AdminCard
        title="Job catalogue"
        description="What workers see on the board, and what QA can expect to receive."
        icon={<Briefcase className="size-4" />}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
              <input
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="Title, category or id…"
                aria-label="Search the catalogue"
                className={cn(inputClass, 'h-8 w-44 pl-8 text-xs sm:w-56')}
              />
            </div>
            <select value={filter} onChange={(event) => setFilter(event.target.value)} className={cn(inputClass, 'h-8 w-auto py-1 text-xs')} aria-label="Filter by status">
              <option value="all">All statuses</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            <select value={board} onChange={(event) => setBoard(event.target.value)} className={cn(inputClass, 'h-8 w-auto py-1 text-xs')} aria-label="Filter by region board">
              <option value="all">All boards</option>
              {JOB_REGION_LIST.map((region) => (
                <option key={region} value={region}>
                  {region} board ({boardCounts[region] ?? 0})
                </option>
              ))}
              <option value="global">Every board ({boardCounts.global ?? 0})</option>
            </select>
            {isOwner && (
              <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setConfirmImport(true)}>
                <Upload className="size-3.5" />
                Import reviewed cards
              </Button>
            )}
            {isOwner && (
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5"
                onClick={() => {
                  setRepricePreview(null)
                  setConfirmReprice(true)
                }}
              >
                <RefreshCw className="size-3.5" />
                Re-price live cards
              </Button>
            )}
            {isOwner && (
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5"
                onClick={() => {
                  setReauthorPreview(null)
                  setConfirmReauthor(true)
                }}
              >
                <RefreshCw className="size-3.5" />
                Refresh card copy
              </Button>
            )}
            {isOwner && (
              <Button size="sm" className="gap-1.5" onClick={() => openEditor()}>
                <Plus className="size-3.5" />
                New job
              </Button>
            )}
          </div>
        }
      >
        <div className="mb-3 grid grid-cols-3 gap-2 text-center">
          <div className="rounded-xl border border-border/70 bg-background/60 p-2.5">
            <p className="font-mono text-base font-semibold tabular">{jobs.length}</p>
            <p className="text-[11px] text-muted-foreground">in view</p>
          </div>
          <div className="rounded-xl border border-border/70 bg-background/60 p-2.5">
            <p className="font-mono text-base font-semibold tabular">
              {totals.filled}/{totals.slots}
            </p>
            <p className="text-[11px] text-muted-foreground">slots taken</p>
          </div>
          <div className="rounded-xl border border-border/70 bg-background/60 p-2.5">
            <p className="font-mono text-base font-semibold tabular text-success">{formatUsd(totals.openValue)}</p>
            <p className="text-[11px] text-muted-foreground">committed on open jobs</p>
          </div>
        </div>

        {error && <p className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">{error}</p>}

        {loading && boardRows.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading catalogue…
          </div>
        ) : boardRows.length === 0 ? (
          <p className="py-10 text-center text-xs text-muted-foreground">
            {board === 'all'
              ? 'No jobs with that status. Publish one to put work on the board.'
              : board === 'global'
                ? 'No cards are open to every board. Every published card is scoped to a region.'
                : `The ${board} board has no cards yet. Publish one with “Region board” set to ${board}, or import the regional catalogue.`}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {boardRows.map((job) => (
              <li key={job.id} className="flex flex-wrap items-start gap-3 rounded-xl border border-border/80 bg-card p-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-sm font-semibold text-foreground">{job.title}</p>
                    <StatusBadge tone={job.status === 'open' ? 'success' : job.status === 'paused' ? 'warning' : 'neutral'}>{job.status}</StatusBadge>
                    <StatusBadge tone="info">{job.category}</StatusBadge>
                    {jobHasTraining(job) ? (
                      <StatusBadge tone="warning">access · {formatUsd(trainingFeeUsdFor(job.trainingFeeUsd))}</StatusBadge>
                    ) : (
                      <StatusBadge tone="neutral">free to open</StatusBadge>
                    )}
                    {job.requiresVerified && <StatusBadge tone="info">KYC required</StatusBadge>}
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{job.description}</p>
                  <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                    {job.region ? <span className="font-semibold text-primary">{job.region} board</span> : 'All regions'} ·{' '}
                    {formatUsd(job.payAmountUsd)} · {job.estimatedMinutes} min · {job.slotsRemaining}/{job.capacity} slots open · closes{' '}
                    {job.closesAt ? new Date(job.closesAt).toLocaleDateString() : '—'}
                    {(job.trainingNotes?.length ?? 0) > 0 && (() => {
                      const sections = job.trainingNotes!
                      const minutes = sections.reduce((sum, section) => sum + (section.durationMinutes ?? 0), 0)
                      const checks = sections.filter((section) => section.check).length
                      return ` · ${sections.length} section${sections.length === 1 ? '' : 's'}${minutes > 0 ? ` · ${minutes} min` : ''}${checks > 0 ? ` · ${checks} quick check${checks === 1 ? '' : 's'}` : ''}`
                    })()}
                    {(job.assessmentQuestions?.length ?? 0) > 0 && ` · ${job.assessmentQuestions!.length} custom question${job.assessmentQuestions!.length === 1 ? '' : 's'} · pass ${assessmentPassMark(job.assessmentQuestions!.length)}`}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {isOwner && (
                    <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => openEditor(job)}>
                      <Settings2 className="size-3.5" />
                      Edit
                    </Button>
                  )}
                  {job.status === 'open' ? (
                    <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs" disabled={busy} onClick={() => void setStatus(job, 'paused')}>
                      <Pause className="size-3.5" />
                      Pause
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs" disabled={busy} onClick={() => void setStatus(job, 'open')}>
                      <Play className="size-3.5" />
                      Open
                    </Button>
                  )}
                  {isOwner && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 gap-1.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={busy}
                      onClick={() => setConfirmDelete(job)}
                    >
                      <Trash2 className="size-3.5" />
                      Close
                    </Button>
                  )}
                  <Button render={<a href={`/training/${encodeURIComponent(job.id)}`} target="_blank" rel="noreferrer" />} size="sm" variant="ghost" className="h-8 gap-1.5 text-xs">
                    <Eye className="size-3.5" />
                    Preview
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>

      {/* Editor drawer */}
      {editing && (
        <div className="fixed inset-0 z-50 flex justify-end bg-foreground/40 backdrop-blur-sm" onMouseDown={() => setEditing(null)}>
          <aside className="flex h-full w-full max-w-lg flex-col gap-4 overflow-y-auto border-l border-border bg-background p-4 shadow-2xl sm:p-5" onMouseDown={(e) => e.stopPropagation()}>
            <header className="flex items-start justify-between gap-3 border-b border-border pb-3">
              <div>
                <h2 className="text-base font-semibold tracking-tight">{editing.id ? 'Edit job' : 'Publish a new job'}</h2>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {editing.id ? `id ${editing.id}` : 'The id is generated from the title; workers see it in the URL.'}
                </p>
              </div>
              <button type="button" onClick={() => setEditing(null)} aria-label="Close editor" className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
                <X className="size-4" />
              </button>
            </header>

            <div className="flex flex-col gap-3.5">
              <Field label="Title">
                <input value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} maxLength={120} className={inputClass} />
              </Field>
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Field label="Category">
                  <select value={editing.category} onChange={(e) => setEditing({ ...editing, category: e.target.value })} className={inputClass}>
                    {JOB_CATEGORY_LIST.map((value: string) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Status">
                  <select value={editing.status} onChange={(e) => setEditing({ ...editing, status: e.target.value })} className={inputClass}>
                    {STATUSES.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field
                  label="Region board"
                  hint="Which board this card appears on. Members only see the board for the region they connect from. Leave blank for every region."
                >
                  <select
                    value={editing.region}
                    onChange={(e) => setEditing({ ...editing, region: e.target.value })}
                    className={inputClass}
                  >
                    <option value="">Every region (open to all)</option>
                    {JOB_REGION_LIST.map((region) => (
                      <option key={region} value={region}>
                        {region} only
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Pay per job (USD)">
                  <input type="number" min="0.5" max="10000" step="0.5" value={editing.payAmountUsd} onChange={(e) => setEditing({ ...editing, payAmountUsd: Number(e.target.value) })} className={cn(inputClass, 'font-mono')} />
                </Field>
                <Field label="Estimated minutes">
                  <input type="number" min="5" max="10080" step="5" value={editing.estimatedMinutes} onChange={(e) => setEditing({ ...editing, estimatedMinutes: Number(e.target.value) })} className={cn(inputClass, 'font-mono')} />
                </Field>
                <Field label="Capacity" hint="Total slots. Approving an application reserves one; declining releases it.">
                  <input type="number" min="1" max="100000" value={editing.capacity} onChange={(e) => setEditing({ ...editing, capacity: Number(e.target.value) })} className={cn(inputClass, 'font-mono')} />
                </Field>
                <Field label="Slots remaining">
                  <input type="number" min="0" max={Math.max(1, editing.capacity)} value={editing.slotsRemaining} onChange={(e) => setEditing({ ...editing, slotsRemaining: Number(e.target.value) })} className={cn(inputClass, 'font-mono')} />
                </Field>
                <Field label="Closes at">
                  <input type="date" value={editing.closesAt} onChange={(e) => setEditing({ ...editing, closesAt: e.target.value })} className={cn(inputClass, 'font-mono')} />
                </Field>
                <div className="flex flex-col justify-end gap-2 pb-0.5">
                  <label className="flex items-center gap-2 text-xs text-foreground">
                    <input type="checkbox" checked={editing.requiresVerified} onChange={(e) => setEditing({ ...editing, requiresVerified: e.target.checked })} className="size-3.5 accent-[var(--primary)]" />
                    Verified identity required
                  </label>
                </div>
              </div>
              <Field label="Description" hint={`${editing.description.length}/4000`}>
                <textarea rows={5} value={editing.description} maxLength={4000} onChange={(e) => setEditing({ ...editing, description: e.target.value })} className={cn(inputClass, 'leading-relaxed')} />
              </Field>
              <Field label="Responsibilities" hint="One per line, max 12. Shown verbatim on the job page.">
                <textarea rows={4} value={editing.responsibilities} onChange={(e) => setEditing({ ...editing, responsibilities: e.target.value })} className={cn(inputClass, 'leading-relaxed')} />
              </Field>

              {/* ── Training & assessment authoring ── */}
              <div className="flex flex-col gap-4 rounded-xl border border-border bg-muted/20 p-3.5">
                <header>
                  <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-foreground">
                    <GraduationCap className="size-4 text-primary" />
                    Training &amp; assessment
                  </h3>
                  <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                    A card charges because it has training. Add sections and it becomes a paid training card; leave them out and it is assessment-only and free. Every card needs an assessment.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5 text-[10px] font-medium text-muted-foreground">
                    <span className="rounded-full border border-border bg-background px-2 py-0.5">
                      Course · {authoredSections.length > 0 ? `${authoredSections.length} authored` : 'none — assessment only'}
                    </span>
                    <span className="rounded-full border border-border bg-background px-2 py-0.5">
                      {courseUnits} units · {courseSections.length} lessons · {courseChecks} checks
                    </span>
                    <span className="rounded-full border border-border bg-background px-2 py-0.5">
                      {courseFigures} figures · ~{courseMinutes} min
                    </span>
                    <span className="rounded-full border border-border bg-background px-2 py-0.5">
                      Assessment · {questionCount} question{questionCount === 1 ? '' : 's'} · pass {assessmentPassMark(questionCount)}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <Button type="button" size="sm" variant="outline" className="h-7 gap-1 text-[11px]" onClick={loadBuiltInCourse}>
                      Load built-in coursebook
                    </Button>
                    <span className="text-[10px] leading-tight text-muted-foreground">
                      Copies the full {builtInCourse?.modules.length ?? 12}-lesson book, figures and checks into the editor.
                    </span>
                  </div>
                </header>

                {/* The board is two kinds of card, and this is the choice between them. A training
                    card has modules; an assessment-only card does not. The fee below is an *access*
                    fee: on this board it opens this card; on a card priced for another region it
                    opens that region's prices. */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setEditing({ ...editing, trainingRequired: true })}
                    className={cn(
                      'flex flex-col gap-1 rounded-xl border p-3 text-left transition-colors',
                      editing.trainingRequired ? 'border-primary bg-primary/10 ring-1 ring-primary/30' : 'border-border bg-background hover:border-primary/40',
                    )}
                  >
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <GraduationCap className="size-3.5 text-primary" />
                      Course + assessment
                    </span>
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      Workers pay the access fee, work through the modules, then the paid task.
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditing({ ...editing, trainingRequired: false, trainingFeeUsd: 0 })}
                    className={cn(
                      'flex flex-col gap-1 rounded-xl border p-3 text-left transition-colors',
                      !editing.trainingRequired ? 'border-primary bg-primary/10 ring-1 ring-primary/30' : 'border-border bg-background hover:border-primary/40',
                    )}
                  >
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <HelpCircle className="size-3.5 text-primary" />
                      Assessment only (free)
                    </span>
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      No modules. Verified workers go straight to the paid task, then apply.
                    </span>
                  </button>
                </div>

                {editingHasTraining && (
                  <p className="rounded-xl border border-border bg-muted/30 p-3 text-[11px] leading-relaxed text-muted-foreground">
                    {editingTrainingCount > 0
                      ? `Workers will work through your ${editingTrainingCount} authored module${editingTrainingCount === 1 ? '' : 's'}.`
                      : 'No authored modules yet — workers will work through the built-in coursebook for this category. Load it below to edit it, or leave it as is.'}
                  </p>
                )}

                {!editingHasTraining && editingTrainingCount > 0 && (
                  <p className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-[11px] leading-relaxed text-warning">
                    This card is assessment-only, so its {editingTrainingCount} authored module
                    {editingTrainingCount === 1 ? '' : 's'} will not be shown to workers. Switch it to
                    a training card above to use them.
                  </p>
                )}

                {/* Whose client this is. It is the one field that decides whether the card is an
                    American job — the access wording, the $12 price and the American rate all follow
                    from it — so it is set here rather than inferred from whatever price was typed. */}
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => setEditing({ ...editing, americanClient: editing.americanClient !== true })}
                    className={cn(
                      'flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
                      editing.americanClient === true
                        ? 'border-primary bg-primary/10 ring-1 ring-primary/30'
                        : 'border-border bg-background hover:border-primary/40',
                    )}
                    aria-pressed={editing.americanClient === true}
                  >
                    <span
                      className={cn(
                        'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border',
                        editing.americanClient === true ? 'border-primary bg-primary text-primary-foreground' : 'border-border',
                      )}
                    >
                      {editing.americanClient === true && <Check className="size-3" />}
                    </span>
                    <span className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-foreground">Offered by an American client</span>
                      <span className="text-[11px] leading-snug text-muted-foreground">
                        The card is a job offered in America: it pays $46–$75 wherever it is shown, opens with{' '}
                        <strong className="text-foreground">Access Americas Jobs</strong> at $12, and is buyable from
                        every board. Leave unticked for local work.
                      </span>
                    </span>
                  </button>
                  {editing.americanClient === true && (
                    <p className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-[11px] leading-relaxed text-warning">
                      An American job must pay $46–$75 and charge $12 to open. Any other combination is a
                      half-American card — American wording over local money — and will be reported, not published.
                    </p>
                  )}
                </div>

                {editingHasTraining && (
                  <Field
                    label="Card access fee (USD)"
                    hint={`What a member pays to open this card. An American job charges the fixed American access price. Charged once. ≈ KES ${trainingFeeKesFor(editing.trainingFeeUsd).toLocaleString()} at the current rate.`}
                  >
                    <input
                      type="number"
                      min="0.0001"
                      max="1000"
                      step="0.0001"
                      value={editing.trainingFeeUsd}
                      onChange={(e) => setEditing({ ...editing, trainingFeeUsd: Number(e.target.value) })}
                      className={cn(inputClass, 'font-mono')}
                    />
                  </Field>
                )}

                {/* Training sections */}
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <StickyNote className="size-3.5 text-primary" />
                      Training notes / sections
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 text-[11px]"
                      onClick={() => setEditing({ ...editing, trainingNotes: [...editing.trainingNotes, { ...EMPTY_SECTION }] })}
                    >
                      <Plus className="size-3" />
                      Add section
                    </Button>
                  </div>
                  <p className="text-[11px] leading-snug text-muted-foreground">
                    Workers open one section at a time and press “next” until the course is done. Each section can carry a reading time and an optional quick check that must be passed before the next lesson unlocks. Leave empty to use the built-in {editing.category} course. A few notes are added to that course as a job-specific briefing; five or more replace it.
                  </p>
                  {editing.trainingNotes.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-[11px] text-muted-foreground">
                      No sections yet — the built-in {editing.category} training will be shown.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {editing.trainingNotes.map((section, index) => (
                        <li key={index} className="flex flex-col gap-2 rounded-lg border border-border bg-background p-2.5">
                          <div className="flex items-center gap-1.5">
                            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-[10px] font-semibold text-primary">
                              {index + 1}
                            </span>
                            <input
                              value={section.title}
                              onChange={(e) => {
                                const next = [...editing.trainingNotes]
                                next[index] = { ...section, title: e.target.value }
                                setEditing({ ...editing, trainingNotes: next })
                              }}
                              placeholder={`Section ${index + 1} title`}
                              maxLength={140}
                              className={cn(inputClass, 'h-8')}
                            />
                            <div className="flex shrink-0 items-center gap-0.5">
                              <button
                                type="button"
                                aria-label="Move section up"
                                disabled={index === 0}
                                onClick={() => {
                                  const next = [...editing.trainingNotes]
                                  ;[next[index - 1], next[index]] = [next[index], next[index - 1]]
                                  setEditing({ ...editing, trainingNotes: next })
                                }}
                                className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
                              >
                                <ArrowUp className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label="Move section down"
                                disabled={index === editing.trainingNotes.length - 1}
                                onClick={() => {
                                  const next = [...editing.trainingNotes]
                                  ;[next[index + 1], next[index]] = [next[index], next[index + 1]]
                                  setEditing({ ...editing, trainingNotes: next })
                                }}
                                className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
                              >
                                <ArrowDown className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label="Delete section"
                                onClick={() => setEditing({ ...editing, trainingNotes: editing.trainingNotes.filter((_, i) => i !== index) })}
                                className="rounded-md p-1.5 text-destructive hover:bg-destructive/10"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            </div>
                          </div>
                          <textarea
                            rows={4}
                            value={section.content}
                            maxLength={8000}
                            onChange={(e) => {
                              const next = [...editing.trainingNotes]
                              next[index] = { ...section, content: e.target.value }
                              setEditing({ ...editing, trainingNotes: next })
                            }}
                            placeholder="What the worker should learn in this section… Use blank lines for paragraphs, - for bullets, **bold** for emphasis, > for a callout, and ## for a sub-heading."
                            className={cn(inputClass, 'leading-relaxed')}
                          />
                          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[1fr_9rem]">
                            <input
                              value={section.unit}
                              onChange={(e) => updateSection(index, { unit: e.target.value })}
                              placeholder="Unit 2 · Method & standards"
                              maxLength={80}
                              className={cn(inputClass, 'h-8 text-[11px]')}
                              aria-label={`Section ${index + 1} unit`}
                            />
                            <select
                              value={section.kind}
                              onChange={(e) => updateSection(index, { kind: e.target.value as TrainingLessonKind })}
                              className={cn(inputClass, 'h-8 text-[11px]')}
                              aria-label={`Section ${index + 1} lesson kind`}
                            >
                              {TRAINING_LESSON_KINDS.map((value) => (
                                <option key={value} value={value}>
                                  {value.charAt(0).toUpperCase() + value.slice(1)}
                                </option>
                              ))}
                            </select>
                          </div>
                          <input
                            value={section.objective}
                            onChange={(e) => updateSection(index, { objective: e.target.value })}
                            placeholder="By the end the worker can… (one measurable outcome)"
                            maxLength={240}
                            className={cn(inputClass, 'h-8 text-[11px]')}
                            aria-label={`Section ${index + 1} objective`}
                          />
                          <div className="flex flex-wrap items-center gap-2">
                            <label className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                              Reading time
                              <input
                                type="number"
                                min={1}
                                max={120}
                                step={1}
                                value={section.durationMinutes}
                                onChange={(e) => updateSection(index, { durationMinutes: e.target.value })}
                                placeholder="auto"
                                className={cn(inputClass, 'h-8 w-20 font-mono text-[11px]')}
                                aria-label={`Section ${index + 1} reading time in minutes`}
                              />
                              min
                            </label>
                            <p className="text-[10px] leading-snug text-muted-foreground">
                              Leave blank to estimate from the lesson length. The course header adds these up.
                            </p>
                          </div>
                          <details className="rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2">
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
                              <span className="flex items-center gap-1.5">
                                <ImageIcon className="size-3.5 text-primary" />
                                Figure, alt text and caption
                              </span>
                              <span className="font-mono text-[10px]">
                                {section.image ? 'added' : 'optional'}
                              </span>
                            </summary>
                            <div className="mt-2 grid gap-1.5">
                              <input
                                value={section.image}
                                onChange={(e) => {
                                  const next = [...editing.trainingNotes]
                                  next[index] = { ...section, image: e.target.value }
                                  setEditing({ ...editing, trainingNotes: next })
                                }}
                                placeholder="/training/transcription-quality.svg or https://…"
                                maxLength={500}
                                className={cn(inputClass, 'h-8 font-mono text-[11px]')}
                              />
                              <input
                                value={section.imageAlt}
                                onChange={(e) => {
                                  const next = [...editing.trainingNotes]
                                  next[index] = { ...section, imageAlt: e.target.value }
                                  setEditing({ ...editing, trainingNotes: next })
                                }}
                                placeholder="Alt text for screen readers — describe the figure"
                                maxLength={240}
                                className={cn(inputClass, 'h-8')}
                              />
                              <input
                                value={section.imageCaption}
                                onChange={(e) => {
                                  const next = [...editing.trainingNotes]
                                  next[index] = { ...section, imageCaption: e.target.value }
                                  setEditing({ ...editing, trainingNotes: next })
                                }}
                                placeholder="Caption shown below the figure"
                                maxLength={300}
                                className={cn(inputClass, 'h-8')}
                              />
                              <p className="text-[10px] leading-snug text-muted-foreground">
                                Same-origin paths and plain https URLs only. Figures are rendered inline; a bad URL is omitted rather than shown broken.
                              </p>
                            </div>
                          </details>

                          {/* End-of-lesson knowledge check */}
                          <div className="rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2">
                            <div className="flex items-center justify-between gap-2">
                              <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                                <HelpCircle className="size-3.5 text-primary" />
                                End-of-lesson quick check
                                <span className="font-mono text-[10px]">
                                  {section.check ? 'required to continue' : 'optional'}
                                </span>
                              </p>
                              {section.check ? (
                                <button
                                  type="button"
                                  onClick={() => updateSection(index, { check: null })}
                                  className="text-[11px] font-medium text-destructive hover:underline"
                                >
                                  Remove
                                </button>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 gap-1 text-[11px]"
                                  onClick={() =>
                                    updateSection(index, {
                                      check: { ...EMPTY_CHECK, options: [...EMPTY_CHECK.options] },
                                    })
                                  }
                                >
                                  <Plus className="size-3" />
                                  Add check
                                </Button>
                              )}
                            </div>
                            {section.check ? (
                              <div className="mt-2 grid gap-1.5">
                                <input
                                  value={section.check.question}
                                  onChange={(e) => updateCheck(index, { question: e.target.value })}
                                  placeholder="One question that proves the lesson landed"
                                  maxLength={400}
                                  className={cn(inputClass, 'h-8')}
                                />
                                {section.check.options.map((option, optionIndex) => (
                                  <label key={optionIndex} className="flex items-center gap-2 text-xs text-foreground">
                                    <input
                                      type="radio"
                                      name={`section-check-${index}`}
                                      checked={section.check!.correctIndex === optionIndex}
                                      onChange={() => updateCheck(index, { correctIndex: optionIndex })}
                                      className="size-3.5 shrink-0 accent-[var(--primary)]"
                                      aria-label={`Mark option ${optionIndex + 1} correct`}
                                    />
                                    <input
                                      value={option}
                                      onChange={(e) =>
                                        updateCheck(index, {
                                          options: section.check!.options.map((value, i) =>
                                            i === optionIndex ? e.target.value : value,
                                          ) as [string, string, string, string],
                                        })
                                      }
                                      placeholder={`Option ${optionIndex + 1}${optionIndex >= 2 ? ' (optional)' : ''}`}
                                      maxLength={300}
                                      className={cn(inputClass, 'h-8')}
                                    />
                                  </label>
                                ))}
                                <p className="text-[10px] text-muted-foreground">
                                  At least two options are required. Workers answer this before the next lesson unlocks.
                                </p>
                                <div className="grid gap-1.5 rounded-lg border border-border/70 bg-background p-2">
                                  <p className="flex items-center gap-1.5 text-[10px] font-medium text-muted-foreground">
                                    <ImageIcon className="size-3 text-primary" />
                                    Question figure (optional)
                                  </p>
                                  <input
                                    value={section.check.image}
                                    onChange={(e) => updateCheck(index, { image: e.target.value })}
                                    placeholder="/training/transcription-capstone.svg or https://…"
                                    maxLength={500}
                                    className={cn(inputClass, 'h-8 font-mono text-[11px]')}
                                    aria-label={`Section ${index + 1} check image`}
                                  />
                                  <input
                                    value={section.check.imageAlt}
                                    onChange={(e) => updateCheck(index, { imageAlt: e.target.value })}
                                    placeholder="Alt text describing what the question figure shows"
                                    maxLength={240}
                                    className={cn(inputClass, 'h-8')}
                                    aria-label={`Section ${index + 1} check image alt text`}
                                  />
                                </div>
                                <textarea
                                  rows={2}
                                  value={section.check.explanation}
                                  onChange={(e) => updateCheck(index, { explanation: e.target.value })}
                                  placeholder="Optional feedback shown after the worker answers."
                                  maxLength={500}
                                  className={cn(inputClass, 'leading-relaxed')}
                                />
                              </div>
                            ) : (
                              <p className="mt-1.5 text-[10px] leading-snug text-muted-foreground">
                                Optional. Add one question to gate the next lesson; leave it off for a reading-only section.
                              </p>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Assessment questions */}
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <HelpCircle className="size-3.5 text-primary" />
                      Assessment questions
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 text-[11px]"
                      onClick={() => setEditing({ ...editing, assessmentQuestions: [...editing.assessmentQuestions, { ...EMPTY_QUESTION }] })}
                    >
                      <Plus className="size-3" />
                      Add question
                    </Button>
                  </div>
                  <p className="text-[11px] leading-snug text-muted-foreground">
                    Shown in the assessment on the user side — workers need 80% correct. Leave empty to use the built-in {editing.category} question bank ({BUILT_IN_QUESTION_COUNT} questions).{' '}
                    {editing.assessmentQuestions.length > 0 && (
                      <span className="font-medium text-foreground">
                        Pass mark: {assessmentPassMark(editing.assessmentQuestions.length)} of {editing.assessmentQuestions.length}.
                      </span>
                    )}
                  </p>
                  {editing.assessmentQuestions.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-[11px] text-muted-foreground">
                      No custom questions — the built-in {editing.category} bank ({BUILT_IN_QUESTION_COUNT} questions, pass{' '}
                      {assessmentPassMark(BUILT_IN_QUESTION_COUNT)}) will be used.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {editing.assessmentQuestions.map((question, qIndex) => (
                        <li key={qIndex} className="flex flex-col gap-2 rounded-lg border border-border bg-background p-2.5">
                          <div className="flex items-center gap-1.5">
                            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-[10px] font-semibold text-primary">
                              Q{qIndex + 1}
                            </span>
                            <input
                              value={question.question}
                              onChange={(e) => {
                                const next = [...editing.assessmentQuestions]
                                next[qIndex] = { ...question, question: e.target.value }
                                setEditing({ ...editing, assessmentQuestions: next })
                              }}
                              placeholder="Question text"
                              maxLength={500}
                              className={inputClass}
                            />
                            <button
                              type="button"
                              aria-label="Delete question"
                              onClick={() => setEditing({ ...editing, assessmentQuestions: editing.assessmentQuestions.filter((_, i) => i !== qIndex) })}
                              className="shrink-0 rounded-md p-1.5 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                          <div className="grid gap-1.5 pl-6.5">
                            {question.options.map((option, oIndex) => (
                              <label key={oIndex} className="flex items-center gap-2 text-xs text-foreground">
                                <input
                                  type="radio"
                                  name={`correct-${qIndex}`}
                                  checked={question.correctIndex === oIndex}
                                  onChange={() => {
                                    const next = [...editing.assessmentQuestions]
                                    next[qIndex] = { ...question, correctIndex: oIndex }
                                    setEditing({ ...editing, assessmentQuestions: next })
                                  }}
                                  className="size-3.5 shrink-0 accent-[var(--primary)]"
                                  aria-label={`Mark option ${oIndex + 1} correct`}
                                />
                                <input
                                  value={option}
                                  onChange={(e) => {
                                    const next = [...editing.assessmentQuestions]
                                    const options = [...question.options] as [string, string, string, string]
                                    options[oIndex] = e.target.value
                                    next[qIndex] = { ...question, options }
                                    setEditing({ ...editing, assessmentQuestions: next })
                                  }}
                                  placeholder={`Option ${oIndex + 1}${oIndex >= 2 ? ' (optional)' : ''}`}
                                  maxLength={400}
                                  className={cn(inputClass, 'h-8')}
                                />
                              </label>
                            ))}
                            <p className="text-[10px] text-muted-foreground">Select the radio next to the correct answer. At least two options are required.</p>
                          </div>
                          <details className="ml-6.5 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2">
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
                              <span className="flex items-center gap-1.5">
                                <ImageIcon className="size-3.5 text-primary" />
                                Figure and answer explanation
                              </span>
                              <span className="font-mono text-[10px]">
                                {question.image || question.explanation ? 'added' : 'optional'}
                              </span>
                            </summary>
                            <div className="mt-2 grid gap-1.5">
                              <input
                                value={question.image}
                                onChange={(e) => {
                                  const next = [...editing.assessmentQuestions]
                                  next[qIndex] = { ...question, image: e.target.value }
                                  setEditing({ ...editing, assessmentQuestions: next })
                                }}
                                placeholder="/training/labeling-boxes.svg or https://…"
                                maxLength={500}
                                className={cn(inputClass, 'h-8 font-mono text-[11px]')}
                              />
                              <input
                                value={question.imageAlt}
                                onChange={(e) => {
                                  const next = [...editing.assessmentQuestions]
                                  next[qIndex] = { ...question, imageAlt: e.target.value }
                                  setEditing({ ...editing, assessmentQuestions: next })
                                }}
                                placeholder="Alt text for the question figure"
                                maxLength={240}
                                className={cn(inputClass, 'h-8')}
                              />
                              <textarea
                                rows={2}
                                value={question.explanation}
                                onChange={(e) => {
                                  const next = [...editing.assessmentQuestions]
                                  next[qIndex] = { ...question, explanation: e.target.value }
                                  setEditing({ ...editing, assessmentQuestions: next })
                                }}
                                placeholder="Shown after the worker submits — explain why the correct answer is right."
                                maxLength={600}
                                className={cn(inputClass, 'leading-relaxed')}
                              />
                            </div>
                          </details>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>

            <footer className="mt-auto flex items-center gap-2 border-t border-border pt-3">
              <p className="flex-1 text-[11px] leading-snug text-muted-foreground">Saving publishes immediately to the board and writes an audit entry against your account.</p>
              <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button size="sm" className="gap-1.5" disabled={saving || editing.title.trim().length < 4} onClick={() => void save()}>
                {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                {editing.id ? 'Save changes' : 'Publish job'}
              </Button>
            </footer>
          </aside>
        </div>
      )}

      <ReasonDialog
        open={confirmReauthor}
        title={reauthorPreview ? 'Write this copy to the live cards?' : 'Refresh the live card copy?'}
        description={
          reauthorPreview ? (
            <div className="space-y-1.5">
              <p>
                {reauthorPreview.length === 0
                  ? 'Nothing to change — every live card already matches the catalogue.'
                  : `${reauthorPreview.length} card${reauthorPreview.length === 1 ? '' : 's'} will be rewritten. Capacity, slots, status, region and closing dates are not touched.`}
              </p>
              {reauthorPreview.length > 0 && (
                <ul className="max-h-56 space-y-2 overflow-y-auto rounded-lg border border-border/70 bg-background/60 p-2 text-[11px]">
                  {reauthorPreview.slice(0, 60).map((change) => (
                    <li key={change.id} className="border-b border-border/40 pb-1.5 last:border-0 last:pb-0">
                      <p className="truncate text-muted-foreground line-through">{change.from.title}</p>
                      <p className="truncate font-medium text-foreground">{change.to.title}</p>
                      <p className="font-mono text-muted-foreground tabular">
                        {formatUsd(change.from.payAmountUsd ?? 0)} → {formatUsd(change.to.payAmountUsd)} ·{' '}
                        {change.fields.length} field{change.fields.length === 1 ? '' : 's'}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            'Rewrites every live card from the catalogue: its title, brief, course, assessment, price and American-client marker. This is what corrects a card that still reads as the old wording — the re-price cannot, because it never touches copy. Capacity, slots, status, region and closing dates are left alone. Nothing is written until you see the list.'
          )
        }
        confirmLabel={
          reauthorPreview ? `Write ${reauthorPreview.length} card${reauthorPreview.length === 1 ? '' : 's'}` : 'Preview the changes'
        }
        tone="default"
        requireReason={false}
        busy={reauthoring}
        confirmDisabled={reauthorPreview !== null && reauthorPreview.length === 0}
        onCancel={() => {
          setConfirmReauthor(false)
          setReauthorPreview(null)
        }}
        onConfirm={async () => {
          setReauthoring(true)
          try {
            const dryRun = reauthorPreview === null
            const result = await adminApi.reauthorCatalogue({ dryRun })
            if (dryRun) {
              setReauthorPreview(result.changes)
              push(
                'success',
                result.changes.length === 0
                  ? 'Every live card already matches the catalogue.'
                  : `${result.changes.length} card${result.changes.length === 1 ? '' : 's'} differ from the catalogue. Review the list, then write it.`,
              )
            } else {
              push('success', `Refreshed ${result.written} card${result.written === 1 ? '' : 's'}. The board now reads the catalogue.`)
              setConfirmReauthor(false)
              setReauthorPreview(null)
              await load()
            }
          } catch (err) {
            push('error', err instanceof Error ? err.message : 'The cards could not be refreshed.')
          } finally {
            setReauthoring(false)
          }
        }}
      />

      <ReasonDialog
        open={confirmReprice}
        title={repricePreview ? 'Write these prices to the live cards?' : 'Re-price live cards?'}
        description={
          repricePreview ? (
            <div className="space-y-1.5">
              <p>
                {repricePreview.length === 0
                  ? 'Nothing to change — every live card already carries its catalogue price and access fee.'
                  : `${repricePreview.length} card${repricePreview.length === 1 ? '' : 's'} will be written. Titles, briefs, capacity and regions are not touched.`}
              </p>
              {repricePreview.length > 0 && (
                <ul className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-border/70 bg-background/60 p-2 font-mono text-[11px]">
                  {repricePreview.slice(0, 60).map((change) => (
                    <li key={change.id} className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-foreground">{change.title}</span>
                      <span className="shrink-0 text-muted-foreground tabular">
                        {formatUsd(change.from.payAmountUsd ?? 0)} → {formatUsd(change.to.payAmountUsd)} · fee{' '}
                        {formatUsd(change.to.trainingFeeUsd)}
                        {change.to.americanClient ? ' · American job' : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            'Checks every card already on the boards against its catalogue price and American access fee, and writes only the ones that drifted. This is the only way to correct the original hand-authored cards — the import deliberately never touches them. Nothing is written until you see the list.'
          )
        }
        confirmLabel={repricePreview ? `Write ${repricePreview.length} card${repricePreview.length === 1 ? '' : 's'}` : 'Preview the changes'}
        tone="default"
        requireReason={false}
        busy={repricing}
        confirmDisabled={repricePreview !== null && repricePreview.length === 0}
        onCancel={() => {
          setConfirmReprice(false)
          setRepricePreview(null)
        }}
        onConfirm={async () => {
          setRepricing(true)
          try {
            const dryRun = repricePreview === null
            const result = await adminApi.repriceCatalogue({ dryRun })
            if (dryRun) {
              setRepricePreview(result.changes)
              push(
                'success',
                result.changes.length === 0
                  ? 'Every live card already carries its catalogue price.'
                  : `${result.changes.length} card${result.changes.length === 1 ? '' : 's'} need re-pricing. Review the list, then write it.`,
              )
            } else {
              push('success', `Re-priced ${result.written} card${result.written === 1 ? '' : 's'}. The boards are up to date.`)
              setConfirmReprice(false)
              setRepricePreview(null)
              await load()
            }
          } catch (err) {
            push('error', err instanceof Error ? err.message : 'The cards could not be re-priced.')
          } finally {
            setRepricing(false)
          }
        }}
      />

      <ReasonDialog
        open={confirmImport}
        title="Publish the reviewed catalogue?"
        description="Adds the reviewed cards to the live jobs collection and leaves existing cards alone — ids that already exist are skipped, so this is not what updates a card that is already there. To rewrite the cards you can already see, use “Refresh card copy”, which previews every change before it writes."
        confirmLabel="Import reviewed cards"
        tone="default"
        requireReason={false}
        busy={importing}
        onCancel={() => setConfirmImport(false)}
        onConfirm={async () => {
          setImporting(true)
          try {
            const result = await adminApi.importStarterJobs()
            push(
              'success',
              `Catalogue import: ${result.created} created, ${result.updated} updated, ${result.skipped} already present.`,
            )
            setConfirmImport(false)
            await load()
          } catch (err) {
            push('error', err instanceof Error ? err.message : 'The starter cards could not be imported.')
          } finally {
            setImporting(false)
          }
        }}
      />

      <ReasonDialog
        open={!!confirmDelete}
        title={`Close “${confirmDelete?.title ?? ''}”`}
        description="Closing hides the job from the board and stops new applications. Existing applications and payouts are untouched — that is what Pause is for if you only need a break."
        confirmLabel="Close job"
        tone="destructive"
        busy={busy}
        requireReason
        onCancel={() => setConfirmDelete(null)}
        onConfirm={async (reason) => {
          if (!confirmDelete) return
          setBusy(true)
          try {
            await adminApi.setJobStatus({ jobId: confirmDelete.id, status: 'closed' })
            await adminApi.operatorAction({ action: 'note', target: `job:${confirmDelete.id}`, reason })
            push('success', `${confirmDelete.title} closed.`)
            setConfirmDelete(null)
            await load()
          } catch (err) {
            push('error', err instanceof Error ? err.message : 'Could not close that job.')
          } finally {
            setBusy(false)
          }
        }}
      />
    </div>
  )
}

function toLocalDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}
