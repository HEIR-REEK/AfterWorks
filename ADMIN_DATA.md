
# Where every console number comes from

The rule for this project: **a figure in the admin panel is either read from the system that owns it, or it
is labelled as unknown.** "0" is only shown when zero is the truth — never as a stand-in for "we could not
work it out", because a dashboard that renders failures as zeros is how an operator ends up believing a
payout ran.

## Sources of truth

| Figure | Owned by | Read through | Notes |
| --- | --- | --- | --- |
| Accounts, disabled, never signed in, last sign-in, providers | **Firebase Auth** | Admin SDK `auth.listUsers()` / `getUsers()` (`lib/firestore-admin.ts`) | Cached for `ADMIN_STATS_CACHE_MS` (default 90 s). Scanned up to `AUTH_SCAN_CAP` (5 000) accounts; beyond that `capped: true` and the console says "at least". |
| Profiles, KYC state, roles, wallet balances, moderation note | **Firestore `users/{uid}`** | `listUsersPage`, `getUserDetail`, `getPlatformStats` | A profile is a description; Auth is the credential. Both are fetched so the two can be compared. |
| Jobs, slots filled, capacity | Firestore `jobs` | `getPlatformStats`, `listJobsServer` | Slot arithmetic happens on approval/rejection, not in the browser. |
| Applications, QA states, per-job throughput | Firestore `applications` | `listApplicationsPage`, `getPlatformStats` | Transitions are validated server-side against `TRANSITIONS` in `lib/firestore-admin.ts`. |
| Earnings credits, withdrawals, clearing | Firestore **`wallet_ledger`** | `listLedgerPage` → `/admin/money` | Written by the application lifecycle (`wd_<applicationId>`, idempotent) and the wallet route. |
| Withdrawal queue, held funds, payout references | Firestore **`payout_requests`** + **`payout_open`** | `listPayoutRequests`, `getPayoutQueueSummary` → `/admin/payouts` | A request *is* the hold on the member's balance; the amounts are re-derived from `wallet_ledger` when it settles. |
| Card payments for training | Firestore **`transactions`** + **Paystack** | `listLedgerPage`, `getPlatformStats.payments` | Amounts are re-verified against `api.paystack.co` at confirmation; a Firestore row alone never means "paid". |
| Platform liability (`pendingUsd + availableUsd`) | Firestore `users.*.wallet` | `getPlatformStats` | Projected read of up to 1 000 wallets per pass; the console shows the window it scanned. |
| Failed sign-ins, lockouts, role changes | Firestore `admin_logs` + in-memory buckets | `listAuditLogs`, `/api/admin/security` | Audit entries are redacted on write (`lib/security.ts`) and capped at 6 KB. |
| Maintenance window | Firestore `system/maintenance`, or `MAINTENANCE_FORCE*` | `lib/maintenance-shared.ts` | Env override wins everywhere, and the console reports `forced: true` instead of pretending to control it. |
| Deployment posture (secrets, keys, rules) | process environment | `/api/health` checks | Each check reflects a variable the app really reads — `PAYSTACK_SECRET_KEY`, `ADMIN_SESSION_SECRET`, service account. |
| External adverts (Adzuna) | Firestore **`external_jobs`** + Adzuna API | `syncAdzunaFeed`, `listExternalJobs` → `/admin/jobs/external` | A separate feed, never mixed into `jobs/`: no assessment, training or payout applies. It appears in a distinct company-hiring section on the member `/jobs` board and at `/work/external`; the console shows the real last import and an empty state until an owner imports. |

## Deliberate limits, stated in the UI

- **Aggregate counts** use `count()` queries (one query, not N reads) and fall back to a bounded read of
  500 documents when the security rules deny counting; the number is then a floor, and `degraded` says so.
- **Wallet totals** project at most 1 000 `users` documents per refresh, so liability on a very large
  project is a lower bound until it is moved to a scheduled aggregation job.
- **Auth scanning** stops at `AUTH_SCAN_CAP`; "activity this week" is computed from the accounts it saw.
- **Ledger merge** (`/admin/money`) reads each collection separately and merges in memory, so the newest
  page is exact while deep paging can interleave at the tail. The row's `degraded` note says when that applies.
- Nothing in the console reads a browser-controlled document to decide privilege, a balance or a payment.

## Data-management actions (server-side, audited)

