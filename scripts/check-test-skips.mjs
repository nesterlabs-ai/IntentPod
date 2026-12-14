import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// PostgreSQL suites skip themselves when their database URL is unset, so a renamed
// or missing variable would otherwise leave CI green without running them.
export function unrunTests(report, root = process.cwd()) {
  if (!Array.isArray(report?.testResults) || !(report.numTotalTests > 0)) throw new Error('The Vitest report contains no tests')
  return report.testResults.flatMap(file => (file.assertionResults ?? [])
    .filter(test => test.status !== 'passed' && test.status !== 'failed')
    .map(test => ({ file: relative(root, file.name), test: test.fullName, status: test.status })))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.argv[2]
  if (!path) throw new Error('Usage: node scripts/check-test-skips.mjs <vitest-json-report>')
  const report = JSON.parse(await readFile(path, 'utf8'))
  const unrun = unrunTests(report)
  if (unrun.length) {
    for (const { file, test, status } of unrun) console.error(`${status}: ${file} :: ${test}`)
    console.error(`${unrun.length} workspace tests did not run. Set every test database URL, or fix the skipped suites.`)
    process.exitCode = 1
  } else console.log(JSON.stringify({ ranTests: report.numTotalTests, unrunTests: 0 }))
}
