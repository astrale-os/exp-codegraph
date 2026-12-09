import { spawn } from 'node:child_process'
import { availableParallelism, totalmem } from 'node:os'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ModuleFileInventory } from './inventory.ts'
import type {
  ModuleTypeScriptIsolationEntry,
  ModuleTypeScriptIsolationGroupResult,
} from './typescript-model.ts'

import { codegraphWorkerProcess } from '../../compiler/worker-process.ts'

const MAXIMUM_OLD_SPACE_MIB = 504
const MAXIMUM_OUTPUT_BYTES = 64 * 1_024 * 1_024
const MAXIMUM_STDERR_BYTES = 1 * 1_024 * 1_024
const TIMEOUT_MS = 60_000
// Resident memory exceeds old space by the young generation, code space and compiler buffers.
const WORKER_RESIDENT_ALLOWANCE_BYTES = 768 * 1_024 * 1_024
// One lane already shares parsed sources across every group; more lanes add a whole worker each.
const DEFAULT_CONCURRENT_WORKERS = 1
const MAXIMUM_CONCURRENT_WORKERS = 4

export interface ModuleTypeScriptIsolationResult {
  readonly entries: readonly ModuleTypeScriptIsolationEntry[]
  readonly programs: number
  readonly workerPeakResidentBytes: number
  readonly workerResidentUpperBoundBytes: number
}

type GroupResult = ModuleTypeScriptIsolationGroupResult & { readonly peakResidentBytes: number }

/**
 * Execute exact preplanned whole-corpus groups behind bounded compiler heaps. Each lane keeps one
 * worker for its groups, and each group still owns its Programs, so its entries do not depend on
 * which groups run beside or before it.
 */
export async function analyzeModuleTypeScriptGroupsIsolated(
  root: string,
  groups: readonly (readonly ModuleFileInventory[])[],
  concurrency = moduleTypeScriptWorkerConcurrency(groups.length),
): Promise<ModuleTypeScriptIsolationResult> {
  const results: GroupResult[] = []
  const failures = new Map<number, unknown>()
  const workers: LaneWorker[] = []
  let next = 0
  const lanes = Math.max(1, Math.min(concurrency, groups.length))
  const start = () => {
    const worker = startWorker()
    workers.push(worker)
    return worker
  }
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      let worker: LaneWorker | undefined
      let last = 0
      try {
        // Groups start in order and stop after any failure, so every group before a failed one has
        // started. Reporting the lowest failed group is then exactly the serial failure.
        while (next < groups.length && failures.size === 0) {
          const index = next++
          const reused = worker
          try {
            worker ??= start()
            results[index] = await worker.analyze(root, groups[index]!).catch((error: unknown) => {
              if (!reused) throw error
              // A reused worker may fail from what earlier groups left behind, such as a full
              // heap, so a group fails only when it also fails in a fresh worker of its own.
              reused.kill()
              const fresh = start()
              worker = fresh
              return fresh.analyze(root, groups[index]!)
            })
            last = index
          } catch (error) {
            worker?.kill()
            worker = undefined
            failures.set(index, error)
          }
        }
        if (worker) await worker.close().catch((error: unknown) => failures.set(last, error))
      } finally {
        worker?.kill()
      }
    }),
  )
  if (failures.size) throw failures.get(Math.min(...failures.keys()))
  const peaks = workers.map((worker) => worker.peakResidentBytes)
  return {
    entries: results.flatMap((result) => result.entries),
    programs: results.reduce((total, result) => total + result.programs, 0),
    workerPeakResidentBytes: Math.max(0, ...peaks),
    // At most `lanes` workers are resident together.
    workerResidentUpperBoundBytes: peaks
      .sort((left, right) => right - left)
      .slice(0, lanes)
      .reduce((total, value) => total + value, 0),
  }
}

/**
 * Run one compiler worker unless `ASTRALE_TYPESPEC_TYPESCRIPT_WORKERS` requests more. A request is
 * capped by groups, processors, a quarter of physical memory and four workers.
 */
export function moduleTypeScriptWorkerConcurrency(
  groups: number,
  processors = availableParallelism(),
  memoryBytes = totalmem(),
  requested = moduleTypeScriptWorkerRequest(process.env.ASTRALE_TYPESPEC_TYPESCRIPT_WORKERS),
): number {
  const resident = Math.floor(memoryBytes / 4 / WORKER_RESIDENT_ALLOWANCE_BYTES)
  return Math.max(1, Math.min(requested, groups, processors, resident, MAXIMUM_CONCURRENT_WORKERS))
}

