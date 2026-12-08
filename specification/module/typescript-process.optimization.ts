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
// More lanes mostly add kernel time: on kernel's 11 groups, four lanes saved about 2 s over two on an
// idle machine, but under load they were no faster and tripled the workers' system time.
const MAXIMUM_CONCURRENT_WORKERS = 2

export interface ModuleTypeScriptIsolationResult {
  readonly entries: readonly ModuleTypeScriptIsolationEntry[]
  readonly programs: number
  readonly workerPeakResidentBytes: number
  readonly workerResidentUpperBoundBytes: number
}

/**
 * Execute exact preplanned whole-corpus groups behind bounded compiler heaps. Each group still
 * owns one worker and one Program, so its entries do not depend on which groups run beside it.
 */
export async function analyzeModuleTypeScriptGroupsIsolated(
  root: string,
  groups: readonly (readonly ModuleFileInventory[])[],
  concurrency = moduleTypeScriptWorkerConcurrency(groups.length),
): Promise<ModuleTypeScriptIsolationResult> {
  const results: Awaited<ReturnType<typeof runWorker>>[] = []
  const failures = new Map<number, unknown>()
  let next = 0
  const lanes = Math.max(1, Math.min(concurrency, groups.length))
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      // Groups start in order and stop after any failure, so every group before a failed one has
      // started. Reporting the lowest failed group is then exactly the serial failure.
      while (next < groups.length && failures.size === 0) {
        const index = next++
        try {
          results[index] = await runWorker(root, [groups[index]!])
        } catch (error) {
          failures.set(index, error)
        }
      }
    }),
  )
  if (failures.size) throw failures.get(Math.min(...failures.keys()))
  const peaks = results.map((result) => result.peakResidentBytes)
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

/** Bound parallel compiler workers by groups, processors and a quarter of physical memory. */
export function moduleTypeScriptWorkerConcurrency(
  groups: number,
  processors = availableParallelism(),
  memoryBytes = totalmem(),
): number {
  const resident = Math.floor(memoryBytes / 4 / WORKER_RESIDENT_ALLOWANCE_BYTES)
  return Math.max(1, Math.min(groups, processors, resident, MAXIMUM_CONCURRENT_WORKERS))
}

function runWorker(
  root: string,
  groups: readonly (readonly ModuleFileInventory[])[],
): Promise<ModuleTypeScriptIsolationGroupResult & { readonly peakResidentBytes: number }> {
  return new Promise((resolvePromise, reject) => {
    const extension = extname(fileURLToPath(import.meta.url))
    const worker = fileURLToPath(
      new URL(`./typescript-worker.optimization${extension}`, import.meta.url),
    )
    const workerProcess = codegraphWorkerProcess(
      'specification-typescript',
      worker,
      MAXIMUM_OLD_SPACE_MIB,
    )
    const child = spawn(
      workerProcess.executable,
      workerProcess.arguments,
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    const finish = (error?: unknown, result?: ModuleTypeScriptIsolationGroupResult & { readonly peakResidentBytes: number }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolvePromise(result!)
    }
    const fail = (message: string) => {
      if (!child.killed) child.kill('SIGKILL')
      finish(new Error(message))
    }
    const timer = setTimeout(
      () => fail(`Specification TypeScript worker exceeded ${TIMEOUT_MS} ms.`),
      TIMEOUT_MS,
    )
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > MAXIMUM_OUTPUT_BYTES) return fail('Specification TypeScript worker output exceeded its limit.')
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength
      if (stderrBytes > MAXIMUM_STDERR_BYTES) return fail('Specification TypeScript worker diagnostics exceeded their limit.')
      stderr.push(chunk)
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code, signal) => {
      if (settled) return
      if (code !== 0) {
        return finish(new Error(
          `Specification TypeScript worker exited with ${signal ?? code ?? 'unknown status'}: ${Buffer.concat(stderr).toString('utf8').trim()}`,
        ))
      }
      try {
        const result = JSON.parse(Buffer.concat(stdout).toString('utf8')) as ModuleTypeScriptIsolationGroupResult
        const resource = JSON.parse(Buffer.concat(stderr).toString('utf8')) as {
          readonly peakResidentBytes: number
        }
        if (!Number.isSafeInteger(resource.peakResidentBytes) || resource.peakResidentBytes < 1) {
          throw new Error('Specification TypeScript worker resource report is invalid.')
        }
        finish(undefined, { ...result, peakResidentBytes: resource.peakResidentBytes })
      } catch (error) {
        finish(error)
      }
    })
    child.stdin.end(JSON.stringify({ root, groups }))
  })
}
