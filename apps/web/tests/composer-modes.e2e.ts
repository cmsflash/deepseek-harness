/** The selected-view composer-mode seam, tested without the Decisions package in the composition. */
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

interface FixtureComposerModes {
  dispose(): void
  replace(version: number): void
}

declare global {
  interface Window { __fixtureComposerModes: FixtureComposerModes }
}

const FIXTURE_PLUGIN = fileURLToPath(new URL('./fixtures/plugins/fixture-composer-modes', import.meta.url))
const SIDECHAT = fileURLToPath(new URL('../../../packages/experimental/client-ui-sidechat', import.meta.url))
const FIXTURE = createChatScrollFixture({ markerPrefix: 'COMPOSER_MODES', title: 'COMPOSER_MODES composer fixture', turns: 1 })
const SEED_ID = 'composer-modes-web-e2e'
const CHAT = 'Message or run a task, / commands, @ files or sessions'

async function openSeededSession(page: Page): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(FIXTURE.markers.user(1))
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  const deadline = Date.now() + 60_000
  while (await results.count() !== 1) {
    if (Date.now() > deadline) throw new Error('the seeded session never appeared in the search results')
    await page.waitForTimeout(200)
  }
  await results.click()
}

describe('web e2e: composer modes fixture', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ profile: { packages: [
      { dir: FIXTURE_PLUGIN, enabled: true }, { dir: SIDECHAT, enabled: true },
    ] } })
    await seedSession(scaffold, FIXTURE.log, SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser, 900)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('selects the fixture composer, keeps drafts apart, and applies both send outcomes', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-composer-mode'))
    const errors = watchConsole(page)
    const chatCard = (await page.locator('[data-composer-card]').boundingBox())!
    await page.getByRole('textbox', { name: CHAT, exact: true }).fill('Chat draft')
    await page.getByRole('tab', { name: 'Fixture view', exact: true }).click()
    const root = page.locator('[data-composer-mode="fixture-composer"]')
    const input = root.getByRole('textbox', { name: 'Fixture composer', exact: true })
    await input.waitFor()
    expect(await root.locator('[data-composer-card]').boundingBox()).toEqual(chatCard)
    expect(await root.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(['Send message'])
    await input.fill('sent')
    await input.press('Enter')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fixtureComposerSend)).toBe(JSON.stringify({
      sessionId: SEED_ID, text: 'sent', outcome: 'sent', version: 1,
    }))
    expect(await input.textContent()).toBe('')
    await input.fill('failed')
    await root.getByRole('button', { name: 'Send message', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'Fixture send failed' }).waitFor()
    expect(await input.textContent()).toBe('failed')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fixtureComposerSend)).toBe(JSON.stringify({
      sessionId: SEED_ID, text: 'failed', outcome: 'failed', version: 1,
    }))
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    expect(await page.getByRole('textbox', { name: CHAT, exact: true }).textContent()).toBe('Chat draft')
    expect(await page.locator('[data-composer-card] button').count()).toBeGreaterThan(1)
    await page.getByRole('tab', { name: 'Fixture view', exact: true }).click()
    expect(await input.textContent()).toBe('failed')
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    expect(errors.pageErrors).toEqual([])

    await page.getByRole('tab', { name: 'Fixture view', exact: true }).click()
    await input.fill('replacement')
    await page.evaluate(() => { window.__fixtureComposerModes.dispose() })
    await root.waitFor({ state: 'detached' })
    await page.getByRole('textbox', { name: CHAT, exact: true }).waitFor()
    await page.evaluate(() => { window.__fixtureComposerModes.replace(2) })
    const replacement = root.getByRole('textbox', { name: 'Fixture composer', exact: true })
    await replacement.waitFor()
    expect(await replacement.textContent()).toBe('replacement')
    await replacement.press('Enter')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fixtureComposerSend)).toBe(JSON.stringify({
      sessionId: SEED_ID, text: 'replacement', outcome: 'sent', version: 2,
    }))
  })

  it('reuses the resident composer with session controls and a separate draft', async () => {
    const errors = watchConsole(page)
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    const chat = page.locator('[data-composer-input]:not([data-sidebar-chat] [data-composer-input])')
    await chat.fill('Chat draft')
    const chatCard = (await chat.locator('xpath=ancestor::div[@data-composer-card][1]').boundingBox())!
    await page.getByRole('tab', { name: 'Fixture resident', exact: true }).click()
    const root = page.locator('[data-composer-mode="fixture-resident"]')
    const input = root.getByRole('textbox', { name: 'Fixture resident', exact: true })
    await input.waitFor()
    expect(await root.locator('[data-composer-card]').boundingBox()).toEqual(chatCard)
    expect(await root.locator('[data-slot="conversation.input.model"]').count()).toBe(1)
    expect(await root.locator('[data-slot="conversation.input.permission"]').count()).toBe(1)
    expect(await root.locator('[data-slot="conversation.input.plan"]').count()).toBe(1)
    expect(await root.locator('[data-composer-file-input]').count()).toBe(0)
    await input.fill('resident question')
    await input.press('Enter')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fixtureResidentSend)).toBe(JSON.stringify({
      sessionId: SEED_ID, text: 'resident question', outcome: 'sent',
    }))
    expect(await input.textContent()).toBe('')
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    expect(await chat.textContent()).toBe('Chat draft')
    expect(errors.pageErrors).toEqual([])
  })

  it('does not elect a mode in an embedded conversation', async () => {
    const errors = watchConsole(page)
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    const mainEditable = page.locator('[data-composer-input]:not([data-sidebar-chat] [data-composer-input])')
      .and(page.locator('[contenteditable="true"]'))
    await mainEditable.fill('/side')
    await mainEditable.press('Enter')
    const embedded = page.locator('[data-sidebar-chat]')
    await embedded.locator('[data-composer-input]').waitFor()
    expect(await embedded.locator('[data-composer-mode]').count()).toBe(0)
    expect(await embedded.getByRole('textbox', { name: CHAT, exact: true }).count()).toBe(1)
    await page.getByRole('tab', { name: 'Fixture resident', exact: true }).click()
    await page.locator('[data-composer-mode="fixture-resident"]').waitFor()
    expect(await embedded.locator('[data-composer-mode]').count()).toBe(0)
    expect(await embedded.getByRole('textbox', { name: CHAT, exact: true }).count()).toBe(1)
    await page.getByRole('button', { name: 'Collapse right sidebar', exact: true }).click()
    expect(errors.pageErrors).toEqual([])
  })

  it('keeps the same composer card at 390 px touch and removes every chat-only control', async () => {
    const context = await browser.newContext({
      storageState: await page.context().storageState(), viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    })
    try {
      const phone = await context.newPage()
      onTestFailed(() => saveFailureShot(phone, 'web-e2e-composer-mode-390'))
      const errors = watchConsole(phone)
      await phone.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await openSeededSession(phone)
      const preview = phone.getByRole('button', { name: 'Continue', exact: true })
      if (await preview.count()) await preview.first().tap()
      await phone.locator('[data-conversation-tabs]').waitFor({ timeout: 30_000 })
      await phone.getByRole('tab', { name: 'Chat', exact: true }).tap()
      const baseline = (await phone.getByRole('textbox', { name: CHAT, exact: true })
        .locator('xpath=ancestor-or-self::div[@data-composer-card][1]').boundingBox())!
      const fixtureTab = phone.getByRole('tab', { name: 'Fixture view', exact: true })
      if (await fixtureTab.isVisible()) await fixtureTab.tap()
      else {
        await phone.getByRole('button', { name: 'More conversation views' }).tap()
        await phone.getByRole('menuitem', { name: 'Fixture view', exact: true }).tap()
      }
      const root = phone.locator('[data-composer-mode="fixture-composer"]')
      await root.getByRole('textbox', { name: 'Fixture composer', exact: true }).waitFor()
      expect(await root.locator('[data-composer-card]').boundingBox()).toEqual(baseline)
      expect(await root.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(['Send message'])
      expect(await root.locator('[data-composer-file-input]').count()).toBe(0)
      expect(await phone.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
      expect(errors.pageErrors).toEqual([])
    } finally {
      await context.close()
    }
  })
})
