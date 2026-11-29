/**
 * Client-side administrator helpers.
 *
 * What changed, and why it mattered: this module used to read `process.env.ADMIN_PASSWORD ||
 * process.env.NEXT_PUBLIC_ADMIN_PASSWORD` and treat `sessionStorage.getItem('admin_token')` as
 * proof of membership. Both are browser-observable. The NEXT_PUBLIC_ fallback in particular means
 * the shared admin passcode was compiled *into the shipped JavaScript bundle* — anyone who opened
 * devtools had it, and it stays in every cached copy of that bundle forever.
 *
 * So: this file contains no secrets and no verification. It is a thin, typed client for the
 * server-side gate in `app/api/admin/*`. Privilege is decided by an HttpOnly, expiring, revocable
 * cookie that the browser cannot read.
 */

'use client'

import { useCallback, useEffect, useState } from 'react'
import { apiFetch, describeError } from '@/lib/client-api'
import {
  adminUserDetailFromDoc,
  adminUserRowsFromPayload,
  normalisePlatformStats,
  type AdminPlatformStats,
  type AdminUserDetailModel,
  type AdminUserRowModel,
} from '@/lib/admin-domain'
import type { MaintenanceConfig } from '@/lib/maintenance-shared'
import type { AssessmentQuestion, TrainingSection } from '@/lib/afterworks-data'
import type { AdzunaCountry, ExternalJobCard } from '@/lib/adzuna'

/**
 * Console authority level, resolved server-side:
 *  • `owner` — main administrator (ADMIN_EMAILS roster + master passcode). Full authority.
 *  • `staff` — limited operator with an individual password set by the owner. Day-to-day ops only.
 * The UI uses this to hide owner-only areas; the API guards enforce it independently.
 */
export type AdminRole = 'owner' | 'staff'

export type AdminSessionState = {
  status: 'checking' | 'authorized' | 'anonymous'
  email?: string
  role?: AdminRole
  via?: 'session-cookie' | 'firebase-token'
  expiresAt?: string
  remainingSeconds?: number
  error?: string
}

export type AdminCapabilities = {
  consoleEnabled: boolean
  passcodeEnabled: boolean
  rosterConfigured: boolean
  lockoutThreshold: number
  lockoutMinutes: number
  sessionMinutes: number
  production: boolean
}

// ─── Shared session store (one check per tab, not one per component) ─────────

let cachedState: AdminSessionState = { status: 'checking' }
const listeners = new Set<(state: AdminSessionState) => void>()
let inflight: Promise<AdminSessionState> | null = null

function publish(next: AdminSessionState): void {
  cachedState = next
  for (const listener of listeners) listener(next)
}

async function probeAdminSession(force = false): Promise<AdminSessionState> {
  if (!force && cachedState.status !== 'checking') return cachedState
  if (inflight) return inflight

  inflight = (async () => {
    try {
      const data = await apiFetch<{
        authenticated: boolean
        email?: string
        role?: AdminRole
        via?: 'session-cookie' | 'firebase-token'
        expiresAt?: string
        remainingSeconds?: number
      }>('/api/admin/session')
      const next: AdminSessionState = data.authenticated
        ? {
            status: 'authorized',
            email: data.email,
            role: data.role,
            via: data.via,
            expiresAt: data.expiresAt,
            remainingSeconds: data.remainingSeconds,
          }
        : { status: 'anonymous' }
      publish(next)
      return next
    } catch (err) {
      // A failed probe is not "authorised". Fail closed, keep the reason for the console.
      const next: AdminSessionState = { status: 'anonymous', error: describeError(err) }
      publish(next)
      return next
    } finally {
      inflight = null
    }
  })()

  return inflight
}

