#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// Runs the TypeScript source directly (Node >= 24 strips types). tsx's loader is registered when installed,
// for workspace packages that use TypeScript beyond strip-only mode.
try { const { register } = await import('tsx/esm/api'); register() } catch {}
const { main } = await import('../src/hubctl.ts')
main(process.argv.slice(2)).then((code) => process.exit(code ?? 0), (err) => { console.error(err?.message ?? err); process.exit(1) })
