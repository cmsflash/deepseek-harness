/**
 * A fullscreen right panel that shows a conversation, a side conversation or a Session dragged into the Sidebar,
 * offers that conversation's composer alone: the main composer docks beneath the panel only for other tabs.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SEED = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
const SIDECHAT = fileURLToPath(new URL('../../../packages/experimental/client-ui-sidechat', import.meta.url))
const TITLE = 'Release checklist'
const OTHER_TITLE = 'Deploy notes'
const PHONE = { width: 390, height: 844 } as const
const DESKTOP = { width: 1600, height: 900 } as const

/** Where each composer seat on the page can take input, and what the fullscreen panel leaves for the main one. */
interface ComposerReading {
  /** One sorted entry per composer seat a pointer at its centre reaches: `chat` inside a Sidebar chat tab, else `main`. */
  readonly reachable: readonly ('chat' | 'main')[]
  readonly mainDocks: boolean
  readonly mainComposerHeight: string
  /** Whether the fullscreen panel reaches the viewport's bottom edge. */
  readonly panelReachesBottom: boolean
}

async function readComposers(page: Page): Promise<ComposerReading> {
  return page.evaluate(() => {
    const reachable = [...document.querySelectorAll<HTMLElement>('[data-composer-seat]')].flatMap((seat) => {
      const box = seat.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) return []
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      if (hit === null || !seat.contains(hit)) return []
      return [seat.closest('[data-sidebar-chat]') === null ? 'main' as const : 'chat' as const]
    }).sort()
    const main = [...document.querySelectorAll('[data-conversation-content]')].find(body => body.closest('[data-sidebar-chat]') === null)
    const panel = document.querySelector('[data-sidebar-right-panel="fullscreen"]')
    return {
      reachable,
      mainDocks: main?.hasAttribute('data-composer-docks') === true,
      mainComposerHeight: document.documentElement.style.getPropertyValue('--dsh-main-composer-height'),
      panelReachesBottom: panel !== null && Math.round(panel.getBoundingClientRect().bottom) === window.innerHeight,
    }
  })
}

/** Click the centre of the only composer a pointer reaches, as a user would, and send a model-free `/side`. */
async function sendSideFromVisibleComposer(page: Page): Promise<void> {
  const point = await page.evaluate(() => {
    const seat = [...document.querySelectorAll<HTMLElement>('[data-sidebar-chat] [data-composer-input]')]
      .find(input => input.getBoundingClientRect().height > 0)
    if (seat === undefined) throw new Error('no laid-out Sidebar chat composer')
    const box = seat.getBoundingClientRect()
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
  })
  await page.mouse.click(point.x, point.y)
  await page.keyboard.type('/side')
  await page.keyboard.press('Enter')
}