export function useAdminSession(): AdminSessionState & {
  refresh: () => Promise<AdminSessionState>
  signOut: () => Promise<void>
} {
  const [state, setState] = useState<AdminSessionState>(cachedState)

  useEffect(() => {
    listeners.add(setState)
    void probeAdminSession()
    return () => {
      listeners.delete(setState)
    }
  }, [])

  // Countdown-driven re-probe: an expired cookie must not leave a live console on screen.
  useEffect(() => {
    if (state.status !== 'authorized' || !state.remainingSeconds) return
    const delay = Math.min(Math.max((state.remainingSeconds - 30) * 1000, 30_000), 2 ** 31 - 1)
    const timer = setTimeout(() => void probeAdminSession(true), delay)
    return () => clearTimeout(timer)
  }, [state.status, state.remainingSeconds])

  const refresh = useCallback(async () => {
    publish({ status: 'checking' })
    return probeAdminSession(true)
  }, [])

  const signOut = useCallback(async () => {
    try {
      await apiFetch('/api/admin/session', { method: 'POST' })
    } finally {
      publish({ status: 'anonymous' })
    }
  }, [])

  return { ...state, refresh, signOut }
}

/** Non-hook read for one-off checks (nav badges, guards inside event handlers). */
export function getCachedAdminState(): AdminSessionState {
  return cachedState
}

// ─── Sign-in ─────────────────────────────────────────────────────────────────

export async function authenticateAdminSession(
  email: string,
  passcode: string,
): Promise<{ ok: true; email: string; expiresAt: string } | { ok: false; error: string; remainingAttempts?: number; locked?: boolean }> {
  const cleanEmail = email.trim().toLowerCase()
  const cleanPass = passcode.slice(0, 200)
  if (!cleanEmail || !cleanPass) {
    return { ok: false, error: 'Enter both your administrator email and passcode.' }
  }

  try {
    const data = await apiFetch<{ ok: true; email: string; role?: AdminRole; session: { expiresAt: string } }>('/api/admin/auth', {
      method: 'POST',
      body: { email: cleanEmail, password: cleanPass },
      timeoutMs: 25_000,
    })
    publish({ status: 'authorized', email: data.email, role: data.role, via: 'session-cookie', expiresAt: data.session.expiresAt })
    void probeAdminSession(true)
    return { ok: true, email: data.email, expiresAt: data.session.expiresAt }
  } catch (err) {
    const anyErr = err as { message?: string; remainingAttempts?: number; locked?: boolean }
    return {
      ok: false,
      error: anyErr?.message || 'Sign-in failed. Please check your credentials and try again.',
      remainingAttempts: typeof anyErr?.remainingAttempts === 'number' ? anyErr.remainingAttempts : undefined,
      locked: Boolean(anyErr?.locked),
    }
  }
}

export function useAdminCapabilities(): AdminCapabilities | null {
  const [caps, setCaps] = useState<AdminCapabilities | null>(null)
  useEffect(() => {
    let cancelled = false
    apiFetch<AdminCapabilities>('/api/admin/auth')
      .then((data) => {
        if (!cancelled) setCaps(data)
      })
      .catch(() => {
        if (!cancelled) setCaps({ consoleEnabled: false, passcodeEnabled: false, rosterConfigured: false, lockoutThreshold: 5, lockoutMinutes: 15, sessionMinutes: 240, production: false })
      })
    return () => {
      cancelled = true
    }
  }, [])
  return caps
}

/**
 * UI-only convenience. "Should we show the Admin link in the navigation" is a cosmetic question,
 * answered from the server-provided profile. Authorisation is a different question, answered by
 * `useAdminSession()` and — decisively — by the API guard on every call.
 */
export function isUserAdmin(
  user?: { email?: string | null; idTokenResult?: { claims?: Record<string, unknown> } } | null,
  worker?: { isAdmin?: boolean; role?: string } | null,
): boolean {
  if (worker?.isAdmin === true || worker?.role === 'admin') return true
  const claims = user?.idTokenResult?.claims as { admin?: boolean } | undefined
  return claims?.admin === true
}

