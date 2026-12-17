// Live test against a real model through the real DSH child. Gated: HUB_LIVE_DSH=1.
// Credentials (names only, never printed): DEEPSEEK_API_KEY -> DSH's own deepseek-official route;
// otherwise OPENROUTER_API_KEY -> DSH's llm-pi-ai `openrouter` route serving deepseek/deepseek-v4-flash.
// The fork must be built (DSH_FORK_ROOT or ~/programs/deepseek-harness).
import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventBody, ModelSelection } from '@hub/protocol'
import { DshDriver, type DshDriverOptions } from '../src/index.ts'

const FORK = process.env.DSH_FORK_ROOT ?? join(homedir(), 'programs', 'deepseek-harness')
const live = process.env.HUB_LIVE_DSH === '1'

function pickRoute(): { model: ModelSelection; opts: DshDriverOptions } | undefined {
  if (process.env.DEEPSEEK_API_KEY) return { model: { providerId: 'deepseek', model: 'deepseek-v4-flash' }, opts: {} }
  if (process.env.OPENROUTER_API_KEY) {
    return { model: { providerId: 'openrouter', model: 'deepseek/deepseek-v4-flash' }, opts: { piAiProviders: { openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' } } } }
  }
  return undefined
}

describe.skipIf(!live)('DshDriver live (HUB_LIVE_DSH=1)', () => {
  it('runs one tiny turn: "Reply with the word pong"', async () => {
    const route = pickRoute()
    if (!route) {
      console.warn('HUB_LIVE_DSH=1 but neither DEEPSEEK_API_KEY nor OPENROUTER_API_KEY is set; nothing to run')
      return
    }
    const dir = await mkdtemp(join(tmpdir(), 'dsh-live-'))
    const d = new DshDriver({ forkRoot: FORK, stateDir: join(dir, 'state'), sessionRoot: join(dir, 'sessions'), askTools: [], env: { DSH_HOME: join(dir, 'dsh-home') }, ...route.opts })
    try {
      expect(await d.available(), d.missing.join('; ')).toBe(true)
      const out: EventBody[] = []
      await d.runTurn({
        input: [{ type: 'text', text: 'Reply with the word pong' }], model: route.model, cwd: dir, createNative: true,
        sink: { emit: (b) => { out.push(b) }, requestPermission: async () => ({ allow: false, note: 'live test: no tools' }) },
        signal: AbortSignal.timeout(180_000),
      })
      const end = out.at(-1) as Extract<EventBody, { kind: 'turn_end' }>
      const text = out.flatMap((e) => (e.kind === 'message' && e.role === 'assistant' ? e.content : [])).filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('')
      console.log(`live DSH turn via ${route.model.providerId}/${route.model.model}: status=${end.status}${end.error ? ` error=${end.error}` : ''} text=${JSON.stringify(text.slice(0, 80))} usage=${JSON.stringify(end.usage ?? {})}`)
      expect(end).toMatchObject({ kind: 'turn_end', status: 'completed' })
      expect(text.toLowerCase()).toContain('pong')
    } finally {
      await d.close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 200_000)
})
