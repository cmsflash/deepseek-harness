/** Build-time acceptance checks for the local-copy worker's emitted chunk. */

import * as vm from 'node:vm'

/** One emitted JavaScript chunk of the embedded worker build. */
export interface WorkerChunk {
  /** External module specifiers the emitted chunk still references. */
  readonly imports: readonly string[]
  /** The chunk's emitted JavaScript. */
  readonly code: string
}

/**
 * Describe a syntax error against the chunk that produced it.
 * @param code the chunk code the script rejected.
 * @param error the rejection.
 * @returns the error message with roughly 200 characters around the reported position.
 */
function describePosition(code: string, error: SyntaxError): string {
  const frame = /:(\d+):(\d+)/.exec((error.stack ?? '').split('\n').slice(1).join('\n'))
  if (frame === null) return error.message
  const line = Number(frame[1])
  const column = Number(frame[2])
  let offset = 0
  const lines = code.split('\n')
  for (let index = 0; index < line - 1 && index < lines.length; index += 1) offset += (lines[index]?.length ?? 0) + 1
  const position = Math.min(code.length, offset + column - 1)
  return `${error.message} at ${line}:${column} near ${JSON.stringify(code.slice(Math.max(0, position - 100), position + 100))}`
}

/**
 * Accept one emitted worker chunk for embedding. The page spawns the worker
 * from a Blob URL as a classic script, so the chunk must parse standalone and
 * reference no external module; a `node:*` builtin or host library that snuck
 * into the worker graph otherwise surfaces only as a page-load SyntaxError or
 * ReferenceError after every other build gate has passed.
 * @param chunk the chunk the worker build generated.
 * @throws when the chunk still imports a module or does not parse as a script.
 */
export function assertEmbeddableWorkerChunk(chunk: WorkerChunk): void {
  if (chunk.imports.length > 0) {
    throw new Error(`local-copy worker chunk must import nothing; imports ${chunk.imports.join(', ')}`)
  }
  try {
    new vm.Script(chunk.code)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new Error(`local-copy worker chunk does not parse as a script: ${describePosition(chunk.code, error)}`, { cause: error })
  }
}