describe('web e2e: composers beside a fullscreen Sidebar chat', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let mainId: SessionId

  const sideChildren = async (parent: SessionId): Promise<SessionId[]> =>
    (await scaffold.ctx.sessionController.list({}, new AbortController().signal)).items
      .filter(item => item.origin === 'side' && item.parentSessionId === parent)
      .map(item => item.sessionId)

  beforeAll(async () => {
    // No replay fixture: `/side` forks without a model call, so a stray stream fails loud.
    scaffold = await launchWebScaffold({ profile: { packages: [{ dir: SIDECHAT, enabled: true }] } })
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    const seed = await readFile(SEED, 'utf8')
    mainId = await seedSession(scaffold, seed, 'fullscreen-main')
    await workspace.attachSession(mainId)
    await scaffold.ctx.sessionController.rename({ sessionId: mainId, title: TITLE })
    const otherId = await seedSession(scaffold, seed, 'fullscreen-other', undefined, { createdAt: 1 })
    await workspace.attachSession(otherId)
    await scaffold.ctx.sessionController.rename({ sessionId: otherId, title: OTHER_TITLE })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await page.setViewportSize(DESKTOP)
    tripwire = watchConsole(page)
    await page.addInitScript((sessionId) => {
      localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
    }, mainId)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('offers only the side conversation composer in fullscreen, and sends from it to the side conversation', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-fullscreen-sidechat'))
    const mainEditable = page.locator('[data-composer-input]:not([data-sidebar-chat] [data-composer-input])')
      .and(page.locator('[contenteditable="true"]'))
    const frame = page.locator('[data-rightbar-fullscreen]')
    const panel = page.locator('[data-rightbar-col] [data-sidebar-right-panel]')
    await mainEditable.waitFor()
    await mainEditable.fill('/side')
    await mainEditable.press('Enter')
    await page.locator('[data-sidechat][data-sidebar-chat] [data-composer-input]').waitFor()
    await expect.poll(() => sideChildren(mainId), { timeout: 10_000 }).toHaveLength(1)
    const [sideId] = await sideChildren(mainId)
    await expect.poll(async () => (await readComposers(page)).reachable).toEqual(['chat', 'main'])

    await page.locator('[data-rightbar-col] [data-sidebar-right-mode="fullscreen"]').click()
    await frame.waitFor()
    await expect.poll(() => panel.getAttribute('data-sidebar-right-panel')).toBe('fullscreen')
    await expect.poll(() => readComposers(page), { timeout: 10_000 }).toEqual({
      reachable: ['chat'], mainDocks: false, mainComposerHeight: '', panelReachesBottom: true,
    })

    await sendSideFromVisibleComposer(page)
    await expect.poll(() => sideChildren(sideId!), { timeout: 10_000 }).toHaveLength(1)
    expect(await sideChildren(mainId)).toEqual([sideId])
    await expect.poll(async () => (await readComposers(page)).reachable).toEqual(['chat'])

    // A page without its own composer still gets the main composer docked beneath it.
    await page.getByRole('button', { name: 'New tab', exact: true }).first().click()
    await expect.poll(() => readComposers(page), { timeout: 10_000 }).toMatchObject({
      reachable: ['main'], mainDocks: true, panelReachesBottom: false,
    })
    expect((await readComposers(page)).mainComposerHeight).not.toBe('')

    await page.locator('[data-rightbar-col] [data-sidebar-right-mode="push"]').click()
    await expect.poll(() => frame.count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('offers only the side conversation composer at a phone width', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-fullscreen-sidechat-phone'))
    const sideTab = page.getByRole('tab', { name: `${TITLE} (1)` })
    await sideTab.click()
    await page.setViewportSize(PHONE)
    await expect.poll(() => page.locator('[data-phone-view]').count(), { timeout: 15_000 }).toBe(1)
    await expect.poll(() => page.locator('[data-rightbar-col] [data-sidebar-right-panel]').getAttribute('data-sidebar-right-panel'),
      { timeout: 10_000 }).toBe('fullscreen')
    await expect.poll(() => readComposers(page), { timeout: 10_000 }).toEqual({
      reachable: ['chat'], mainDocks: false, mainComposerHeight: '', panelReachesBottom: true,
    })
    const [sideId] = await sideChildren(mainId)
    const before = await sideChildren(sideId!)
    await sendSideFromVisibleComposer(page)
    await expect.poll(async () => (await sideChildren(sideId!)).length, { timeout: 10_000 }).toBe(before.length + 1)
    expect(await sideChildren(mainId)).toEqual([sideId])
    await page.setViewportSize(DESKTOP)
    await expect.poll(() => page.locator('[data-phone-view]').count(), { timeout: 15_000 }).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('offers only the dragged Session composer in fullscreen', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-fullscreen-session-chat'))
    const row = page.getByRole('treeitem').filter({ has: page.getByText(OTHER_TITLE, { exact: true }) })
    await row.waitFor()
    await row.dragTo(page.locator('body'), { targetPosition: { x: DESKTOP.width - 200, y: DESKTOP.height / 2 } })
    const chat = page.locator('[data-sidebar-chat]:not([data-sidechat])')
    await chat.locator('[data-composer-input]').waitFor({ timeout: 15_000 })
    const mode = page.locator('[data-rightbar-col] [data-sidebar-right-mode="fullscreen"]')
    if (await page.locator('[data-rightbar-fullscreen]').count() === 0) await mode.click()
    await expect.poll(() => readComposers(page), { timeout: 10_000 }).toEqual({
      reachable: ['chat'], mainDocks: false, mainComposerHeight: '', panelReachesBottom: true,
    })
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)
})
