#!/usr/bin/env node
/**
 * Start the standalone Next.js server, with the static files it needs but does not copy.
 *
 * `next build` with `output: 'standalone'` writes `.next/standalone/server.js` and the traced
 * `node_modules`, but deliberately leaves `public/` and `.next/static` out — the docs expect you to
 * place them yourself. Running the server as-is serves the HTML with no CSS, no client JS and no
 * images, which is exactly the kind of "it deployed but looks broken" failure this whole exercise
 * started with. So they are copied here, at start time, from the build that produced them.
 *
 * Idempotent: `cp -r` semantics are re-done on every start, so a restart never depends on a previous
 * container's filesystem.
 */
import { cp, mkdir, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const standalone = join(root, '.next', 'standalone')

async function exists(path) {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

if (!(await exists(join(standalone, 'server.js')))) {
  console.error(
    '[start] .next/standalone/server.js is missing. Build with NEXT_OUTPUT_STANDALONE=1 ' +
      '(Render does this through render.yaml) before starting.',
  )
  process.exit(1)
}

for (const [from, to] of [
  [join(root, 'public'), join(standalone, 'public')],
  [join(root, '.next', 'static'), join(standalone, '.next', 'static')],
]) {
  if (!(await exists(from))) continue
  await mkdir(dirname(to), { recursive: true })
  await cp(from, to, { recursive: true, force: true })
}

const port = process.env.PORT || '3000'
const host = process.env.HOSTNAME || '0.0.0.0'
console.log(`[start] standalone Next.js on http://${host}:${port}`)

const child = spawn(process.execPath, [join(standalone, 'server.js')], {
  stdio: 'inherit',
  env: { ...process.env, PORT: port, HOSTNAME: host },
})

// Forward the signals the platform sends, so an in-flight payout request is not cut off mid-write.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => child.kill(signal))
}
child.on('exit', (code) => process.exit(code ?? 0))
