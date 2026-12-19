/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'

// Vitest includes unrelated filtered tests as pending in mixed files. Check only the
// requested names there, and every collected test in dedicated native files.
export function verifyContracts(report, files, pattern) {
  const passed = []
  for (const [file, count] of Object.entries(files)) {
    const tests = report.testResults
      .filter((result) =>
        result.name.replaceAll('\\', '/').endsWith('/src/main/' + file + '.test.ts')
      )
      .flatMap((result) => result.assertionResults)
      .filter((test) => !pattern || new RegExp(pattern).test(test.title))
    assert.equal(tests.length, count, 'Unexpected native selection for ' + file)
    for (const test of tests) {
      assert.equal(test.status, 'passed', test.title + ': ' + test.status)
      passed.push(test.title)
    }
  }
  assert.equal(new Set(passed).size, passed.length, 'Duplicate native test identities')
  return passed
}

export function verifyDesktop(report) {
  const passed = []
  for (const suite of report.suites) {
    assert.equal(suite.file, 'opencode-desktop-tools.spec.ts')
    for (const spec of suite.specs) {
      assert.equal(spec.tests.length, 1, spec.title)
      const [test] = spec.tests
      assert.equal(test.expectedStatus, 'passed', spec.title)
      assert.equal(test.results.at(-1)?.status, 'passed', spec.title)
      passed.push(spec.title)
      if (test.results.length > 1) console.log('Passed on retry:', spec.title)
    }
  }
  assert.equal(passed.length, 5, 'Expected all five OpenCode desktop journeys')
  assert.equal(new Set(passed).size, 5, 'Duplicate desktop test identities')
  return passed
}
