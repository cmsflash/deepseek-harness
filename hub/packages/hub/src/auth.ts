// Round 3 had a pluggable AuthLayer here. Round 4 replaces it with HubServer (gate.ts), which implements contract [B]
// on packages/crypto + packages/auth directly. Cookie helpers stay importable from this path.
export { SESSION_COOKIE, readCookie, bearerOf } from './http-util.ts'