| Action | What it does | Where |
| --- | --- | --- |
| Suspend / ban / restore | Writes `users/{uid}.accountState` **and** flips the Auth `disabled` flag | `PATCH /api/admin/users` `action: moderate` |
| Disable / enable credential | Auth only, for when the two have drifted | `action: account` |
| Temporary password | `auth.updateUser({ password })` with a fresh value returned once, never stored | `action: temp-password` |
| Verification link | `auth.generateEmailVerificationLink()` handed to the operator (the app sends no email) | `action: verification-link` |
| Flag for deletion | Bans + stamps `deletedAt`, keeps financial rows | `action: delete` |
| Erase account | Deletes profile, credential, notifications, applications; redacts ledger rows unless `eraseLedger` | `action: erase` (reason ≥ 12 chars + uid confirmation) |
| Create member | Auth account + `users/{uid}` profile in one transaction-ish step, one-time password-setup link returned for the operator to relay (or emailed), full rollback if either half fails | `POST /api/admin/users` (audits `MEMBER_ACCOUNT_CREATED`) |
| Grant welcome reward | Credits the one-time $5 to `availableUsd` with a `signup_bonus_<uid>` ledger row; refuses a second grant and, for a member, requires a 100 % profile (operators may override with a reason) | `PATCH /api/admin/users` `action: grant-welcome-bonus` |
| Settle a withdrawal | `pending → approved/processing → paid` with an M-Pesa/bank reference, or `rejected/failed` which refunds the hold | `PATCH /api/admin/payouts` (reason ≥ 4 chars when refusing, reference ≥ 3 when paying) |
| Import external adverts | Fetches up to five Adzuna pages (250 adverts), stores them in `external_jobs`, replaces stale rows and writes `system/external_jobs_feed` | `POST /api/admin/external-jobs` (owner, 3/min, audits `EXTERNAL_JOBS_SYNCED`) |
| Withdraw external feed | Deletes every imported advert and the feed metadata; the public page returns to its empty state | `DELETE /api/admin/external-jobs` (owner, reason required, audits `EXTERNAL_JOBS_CLEARED`) |

Every one of these goes through `requireAdmin`, a same-site check, a rate bucket and `createAuditEntry`, so
the audit log is a complete record of the console's effect on data. Passwords are never stored by this app:
worker credentials live in Firebase Auth (hashed by Google) and the operator passcode is verified against a
scrypt digest in `ADMIN_PASSWORD_SCRYPT` (`npm run hash:admin-password`).

## Making the numbers real on a fresh project

1. `cp .env.example .env.local`, fill in the Firebase block + `FIREBASE_SERVICE_ACCOUNT_JSON`,
   `ADMIN_EMAILS`, `ADMIN_SESSION_SECRET`, `ADMIN_PASSWORD_SCRYPT`.
2. `npm run deploy:rules` (rules + indexes from `firestore.rules` / `firestore.indexes.json`).
3. Sign up one worker through the app, so `users/{uid}` and the Auth account both exist — the directory
   reads both, so a hand-inserted Firestore document shows up as "no Auth account".
4. `/admin` Overview: `Accounts` should now equal the Auth total. If it shows "Auth not connected", the
   Admin SDK is not initialised — check the service account, not the code.
5. `/admin/money` fills up as applications are completed and withdrawals are requested; before that it is
   legitimately empty, and says so.

## How a withdrawal request moves

`/admin/payouts` is the only place money leaves the platform; the member side (`/wallet`) can only ask.

| Step | Member side | Server | Console |
| --- | --- | --- | --- |
| 1. Ask | `WithdrawPanel` → `POST /api/payouts` (KYC verified, account active, destination valid, ≥ `minWithdrawalUsd`) | One transaction: re-check eligibility, move `availableUsd → payoutHoldUsd`, write `payout_requests/{id}` + `payout_open/{uid}`, audit `PAYOUT_REQUESTED` | The request appears in the queue with `pending` |
| 2. Review | Row shows the hold and offers *Cancel* while `pending`/`approved` | — | `approved` / `processing` set by the desk; both keep the money held |
| 3. Pay | — | `paid` debits the hold, writes `wallet_ledger/payout_<id>`, clears `payout_open/{uid}`, audits `PAYOUT_PAID` | Operator pastes the M-Pesa/bank reference (≥ 3 chars); it is required, so a payout can never be recorded without a trace |
| 4. Refuse | Balance returns to `availableUsd` automatically (refund is `min(amountUsd, heldUsd)`, idempotent) | `rejected` / `failed` with a reason; the member is notified | Reason is required and stored on the row |