/** Legacy no-op kept so older call sites do not crash while the tab still holds stale state. */
export async function terminateAdminSession(): Promise<void> {
  try {
    await apiFetch('/api/admin/session', { method: 'POST' })
  } catch {
    /* the cookie is cleared server-side regardless of this call */
  } finally {
    publish({ status: 'anonymous' })
    if (typeof window !== 'undefined') {
      // Purge the pre-hardening artefacts so a stale "admin" flag cannot linger in a tab.
      window.sessionStorage.removeItem('afterworks_admin_session_token')
      window.sessionStorage.removeItem('afterworks_admin_session_time')
    }
  }
}

// ─── Console data calls (all server-gated) ───────────────────────────────────

/**
 * The Auth half of a directory row, coerced to what the console renders.
 *
 * Only the server can read the credential store, so this is carried across from the response rather
 * than recomputed — but it is still validated, because a row whose `auth.providers` is not an array
 * would throw in the drawer exactly the way an unprojected `wallet` throws in the table. `undefined`
 * means "no Auth summary on this row", which the UI already distinguishes from "no such account".
 */
function normaliseAuthState(value: unknown): AdminUserRow['auth'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  return {
    exists: record.exists === true,
    disabled: record.disabled === true,
    emailVerified: record.emailVerified === true,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
    lastSignInAt: typeof record.lastSignInAt === 'string' ? record.lastSignInAt : null,
    providers: Array.isArray(record.providers) ? record.providers.filter((p): p is string => typeof p === 'string') : [],
    ...(record.orphaned === true ? { orphaned: true } : {}),
  }
}

