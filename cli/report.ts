import type { Diagnostic } from '../source/diagnostic.ts'
import type { CliDiagnosticGroup } from './check-report.ts'

import { CLI_CHECK_LIMITS } from './limits.ts'

export interface CliOutput {
  out(message: string): void
  error(message: string): void
  /** Replace the current stdout line when attached to an interactive terminal. */
  update?(message: string): void
  /** Clear an interactive progress line before ordinary output. */
  clear?(): void
}

export function printDiagnostic(output: CliOutput, diagnostic: Diagnostic): void {
  const pointer = diagnostic.pointer ? ` ${terminalText(diagnostic.pointer)}` : ''
  output.error(
    `${terminalText(diagnostic.file)}:${diagnostic.line}:${diagnostic.column} [${terminalText(diagnostic.code)}]${pointer} ${terminalText(diagnostic.message)}`,
  )
}

/** Present one exact source cause and a bounded account of its additional projections. */
export function printDiagnosticGroup(output: CliOutput, group: CliDiagnosticGroup): void {
  const [firstPointer, ...additional] = group.pointers
  printDiagnostic(output, {
    code: group.code,
    message: group.message,
    file: group.file,
    line: group.line,
    column: group.column,
    ...(firstPointer === null || firstPointer === undefined ? {} : { pointer: firstPointer }),
  })
  if (!additional.length) return
  const shown = additional
    .slice(0, CLI_CHECK_LIMITS.maximumAdditionalTextProjectionPointers)
    .map((pointer) => terminalText(pointer ?? '<root>'))
  const remaining = additional.length - shown.length
  output.error(
    `  repeated in ${additional.length} additional projection${additional.length === 1 ? '' : 's'}: ${shown.join(', ')}${remaining ? ` (+${remaining} more)` : ''}`,
  )
}

export function terminalText(value: string): string {
  let result = ''
  for (const character of value) {
    const code = character.codePointAt(0)!
    const unsafe =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x61c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    result += unsafe
      ? code <= 0xff
        ? `\\x${code.toString(16).padStart(2, '0')}`
        : `\\u{${code.toString(16)}}`
      : character
  }
  return result
}