Two invariants hold regardless of how the desk is used: a member can hold only one open request at a time
(the `payout_open/{uid}` guard document, enforced in the transaction), and re-sending the same transition is
a no-op rather than a second debit. `firestore.rules` denies all client writes to both collections — the
member's queue view is read-only, and every state change is server-authorised and audited.

## How a console edit reaches a worker who is already on the site

An edit in `/admin/jobs` (training price, pay, capacity, slots, status, title, description, authored
training sections, quiz) is a write to `jobs/{id}`. The worker side reads the same documents through
three layers, so the change lands on an open dashboard without a reload:

| Layer | Where | What it does |
| --- | --- | --- |
| Live listener | `subscribeToJobs()` — `lib/firestore.ts`, wired in `components/afterworks-provider.tsx` | A Firestore `onSnapshot` on the bounded catalogue. An admin save usually reaches the worker's screen in about a second. |
| Visibility-aware poll | `refreshJobs()` every `CATALOGUE_POLL_MS` (60 s) while the tab is visible | Heals a listener whose long-lived connection died or is blocked by the network — a failed `onSnapshot` does not retry on its own. |
| Focus / visibility refresh | `window focus` + `visibilitychange` | Covers the ordinary "changed it in the console, switched back to this tab" flow. The job detail and training pages re-read their own card the same way (`ensureJob`). |

Two rules keep the board honest, both enforced by `applyCatalogueSnapshot()` in
`lib/job-catalogue.ts` (pure, unit-tested in `tests/job-catalogue.test.ts`):

- **A read that proved nothing never removes a card.** A failed read or an offline-cache replay may
  add or update rows, but it cannot empty a board the worker can still use.
- **An empty read that succeeded is respected.** If the console genuinely has no cards, the board
  shows empty instead of silently back-filling the sample catalogue. Sample cards are only ever a
  first-run fallback, and `/jobs` labels them "Sample catalogue" rather than "Live".

### Publishing the 2026 catalogue expansion

`lib/afterworks-data.ts` carries 12 new sample cards (two per work category), with their own
descriptions, pay, slots and training briefings. A live board that already has Firestore rows will
not show them automatically, because sample cards never mix into a live catalogue. Publish just that
batch through the same sanitised, audited write path the console uses:

```bash
npm run seed:catalogue -- --dry-run          # print the plan
npm run seed:catalogue                       # create missing cards, skip existing ones
npm run seed:catalogue -- --overwrite        # update the batch after editing the seed data
```

The script only accepts IDs in `EXPANDED_CATALOGUE_JOB_IDS`, so it cannot rewrite older or
operator-created cards by accident. It needs `FIREBASE_SERVICE_ACCOUNT_JSON` or
`FIREBASE_SERVICE_ACCOUNT_PATH`, and records writes as actor `catalogue-2026`.

The same import is available without shell access: an owner opens `/admin/jobs` and chooses
**Import 2026 cards**. It calls the same `importStarterJobs()` function, writes through
`upsertJob()`, skips cards that already exist and never touches older or hand-authored cards. Each
imported card carries its training briefing and a per-card training price where training is gated;
an empty authored-assessment list means the full built-in category bank is used, so no imported card
can arrive without an assessment.

That import deliberately never touches the 46 original hand-authored cards, so their prices and
access fees stay wherever they were last set. To bring them up to the catalogue without overwriting
anything an operator curated, use the sibling step — it rewrites **prices only** (pay, access fee,
whether training is required, and the per-region table where the catalogue defines one) and leaves
titles, briefs, capacity and regions alone:

```bash
npm run reprice:catalogue -- --dry-run    # list the cards that drifted, with before/after
npm run reprice:catalogue                 # write them
npm run reprice:catalogue -- --ids job-audio-sw,job-research
```

In the console it is **Re-price live cards** beside the import button: the first click previews the
list and writes nothing, the second writes it. Editing a card by hand does not disturb its price
table — a save that does not touch the rate table keeps the stored one.

### Refreshing card copy (Refresh card copy)