export const adminApi = {
  /**
   * Console overview snapshot.
   *
   * Normalised on the way in (`normalisePlatformStats`): the overview reads nested groups
   * (`stats.money.availableUsd`, `stats.security.lockouts.locked.length`), so a payload missing one
   * group used to be a render crash on the console's front page rather than a zero.
   */
  stats: async (refresh = false): Promise<AdminPlatformStats> =>
    normalisePlatformStats(
      await apiFetch<Record<string, unknown>>('/api/admin', {
        query: refresh ? { refresh: 1 } : undefined,
        timeoutMs: 30_000,
      }),
    ),
  operatorAction: (body: Record<string, unknown>) =>
    apiFetch<{ ok: boolean; note?: string; removed?: number; revoked?: string; self?: boolean }>('/api/admin', { method: 'PATCH', body }),
  maintenance: () =>
    apiFetch<{ ok: boolean; config: MaintenanceConfig; status: Record<string, unknown>; forced?: boolean }>('/api/admin/maintenance'),
  saveMaintenance: (patch: Partial<MaintenanceConfig>) =>
    apiFetch<{ ok: boolean; config: MaintenanceConfig; changed: string[]; effective: Record<string, unknown>; forced?: boolean; warning?: string }>(
      '/api/admin/maintenance', {
      method: 'PUT',
      body: patch,
    }),
  disableMaintenance: () =>
    apiFetch<{ ok: boolean; config: MaintenanceConfig; effective?: Record<string, unknown>; forced?: boolean; warning?: string }>(
      '/api/admin/maintenance',
      { method: 'DELETE' },
    ),
  /**
   * One page of the member directory.
   *
   * Rows are projected again here, in the browser, even though the server already projected them:
   * the table renders `row.wallet.availableUsd`, and a rolling deploy, a cached response or a
   * partial payload is enough for `row.wallet` to be missing — which is the
   * "Cannot read properties of undefined (reading 'availableUsd')" crash that used to replace the
   * whole console with the error boundary. The Auth enrichment is carried across rather than
   * recomputed, because only the server can see the credential store.
   */
  users: async (query: {
    pageSize?: number
    cursor?: string | null
    search?: string
    state?: string
  }): Promise<{ ok: boolean; rows: AdminUserRow[]; nextCursor: string | null; hasMore: boolean; degraded?: string }> => {
    const data = await apiFetch<{
      ok?: boolean
      rows?: unknown
      nextCursor?: string | null
      hasMore?: boolean
      degraded?: string
    }>('/api/admin/users', { query })
    const wire = Array.isArray(data.rows) ? data.rows : []
    const rows: AdminUserRow[] = adminUserRowsFromPayload(wire).map((row, index) => {
      const auth = normaliseAuthState((wire[index] as { auth?: unknown } | null | undefined)?.auth)
      return auth ? { ...row, auth } : row
    })
    return {
      ok: data.ok === true,
      rows,
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      hasMore: data.hasMore === true,
      ...(typeof data.degraded === 'string' ? { degraded: data.degraded } : {}),
    }
  },
  /**
   * One member's detail payload.
   *
   * Normalised at the boundary, and that is the whole point: `users/{uid}` documents are not
   * guaranteed to be profiles (a phone claim, a terms acceptance or an interrupted write leaves a
   * stub behind), and the drawer reads `user.wallet.availableUsd`. Returning the raw document here
   * is what produced "Cannot read properties of undefined (reading 'availableUsd')" across the
   * whole console. After this call the shape is fixed, so no component has to defend itself.
   */
  userDetail: async (uid: string) => {
    const data = await apiFetch<{ ok: boolean; user?: unknown; account?: AdminUserRow['auth'] }>(
      '/api/admin/users',
      { query: { uid } },
    )
    return { ...data, user: adminUserDetailFromDoc(data.user) }
  },
  userAction: (body: Record<string, unknown>) =>
    apiFetch<{
      ok: boolean
      note?: string
      accountState?: string
      credentialDisabled?: boolean
      temporaryPassword?: string
      link?: string
      softDelete?: boolean
      removed?: Record<string, number>
    }>('/api/admin/users', { method: 'PATCH', body }),
  ledger: (query: { source?: string; kind?: string; status?: string; search?: string; pageSize?: number; cursor?: string | null }) =>
    apiFetch<AdminLedgerPage>('/api/admin/ledger', { query }),
  /** Withdrawal queue: requests hold member balances until an operator settles them. */
  payouts: (query: { status?: string; search?: string; pageSize?: number; cursor?: string | null }) =>
    apiFetch<AdminPayoutPage>('/api/admin/payouts', { query }),
  /** One payout transition. `payoutReference` is required by the server when marking a request paid. */
  payoutAction: (body: { id: string; status: string; reason?: string; payoutReference?: string }) =>
    apiFetch<{ ok: boolean; request: AdminPayoutRow; releasedUsd: number; debitedUsd: number; message?: string }>('/api/admin/payouts', {
      method: 'PATCH',
      body,
    }),
  /** Create a member account on someone's behalf (staff may do this too). */
  createMember: (body: { name: string; email: string; phone?: string; location?: string; country?: string; welcomeBonus?: 'standard' | 'defer' }) =>
    apiFetch<{
      ok: boolean
      uid: string
      email: string
      setupLink: string
      inviteSent: boolean
      inviteNote: string
      welcomeBonusPending: boolean
      note: string
    }>('/api/admin/users', { method: 'POST', body, timeoutMs: 30_000 }),
  applications: (query: { pageSize?: number; cursor?: string | null; status?: string; search?: string }) =>
    apiFetch<{ ok: boolean; rows: AdminApplicationRow[]; nextCursor: string | null; hasMore: boolean; degraded?: string }>('/api/admin/applications', { query }),
  applicationAction: (body: Record<string, unknown>) => apiFetch<{ ok: boolean; message?: string; status?: string }>('/api/admin/applications', { method: 'PATCH', body }),
  bulkApplicationAction: (body: Record<string, unknown>) => apiFetch<{ ok: boolean; applied: number; results: { id: string; ok: boolean; error?: string }[] }>('/api/admin/applications', { method: 'POST', body }),
  jobs: (query?: { status?: string; search?: string }) => apiFetch<{ ok: boolean; jobs: AdminJobRow[] }>('/api/admin/jobs', { query }),
  saveJob: (body: Record<string, unknown>) => apiFetch<{ ok: boolean; id: string }>('/api/admin/jobs', { method: 'PUT', body }),
  importStarterJobs: (body?: { ids?: string[]; overwrite?: boolean }) =>
    apiFetch<{ ok: boolean; created: number; updated: number; skipped: number; ids: string[] }>('/api/admin/jobs', { method: 'POST', body }),
  /**
   * Bring every published card's price and access fee up to date, leaving hand-edited content alone.
   *
   * The full import cannot do this: the 46 original cards are deliberately outside its batch, and an
   * overwrite would replace an operator's edited title or brief along with the price.
   */
  /**
   * Refresh the whole catalogue entry for published cards — copy, course, assessment, price.
   *
   * The re-price beside it deliberately never touches an operator's words. This one is for a change
   * that *is* the words: the American-jobs rewrite, where a title had to stop naming the wrong region.
   */
  reauthorCatalogue: (body?: { ids?: string[]; dryRun?: boolean; content?: boolean }) =>
    apiFetch<{
      ok: boolean
      dryRun: boolean
      written: number
      changes: {
        id: string
        fields: string[]
        from: { title: string; payAmountUsd: number | null; trainingFeeUsd: number | null }
        to: { title: string; payAmountUsd: number; trainingFeeUsd: number }
      }[]
    }>('/api/admin/jobs', { method: 'POST', body: { ...body, action: 'reauthor' } }),
  repriceCatalogue: (body?: { ids?: string[]; dryRun?: boolean }) =>
    apiFetch<{
      ok: boolean
      dryRun: boolean
      written: number
      changes: {
        id: string
        title: string
        from: {
          payAmountUsd: number | null
          trainingFeeUsd: number | null
          hasRateTable: boolean
          americanClient: boolean
        }
        to: { payAmountUsd: number; trainingFeeUsd: number; hasRateTable: boolean; americanClient: boolean }
      }[]
    }>('/api/admin/jobs', { method: 'POST', body: { ...body, action: 'reprice' } }),
  setJobStatus: (body: { jobId: string; status: string }) => apiFetch<{ ok: boolean }>('/api/admin/jobs', { method: 'PATCH', body }),
  deleteJob: (jobId: string) => apiFetch<{ ok: boolean }>('/api/admin/jobs', { method: 'DELETE', query: { jobId } }),
  /** Imported third-party adverts (Adzuna) — a separate feed, never part of the paid catalogue. */
  externalJobs: () =>
    apiFetch<{
      ok: boolean
      configured: boolean
      configuration: { configured: boolean; appIdPresent: boolean; appKeyPresent: boolean; country: AdzunaCountry }
      storageAvailable: boolean
      meta: AdminExternalFeedMeta | null
      count: number
      preview: ExternalJobCard[]
    }>('/api/admin/external-jobs'),
  syncExternalJobs: (body: { country: string; what?: string; where?: string; pages?: number }) =>
    apiFetch<{
      ok: boolean
      source: 'adzuna'
      country: AdzunaCountry
      what: string
      where: string
      pages: number
      fetched: number
      stored: number
      removed: number
      sourceCount: number
      syncedAt: string
    }>('/api/admin/external-jobs', { method: 'POST', body, timeoutMs: 90_000 }),
  clearExternalJobs: (reason: string) =>
    apiFetch<{ ok: boolean; removed: number }>('/api/admin/external-jobs', {
      method: 'DELETE',
      body: { reason },
      timeoutMs: 60_000,
    }),
  auditLogs: (query: { limit?: number; action?: string; search?: string }) =>
    apiFetch<{
      ok: boolean
      logs: Record<string, unknown>[]
      actions: string[]
      exportUrl: string
      /** Set when the admin_logs composite index is not deployed: the view is an approximate scan. */
      degraded?: string | null
    }>('/api/admin/audit', { query }),
  /** Who you are to the API right now — the authority the console runs on, with its real expiry. */
  sessionInfo: () =>
    apiFetch<{
      ok: boolean
      authenticated: boolean
      email?: string
      role?: AdminRole
      via?: 'cookie' | 'firebase-token'
      expiresAt?: string
      remainingSeconds?: number
      sessionMinutes?: number
      reason?: string
      signInPath?: string
    }>('/api/admin/session'),
  /** Machine-readable self-check, for the Security page and for curl-ing from a deploy log. */
  health: async (): Promise<Record<string, unknown>> => {
    const res = await fetch('/api/health?checks=1', { credentials: 'same-origin', cache: 'no-store' })
    return (await res.json()) as Record<string, unknown>
  },
  /** Live console sessions (server-only collection), for the Security Centre sessions panel. */
  sessions: () =>
    apiFetch<{ ok: boolean; count: number; generatedAt: string; sessions: ActiveAdminSession[] }>('/api/admin/sessions'),
  /**
   * Identity-verification connection test (owner only).
   *
   * "Identity verification could not be started" is the same sentence for a missing key, a wrong
   * host, a revoked key, a workflow from another application, exhausted credits and a provider
   * outage. The member must not see which one it was; the operator must. This reads the provider
   * live and reports configuration as booleans only.
   */
  /** Staff desk (owner only): list console accounts, add staff with an owner-chosen password, reset, disable, remove. */
  staff: () => apiFetch<{ ok: boolean; owners: string[]; staff: AdminStaffAccountRow[]; degraded?: string }>('/api/admin/staff'),
  staffAdd: (body: { email: string; passcode: string }) =>
    apiFetch<{ ok: boolean; email: string; role: string; note?: string }>('/api/admin/staff', { method: 'POST', body }),
  staffUpdate: (body: { email: string; action: 'password' | 'status'; passcode?: string; status?: 'active' | 'disabled' }) =>
    apiFetch<{ ok: boolean; email: string; note?: string }>('/api/admin/staff', { method: 'PATCH', body }),
  staffRemove: (email: string) =>
    apiFetch<{ ok: boolean; email: string; note?: string }>('/api/admin/staff', { method: 'DELETE', query: { email } }),
}

