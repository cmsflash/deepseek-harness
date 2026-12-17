#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// Runs the TypeScript source directly. Several workspace packages use TypeScript that Node's strip-only mode
// rejects (parameter properties, `./x.js` specifiers for `x.ts`), so tsx's loader is registered when it is
// installed (it is a root devDependency); without it, only strip-only-clean packages load.
try { const { register } = await import('tsx/esm/api'); register() } catch {}
const { main } = await import('../src/hubd.ts')
main(process.argv.slice(2)).then((code) => process.exit(code ?? 0), (err) => { console.error(err?.message ?? err); process.exit(1) })
