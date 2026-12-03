import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

interface Captures {
  readonly publicKey: string
  readonly output: string
  readonly pushes: readonly { readonly headers: Readonly<Record<string, string>>; readonly message: Record<string, unknown> }[]
}

it('sends a finished alert to a subscribed browser when a turn ends in the headless Loader composition', async () => {
  let captures: Captures | undefined
  const driver = resolve(import.meta.dirname, 'fixtures/driver.host.ts')
  const { stderr } = await runLoaderSmoke({
    label: 'web-push composition',
    tempDirPrefix: 'web-push-',
    binScript: driver,
    libBinScript: driver,
    configPath: resolve(import.meta.dirname, 'fixtures/web-push.patch.yml'),
    tsconfigPath: resolve(import.meta.dirname, '../../../../tsconfig.base.json'),
    inspect: async (cwd) => { captures = JSON.parse(await readFile(resolve(cwd, 'captures.json'), 'utf8')) as Captures },
  })
  expect(stderr).not.toContain('UNHANDLED')
  expect(captures?.output).toContain('the build passed')
  expect(captures?.pushes).toHaveLength(1)
  const [push] = captures?.pushes ?? []
  expect(push?.headers).toMatchObject({ 'content-encoding': 'aes128gcm', urgency: 'high', ttl: '86400' })
  expect(push?.headers.authorization).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${captures?.publicKey}$`))
  expect(push?.message).toMatchObject({ v: 1, type: 'show', silent: false, renotify: true, body: 'Done: the build passed.' })
  expect(push?.message.title).toMatch(/^Finished · /)
  expect(push?.message.tag).toBe(`dsh:${String(push?.message.sessionId)}`)
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
