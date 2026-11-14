/** The worker chunk's embeddability checks (§ the build's worker plugin). */

import { describe, expect, it } from 'vitest'
import { assertEmbeddableWorkerChunk } from '../src/worker-chunk.ts'

describe('the embedded worker chunk checks', () => {
  it('accepts a self-contained chunk that parses as a script', () => {
    expect(() => { assertEmbeddableWorkerChunk({ imports: [], code: '(function(){ return 1 })();' }) }).not.toThrow()
  })

  it('rejects a chunk that still imports a module', () => {
    expect(() => { assertEmbeddableWorkerChunk({ imports: ['node:module', 'node:path'], code: '0' }) })
      .toThrow(/must import nothing; imports node:module, node:path/u)
  })

  it('rejects a chunk that does not parse as a script, naming the position', () => {
    const code = 'before();\nclass Host {\n  @Remote listProviders() { return [] }\n}\n'
    expect(() => { assertEmbeddableWorkerChunk({ imports: [], code }) }).toThrow(
      /does not parse as a script: .*at \d+:\d+ near .*@Remote/u,
    )
  })
})
