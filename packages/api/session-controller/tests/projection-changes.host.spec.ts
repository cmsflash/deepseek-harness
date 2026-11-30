/**
 * The Host's record of observed projection changes: when a change can be
 * stated as a splice of the key's earlier value, and which keys a requester
 * that names the version it holds can keep.
 */

import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionLogLink, type SessionLogChain } from '@deepseek-ai/dsh-session-persistence'
import { ProjectionChanges } from '../src/projection-changes.ts'
import type { SessionChainLink, SessionProjectionBaseline } from '../src/types.ts'

const SESSION = SessionId('record-session')

/** The chain double's link at one seq; expectations never read the code under test. */
function testLink(seq: number): SessionChainLink {
  return `link-${String(seq)}` as SessionChainLink
}

/** A chain double that links seqs `0` through `length - 1`. */
function chainOf(length: number): SessionLogChain {
  return {
    length,
    linkAt: (seq: number) => (0 <= seq && seq < length ? SessionLogLink(testLink(seq)) : undefined),
  }
}

/** A whole block at `asOfSeq` over the three keys these cases record or leave unrecorded. */
function wholeBlock(asOfSeq: number): SessionProjectionBaseline {
  return {
    asOfSeq,
    link: testLink(asOfSeq),
    values: { early: ['a'], late: 'changed', unseen: 1 },
  }
}

describe('splices of observed array changes', () => {
  it('states an array change as the kept prefix and the elements that replace the rest', () => {
    const changes = new ProjectionChanges()
    expect(changes.observe(SESSION, 'outline', [{ turn: 1 }, { turn: 2 }], 4)).toBeUndefined()

    // Equal elements are compared by value: the second array shares no object with the first.
    expect(changes.observe(SESSION, 'outline', [{ turn: 1 }, { turn: 2, done: true }, { turn: 3 }], 9)).toEqual({
      base: 4, length: 2, start: 1, items: [{ turn: 2, done: true }, { turn: 3 }],
    })
    // The next splice changes the value the previous change produced, at that change's seq.
    expect(changes.observe(SESSION, 'outline', [{ turn: 1 }, { turn: 2, done: true }, { turn: 3 }, { turn: 4 }], 12))
      .toEqual({ base: 9, length: 3, start: 3, items: [{ turn: 4 }] })
  })

  it('states a shortened array as a splice with no items', () => {
    const changes = new ProjectionChanges()
    changes.observe(SESSION, 'outline', ['a', 'b', 'c'], 1)
    expect(changes.observe(SESSION, 'outline', ['a'], 2)).toEqual({ base: 1, length: 3, start: 1, items: [] })
  })

  it('states no splice when the arrays share no leading element', () => {
    const changes = new ProjectionChanges()
    changes.observe(SESSION, 'outline', ['a', 'b'], 1)
    expect(changes.observe(SESSION, 'outline', ['x', 'b'], 2)).toBeUndefined()
    // An empty earlier array has no element to keep.
    changes.observe(SESSION, 'empty', [], 3)
    expect(changes.observe(SESSION, 'empty', ['a'], 4)).toBeUndefined()
  })

  it('states no splice to or from a value that is not an array', () => {
    const changes = new ProjectionChanges()
    expect(changes.observe(SESSION, 'title', 'first', 1)).toBeUndefined()
    expect(changes.observe(SESSION, 'title', 'second', 2)).toBeUndefined()
    // An array after a non-array has no earlier array, and a non-array discards the recorded one.
    expect(changes.observe(SESSION, 'title', ['a'], 3)).toBeUndefined()
    expect(changes.observe(SESSION, 'title', null, 4)).toBeUndefined()
    expect(changes.observe(SESSION, 'title', ['a', 'b'], 5)).toBeUndefined()
    expect(changes.observe(SESSION, 'title', ['a', 'b', 'c'], 6)).toEqual({ base: 5, length: 2, start: 2, items: ['c'] })
  })

  it('records each Session and key separately', () => {
    const changes = new ProjectionChanges()
    const other = SessionId('other-session')
    changes.observe(SESSION, 'outline', ['a'], 1)
    expect(changes.observe(other, 'outline', ['a', 'b'], 2)).toBeUndefined()
    expect(changes.observe(SESSION, 'todos', ['a', 'b'], 3)).toBeUndefined()
    expect(changes.observe(SESSION, 'outline', ['a', 'b'], 4)).toEqual({ base: 1, length: 1, start: 1, items: ['b'] })
  })

  it('forgets a disposed Session, so its next array change is whole', () => {
    const changes = new ProjectionChanges()
    changes.observe(SESSION, 'outline', ['a'], 1)
    changes.forget(SESSION)
    expect(changes.observe(SESSION, 'outline', ['a', 'b'], 2)).toBeUndefined()
  })
})

