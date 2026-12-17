// Types for hub-bridge.js (a plain-JS Cordis plugin loaded by the DSH child; see that file).
import type { Readable, Writable } from 'node:stream'

export const name: string
export const inject: string[]
export const SERVER_NAME: string
export const SERVER_VERSION: string
export const CAPABILITIES: string[]

export interface BridgeConfig {
  askTools?: string[] | 'all'
  llmModule?: string
  flushTimeoutMs?: number
  input?: Readable
  output?: Writable
  exit?: (code: number) => void
}

export function normalizeAskTools(v: unknown): 'all' | Set<string>

export class LineRpc {
  constructor(input: Readable, output: Writable)
  start(): void
  close(): void
  onRequest(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void
  notify(method: string, params?: object): void
  flush(): Promise<void>
}

export class HubBridge {
  constructor(ctx: any, rpc: { notify(method: string, params?: object): void }, config?: BridgeConfig)
  sessions: Map<string, { handle: any; route: { provider: string; model: string; maxTokens?: number } }>
  pending: Map<string, unknown>
  handle(method: string, params: Record<string, unknown>): Promise<any>
  gate(exec: any, next: () => Promise<any>): Promise<any>
  answer(req: any, next: () => Promise<any>): Promise<string>
  shutdown(): Promise<Record<string, never>>
}

export function apply(ctx: any, config?: BridgeConfig): void
