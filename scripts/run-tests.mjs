#!/usr/bin/env node
/**
 * Runs every automated test (`npm test`). Three groups, because they load the app differently:
 *
 *   1. tests/            unit and route tests against in-memory fakes (tests/register.mjs)
 *   2. order-points      the replay of the points model against the real crediting code
 *   3. migrations        every migration applied to PGlite (Postgres in WebAssembly)
 *
 * No test reads .env.local or reaches a real service.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const replay = path.join(root, 'docs/statecharts/replay/order-points')

function testFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join(dir, f))
}

const unitTests = testFiles(path.join(root, 'tests'))
if (unitTests.length === 0) {
  // With no file arguments, `node --test` would go looking for tests on its own.
  console.error('No test files found under tests/.')
  process.exit(1)
}

const groups = [
  {
    name: 'unit and route tests',
    args: ['--import', path.join(root, 'tests/register.mjs'), '--test', ...unitTests],
  },
  {
    name: 'order points replay',
    args: ['--import', path.join(replay, 'register.mjs'), '--test', path.join(replay, 'order-points.test.mjs')],
  },
  {
    name: 'migrations (PGlite)',
    args: ['--test', path.join(replay, 'migration.test.mjs'), ...testFiles(path.join(root, 'supabase/tests'))],
  },
]

let failed = false
for (const group of groups) {
  console.log(`\n=== ${group.name} ===`)
  const result = spawnSync(process.execPath, ['--no-warnings', ...group.args], { cwd: root, stdio: 'inherit', env: process.env })
  if (result.status !== 0) failed = true
}
process.exit(failed ? 1 : 0)
