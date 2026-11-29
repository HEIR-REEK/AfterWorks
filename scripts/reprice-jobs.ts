/**
 * Bring every card already published to Firestore up to its catalogue price.
 *
 * `seed-jobs.ts` publishes the importable batches. It cannot correct the 46 original cards: they
 * are deliberately outside `IMPORTABLE_CATALOGUE_JOB_IDS` so a content drop never overwrites a card
 * an operator has curated. That left those cards on their old price and old access fee with no way
 * to fix them short of editing each one by hand.
 *
 * This script is the narrow sibling: it rewrites prices only (pay, access fee, whether training is
 * required, and the per-region rate table where the catalogue defines one). Titles, briefs,
 * capacity, regions and every operator edit are left alone.
 *
 * It is idempotent — a card already carrying its catalogue price is not written — and `--dry-run`
 * prints the plan and writes nothing:
 *
 *   set -a && . ./.env.local && set +a && npx tsx scripts/reprice-jobs.ts --dry-run
 *   set -a && . ./.env.local && set +a && npx tsx scripts/reprice-jobs.ts
 *   npx tsx scripts/reprice-jobs.ts --ids job-audio-sw,job-research
 *
 * The owner-only "Re-price live cards" button in `/admin/jobs` calls the same function.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { repricePublishedCards, STARTER_IMPORT_ACTOR } from '../lib/job-seed'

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
  const requestedIds = (arg('ids') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  const result = await repricePublishedCards({
    ids: requestedIds.length > 0 ? requestedIds : undefined,
    dryRun,
    actorEmail: STARTER_IMPORT_ACTOR,
  })

  if (result.changes.length === 0) {
    console.log('Every published card already carries its catalogue price. Nothing to do.')
    return
  }

  const money = (value: number | null) => (value === null ? '—' : `$${value.toFixed(2)}`)
  console.log(`${dryRun ? 'Plan' : 'Wrote'} ${result.changes.length} card(s):`)
  for (const change of result.changes) {
    console.log(
      `  ${change.id} · ${change.title} · pay ${money(change.from.payAmountUsd)} → ${money(change.to.payAmountUsd)}` +
        ` · fee ${money(change.from.trainingFeeUsd)} → ${money(change.to.trainingFeeUsd)}` +
        (change.to.hasRateTable ? ' · per-region table' : ''),
    )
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
    console.error('[reprice-jobs] failed:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