/** One managed console staff account (the passcode hash never reaches the client). */
export type AdminStaffAccountRow = {
  email: string
  role: 'owner' | 'staff'
  status: 'active' | 'disabled'
  passcodeSet: boolean
  createdBy: string
  createdAt: string
  updatedAt: string
  lastSignInAt: string | null
}

/** One live operator session as reported by `/api/admin/sessions`. */
export type ActiveAdminSession = {
  jti: string
  email: string
  issuedAt: string
  expiresAt: string
  lastSeenAt: string
  idleSeconds: number
  remainingSeconds: number
  ipHash: string
  userAgent: string
  current?: boolean
}

/**
 * Row shape the users directory renders. The columns come from `AdminUserRowModel` in
 * `lib/admin-domain.ts` — one projection, shared with the server, so "the row has a wallet" is a
 * type-level guarantee rather than something each component re-checks.
 */
export type AdminUserRow = AdminUserRowModel & {
  /** What Firebase Auth says about this uid — whether they can sign in at all. */
  auth?: {
    exists: boolean
    disabled: boolean
    emailVerified: boolean
    /**
     * The address Firebase Auth holds for this account. Carried so the console can still show an
     * email for a profile document that never received one — which is what a Google sign-up
     * produced whenever the client-side bootstrap was refused or interrupted. Auth is the
     * authority on the address; the profile copy is a convenience that can be missing.
     */
    email?: string
    createdAt: string | null
    lastSignInAt: string | null
    providers: string[]
    orphaned?: boolean
  } | null
}

