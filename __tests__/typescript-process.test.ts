import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { inventoryModuleFiles } from '../specification/module/inventory.ts'

const fixtures: string[] = []
const workerSpawns = vi.hoisted(() => [] as unknown[][])
const workerRequests = vi.hoisted(() => [] as unknown[])
// Spawn positions replaced by a worker that drains its request and exits with 10 + position.
// The first position exits last, so the earliest failure in time is not the earliest group.
const failingSpawns = vi.hoisted(() => new Set<number>())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...arguments_: unknown[]) => {
      const position = workerSpawns.length
      workerSpawns.push(arguments_)
      if (failingSpawns.has(position)) {
        arguments_ = [
          arguments_[0],
          [
            '-e',
            `process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>process.exit(${10 + position}),${position === 0 ? 500 : 0}))`,
          ],
          arguments_[2],
        ]
      }
      const child = Reflect.apply(actual.spawn, actual, arguments_)
      const stdin = child.stdin as unknown as { end: (...values: unknown[]) => unknown }
      const end = stdin.end.bind(child.stdin)
      stdin.end = (...values: unknown[]) => {
        if (typeof values[0] === 'string') workerRequests.push(JSON.parse(values[0]))
        return end(...values)
      }
      return child
    },
  }
})

afterEach(() => {
  failingSpawns.clear()
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true })
})

describe('built TypeScript isolation workers', () => {
  it('executes separate built workers and preserves multi-group aggregation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codegraph-typescript-isolation-'))
    fixtures.push(root)
    for (const name of ['alpha', 'beta']) {
      const specification = join(root, name, '.spec')
      mkdirSync(specification, { recursive: true })
      writeFileSync(join(specification, 'api.d.ts'), `export interface ${name} {}\n`)
    }
    const [alpha, beta] = await Promise.all(
      ['alpha', 'beta'].map((name) => inventoryModuleFiles(root, join(root, name, '.spec'))),
    )
    const { analyzeModuleTypeScriptGroupsIsolated } =
      await import('../dist/specification/module/typescript-process.optimization.js')

    const alphaOnly = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!]])
    const betaOnly = await analyzeModuleTypeScriptGroupsIsolated(root, [[beta!]])
    const serial = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!], [beta!]], 1)
    workerSpawns.length = 0
    workerRequests.length = 0
    const combined = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!], [beta!]], 2)

    expect(workerSpawns).toHaveLength(2)
    expect(workerSpawns.map(([, arguments_]) => arguments_)).toEqual([
      [
        expect.stringMatching(/^--max-old-space-size=/u),
        expect.stringMatching(/\.js$/u),
        '--codegraph-worker=specification-typescript',
      ],
      [
        expect.stringMatching(/^--max-old-space-size=/u),
        expect.stringMatching(/\.js$/u),
        '--codegraph-worker=specification-typescript',
      ],
    ])
    expect(workerRequests).toEqual(
      [
        { root, groups: [[alpha!]] },
        { root, groups: [[beta!]] },
      ].map((value) => JSON.parse(JSON.stringify(value))),
    )
    expect(combined.entries.map(({ key }) => key)).toEqual([
      alphaOnly.entries[0]!.key,
      betaOnly.entries[0]!.key,
    ])
    expect(combined.entries.every(({ analysis }) => analysis.diagnostics.length === 0)).toBe(true)
    expect(combined.programs).toBe(alphaOnly.programs + betaOnly.programs)
    expect(combined.programs).toBeGreaterThan(0)
    expect(combined.entries).toEqual(serial.entries)
    expect(combined.programs).toBe(serial.programs)
    expect(combined.workerPeakResidentBytes).toBeGreaterThan(0)
    // Two concurrent workers may be resident together; one serial worker at a time may not.
    expect(combined.workerResidentUpperBoundBytes).toBeGreaterThan(combined.workerPeakResidentBytes)
    expect(serial.workerResidentUpperBoundBytes).toBe(serial.workerPeakResidentBytes)
  })

  it('reports the failure a serial run would report and starts no group after it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codegraph-typescript-isolation-'))
    fixtures.push(root)
    const specification = join(root, 'alpha', '.spec')
    mkdirSync(specification, { recursive: true })
    writeFileSync(join(specification, 'api.d.ts'), 'export interface alpha {}\n')
    const alpha = await inventoryModuleFiles(root, specification)
    const { analyzeModuleTypeScriptGroupsIsolated } =
      await import('../dist/specification/module/typescript-process.optimization.js')
    workerSpawns.length = 0
    failingSpawns.add(0).add(1)

    await expect(
      analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!], [alpha!], [alpha!]], 2),
    ).rejects.toThrow('Specification TypeScript worker exited with 10')
    expect(workerSpawns).toHaveLength(2)
  })
})

describe('TypeScript isolation worker concurrency', () => {
  it('is bounded by groups, processors, a quarter of memory and a fixed ceiling', async () => {
    const { moduleTypeScriptWorkerConcurrency } =
      await import('../dist/specification/module/typescript-process.optimization.js')
    const gibibyte = 1_024 ** 3
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 64 * gibibyte)).toBe(2)
    expect(moduleTypeScriptWorkerConcurrency(1, 16, 64 * gibibyte)).toBe(1)
    expect(moduleTypeScriptWorkerConcurrency(11, 1, 64 * gibibyte)).toBe(1)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 6 * gibibyte)).toBe(2)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 3 * gibibyte)).toBe(1)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 1 * gibibyte)).toBe(1)
    expect(moduleTypeScriptWorkerConcurrency(0, 16, 64 * gibibyte)).toBe(1)
  })
})
