/**
 * Rewrite published cards from the catalogue — copy, course, assessment and price.
 *
 * `seed-jobs.ts` publishes the importable batches and skips anything already there.
 * `reprice-jobs.ts` fixes prices and never touches an operator's words. Neither can correct a card
 * whose *copy* is wrong, which is what the American-jobs change produced: cards titled "Transcribe
 * African customer support calls" sitting under an "American job" badge, plus "$12 access" over
 * $11.76 of work.
 *
 * This script is that missing step. It writes the fields a content change touches and leaves the
 * ones the board's operator owns — capacity, slots, status, region, closing date.
 *
 *   set -a && . ./.env.local && set +a && npx tsx scripts/reauthor-jobs.ts --dry-run
 *   set -a && . ./.env.local && set +a && npx tsx scripts/reauthor-jobs.ts
 *   npx tsx scripts/reauthor-jobs.ts --ids job-africa-call-transcription
 *   npx tsx scripts/reauthor-jobs.ts --prices-only     # commercial fields, no copy
 *
 * The owner-only "Refresh card copy" button in `/admin/jobs` calls the same function.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { reauthorPublishedCards, STARTER_IMPORT_ACTOR } from '../lib/job-seed'

function loadEnvFile(): void {
  const file = path.resolve(process.cwd(), '.env.local')
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i)
    if (!match) continue
    const key = match[1]!
    if (process.env[key] !== undefined) continue
    process.env[key] = match[2]!.replace(/^["']|["']$/g, '')
  }
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

async function main() {
  loadEnvFile()

  const dryRun = process.argv.includes('--dry-run')
  const content = !process.argv.includes('--prices-only')
  const requestedIds = (arg('ids') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  const result = await reauthorPublishedCards({
    ids: requestedIds.length > 0 ? requestedIds : undefined,
    dryRun,
    content,
    actorEmail: STARTER_IMPORT_ACTOR,
  })

  if (result.changes.length === 0) {
    console.log('Every published card already matches the catalogue. Nothing to do.')
    return
  }

  console.log(`${dryRun ? 'Plan' : 'Wrote'} ${result.changes.length} card(s):`)
  for (const change of result.changes) {
    console.log(`  ${change.id}`)
    if (change.from.title !== change.to.title) {
      console.log(`    title: ${change.from.title}`)
      console.log(`        →  ${change.to.title}`)
    }
    if (change.from.payAmountUsd !== change.to.payAmountUsd) {
      console.log(`    pay:   $${(change.from.payAmountUsd ?? 0).toFixed(2)} → $${change.to.payAmountUsd.toFixed(2)}`)
    }
    console.log(`    fields: ${change.fields.join(', ')}`)
  }
  if (dryRun) {
    console.log('Dry run: no writes were made.')
    return
  }
  console.log(`Done: ${result.written} card(s) written.`)
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[reauthor-jobs] failed:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
