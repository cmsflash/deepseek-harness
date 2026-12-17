// Builds the plugin (Host only). esbuild comes from the Agent Hub workspace (pnpm store), so this folder needs no
// install of its own.
import { readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const here = new URL('.', import.meta.url).pathname
const store = join(here, '..', '..', 'node_modules', '.pnpm')
const dir = readdirSync(store).filter((d) => /^esbuild@\d/.test(d)).sort().pop()
if (!dir) throw new Error('esbuild not found in the Agent Hub workspace; run pnpm install there')
const { build } = await import(pathToFileURL(join(store, dir, 'node_modules', 'esbuild', 'lib', 'main.js')).href)

await rm(join(here, 'lib'), { recursive: true, force: true })

await build({
  absWorkingDir: here, entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', target: 'node22',
  outfile: 'lib/index.js', external: ['@deepseek-ai/*', 'cordis'],
})

console.log('[dsh-native-threads] built')
