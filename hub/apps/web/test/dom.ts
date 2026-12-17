// Minimal DOM for rendering Preact components under vitest (the workspace has no jsdom/happy-dom).
// Covers what Preact 11 touches (createElementNS, createTextNode, insertBefore, attributes, style, events)
// plus small query and event helpers for the tests.
import { options, render, type ComponentChild } from 'preact'

const XHTML = 'http://www.w3.org/1999/xhtml'
type Listener = (this: FElement, e: FEvent) => void

export class FNode {
  parentNode: FElement | null = null
  constructor(public nodeType: number, public ownerDocument: FDocument) {}
  get nextSibling(): FNode | null { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null }
  get previousSibling(): FNode | null { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) - 1] ?? null : null }
  remove() { this.parentNode?.removeChild(this) }
  get textContent(): string { return '' }
  set textContent(_v: string) { /* overridden */ }
}

export class FText extends FNode {
  constructor(public data: string, doc: FDocument) { super(3, doc) }
  get textContent(): string { return this.data }
  set textContent(v: string) { this.data = v }
}

export class FEvent {
  defaultPrevented = false
  cancelBubble = false
  target: FElement | null = null
  currentTarget: FElement | null = null
  constructor(public type: string, init: Record<string, unknown> = {}) { Object.assign(this, init) }
  preventDefault() { this.defaultPrevented = true }
  stopPropagation() { this.cancelBubble = true }
}

function makeStyle() {
  const s: Record<string, unknown> = { cssText: '' }
  s.setProperty = (k: string, v: string) => { s[k] = v }
  return s
}

export class FElement extends FNode {
  childNodes: FNode[] = []
  attrs = new Map<string, string>()
  style = makeStyle()
  value = ''
  checked = false
  private ls = new Map<string, Set<Listener>>()
  constructor(public localName: string, public namespaceURI: string, doc: FDocument) { super(1, doc) }
  get tagName() { return this.localName.toUpperCase() }
  get firstChild(): FNode | null { return this.childNodes[0] ?? null }
  get lastChild(): FNode | null { return this.childNodes[this.childNodes.length - 1] ?? null }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })) }
  setAttribute(n: string, v: unknown) { this.attrs.set(n, String(v)) }
  getAttribute(n: string) { return this.attrs.get(n) ?? null }
  hasAttribute(n: string) { return this.attrs.has(n) }
  removeAttribute(n: string) { this.attrs.delete(n) }
  insertBefore(node: FNode, ref: FNode | null) {
    node.parentNode?.removeChild(node)
    const i = ref ? this.childNodes.indexOf(ref) : -1
    if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node)
    node.parentNode = this
    return node
  }
  appendChild(node: FNode) { return this.insertBefore(node, null) }
  removeChild(node: FNode) {
    const i = this.childNodes.indexOf(node)
    if (i >= 0) this.childNodes.splice(i, 1)
    node.parentNode = null
    return node
  }
  addEventListener(type: string, fn: Listener) { let s = this.ls.get(type); if (!s) this.ls.set(type, s = new Set()); s.add(fn) }
  removeEventListener(type: string, fn: Listener) { this.ls.get(type)?.delete(fn) }
  dispatchEvent(ev: FEvent) {
    ev.target = this
    for (let el: FElement | null = this; el && !ev.cancelBubble; el = el.parentNode) {
      ev.currentTarget = el
      for (const fn of [...(el.ls.get(ev.type) ?? [])]) fn.call(el, ev)
    }
    return !ev.defaultPrevented
  }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { for (const c of [...this.childNodes]) this.removeChild(c); if (v) this.appendChild(new FText(v, this.ownerDocument)) }
  focus() {}
  blur() {}
  select() {}
  scrollIntoView() {}
}

export class FDocument {
  nodeType = 9
  createElementNS(ns: string | null, tag: string) { return new FElement(tag, ns ?? XHTML, this) }
  createElement(tag: string) { return this.createElementNS(XHTML, tag) }
  createTextNode(data: unknown) { return new FText(String(data), this) }
}

// effects run on the next macrotask instead of Preact's 35 ms rAF fallback
options.requestAnimationFrame = (cb) => { setTimeout(cb, 0) }

export function mount(vnode: ComponentChild) {
  const doc = new FDocument()
  const root = doc.createElement('div')
  render(vnode, root as unknown as Element)
  return { root, unmount: () => render(null, root as unknown as Element) }
}

// ---- queries ----
export function all(root: FElement, pred: (e: FElement) => boolean): FElement[] {
  const out: FElement[] = []
  const walk = (n: FNode) => { if (n instanceof FElement) { if (pred(n)) out.push(n); n.childNodes.forEach(walk) } }
  walk(root)
  return out
}
const matches = (s: string, t: string | RegExp) => (typeof t === 'string' ? s.trim() === t : t.test(s))
export function buttons(root: FElement, text: string | RegExp): FElement[] {
  return all(root, (e) => e.localName === 'button' && matches(e.textContent, text))
}
export function button(root: FElement, text: string | RegExp): FElement {
  const b = buttons(root, text)[0]
  if (!b) throw new Error(`no button ${text}; page: ${root.textContent.slice(0, 400)}`)
  return b
}
export function field(root: FElement, name: string): FElement {
  const f = all(root, (e) => ['input', 'textarea', 'select'].includes(e.localName) && e.getAttribute('name') === name)[0]
  if (!f) throw new Error(`no field ${name}; page: ${root.textContent.slice(0, 400)}`)
  return f
}
export const hasField = (root: FElement, name: string) => all(root, (e) => e.getAttribute('name') === name).length > 0
export const isDisabled = (e: FElement) => e.hasAttribute('disabled') && e.getAttribute('disabled') !== 'false'

// ---- events ----
export function type(el: FElement, value: string) { el.value = value; el.dispatchEvent(new FEvent('input')) }
export function check(el: FElement, on = true) { el.checked = on; el.dispatchEvent(new FEvent('change')) }
/** Click like a browser: nothing on disabled buttons; a submit button also submits its form. */
export function click(el: FElement) {
  if (isDisabled(el)) return
  const ok = el.dispatchEvent(new FEvent('click'))
  if (!ok || el.localName !== 'button' || (el.getAttribute('type') ?? 'submit') !== 'submit') return
  for (let p = el.parentNode; p; p = p.parentNode) if (p.localName === 'form') { p.dispatchEvent(new FEvent('submit')); return }
}