The import **skips ids that already exist**, and the re-price **never touches copy**. Neither can fix
a card that is already published with the wrong wording — and the American-jobs change moved the
wording as well as the price. **Refresh card copy**, beside the other two buttons, is the step that
does:

1. click once — it previews every card whose live document differs from the catalogue, showing the old
   title above the new one, the price change and how many fields move;
2. click again — it writes them.

It writes title, category, brief, responsibilities, the course modules, the assessment, the price,
the access fee, the estimated time and the American-client marker. It **never** writes capacity,
slots, status, region or closing date — those belong to whoever runs the board.

```bash
npm run reauthor:catalogue -- --dry-run     # the same preview, from a shell
npm run reauthor:catalogue
npm run reauthor:catalogue -- --ids job-africa-call-transcription
npm run reauthor:catalogue -- --prices-only  # commercial fields only, no copy
```

A card whose stored price contradicts its access fee — an American card paying less than $46 while
charging $12 — is marked **"Being re-priced — opening shortly"** on the board and cannot be bought
until it is refreshed. That state is the live `$11.76 for $12.00` card, and it is not a wording
problem: nothing may be sold against it.

### American-client jobs

A card that carries the **Access Americas Jobs** logic is a job offered in America, not a local card
with a big price: a US client posts the work, it pays $46–$75 **on every board**, opening it costs
the fixed $12 American access price, and a member in any region can see it and buy it. The console's
**Offered by an American client** switch is what sets it — the label, the price and the access fee
all follow from that one field, never from whatever number happens to be in the pay box.

`lib/american-jobs.ts` owns the rule and `americanJobProblem()` audits a card against it: an
American job below $46, above $75, or charging anything other than $12 is reported rather than
published. Free local work — the 100 listings — is untouched by any of this.

### External jobs (Adzuna)

`/admin/jobs/external` imports a third-party listing feed. It is deliberately **not** part of the
paid catalogue:

- the adverts live in `external_jobs` and are rendered in a separate **Company hiring** section
  on the member `/jobs` board and at `/work/external`, never as `PublicJobCard`s. They have no
  assessment bank, training fee, capacity counter or Paystack gate, so routing them through
  `jobs/` would break `/api/assessments` and checkout;
- every card shows the company, location, contract, **advertised pay** and a short description.
  AfterWorks does not handle the application or the payment, and the copy says so. The per-advert
  Adzuna redirect is stripped from the member payload; the required **Adzuna** attribution link
  (at least 116×23 px) remains on every card because Adzuna's licence requires it;
- the page is `noindex, follow` and is absent from the sitemap, because the snippets are duplicate
  third-party inventory rather than original AfterWorks pages;
- the import is owner-only and rate-limited (three syncs per minute), and the console shows the
  real last import, count and expiry. With no credentials or no import, the page says so — it never
  shows sample adverts.

`ADZUNA_APP_ID` / `ADZUNA_APP_KEY` are server-only. Adzuna's country enum has **no Kenya code**;
`ADZUNA_COUNTRY` defaults to `gb` and the console offers only the supported markets. Predicted
salaries (Jobsworth estimates) are omitted rather than shown without Jobsworth's separate
attribution. Commercial use of the feed requires a licence agreement with Adzuna; if that is not in
place, leave the credentials blank or use **Remove imported feed**.

### Search and filters

The console's free-text searches are server-side and inspect a bounded window of the collection
(1,000 documents per table), then page the *filtered* result with an offset cursor tied to the
query. Changing the search or a status filter starts at the first page; the cursor cannot be reused
against a different result set. A window that fills its bound says so in the table's notice rather
than reading as "no such member."

Member search covers name, email, uid, phone and payout handle, and the state filter treats
**KYC pending**, **Restricted** and **Admins** as the labels they are (not as literal
`accountState` values). The worker's `/jobs` board uses the same query semantics for title,
category, description and responsibilities, and its availability filter also drops cards whose
close date has passed.

The training price is priced server-side from the same document (`/api/paystack/initialize` →
`jobTrainingGate`), and the worker's card is normalised by `normaliseJobRecord()` — the document id
wins over any `id` field stored inside the document, and a missing/zero fee falls back to the global
configured price exactly as the checkout does. Wallet and application reads (payouts, QA decisions)
refresh on the same focus/60 s schedule, and the notifications bell already polls every 45 s.