/**
 * The detail drawer's member. Same guarantee as the row above, plus the optional profile fields —
 * every one of them already coerced to something JSX can print (no objects, no `undefined`
 * balances), because this is the payload that used to arrive straight from the document.
 */
export type AdminUserDetail = AdminUserDetailModel & {
  /** Firebase Auth state, fetched separately by the route and returned alongside the profile. */
  auth?: AdminUserRow['auth']
}

/** One withdrawal request as the console queue renders it. */
export type AdminPayoutRow = {
  id: string
  uid: string
  email: string
  name: string
  amountUsd: number
  amountKes: number
  status: 'pending' | 'approved' | 'processing' | 'paid' | 'rejected' | 'failed' | 'cancelled'
  method: 'M-Pesa' | 'Bank Transfer' | 'PayPal'
  destinationLabel: string
  destination: {
    method: 'M-Pesa' | 'Bank Transfer' | 'PayPal'
    accountName: string
    accountNumber: string
    bankName: string
    bankBranch: string
    bankAccountNumber: string
    paypalEmail?: string
  }
  requestedAt: string
  updatedAt: string
  payoutBy: string | null
  reviewedBy: string | null
  reviewedAt: string | null
  paidAt: string | null
  payoutReference: string
  reason: string
  history: { status: string; at: string; by?: string; note?: string }[]
}

