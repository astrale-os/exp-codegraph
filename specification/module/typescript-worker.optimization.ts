import { createInterface } from 'node:readline'

import type { ModuleFileInventory } from './inventory.ts'

import { withOperationSnapshot } from '../../source/operation-snapshot.ts'
import {
  analyzeModuleTypeScriptIsolationGroup,
  withSharedModuleTypeScriptSources,
} from './typescript.ts'

// One lane is one coherent operation, as in-process analysis is: canonical paths and parsed sources
// are read once per lane. Each input line is one group; each output line is its result.
await withOperationSnapshot(() =>
  withSharedModuleTypeScriptSources(async () => {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line) continue
      const request = JSON.parse(line) as {
        readonly root: string
        readonly group: readonly ModuleFileInventory[]
      }
      const result = await analyzeModuleTypeScriptIsolationGroup(request.root, request.group)
      process.stdout.write(
        `${JSON.stringify({ ...result, peakResidentBytes: process.resourceUsage().maxRSS * 1_024 })}\n`,
      )
    }
  }),
)