describe('blocks relative to a held version', () => {
  /** `early` last changed at 2, `late` at 7, and `unseen` was never observed changing. */
  function recorded(): ProjectionChanges {
    const changes = new ProjectionChanges()
    changes.observe(SESSION, 'early', ['a'], 2)
    changes.observe(SESSION, 'late', 'changed', 7)
    return changes
  }

  it('retains every key when the version is at the block cut', () => {
    const block = wholeBlock(9)
    expect(new ProjectionChanges().relativeTo(SESSION, block, { asOfSeq: 9, link: testLink(9) }, chainOf(10))).toEqual({
      asOfSeq: 9, link: testLink(9), values: {}, retained: ['early', 'late', 'unseen'],
    })
  })

  it('retains below the cut only the keys whose recorded last change the version covers', () => {
    const block = wholeBlock(9)
    // 5 covers `early` (changed at 2) but not `late` (changed at 7); `unseen` has no record.
    expect(recorded().relativeTo(SESSION, block, { asOfSeq: 5, link: testLink(5) }, chainOf(10))).toEqual({
      asOfSeq: 9, link: testLink(9), values: { late: 'changed', unseen: 1 }, retained: ['early'],
    })
    // A version at the very seq of a key's last change holds that change.
    expect(recorded().relativeTo(SESSION, block, { asOfSeq: 7, link: testLink(7) }, chainOf(10)).retained)
      .toEqual(['early', 'late'])
  })

  it('returns the whole block when no key is retained', () => {
    const block = wholeBlock(9)
    // Every recorded change is after the version, and the Session of an unrecorded block has none.
    expect(recorded().relativeTo(SESSION, block, { asOfSeq: 1, link: testLink(1) }, chainOf(10))).toBe(block)
    expect(new ProjectionChanges().relativeTo(SESSION, block, { asOfSeq: 5, link: testLink(5) }, chainOf(10))).toBe(block)
    const empty: SessionProjectionBaseline = { asOfSeq: 9, values: {} }
    expect(recorded().relativeTo(SESSION, empty, { asOfSeq: 9, link: testLink(9) }, chainOf(10))).toBe(empty)
  })

  it('returns the whole block for a version the chain does not confirm', () => {
    const block = wholeBlock(9)
    const changes = recorded()
    // A different link at the held seq: the requester's values describe other stored bytes.
    expect(changes.relativeTo(SESSION, block, { asOfSeq: 9, link: testLink(8) }, chainOf(10))).toBe(block)
    // No chain, and a chain that does not cover the held seq.
    expect(changes.relativeTo(SESSION, block, { asOfSeq: 9, link: testLink(9) }, undefined)).toBe(block)
    expect(changes.relativeTo(SESSION, block, { asOfSeq: 9, link: testLink(9) }, chainOf(4))).toBe(block)
  })

  it('returns the whole block for a version past the block cut or at no event position', () => {
    const block = wholeBlock(9)
    const changes = recorded()
    expect(changes.relativeTo(SESSION, block, { asOfSeq: 12, link: testLink(12) }, chainOf(20))).toBe(block)
    // The wire types a held seq as any number; neither value reaches the chain.
    const chain: SessionLogChain = { length: 10, linkAt: () => { throw new Error('the chain was asked') } }
    expect(changes.relativeTo(SESSION, block, { asOfSeq: 2.5, link: testLink(2) }, chain)).toBe(block)
    expect(changes.relativeTo(SESSION, block, { asOfSeq: Number.NaN, link: testLink(2) }, chain)).toBe(block)
  })
})
