/**
 * Versioned projection delivery, end to end: a thread's turn list reaches the
 * page as a splice of the list it holds while another thread is shown, and the
 * follow opening of the return leaves the list out because the page holds it.
 */
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

/** Enough turns that the whole turn list is tens of kilobytes on the wire. */
const BIG = createChatScrollFixture({ markerPrefix: 'DELTA', title: 'DELTA versioned session', turns: 240 })
const OTHER = createChatScrollFixture({ markerPrefix: 'ASIDE', title: 'ASIDE versioned session', turns: 6 })
const EARLY_PROMPT = 'DELTA_EARLY_PROMPT asked off screen'
const EARLY_ANSWER = 'DELTA_EARLY_ANSWER written while another thread was shown'
const LATE_PROMPT = 'DELTA_LATE_PROMPT asked off screen'
const LATE_ANSWER = 'DELTA_LATE_ANSWER written while another thread was shown'
/** A change of one turn's entry: a few hundred bytes, against the whole list's tens of kilobytes. */
const SPLICE_BYTES = 1_024

/** One `turnOutline` entry change of the big thread, with the bytes of its WebSocket message. */
interface OutlineFrame {
  /** `whole` for a whole-value entry, `splice` for an entry stating the kept prefix. */
  readonly kind: 'whole' | 'splice'
  readonly seq: number
  readonly bytes: number
  readonly start?: number
  readonly length?: number
  readonly items?: readonly unknown[]
}

/** One follow opening of the big thread: the version its request offered and the projections block it received. */
interface OutlineOpening {
  readonly type: string
  readonly offered: { readonly asOfSeq?: number; readonly link?: string } | undefined
  readonly asOfSeq: number | undefined
  readonly retained: readonly string[] | undefined
  readonly valueKeys: readonly string[]
  readonly bytes: number
}

async function openBySearch(page: Page, marker: string, assistantMarker: string): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(marker)
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  await expect.poll(() => results.count(), { timeout: 60_000 }).toBe(1)
  await results.click()
  await page.getByText(assistantMarker, { exact: false }).last().waitFor({ timeout: 30_000 })
}

