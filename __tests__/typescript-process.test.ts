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
// Spawn positions replaced by a worker that reads its first request and exits with 10 + position.
// The first position exits last, so the earliest failure in time is not the earliest group.
const failingSpawns = vi.hoisted(() => new Set<number>())
// Spawn positions replaced by a worker that answers its first request with an empty result and
// exits with 10 + position on the next one, as a worker exhausted by earlier groups would.
const exhaustedSpawns = vi.hoisted(() => new Set<number>())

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
            `process.stdin.once('data',()=>setTimeout(()=>process.exit(${10 + position}),${position === 0 ? 500 : 0}))`,
          ],
          arguments_[2],
        ]
      }
      if (exhaustedSpawns.has(position)) {
        arguments_ = [
          arguments_[0],
          [
            '-e',
            `let requests=0;require('node:readline').createInterface({input:process.stdin}).on('line',()=>{if(requests++)process.exit(${10 + position});process.stdout.write(JSON.stringify({entries:[],programs:0,peakResidentBytes:1})+'\\n')})`,
          ],
          arguments_[2],
        ]
      }
      const child = Reflect.apply(actual.spawn, actual, arguments_)
      const stdin = child.stdin as unknown as { write: (...values: unknown[]) => unknown }
      const write = stdin.write.bind(child.stdin)
      stdin.write = (...values: unknown[]) => {
        if (typeof values[0] === 'string') workerRequests.push(JSON.parse(values[0]))
        return write(...values)
      }
      return child
    },
  }
})

afterEach(() => {
  failingSpawns.clear()
  exhaustedSpawns.clear()
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true })
})

describe('built TypeScript isolation lane workers', () => {
  it('reuses one built worker per lane with the entries of a fresh worker per group', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codegraph-typescript-isolation-'))
    fixtures.push(root)
    // Both diagnostics depend on the default library, which a reused worker parses only once.
    const flows = {
      alpha: 'export const value: string = [1].length\n',
      beta: 'export const value: number = [1].missing\n',
    }
    for (const [name, flow] of Object.entries(flows)) {
      const specification = join(root, name, '.spec')
      mkdirSync(join(specification, 'flows'), { recursive: true })
      writeFileSync(join(specification, 'api.d.ts'), `export interface ${name} {}\n`)
      writeFileSync(join(specification, 'flows', 'read.ts'), flow)
    }
    const [alpha, beta] = await Promise.all(
      ['alpha', 'beta'].map((name) => inventoryModuleFiles(root, join(root, name, '.spec'))),
    )
    const { analyzeModuleTypeScriptGroupsIsolated } =
      await import('../dist/specification/module/typescript-process.optimization.js')

    const alphaOnly = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!]])
    const betaOnly = await analyzeModuleTypeScriptGroupsIsolated(root, [[beta!]])
    workerSpawns.length = 0
    workerRequests.length = 0
    const serial = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!], [beta!]], 1)
    expect(workerSpawns).toHaveLength(1)
    workerSpawns.length = 0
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
        { root, group: [alpha!] },
        { root, group: [beta!] },
        { root, group: [alpha!] },
        { root, group: [beta!] },
      ].map((value) => JSON.parse(JSON.stringify(value))),
    )
    const fresh = [...alphaOnly.entries, ...betaOnly.entries]
    expect(fresh.map(({ analysis }) => analysis.diagnostics.map(({ code }) => code))).toEqual([
      ['MODULE_TYPESCRIPT_2322'],
      ['MODULE_TYPESCRIPT_2339'],
    ])
    expect(serial.entries).toEqual(fresh)
    expect(combined.entries).toEqual(fresh)
    expect(serial.programs).toBe(alphaOnly.programs + betaOnly.programs)
    expect(combined.programs).toBe(serial.programs)
    expect(combined.programs).toBeGreaterThan(0)
    expect(combined.workerPeakResidentBytes).toBeGreaterThan(0)
    // Two concurrent workers may be resident together; one serial worker at a time may not.
    expect(combined.workerResidentUpperBoundBytes).toBeGreaterThan(combined.workerPeakResidentBytes)
    expect(serial.workerResidentUpperBoundBytes).toBe(serial.workerPeakResidentBytes)
  })

  it('retries a group that fails in a reused worker in a fresh worker of its own', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codegraph-typescript-isolation-'))
    fixtures.push(root)
    const specification = join(root, 'alpha', '.spec')
    mkdirSync(specification, { recursive: true })
    writeFileSync(join(specification, 'api.d.ts'), 'export interface alpha {}\n')
    const alpha = await inventoryModuleFiles(root, specification)
    const { analyzeModuleTypeScriptGroupsIsolated } =
      await import('../dist/specification/module/typescript-process.optimization.js')
    const alone = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!]])
    workerSpawns.length = 0
    exhaustedSpawns.add(0)

    const recovered = await analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!], [alpha!]], 1)
    expect(workerSpawns).toHaveLength(2)
    expect(recovered.entries).toEqual(alone.entries)
    expect(recovered.programs).toBe(alone.programs)

    workerSpawns.length = 0
    exhaustedSpawns.add(0)
    failingSpawns.add(1)
    await expect(
      analyzeModuleTypeScriptGroupsIsolated(root, [[alpha!], [alpha!]], 1),
    ).rejects.toThrow('Specification TypeScript worker exited with 11')
    expect(workerSpawns).toHaveLength(2)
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
  it('runs one worker unless ASTRALE_TYPESPEC_TYPESCRIPT_WORKERS requests more', async () => {
    const { moduleTypeScriptWorkerConcurrency, moduleTypeScriptWorkerRequest } =
      await import('../dist/specification/module/typescript-process.optimization.js')
    const gibibyte = 1_024 ** 3
    expect(moduleTypeScriptWorkerRequest(undefined)).toBe(1)
    expect(moduleTypeScriptWorkerRequest(' ')).toBe(1)
    expect(moduleTypeScriptWorkerRequest('2')).toBe(2)
    expect(moduleTypeScriptWorkerRequest('16')).toBe(16)
    for (const value of ['0', '-1', '1.5', 'two'])
      expect(() => moduleTypeScriptWorkerRequest(value)).toThrow(
        'ASTRALE_TYPESPEC_TYPESCRIPT_WORKERS must be a positive integer',
      )
    const unset = moduleTypeScriptWorkerRequest(undefined)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 64 * gibibyte, unset)).toBe(1)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 64 * gibibyte, 2)).toBe(2)
  })

  it('caps a request by groups, processors, a quarter of memory and four workers', async () => {
    const { moduleTypeScriptWorkerConcurrency } =
      await import('../dist/specification/module/typescript-process.optimization.js')
    const gibibyte = 1_024 ** 3
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 64 * gibibyte, 16)).toBe(4)
    expect(moduleTypeScriptWorkerConcurrency(3, 16, 64 * gibibyte, 16)).toBe(3)
    expect(moduleTypeScriptWorkerConcurrency(11, 2, 64 * gibibyte, 16)).toBe(2)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 6 * gibibyte, 16)).toBe(2)
    expect(moduleTypeScriptWorkerConcurrency(11, 16, 1 * gibibyte, 16)).toBe(1)
    expect(moduleTypeScriptWorkerConcurrency(0, 16, 64 * gibibyte, 16)).toBe(1)
  })
})
