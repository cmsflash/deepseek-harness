import { defineConfig } from 'vitest/config'
// The root vitest config only includes packages/* and apps/*, so deploy carries its own.
export default defineConfig({ test: { root: import.meta.dirname, include: ['test/**/*.test.ts'], testTimeout: 30000 } })