describe('web e2e: versioned projection delivery', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let bigId: SessionId
  /** Whether the page asked the control stream for splices and partial blocks. */
  const controlDelta: boolean[] = []
  const outlineFrames: OutlineFrame[] = []
  const openings: OutlineOpening[] = []
  /** Follow streams of the big thread the page holds open. */
  const bigFollows = new Set<string>()
  let projectionReads = 0

  beforeAll(async () => {
    // Without recent views the main view holds a thread's only reference, so leaving it releases its follow.
    scaffold = await launchWebScaffold({
      extraOverlayPath: fileURLToPath(new URL('./no-recent-views.overlay.yml', import.meta.url)),
    })
    bigId = await seedSession(scaffold, BIG.log, 'projection-delta-big')
    await seedSession(scaffold, OTHER.log, 'projection-delta-other')
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    // A left thread stops following at once, so the return opens a new follow instead of keeping the old one.
    await page.addInitScript(() => { localStorage.setItem('dsh.localCopy', JSON.stringify({ warmFollowGraceMs: 1 })) })
    await page.routeWebSocket('**/api/remote.mux', (client) => {
      const server = client.connectToServer()
      const controls = new Set<string>()
      const offered = new Map<string, OutlineOpening['offered']>()
      client.onMessage((message) => {
        if (typeof message === 'string') {
          const frame = JSON.parse(message) as {
            readonly type?: string
            readonly streamId?: string
            readonly endpoint?: string
            readonly payload?: { readonly args?: { readonly request?: {
              readonly delta?: boolean
              readonly address?: { readonly sessionId?: string }
              readonly projections?: OutlineOpening['offered']
            } } }
          }
          const request = frame.payload?.args?.request
          if (frame.type === 'open' && frame.streamId !== undefined) {
            if (frame.endpoint === 'session/control') {
              controls.add(frame.streamId)
              controlDelta.push(request?.delta === true)
            }
            if (frame.endpoint === 'session/follow' && request?.address?.sessionId === bigId) {
              bigFollows.add(frame.streamId)
              offered.set(frame.streamId, request.projections)
            }
          }
          if ((frame.type === 'cancel' || frame.type === 'end') && frame.streamId !== undefined) bigFollows.delete(frame.streamId)
        }
        server.send(message)
      })
      server.onMessage((message) => {
        if (typeof message === 'string') {
          const frame = JSON.parse(message) as {
            readonly type?: string
            readonly streamId?: string
            readonly value?: {
              readonly type?: string
              readonly sessionId?: string
              readonly seq?: number
              readonly changes?: readonly {
                readonly key?: string
                readonly start?: number
                readonly length?: number
                readonly items?: readonly unknown[]
              }[]
              readonly projections?: {
                readonly asOfSeq?: number
                readonly retained?: readonly string[]
                readonly values?: Readonly<Record<string, unknown>>
              }
            }
          }
          const bytes = Buffer.byteLength(message)
          const value = frame.value
          if (frame.type === 'item' && frame.streamId !== undefined && value !== undefined) {
            if (controls.has(frame.streamId) && value.sessionId === bigId && value.type === 'projection'
              && value.seq !== undefined) {
              const entry = value.changes?.find(change => change?.key === 'turnOutline')
              if (entry !== undefined) {
                outlineFrames.push({
                  kind: entry.start === undefined ? 'whole' : 'splice',
                  seq: value.seq, bytes,
                  ...(entry.start === undefined ? {} : { start: entry.start }),
                  ...(entry.length === undefined ? {} : { length: entry.length }),
                  ...(entry.items === undefined ? {} : { items: entry.items }),
                })
              }
            }
            if (bigFollows.has(frame.streamId) && (value.type === 'snapshot' || value.type === 'resumed')) {
              openings.push({
                type: value.type,
                offered: offered.get(frame.streamId),
                asOfSeq: value.projections?.asOfSeq,
                retained: value.projections?.retained,
                valueKeys: Object.keys(value.projections?.values ?? {}),
                bytes,
              })
            }
          }
          if ((frame.type === 'end' || frame.type === 'error') && frame.streamId !== undefined) bigFollows.delete(frame.streamId)
        }
        client.send(message)
      })
    })
    await page.route('**/api/session/projections', (route) => {
      projectionReads += 1
      void route.continue()
    })
    await page.goto(scaffold.authenticatedUrl)
  })

  afterAll(async () => {
    if (page !== undefined) {
      await saveFailureShot(page, 'projection-delta')
      expect(tripwire.pageErrors).toEqual([])
    }
    await browser?.close()
    await scaffold?.close()
  })

  it('sends a turn appended off screen as a small splice and leaves the turn list out of the return opening', { retry: 0, timeout: 180_000 }, async () => {
    await openBySearch(page, BIG.markers.user(1), BIG.markers.assistant(BIG.turns))
    expect(controlDelta).toEqual([true])
    // The first opening has nothing to offer, so its block carries the whole turn list.
    const first = openings.at(-1)
    expect(first).toMatchObject({ offered: undefined })
    expect(first?.retained ?? []).not.toContain('turnOutline')
    expect(first?.valueKeys).toContain('turnOutline')
    expect(first?.bytes).toBeGreaterThan(20_000)
    const rail = page.getByRole('navigation', { name: 'Turn navigation' })
    await rail.getByRole('button', { name: `Jump to turn ${String(BIG.turns)}`, exact: true }).waitFor({ timeout: 15_000 })
    // The opening window holds only the newest turns; the turn list names the rest.
    await rail.locator('[class*="scroller"]').hover()
    await page.mouse.wheel(0, -BIG.turns * 10)
    await rail.getByRole('button', { name: 'Load and jump to turn 1', exact: true }).waitFor({ timeout: 15_000 })

    await openBySearch(page, OTHER.markers.user(1), OTHER.markers.assistant(OTHER.turns))
    await expect.poll(() => bigFollows.size, { timeout: 30_000 }).toBe(0)
    const framesBefore = outlineFrames.length
    const opened = openings.length
    const reads = projectionReads

    const session = scaffold.ctx.sessions.get(bigId)
    if (session === undefined) throw new Error('the opened thread has no live Session on the Host')
    const source = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
    const appendTurn = async (turn: number, prompt: string, answer: string): Promise<number> => {
      session.append('turn/start', { turn })
      session.append('step/start', { turn, step: 1 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: prompt }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        stream: [], turn, step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: answer }], source }),
        usage: { inputTokens: 2_100, outputTokens: 40 },
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn, step: 1 })
      const end = session.append('turn/end', { turn, reason: { kind: 'completed' } })
      await scaffold.ctx.sessions.flush(session)
      // The turn list changes at the turn's start, at its prompt and at its end.
      await expect.poll(() => outlineFrames.at(-1)?.seq, { timeout: 30_000 }).toBe(end.seq)
      return end.seq
    }
    const shape = (frame: OutlineFrame) => (
      { start: frame.start, length: frame.length, items: frame.items?.length })

    // The first change this Host process sees of the list goes whole: the Host splices only from a value it computed.
    const early = BIG.turns + 1
    await appendTurn(early, EARLY_PROMPT, EARLY_ANSWER)
    const earlyChanges = outlineFrames.slice(framesBefore)
    expect(earlyChanges.map(frame => frame.kind)).toEqual(['whole', 'splice', 'splice'])
    expect(earlyChanges[0]?.bytes).toBeGreaterThan(20_000)
    for (const change of earlyChanges.slice(1)) expect(change.bytes).toBeLessThan(SPLICE_BYTES)
    expect(earlyChanges.slice(1).map(shape)).toEqual([
      { start: BIG.turns, length: early, items: 1 },
      { start: BIG.turns, length: early, items: 1 },
    ])

    // Every later change goes as a splice: the next turn adds an entry after the held ones, then replaces only that entry.
    const turn = early + 1
    const framesBeforeLate = outlineFrames.length
    const endSeq = await appendTurn(turn, LATE_PROMPT, LATE_ANSWER)
    const changes = outlineFrames.slice(framesBeforeLate)
    expect(changes.map(frame => frame.kind)).toEqual(['splice', 'splice', 'splice'])
    for (const change of changes) expect(change.bytes).toBeLessThan(SPLICE_BYTES)
    expect(changes.map(shape)).toEqual([
      { start: early, length: early, items: 1 },
      { start: early, length: turn, items: 1 },
      { start: early, length: turn, items: 1 },
    ])
    expect(changes.at(-1)?.items).toEqual([expect.objectContaining({ turn, prompt: LATE_PROMPT, response: LATE_ANSWER })])

    await openBySearch(page, BIG.markers.user(1), LATE_ANSWER)
    await expect.poll(() => openings.length, { timeout: 30_000 }).toBeGreaterThan(opened)
    const returned = openings.at(-1)
    // The page offered the version the splices brought it to, so the Host has no value to send.
    expect(returned?.offered).toMatchObject({ asOfSeq: endSeq })
    expect(returned?.retained).toContain('turnOutline')
    expect(returned?.valueKeys).not.toContain('turnOutline')
    expect(returned?.bytes).toBeLessThan(first?.bytes ?? 0)

    // The rail still names every earlier turn, from the list the page kept, and its newest mark shows the new turn's previews.
    const mark = rail.getByRole('button', { name: `Jump to turn ${String(turn)}`, exact: true })
    await mark.waitFor({ timeout: 15_000 })
    await mark.focus()
    const tooltip = page.getByRole('tooltip')
    await expect.poll(() => tooltip.textContent(), { timeout: 15_000 }).toContain(LATE_PROMPT)
    expect(await tooltip.textContent()).toContain(LATE_ANSWER)
    await rail.locator('[class*="scroller"]').hover()
    await page.mouse.wheel(0, -turn * 10)
    const firstTurn = rail.getByRole('button', { name: 'Load and jump to turn 1', exact: true })
    await firstTurn.waitFor({ timeout: 15_000 })
    await firstTurn.focus()
    await expect.poll(() => tooltip.textContent(), { timeout: 15_000 }).toContain(BIG.markers.user(1))
    // No splice was refused: the page never had to read the thread's projections again.
    expect(projectionReads).toBe(reads)
    expect(tripwire.warnings).toEqual([])
  })
})