export type AdminPayoutPage = {
  ok: boolean
  rows: AdminPayoutRow[]
  nextCursor: string | null
  hasMore: boolean
  pageSize: number
  summary: {
    pending: number
    approved: number
    processing: number
    paid: number
    rejected: number
    failed: number
    cancelled: number
    heldUsd: number
    paidUsd: number
    oldestPendingAt: string | null
  }
  /** `next` is the list of legal moves from each status; reason/reference flags come from the server. */
  transitions: Record<string, { next: string[]; needsReason: boolean; needsReference: boolean }>
  degraded?: string | null
  payoutSla?: string
}

/** One money movement, from `wallet_ledger` (earnings/withdrawals) or `transactions` (Paystack). */
export type AdminLedgerRow = {
  id: string
  source: 'wallet' | 'payment'
  kind: string
  status: string
  amountUsd: number | null
  amountKes: number | null
  currency: string
  reference: string
  uid: string
  email: string
  label: string
  createdAt: string | null
  clearedAt: string | null
}

export type AdminLedgerPage = {
  ok: boolean
  rows: AdminLedgerRow[]
  nextCursor: string | null
  hasMore: boolean
  pageSize: number
  totals: { entries: number; paidOutUsd: number; pendingUsd: number; revenueKes: number }
  degraded?: string
}

/** Row shape for the QA desk. */
export type AdminApplicationRow = {
  id: string
  jobId: string
  jobTitle: string
  workerUid: string
  workerEmail: string
  status: string
  payAmountUsd: number
  appliedAt: string
  updatedAt?: string
  reviewExpiresAt?: string
  rejectionReason?: string
  revisionNote?: string
  handledBy?: string
  history: { status: string; at: string; by?: string }[]
  overdue: boolean
}

/** Last successful Adzuna import, as reported by `/api/admin/external-jobs`. */
export type AdminExternalFeedMeta = {
  source: 'adzuna'
  country: AdzunaCountry
  what: string
  where: string
  pages: number
  fetched: number
  stored: number
  removed: number
  sourceCount: number
  syncedAt: string
  syncedBy: string
  expiresAt: string
}

/** Row shape for the catalogue editor. */
export type AdminJobRow = {
  id: string
  title: string
  category: string
  /** Board this card belongs to. Blank = every region (the pre-region behaviour). */
  region?: string
  description: string
  responsibilities: string[]
  payAmountUsd: number
  estimatedMinutes: number
  capacity: number
  slotsRemaining: number
  trainingRequired: boolean
  /**
   * A US client's job: American rate on every board, the $12 American access price, and the
   * "Access Americas Jobs" label. Absent on local work.
   */
  americanClient?: boolean
  /** Per-job training price in USD, set by the admin (0 = falls back to the global fee). */
  trainingFeeUsd?: number
  /** Authored training sections the worker steps through on the training page. */
  trainingNotes?: TrainingSection[]
  /** Authored assessment questions shown instead of the built-in category bank. */
  assessmentQuestions?: AssessmentQuestion[]
  requiresVerified: boolean
  status: string
  closesAt: string
  postedAgo: string
  updatedAt?: string
}
