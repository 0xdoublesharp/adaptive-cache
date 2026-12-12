import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from 'vitest'
import { findJava, findTlaJar } from '../../scripts/verify-tla.mjs'

const tlaDir = path.resolve(__dirname, '..', '..', 'formal', 'tla')
let warned = false

export function checkTlaTrace(
  model: 'AdaptiveCacheFencing' | 'PeriodicPolicy',
  traceData: string,
  config: string,
  expectedViolation?: string,
) {
  const java = findJava()
  const jar = findTlaJar()
  if (!java || !jar) {
    if (process.env.REQUIRE_TLA_TRACE === '1') {
      throw new Error('REQUIRE_TLA_TRACE=1 was set, but Java or tla2tools.jar was not found.')
    }
    if (!warned) {
      console.warn('Skipping TLC trace replay. Install Java and set TLA2TOOLS_JAR, then run pnpm run verify:trace.')
      warned = true
    }
    return
  }
  const workDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'adaptive-cache-trace-'))
  const trace = model + 'Trace'
  try {
    for (const name of [model, trace]) {
      fs.copyFileSync(path.join(tlaDir, name + '.tla'), path.join(workDir, name + '.tla'))
    }
    fs.writeFileSync(path.join(workDir, 'TraceData.tla'), traceData)
    fs.writeFileSync(path.join(workDir, trace + '.cfg'), config)
    fs.mkdirSync(path.join(workDir, 'meta'))
    const result = spawnSync(
      java,
      [
        '-Xmx256m',
        '-XX:+UseParallelGC',
        `-Djava.io.tmpdir=${workDir}`,
        '-Djava.rmi.server.hostname=127.0.0.1',
        '-cp',
        path.resolve(jar),
        'tlc2.TLC',
        '-workers',
        '1',
        '-deadlock',
        '-metadir',
        'meta',
        '-config',
        trace + '.cfg',
        trace + '.tla',
      ],
      { cwd: workDir, encoding: 'utf8' },
    )
    if (result.error) throw result.error
    const output = result.stdout + result.stderr
    if (expectedViolation) {
      expect(result.status, output).not.toBe(0)
      expect(output).toContain(`Invariant ${expectedViolation} is violated`)
    } else {
      expect(result.status, output).toBe(0)
      expect(output).toContain('Model checking completed. No error has been found.')
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}