/** Read the requested worker count; unset or empty keeps the default of one. */
export function moduleTypeScriptWorkerRequest(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_CONCURRENT_WORKERS
  const requested = Number(value)
  if (!Number.isInteger(requested) || requested < 1)
    throw new Error(
      `ASTRALE_TYPESPEC_TYPESCRIPT_WORKERS must be a positive integer; received ${JSON.stringify(value)}.`,
    )
  return requested
}

interface LaneWorker {
  /** Analyze one group; groups are sent one at a time. */
  analyze(root: string, group: readonly ModuleFileInventory[]): Promise<GroupResult>
  /** End input and require a clean exit. */
  close(): Promise<void>
  kill(): void
  readonly peakResidentBytes: number
}

function startWorker(): LaneWorker {
  const extension = extname(fileURLToPath(import.meta.url))
  const worker = fileURLToPath(
    new URL(`./typescript-worker.optimization${extension}`, import.meta.url),
  )
  const workerProcess = codegraphWorkerProcess(
    'specification-typescript',
    worker,
    MAXIMUM_OLD_SPACE_MIB,
  )
  const child = spawn(workerProcess.executable, workerProcess.arguments, {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let stdoutBytes = 0
  let stderrBytes = 0
  let peakResidentBytes = 0
  let failure: Error | undefined
  let exit: string | undefined
  let pending:
    | {
        readonly resolve: (value: GroupResult) => void
        readonly reject: (error: unknown) => void
        readonly timer: NodeJS.Timeout
      }
    | undefined
  let closing: { readonly resolve: () => void; readonly reject: (error: unknown) => void } | undefined

  const exitError = () =>
    new Error(
      `Specification TypeScript worker exited with ${exit ?? 'unknown status'}: ${Buffer.concat(stderr).toString('utf8').trim()}`,
    )
  const settle = (error?: Error, result?: GroupResult) => {
    const current = pending
    pending = undefined
    if (!current) return
    clearTimeout(current.timer)
    if (error) current.reject(error)
    else current.resolve(result!)
  }
  const fail = (error: Error) => {
    failure ??= error
    if (exit === undefined && !child.killed) child.kill('SIGKILL')
    settle(failure)
    closing?.reject(failure)
    closing = undefined
  }
  const receive = (line: string) => {
    if (!pending) return fail(new Error('Specification TypeScript worker wrote an unrequested result.'))
    try {
      const result = JSON.parse(line) as GroupResult
      if (!Number.isSafeInteger(result.peakResidentBytes) || result.peakResidentBytes < 1) {
        throw new Error('Specification TypeScript worker resource report is invalid.')
      }
      peakResidentBytes = Math.max(peakResidentBytes, result.peakResidentBytes)
      settle(undefined, result)
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (failure) return
    let offset = 0
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, offset)) {
      stdout.push(chunk.subarray(offset, end))
      const line = Buffer.concat(stdout).toString('utf8')
      stdout.length = 0
      stdoutBytes = 0
      offset = end + 1
      receive(line)
      if (failure) return
    }
    stdoutBytes += chunk.byteLength - offset
    if (stdoutBytes > MAXIMUM_OUTPUT_BYTES) {
      return fail(new Error('Specification TypeScript worker output exceeded its limit.'))
    }
    if (offset < chunk.byteLength) stdout.push(chunk.subarray(offset))
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.byteLength
    if (stderrBytes > MAXIMUM_STDERR_BYTES) {
      return fail(new Error('Specification TypeScript worker diagnostics exceeded their limit.'))
    }
    stderr.push(chunk)
  })
  // A worker that exits early closes its input; the exit itself is the reported failure.
  child.stdin.on('error', () => undefined)
  child.on('error', (error) => fail(error))
  child.on('close', (code, signal) => {
    exit = signal ?? String(code ?? 'unknown status')
    if (failure) return
    if (pending || code !== 0 || stdoutBytes > 0) return fail(exitError())
    closing?.resolve()
    closing = undefined
  })

  return {
    get peakResidentBytes() {
      return peakResidentBytes
    },
    analyze(root, group) {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure)
        if (exit !== undefined) return reject(exitError())
        const timer = setTimeout(
          () => fail(new Error(`Specification TypeScript worker exceeded ${TIMEOUT_MS} ms.`)),
          TIMEOUT_MS,
        )
        pending = { resolve, reject, timer }
        child.stdin.write(`${JSON.stringify({ root, group })}\n`)
      })
    },
    close() {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure)
        closing = { resolve, reject }
        if (exit !== undefined) {
          closing = undefined
          return exit === '0' && stdoutBytes === 0 ? resolve() : reject(exitError())
        }
        child.stdin.end()
      })
    },
    kill() {
      if (exit === undefined && !child.killed) child.kill('SIGKILL')
    },
  }
}
