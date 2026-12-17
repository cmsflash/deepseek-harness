// Map hub tool addresses ("m_mac/shell.exec") to provider-safe names ("m_mac__shell_exec") and back.
// Provider limits: ^[a-zA-Z0-9_-]{1,64}$ (Anthropic and OpenAI both).

export const MAX_TOOL_NAME = 64

function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

export function sanitizeToolName(addr: string): string {
  let s = addr.replace('/', '__').replace(/[^a-zA-Z0-9_-]/g, '_')
  if (!s) s = 'tool'
  if (s.length > MAX_TOOL_NAME) {
    const h = hash(addr)
    s = `${s.slice(0, MAX_TOOL_NAME - h.length - 1)}_${h}`
  }
  return s
}

// Bidirectional, collision-safe map built from a list of addresses.
export class ToolNameMap {
  private toSafe = new Map<string, string>()
  private toAddr = new Map<string, string>()

  constructor(addrs: Iterable<string> = []) {
    for (const a of addrs) this.add(a)
  }

  add(addr: string): string {
    const existing = this.toSafe.get(addr)
    if (existing) return existing
    let safe = sanitizeToolName(addr)
    if (this.toAddr.has(safe)) {
      for (let n = 2; ; n++) {
        const suf = `_${n}`
        const cand = safe.slice(0, MAX_TOOL_NAME - suf.length) + suf
        if (!this.toAddr.has(cand)) {
          safe = cand
          break
        }
      }
    }
    this.toSafe.set(addr, safe)
    this.toAddr.set(safe, addr)
    return safe
  }

  safe(addr: string): string | undefined {
    return this.toSafe.get(addr)
  }

  // Resolve a name the model emitted. Accepts the safe name or (leniently) the raw address.
  addr(name: string): string | undefined {
    return this.toAddr.get(name) ?? (this.toSafe.has(name) ? name : undefined)
  }
}
