// @vitest-environment jsdom
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { render, cleanup } from '@testing-library/react'
import { $getRoot, $isTextNode, PASTE_COMMAND } from 'lexical'
import { createUserTextFixture } from './user-text-component-fixture.client.tsx'
import { registerComposerKeymap } from '../src/client/input/editor/keymap.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { CommandContribution, CommandUiContract } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ISession, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import * as messageQuotes from '@deepseek-ai/dsh-message-quotes/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  SlotTestRuntime, stubConfigForm, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionBehaviorOverrides } from '@deepseek-ai/dsh-client-test-runtime'
import {
  apply, inject, type ComposerBarInjected, type ComposerChainProps, type ComposerMode, type ConversationInjected,
  type ConversationShellInjected,
  type ConversationSessionHeaderInjected, type ConversationSessionInjected, type ViewTab,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { createConversationStore } from '../src/client/stores.ts'
import { ModeComposer, type ModeComposerInjected } from '../src/client/skeleton/ModeComposer.tsx'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { InboxWireState } from '@deepseek-ai/dsh-agent/types'
import { continuationTurn } from './continuation-fixture.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'quote-probe': { kind: 'single'; scope: 'session' }
  }
}

usePinnedBrowserLanguages('zh-CN')

type ModeInject = (sessionId: SessionId) => ModeComposerInjected

/** The mode composer's chain entry injects per Session; the registry stores every inject under one erased signature. */
function isModeInject(inject: unknown): inject is ModeInject {
  return typeof inject === 'function'
}

function modeInject(entry: { readonly inject?: unknown }): ModeInject {
  if (!isModeInject(entry.inject)) throw new Error('the mode composer entry has no inject')
  return entry.inject
}

const ROOT = 'root-1' as SessionId

type ConversationInstance = ReturnType<ReturnType<typeof createConversationStore>['create']>
type ConversationActions = ConversationInstance['actions']

function sessionFakeFor() {
  return {
    loadOlder: vi.fn<ISession['loadOlder']>(() => Promise.resolve()),
    prompt: vi.fn<ISession['prompt']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
    cancel: vi.fn<ISession['cancel']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
  } satisfies SessionBehaviorOverrides
}

async function bench(renderQuote = false) {
  const runtime = await SlotTestRuntime.create()
  const rootUpload = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: {
      receiptId: 'root-receipt' as never,
      file: { attachmentId: 'root-file' as never, name: 'draft.pdf', bytes: 1 },
    },
  }))
  const uploads = new Map<SessionId, (...args: unknown[]) => Promise<unknown>>([[ROOT, rootUpload]])
  runtime.fileUpload.upload = (sessionId: SessionId, ...args: unknown[]) => {
    const upload = uploads.get(sessionId)
    if (upload === undefined) throw new Error('test file upload has no Session fixture')
    return upload(...args)
  }
  const developerTools = createSnapshotStore(true)
  runtime.ctx.provide('configForms', {
    developerTools: {
      enabled: developerTools,
      setEnabled: async (enabled: boolean) => { developerTools.set(enabled) },
    },
    get: () => stubConfigForm().scope,
  } as never)
  const connectWorkspace = vi.fn(async () => ROOT)
  const references = new Map<SessionId, SessionReference>()
  const opened = vi.fn<(id: SessionId) => void>()
  let mainReference: SessionReference | undefined
  const replaceMain = (id: SessionId, beforeOpen?: (id: SessionId) => void): void => {
    const next = runtime.sessions.retain(id, { source: 'mainView', facets: { conversation: true } })
    try {
      beforeOpen?.(id)
    } catch (error: unknown) {
      next.release()
      throw error
    }
    mainReference?.release()
    mainReference = next
    opened(id)
  }
  const openSession = vi.fn((id: SessionId) => { replaceMain(id) })
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      const id = await connectWorkspace()
      replaceMain(id, beforeOpen)
    },
    openSession,
  } as never)
  const sessionFake = sessionFakeFor()
  await runtime.sessions.add({
    id: ROOT,
    summary: { title: 'R', displayTitle: 'R', cwd: '/proj' },
    session: sessionFake,
  })
  const rootReference = runtime.sessions.retain(ROOT)
  references.set(ROOT, rootReference)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.root.declare({
    'main': { kind: 'keyed', scope: 'root' },
    'quote-probe': { kind: 'single', scope: 'session' },
  }, ({ renderFactorySlot, SessionProvider }) => renderQuote ? (
    <SessionProvider session={rootReference}>
      {renderFactorySlot('conversation.user.text', { text: '> @literal /review', facts: {} })}
    </SessionProvider>
  ) : null)

  const feature = await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  if (renderQuote) await runtime.mount(messageQuotes)
  runtime.renderRoot()
  const entryOf = (key: 'main.conversation' | 'conversation.session' | 'conversation.session.header' | 'conversation.composer.bar') =>
    runtime.slots.entries(key)[0]!
  const conversationApi = (id: SessionId) => {
    const entry = entryOf('conversation.session')
    const instance = runtime.storeOf('conversation.session', references.get(id)) as ConversationInstance
    const injected = (entry.inject as unknown as (
      sessionId: SessionId,
      actions: ConversationActions,
    ) => ConversationSessionInjected)(id, instance.actions)
    return { instance, injected }
  }
  const residentApi = (id: SessionId | undefined) => {
    const definition = runtime.factoryOf('conversation.content')
    return (definition.inject as unknown as (
      sessionId: SessionId | undefined,
    ) => ConversationInjected)(id)
  }
  /** Pick a Workspace as the main occurrence does: the shell opens it and adopts the draft of the Session shown. */
  const selectWorkspace = (id: SessionId | undefined, workspaceId: WorkspaceId): Promise<void> => {
    const shell = runtime.slots.spec('main.conversation') as { inject: ConversationShellInjected }
    return shell.inject.openWorkspace(workspaceId, residentApi(id).moveDraft)
  }
  const headerApi = (id: SessionId) => {
    const entry = entryOf('conversation.session.header')
    const instance = runtime.storeOf('conversation.session.header', references.get(id)) as ConversationInstance
    const injected = (entry.inject as unknown as (
      sessionId: SessionId,
      actions: ConversationActions,
    ) => ConversationSessionHeaderInjected)(id, instance.actions)
    return { instance, injected }
  }
  const composerApi = (id: SessionId | undefined) => {
    const entry = entryOf('conversation.composer.bar')
    return (entry.inject as unknown as (sessionId: SessionId | undefined) => ComposerBarInjected)(id)
  }
  const inputApi = (id: SessionId) => {
    const input = runtime.ctx.conversation.input.for(runtime.sessions.scope(id)!)
    return { state: input.state, actions: input }
  }
  const viewSource = (id: SessionId): ObservableSnapshot<readonly ViewTab[]> =>
    conversationApi(id).injected.hooks.conversationViews
  return {
    runtime, feature, slots: runtime.slots, entryOf, conversationApi, headerApi, residentApi, composerApi, selectWorkspace,
    inputApi, viewSource, sessionFake, connectWorkspace, rootUpload, uploads, rootReference, references, opened,
  }
}

describe('Conversation inject API', () => {
  it.each(['zh', 'en'])('submits empty continuation input in the %s locale', async (locale) => {
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    await b.runtime.sessions.replaceEvents(ROOT, continuationTurn({ kind: 'error', error: { code: 'SERVER', message: 'busy' } }))
    await b.runtime.sessions.setProjection(ROOT, 'conversationContinuation', SessionSeq(5))
    const composer = b.composerApi(ROOT)
    b.runtime.ctx.locale.setLocale(locale)
    const pending = Promise.withResolvers<Awaited<ReturnType<ISession['prompt']>>>()
    onTestFinished(() => { pending.resolve({ ok: true, value: { accepted: true } }) })
    b.sessionFake.prompt.mockImplementationOnce(() => pending.promise)
    composer.retry!(SessionSeq(5))
    composer.retry!(SessionSeq(5))
    expect(composer.keyboard!.snapshot.phase).toBe('sending')
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledOnce() })
    expect(b.sessionFake.prompt.mock.calls[0]?.[0]).toEqual([])
    expect(b.sessionFake.prompt.mock.calls[0]?.[1]).toBe('queue')
    pending.resolve({ ok: true, value: { accepted: true } })
    await vi.waitFor(() => { expect(composer.keyboard!.snapshot.phase).toBe('plain') })
    expect(composer.keyboard!.snapshot.draft).toBe('')
  })

  it('rechecks the addressed failure, draft, and live activity before continuing', async () => {
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    await b.runtime.sessions.replaceEvents(ROOT, continuationTurn({ kind: 'error', error: { code: 'TIMEOUT', message: 'timeout' } }))
    await b.runtime.sessions.setProjection(ROOT, 'conversationContinuation', SessionSeq(5))
    const composer = b.composerApi(ROOT)
    const input = b.inputApi(ROOT)
    composer.retry!(SessionSeq(1))
    input.actions.setDraft('Keep my new instruction')
    composer.retry!(SessionSeq(5))
    expect(input.state.getSnapshot().draft).toBe('Keep my new instruction')
    input.actions.setDraft('')
    await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.running = true })
    composer.retry!(SessionSeq(5))
    await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.running = false })
    await b.runtime.sessions.appendEvent(ROOT, {
      type: 'event', event: { type: 'turn/start', seq: SessionSeq(6), time: 1, data: { turn: 2 } },
    })
    await b.runtime.sessions.setProjection(ROOT, 'conversationContinuation', null)
    composer.retry!(SessionSeq(5))
    expect(input.state.getSnapshot().draft).toBe('')
    expect(b.sessionFake.prompt).not.toHaveBeenCalled()
  })

  it('keeps continuation available with injected mode context but excludes pending human steering', async () => {
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    await b.runtime.sessions.setProjection(ROOT, 'conversationContinuation', SessionSeq(5))
    const composer = b.composerApi(ROOT)
    const context = { id: 'context', role: 'user', content: [{ type: 'text', text: 'approval policy context' }], source: { kind: 'user-approval' } }
    const inbox: InboxWireState = { 'next-turn': [], 'next-step': [context] }
    await b.runtime.sessions.setProjection(ROOT, 'inbox', inbox)
    const user = createUserMessage({ content: [{ type: 'text', text: 'new instruction' }], source: { kind: 'user' } })
    await b.runtime.sessions.setProjection(ROOT, 'inbox', { ...inbox, 'next-step': [context, user] })
    composer.retry!(SessionSeq(5))
    expect(b.sessionFake.prompt).not.toHaveBeenCalled()
    await b.runtime.sessions.setProjection(ROOT, 'inbox', inbox)
    composer.retry!(SessionSeq(5))
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledOnce() })
    expect(b.sessionFake.prompt.mock.calls[0]?.[0]).toEqual([])
  })

  it.each(['next-turn', 'pending', 'block', 'attachment', 'subagent', 'removed', 'closed'] as const)(
    'rejects a stale continuation click after %s changes', async (condition) => {
      const b = await bench()
      onTestFinished(() => b.runtime.dispose())
      await b.runtime.sessions.setProjection(ROOT, 'conversationContinuation', SessionSeq(5))
      const composer = b.composerApi(ROOT)
      switch (condition) {
        case 'pending':
          await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.pendingSubmissions = [{ requestId: 'pending' as SessionRequestId, placement: 'transcript', time: 0, text: 'newer message', attachments: [] }] })
          break
        case 'next-turn':
          await b.runtime.sessions.setProjection(ROOT, 'inbox', { 'next-turn': [createUserMessage({ content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } })], 'next-step': [] })
          break
        case 'block':
          b.runtime.ctx.conversation.blocks.set(ROOT, { reason: 'Choose a model' })
          break
        case 'attachment':
          expect(composer.addFiles?.([new File([Uint8Array.of(1)], 'draft.pdf', { type: 'application/pdf' })])).toBeNull()
          break
        case 'subagent':
          await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.subagent = { address: { parentSessionId: ROOT, childSessionId: ROOT, mode: 'continuable' } } })
          break
        case 'removed':
          await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.removed = true })
          break
        case 'closed':
          await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.openState = 'error' })
          break
      }
      const before = b.inputApi(ROOT).state.getSnapshot().draft
      composer.retry!(SessionSeq(5))
      expect(b.inputApi(ROOT).state.getSnapshot().draft).toBe(before)
      expect(b.sessionFake.prompt).not.toHaveBeenCalled()
    },
  )

  it.each(['refused', 'failed'] as const)('keeps continuation input empty and exposes submission failure when %s', async (outcome) => {
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    await b.runtime.sessions.setProjection(ROOT, 'conversationContinuation', SessionSeq(5))
    const composer = b.composerApi(ROOT)
    if (outcome === 'refused') b.sessionFake.prompt.mockImplementationOnce(async () => {
      const error = new RemoteError('gateway/internal', 'request refused', {})
      await b.runtime.sessions.updateSessionSnapshot(ROOT, (state) => { state.promptError = { op: 'send', error } })
      return { ok: false, error }
    })
    else b.sessionFake.prompt.mockRejectedValueOnce(new Error('connection lost'))
    composer.retry!(SessionSeq(5))
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledOnce(); expect(composer.keyboard!.snapshot.phase).toBe('plain') })
    expect(composer.keyboard!.snapshot.draft).toBe('')
    if (outcome === 'refused') expect(b.runtime.sessions.binding(ROOT)!.session.getSnapshot().promptError?.error.message).toBe('request refused')
    else expect(composer.hooks.notices.getSnapshot()).toMatchObject({ level: 'error', text: 'connection lost' })
    composer.retry!(SessionSeq(5))
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledTimes(2) })
  })

  it('renders literal quote text through the actual Factory and keyed node registration', async () => {
    const b = await bench(true)
    onTestFinished(() => b.runtime.dispose())
    const errors = vi.fn()
    const unsubscribe = b.slots.onEntryError(errors)
    onTestFinished(unsubscribe)
    await vi.waitFor(() => { expect(document.querySelector('[data-quote-preview-text]')?.textContent).toBe('@literal /review') })
    expect(document.querySelector('[data-slot-error]')).toBeNull()
    expect(errors).not.toHaveBeenCalled()
  })

  it('owns the File action, reads its mounted composer availability, and unregisters on disposal', async () => {
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    const contributions = new Map<string, CommandContribution>()
    const registry = {
      register: (contribution: CommandContribution) => {
        contributions.set(contribution.name, contribution)
        return () => { contributions.delete(contribution.name) }
      },
    } satisfies Pick<CommandUiContract, 'register'>
    b.runtime.ctx.provide('commandUi', registry)
    await vi.waitFor(() => { expect(contributions.has('file')).toBe(true) })
    const file = contributions.get('file')!
    const target = { sessionId: ROOT }
    expect(file.label!()).toBe('文件')
    expect(file.available(target)).toBe(false)
    expect(file.available({ sessionId: 'missing' as SessionId })).toBe(false)
    if (file.ui.kind !== 'action') throw new Error('File must be an action')
    file.ui.run({ sessionId: 'missing' as SessionId })
    const keyboard = b.composerApi(ROOT).keyboard!
    const open = vi.fn()
    let available = true
    const unbind = keyboard.bindFilePicker({ open, available: () => available })
    expect(file.available(target)).toBe(true)
    file.ui.run(target)
    expect(open).toHaveBeenCalledOnce()
    available = false
    expect(file.available(target)).toBe(false)
    file.ui.run(target)
    expect(open).toHaveBeenCalledOnce()
    const replacement = vi.fn()
    const removeReplacement = keyboard.bindFilePicker({ open: replacement, available: () => true })
    unbind()
    expect(file.available(target)).toBe(true)
    file.ui.run(target)
    expect(replacement).toHaveBeenCalledOnce()
    removeReplacement()
    expect(file.available(target)).toBe(false)
    file.ui.run(target)
    expect(replacement).toHaveBeenCalledOnce()
    await b.feature.dispose()
    expect(contributions.size).toBe(0)
  })

  it('owns the Image action, reads its mounted composer availability, and unregisters on disposal', async () => {
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    const contributions = new Map<string, CommandContribution>()
    const registry = {
      register: (contribution: CommandContribution) => {
        contributions.set(contribution.name, contribution)
        return () => { contributions.delete(contribution.name) }
      },
    } satisfies Pick<CommandUiContract, 'register'>
    b.runtime.ctx.provide('commandUi', registry)
    await vi.waitFor(() => { expect(contributions.has('image')).toBe(true) })
    const image = contributions.get('image')!
    const target = { sessionId: ROOT }
    expect(image.label!()).toBe('图片')
    expect(image.available(target)).toBe(false)
    expect(image.available({ sessionId: 'missing' as SessionId })).toBe(false)
    if (image.ui.kind !== 'action') throw new Error('Image must be an action')
    image.ui.run({ sessionId: 'missing' as SessionId })
    const keyboard = b.composerApi(ROOT).keyboard!
    const open = vi.fn()
    let available = true
    const unbind = keyboard.bindImagePicker({ open, available: () => available })
    expect(image.available(target)).toBe(true)
    image.ui.run(target)
    expect(open).toHaveBeenCalledOnce()
    available = false
    expect(image.available(target)).toBe(false)
    image.ui.run(target)
    expect(open).toHaveBeenCalledOnce()
    unbind()
    expect(image.available(target)).toBe(false)
    await b.feature.dispose()
    expect(contributions.size).toBe(0)
  })

  it('assembles the target-neutral read face without Session side effects', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    expect(b.sessionFake.loadOlder).not.toHaveBeenCalled()
    expect(Object.keys(injected)).toEqual(['hooks', 'bindDraftPersistence', 'openView'])
    expect(b.viewSource(ROOT).getSnapshot()).toEqual([])
    await b.runtime.dispose()
  })

  it('offers Inspect only while a registered tool-call inspector is visible', async () => {
    const b = await bench()
    const body = b.conversationApi(ROOT)
    const source = body.injected.hooks.inspectCall
    const changed = vi.fn()
    const unsubscribe = source.subscribe(changed)
    expect(source.getSnapshot()).toBeUndefined()
    const removeDefinition = b.runtime.ctx.uiConversation.views.register({
      target: 'trajectory',
      accepts: ['tool-call'],
      create: () => ({ empty: null, replace: () => null, apply: () => null }),
    })
    expect(source.getSnapshot()).toBeUndefined()
    const removeView = b.slots.register(
      { name: 'conversation.view', id: 'trajectory' }, (() => null) as never,
    )
    await b.runtime.flush()
    const inspect = source.getSnapshot()!
    expect(inspect).toBeTypeOf('function')
    expect(source.getSnapshot()).toBe(inspect)
    inspect('call-1')
    expect(body.instance.store.getSnapshot().viewRequest).toEqual({ view: 'trajectory', focus: { kind: 'tool-call', callId: 'call-1' } })
    await b.runtime.ctx.configForms.developerTools.setEnabled(false)
    expect(source.getSnapshot()).toBeUndefined()
    await b.runtime.ctx.configForms.developerTools.setEnabled(true)
    expect(source.getSnapshot()).toBe(inspect)
    // Trajectory still owns inspection while both Views are visible; hiding
    // it must leave a third-party View's inspection capability reachable.
    const removePipelineDefinition = b.runtime.ctx.uiConversation.views.register({
      target: 'pipeline',
      accepts: ['tool-call'],
      create: () => ({ empty: null, replace: () => null, apply: () => null }),
    })
    const removePipelineView = b.slots.register(
      { name: 'conversation.view', id: 'pipeline' }, (() => null) as never,
    )
    await b.runtime.flush()
    expect(source.getSnapshot()).toBe(inspect)
    await b.runtime.ctx.configForms.developerTools.setEnabled(false)
    const pipelineInspect = source.getSnapshot()!
    expect(pipelineInspect).toBeTypeOf('function')
    pipelineInspect('call-2')
    expect(body.instance.store.getSnapshot().viewRequest).toEqual({ view: 'pipeline', focus: { kind: 'tool-call', callId: 'call-2' } })
    await b.runtime.ctx.configForms.developerTools.setEnabled(true)
    removePipelineView()
    removePipelineDefinition()
    await b.runtime.flush()
    expect(source.getSnapshot()).toBe(inspect)
    removeView()
    await b.runtime.flush()
    expect(source.getSnapshot()).toBeUndefined()
    inspect('stale-call')
    expect(body.instance.store.getSnapshot().viewRequest?.focus).not.toEqual({ kind: 'tool-call', callId: 'stale-call' })
    expect(changed).toHaveBeenCalled()
    unsubscribe()
    changed.mockClear()
    removeDefinition()
    expect(changed).not.toHaveBeenCalled()
    await b.runtime.dispose()
  })

  it('offers request inspection independently of tool-call inspection', async () => {
    const b = await bench()
    const body = b.conversationApi(ROOT)
    const source = body.injected.hooks.inspectRequest
    expect(source.getSnapshot()).toBeUndefined()
    const removeDefinition = b.runtime.ctx.uiConversation.views.register({
      target: 'trajectory',
      accepts: ['request'],
      create: () => ({ empty: null, replace: () => null, apply: () => null }),
    })
    expect(source.getSnapshot()).toBeUndefined()
    const removeView = b.slots.register(
      { name: 'conversation.view', id: 'trajectory' }, (() => null) as never,
    )
    await b.runtime.flush()
    const inspect = source.getSnapshot()
    expect(inspect).toBeTypeOf('function')
    inspect?.(3, 2)
    expect(body.instance.store.getSnapshot().viewRequest).toEqual({ view: 'trajectory', focus: { kind: 'request', turn: 3, step: 2 } })
    // A tool-call-only target does not answer request inspection.
    expect(body.injected.hooks.inspectCall.getSnapshot()).toBeUndefined()
    removeView()
    removeDefinition()
    await b.runtime.dispose()
  })

  it('activates a target before committing an explicit View selection', async () => {
    const b = await bench()
    const binding = b.runtime.ctx.uiConversation.binding(ROOT)
    const activate = vi.spyOn(binding, 'activate')
    const removeChat = b.slots.register(
      { name: 'conversation.view', id: 'chat', order: 0 },
      (() => null) as never,
    )
    const removeTrajectory = b.slots.register(
      { name: 'conversation.view', id: 'trajectory', order: 10 },
      (() => null) as never,
    )
    const removeDefinition = b.runtime.ctx.uiConversation.views.register({
      target: 'trajectory',
      accepts: ['tool-call'],
      create: () => ({ empty: null, replace: () => null, apply: () => null }),
    })
    await b.runtime.flush()
    activate.mockClear()

    const body = b.conversationApi(ROOT)
    // A focus kind the target does not accept neither selects it nor queues a request.
    const before = body.instance.store.getSnapshot()
    body.injected.openView('trajectory', { kind: 'request', turn: 1, step: 1 })
    expect(body.instance.store.getSnapshot()).toBe(before)
    expect(before.viewRequest).toBeNull()
    body.injected.openView('trajectory', { kind: 'tool-call', callId: 'call-1' })
    expect(activate).toHaveBeenLastCalledWith('trajectory')
    expect(body.instance.store.getSnapshot()).toMatchObject({
      view: 'trajectory',
      viewRequest: { view: 'trajectory', focus: { kind: 'tool-call', callId: 'call-1' } },
    })

    const header = b.headerApi(ROOT)
    header.injected.selectView('chat')
    expect(activate).toHaveBeenLastCalledWith('chat')
    expect(header.instance.store.getSnapshot().view).toBe('chat')

    removeTrajectory()
    await b.runtime.flush()
    activate.mockClear()
    body.injected.openView('trajectory', { kind: 'tool-call', callId: 'hidden-call' })
    expect(activate).not.toHaveBeenCalled()
    expect(body.instance.store.getSnapshot().view).toBe('chat')
    removeDefinition()
    removeChat()
    await b.runtime.dispose()
  })

  it('publishes every View activation as the selection the composer chain reads', async () => {
    const b = await bench()
    const selected = b.residentApi(ROOT).hooks.selectedView
    const absent = b.residentApi(undefined).hooks.selectedView
    expect(absent).toBe(b.residentApi(undefined).hooks.selectedView)
    expect(absent.getSnapshot()).toBeUndefined()
    absent.subscribe(() => {})()
    expect(selected.getSnapshot()).toBeUndefined()

    const removeChat = b.slots.register({ name: 'conversation.view', id: 'chat', order: 0 }, (() => null) as never)
    const removeCustom = b.slots.register({ name: 'conversation.view', id: 'custom', order: 10 }, (() => null) as never)
    const removeChatDefinition = b.runtime.ctx.uiConversation.views.register({
      target: 'chat',
      accepts: ['request'],
      create: () => ({ empty: null, replace: () => null, apply: () => null }),
    })
    await b.runtime.flush()
    expect(selected.getSnapshot()).toBeUndefined()
    b.runtime.ctx.uiSession.adapter.bindingSource(b.rootReference).getSnapshot()
    expect(selected.getSnapshot()).toBe('chat')

    b.headerApi(ROOT).injected.selectView('custom')
    expect(selected.getSnapshot()).toBe('custom')
    b.conversationApi(ROOT).injected.openView('chat', { kind: 'request', turn: 1, step: 1 })
    expect(selected.getSnapshot()).toBe('chat')
    await b.runtime.sessions.binding(ROOT)!.ctx.fiber.dispose()
    expect(selected.getSnapshot()).toBeUndefined()
    removeChatDefinition()
    removeCustom()
    removeChat()
    await b.runtime.dispose()
  })

  it('restores the selected View when a cached Session becomes Provider-bound', async () => {
    const b = await bench()
    const binding = b.runtime.ctx.uiConversation.binding(ROOT)
    const activate = vi.spyOn(binding, 'activate')
    const removeChat = b.slots.register(
      { name: 'conversation.view', id: 'chat', order: 0 },
      (() => null) as never,
    )
    let removeCustom: (() => void) | undefined
    try {
      await b.runtime.flush()
      localStorage.setItem(`dsh.conversation.${ROOT}`, JSON.stringify({
        draft: '', view: 'custom', viewRequest: null,
      }))

      b.runtime.ctx.uiSession.adapter.bindingSource(b.rootReference).getSnapshot()
      expect(activate).toHaveBeenLastCalledWith('chat')
      activate.mockClear()

      removeCustom = b.slots.register(
        { name: 'conversation.view', id: 'custom', order: 10 },
        (() => null) as never,
      )
      await b.runtime.flush()
      expect(activate).toHaveBeenLastCalledWith('custom')
      activate.mockClear()

      using mainReference = b.runtime.sessions.retain(ROOT, { source: 'mainView', facets: { conversation: true } })
      await b.runtime.flush()
      expect(mainReference.sessionId).toBe(ROOT)
      expect(activate).not.toHaveBeenCalled()
    } finally {
      removeCustom?.()
      removeChat()
      await b.runtime.dispose()
    }
  })

  it('submits through the provided input machine and mirrors accepted draft edits', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('   ')
    actions.submit()
    expect(b.sessionFake.prompt).not.toHaveBeenCalled()
    expect(state.getSnapshot().draft).toBe('   ')

    actions.setDraft('hello')
    actions.submit()
    // The draft stays, read-only, until the Host accepts the prompt that
    // follows the paint-yield inside the send pipeline.
    expect(state.getSnapshot()).toMatchObject({ phase: 'sending', draft: 'hello' })
    await vi.waitFor(() => {
      expect(b.sessionFake.prompt).toHaveBeenCalledWith(
        [{ type: 'text', text: 'hello' }], 'queue', expect.any(AbortSignal), expect.any(String),
      )
    })
    await vi.waitFor(() => { expect(state.getSnapshot().draft).toBe('') })

    b.sessionFake.prompt.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/agent-busy', 'busy', { reason: 'busy' }),
    })
    actions.setDraft('retry me')
    actions.submit()
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledTimes(2) })
    await Promise.resolve()
    expect(state.getSnapshot().draft).toBe('retry me')

    const mirrored: string[] = []
    const unbind = injected.bindDraftPersistence(draft => mirrored.push(draft.text))
    actions.setDraft('mirrored text')
    expect(mirrored).toEqual(['mirrored text'])
    unbind()
    expect(b.inputApi(ROOT).state).toBe(state)

    b.sessionFake.cancel.mockResolvedValueOnce({
      ok: false, error: new RemoteError('gateway/internal', 'stop failed', {}),
    })
    b.composerApi(ROOT).stop!()
    await vi.waitFor(() => { expect(b.sessionFake.cancel).toHaveBeenCalledOnce() })
    await b.runtime.dispose()
  })

  it('releases a draft attachment only after the input shell accepts its removal', async () => {
    const b = await bench()
    const composer = b.composerApi(ROOT)
    expect(composer.addFiles?.([
      new File([Uint8Array.of(1)], 'draft.pdf', { type: 'application/pdf' }),
    ])).toBeNull()
    const controller = b.runtime.ctx.get('conversation') as unknown as {
      releaseDraftAttachment(id: string): void
    }
    const release = vi.spyOn(controller, 'releaseDraftAttachment')
    const input = b.inputApi(ROOT).actions
    const remove = vi.spyOn(input, 'removeAttachment').mockReturnValue(false)
    const draft = composer.resolveDraftAttachments?.(
      b.inputApi(ROOT).state.getSnapshot().attachmentIds,
    )[0]
    if (draft === undefined) throw new Error('missing draft attachment')

    composer.removeAttachment?.(draft.id)
    expect(release).not.toHaveBeenCalled()
    remove.mockReturnValueOnce(true)
    composer.removeAttachment?.(draft.id)
    expect(release).toHaveBeenCalledWith(draft.id)
    await b.runtime.dispose()
  })

  it('cites shell-named files and folders as @ references and refuses folders without the shell bridge', async () => {
    const browser = await bench()
    const folder = new File([], 'project')
    expect(browser.composerApi(ROOT).addFiles?.([folder], new Set([folder])))
      .toBe('只有桌面端支持添加文件夹，浏览器里请添加单个文件')
    expect(browser.inputApi(ROOT).state.getSnapshot().attachmentIds).toEqual([])
    await browser.runtime.dispose()

    const paths = new Map([['project', '/Users/me/my project'], ['notes.md', '/Users/me/notes.md'], ['shot.png', '/Users/me/shot.png']])
    vi.stubGlobal('__DSH_HOST_PATHS__', { pathFor: (file: File) => paths.get(file.name) ?? '' })
    try {
      const desktop = await bench()
      const composer = desktop.composerApi(ROOT)
      const { state } = desktop.inputApi(ROOT)
      const note = new File([Uint8Array.of(1)], 'notes.md', { type: 'text/markdown' })
      const shot = new File([Uint8Array.of(2)], 'shot.png', { type: 'image/png' })
      const pasted = new File([Uint8Array.of(3)], 'pasted.bin', { type: 'application/octet-stream' })
      expect(composer.addFiles?.([folder, note, shot, pasted], new Set([folder]))).toBeNull()
      // The folder and the file became references in the draft; the image and the pathless bytes stayed drafts.
      expect(state.getSnapshot().draft).toBe('@"/Users/me/my project/" @/Users/me/notes.md ')
      const drafts = composer.resolveDraftAttachments?.(state.getSnapshot().attachmentIds) ?? []
      expect(drafts.map(draft => draft.kind)).toEqual(['image', 'file'])
      await vi.waitFor(() => { expect(desktop.rootUpload).toHaveBeenCalledOnce() })
      // A directory the shell cannot name is refused even with the bridge present.
      const nameless = new File([], 'nameless')
      expect(composer.addFiles?.([nameless], new Set([nameless])))
        .toBe('无法获取文件夹路径，请重新拖入')
      await desktop.runtime.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('preserves selected text and file order and restores pasted directory chips from the draft', async () => {
    vi.stubGlobal('__DSH_HOST_PATHS__', { pathFor: (file: File) => `/proj/${file.name}` })
    onTestFinished(() => { vi.unstubAllGlobals(); cleanup() })
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    const composer = b.composerApi(ROOT)
    const editor = composer.keyboard!.editor
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('读取')
    editor.update(() => {
      const text = $getRoot().getAllTextNodes()[0]
      if (text === undefined || !$isTextNode(text)) throw new Error('expected text selection')
      text.select(0, 2)
    }, { discrete: true })
    const off = registerComposerKeymap(editor, {
      arbitrate: () => 'pass', space: () => false, dismissPopup: () => {}, recallHistory: () => false,
      canSubmit: () => true, enterSends: () => true, submit: () => {}, pasteText: (text) => { composer.keyboard!.paste(text) },
      intakeFiles: (files, directories) => { expect(composer.addFiles?.(files, directories)).toBeNull() },
    })
    onTestFinished(off)
    const folder = new File([], 'my project')
    const files = [new File([], 'a.txt'), folder, new File([], 'b.txt')]
    const event = new KeyboardEvent('paste', { cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      items: files.map(file => ({
        kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: file === folder }),
      })), getData: () => '',
    } })
    editor.update(() => { editor.dispatchCommand(PASTE_COMMAND, event) }, { discrete: true })
    // The Session works in `/proj`; each path still stays absolute, so it names the same file after the Session moves.
    expect(state.getSnapshot().draft).toBe('读取 @/proj/a.txt @"/proj/my project/" @/proj/b.txt ')
    const renderText = createUserTextFixture()
    const view = render(<div>{renderText({ text: state.getSnapshot().draft, facts: {} })}</div>)
    expect(view.container.querySelector('[data-ref-chip="folder"]')?.textContent).toBe('my project')
    expect(view.container.querySelector('[data-ref-chip="folder"]')?.getAttribute('title')).toBe('@"/proj/my project/"')
  })

  it('rejects the whole file batch before changing the draft when a later path is unrepresentable', async () => {
    vi.stubGlobal('__DSH_HOST_PATHS__', { pathFor: (file: File) => `/proj/${file.name}` })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const b = await bench()
    onTestFinished(() => b.runtime.dispose())
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('keep this text')
    for (const name of ['bad"name', 'bad\nname']) {
      const files = [new File([], 'good.txt'), new File([], name)]
      expect(b.composerApi(ROOT).addFiles?.(files)).toBe('路径含有无法引用的字符，请改名后再试')
      expect(state.getSnapshot().draft).toBe('keep this text')
      expect(state.getSnapshot().attachmentIds).toEqual([])
      expect(b.rootUpload).not.toHaveBeenCalled()
    }
  })

  it('runs the resident composer in a registered mode: its own draft per Session, the mode\'s send, and no attachment or command face', async () => {
    const b = await bench()
    const send = vi.fn<ComposerMode['send']>(async () => ({ kind: 'success' }))
    const mode: ComposerMode = { id: 'probe', view: 'probe-view', priority: 10, placeholder: () => 'Ask the probe…', send }
    const before = b.slots.entries('conversation.composer').length
    const unregister = b.runtime.ctx.conversation.composerModes.register(mode)
    const entry = b.slots.entries('conversation.composer').find(candidate => candidate.component === ModeComposer)!
    expect(b.slots.entries('conversation.composer')).toHaveLength(before + 1)
    expect(entry.options.priority).toBe(10)
    const select = entry.select as (owner: ComposerChainProps) => unknown
    const owner: ComposerChainProps = { sessionId: ROOT, session: undefined, pendingInteraction: undefined, view: 'probe-view' }
    expect(select(owner)).toEqual({ sessionId: ROOT })
    expect(select({ ...owner, view: 'chat' })).toBeNull()
    expect(select({ ...owner, view: undefined })).toBeNull()
    expect(select({ ...owner, sessionId: undefined })).toBeNull()
    const face = modeInject(entry)(ROOT)
    expect([face.modeId, face.placeholder()]).toEqual(['probe', 'Ask the probe…'])
    expect([face.addFiles, face.removeAttachment, face.resolveDraftAttachments, face.retryFileUpload, face.toggleCommandMenu])
      .toEqual([undefined, undefined, undefined, undefined, undefined])
    expect(face.hooks.lexicon.getSnapshot().size).toBe(0)
    expect(face.hooks.menuLauncher.getSnapshot()).toBeNull()
    expect(modeInject(entry)(ROOT).keyboard, 'one input per mode and Session').toBe(face.keyboard)
    const chat = b.inputApi(ROOT)
    chat.actions.setDraft('the chat draft')
    face.modeActions.setDraft('/not a command @nobody')
    expect(face.hooks.modeInput.getSnapshot()).toMatchObject({ phase: 'plain', draft: '/not a command @nobody' })
    expect(chat.state.getSnapshot().draft).toBe('the chat draft')
    expect(localStorage.getItem(`dsh.conversation.mode-draft.v1.probe.${ROOT}`)).toBe('/not a command @nobody')
    face.modeActions.submit()
    await vi.waitFor(() => { expect(send).toHaveBeenCalledExactlyOnceWith(ROOT, '/not a command @nobody', expect.any(AbortSignal)) })
    await vi.waitFor(() => { expect(face.hooks.modeInput.getSnapshot().draft).toBe('') })
    expect(localStorage.getItem(`dsh.conversation.mode-draft.v1.probe.${ROOT}`)).toBeNull()
    expect(b.sessionFake.prompt, 'a mode send is not a chat prompt').not.toHaveBeenCalled()
    expect(chat.state.getSnapshot().draft).toBe('the chat draft')
    send.mockResolvedValueOnce({ kind: 'error', text: 'Could not send the question. Try again.' })
    face.modeActions.setDraft('kept on failure')
    face.modeActions.submit()
    await vi.waitFor(() => { expect(face.hooks.notices.getSnapshot()).toMatchObject({ level: 'error', text: 'Could not send the question. Try again.' }) })
    expect(face.hooks.modeInput.getSnapshot().draft).toBe('kept on failure')
    face.stop!()
    await vi.waitFor(() => { expect(b.sessionFake.cancel).toHaveBeenCalledOnce() })
    expect(() => b.runtime.ctx.conversation.composerModes.register(mode)).not.toThrow()
    unregister()
    localStorage.clear()
    await b.runtime.dispose()
  })

  it('reuses the resident bar for a reuseInput mode while keeping its draft and send apart from chat', async () => {
    const b = await bench()
    b.slots.register({ name: 'conversation.view', id: 'chat', order: 0 }, (() => null) as never)
    b.slots.register({ name: 'conversation.view', id: 'qa', order: 5 }, (() => null) as never)
    const send = vi.fn<ComposerMode['send']>(async () => ({ kind: 'success' }))
    const mode: ComposerMode = {
      id: 'qa', view: 'qa', priority: 10, reuseInput: true, placeholder: () => 'Ask a question…', send,
    }
    const chat = b.inputApi(ROOT)
    chat.actions.setDraft('chat draft')
    const unregister = b.runtime.ctx.conversation.composerModes.register(mode)
    b.headerApi(ROOT).injected.selectView('qa')
    const bar = b.composerApi(ROOT)
    expect(bar.hooks.residentMode.getSnapshot()?.id).toBe('qa')
    expect(bar.hooks.residentInput.getSnapshot()).toMatchObject({ draft: '' })
    bar.hooks.residentActions.getSnapshot()!.setDraft('question')
    expect(bar.hooks.residentInput.getSnapshot()).toMatchObject({ draft: 'question' })
    expect(chat.state.getSnapshot().draft).toBe('chat draft')
    bar.hooks.residentActions.getSnapshot()!.submit()
    await vi.waitFor(() => { expect(send).toHaveBeenCalledExactlyOnceWith(ROOT, 'question', expect.any(AbortSignal)) })
    await vi.waitFor(() => { expect(bar.hooks.residentInput.getSnapshot()).toMatchObject({ draft: '' }) })
    bar.hooks.residentActions.getSnapshot()!.setDraft('kept across re-registration')
    unregister()
    expect(bar.hooks.residentMode.getSnapshot()).toBeUndefined()
    const secondSend = vi.fn<ComposerMode['send']>(async () => ({ kind: 'success' }))
    const unregisterSecond = b.runtime.ctx.conversation.composerModes.register({ ...mode, send: secondSend })
    b.headerApi(ROOT).injected.selectView('qa')
    expect(bar.hooks.residentInput.getSnapshot()).toMatchObject({ draft: 'kept across re-registration' })
    bar.hooks.residentActions.getSnapshot()!.submit()
    await vi.waitFor(() => {
      expect(secondSend).toHaveBeenCalledExactlyOnceWith(ROOT, 'kept across re-registration', expect.any(AbortSignal))
    })
    b.headerApi(ROOT).injected.selectView('chat')
    expect(bar.hooks.residentMode.getSnapshot()).toBeUndefined()
    expect(bar.hooks.residentInput.getSnapshot()).toBeUndefined()
    expect(chat.state.getSnapshot().draft).toBe('chat draft')
    unregisterSecond()
    await b.runtime.dispose()
  })

  it('elects the lowest-priority reuseInput mode registered for the selected view', async () => {
    const b = await bench()
    b.slots.register({ name: 'conversation.view', id: 'chat', order: 0 }, (() => null) as never)
    b.slots.register({ name: 'conversation.view', id: 'qa', order: 5 }, (() => null) as never)
    const send = async () => ({ kind: 'success' as const })
    const unregisterLow = b.runtime.ctx.conversation.composerModes.register({
      id: 'low', view: 'qa', priority: 20, reuseInput: true, placeholder: () => 'Low', send,
    })
    const unregisterOther = b.runtime.ctx.conversation.composerModes.register({
      id: 'other', view: 'other', priority: 1, reuseInput: true, placeholder: () => 'Other', send,
    })
    const unregisterHigh = b.runtime.ctx.conversation.composerModes.register({
      id: 'high', view: 'qa', priority: 5, reuseInput: true, placeholder: () => 'High', send,
    })
    b.headerApi(ROOT).injected.selectView('qa')
    expect(b.composerApi(ROOT).hooks.residentMode.getSnapshot()?.id).toBe('high')
    unregisterHigh()
    expect(b.composerApi(ROOT).hooks.residentMode.getSnapshot()?.id).toBe('low')
    unregisterLow()
    expect(b.composerApi(ROOT).hooks.residentMode.getSnapshot()).toBeUndefined()
    unregisterOther()
    await b.runtime.dispose()
  })

  it('detaches resident consumers before disposing the mode shell', async () => {
    const b = await bench()
    b.slots.register({ name: 'conversation.view', id: 'chat', order: 0 }, (() => null) as never)
    b.slots.register({ name: 'conversation.view', id: 'qa', order: 5 }, (() => null) as never)
    const mode: ComposerMode = {
      id: 'qa', view: 'qa', priority: 10, reuseInput: true,
      placeholder: () => 'Ask a question…', send: async () => ({ kind: 'success' }),
    }
    const unregister = b.runtime.ctx.conversation.composerModes.register(mode)
    b.headerApi(ROOT).injected.selectView('qa')
    const bar = b.composerApi(ROOT)
    bar.hooks.residentActions.getSnapshot()!.setDraft('question')
    expect(bar.hooks.residentInput.getSnapshot()).toMatchObject({ draft: 'question' })
    // oxlint-disable-next-line typescript/unbound-method -- the spy delegates through call with an explicit receiver.
    const original = SessionInputShell.prototype.dispose
    let residentAtDispose: unknown = 'not-called'
    const spy = vi.spyOn(SessionInputShell.prototype, 'dispose').mockImplementation(function (this: SessionInputShell) {
      residentAtDispose = bar.hooks.residentInput.getSnapshot()
      return original.call(this)
    })
    try {
      unregister()
      expect(residentAtDispose).toBeUndefined()
      expect(bar.hooks.residentMode.getSnapshot()).toBeUndefined()
    } finally {
      spy.mockRestore()
      await b.runtime.dispose()
    }
  })

  it('keeps the newest reuseInput registration when an older disposer runs', async () => {
    const b = await bench()
    b.slots.register({ name: 'conversation.view', id: 'chat', order: 0 }, (() => null) as never)
    b.slots.register({ name: 'conversation.view', id: 'qa', order: 5 }, (() => null) as never)
    const first: ComposerMode = {
      id: 'qa', view: 'qa', priority: 10, reuseInput: true, placeholder: () => 'First', send: async () => ({ kind: 'success' }),
    }
    const second: ComposerMode = { ...first, placeholder: () => 'Second' }
    const unregisterFirst = b.runtime.ctx.conversation.composerModes.register(first)
    const unregisterSecond = b.runtime.ctx.conversation.composerModes.register(second)
    unregisterFirst()
    b.headerApi(ROOT).injected.selectView('qa')
    expect(b.composerApi(ROOT).hooks.residentMode.getSnapshot()).toBe(second)
    unregisterSecond()
    expect(b.composerApi(ROOT).hooks.residentMode.getSnapshot()).toBeUndefined()
    await b.runtime.dispose()
  })

  it('disposes a mode and its persistence subscription, then uses the new sender after re-registering', async () => {
    const b = await bench()
    const attached = vi.fn()
    const detached = vi.fn()
    // oxlint-disable-next-line typescript/unbound-method -- the spy delegates through call with an explicit receiver.
    const original = SessionInputShell.prototype.bindDraftPersistence
    const binding = vi.spyOn(SessionInputShell.prototype, 'bindDraftPersistence').mockImplementation(function (this: SessionInputShell, write) {
      attached()
      const detach = original.call(this, write)
      return () => { detached(); detach() }
    })
    const before = b.slots.entries('conversation.composer').length
    try {
      const firstSend = vi.fn<ComposerMode['send']>(async () => ({ kind: 'success' }))
      const first: ComposerMode = { id: 'replaceable', view: 'fixture-view', priority: 10, placeholder: () => 'Fixture', send: firstSend }
      const unregister = b.runtime.ctx.conversation.composerModes.register(first)
      const attachedBefore = attached.mock.calls.length
      const detachedBefore = detached.mock.calls.length
      const firstEntry = b.slots.entries('conversation.composer').find(candidate => candidate.component === ModeComposer)!
      const firstFace = modeInject(firstEntry)(ROOT)
      firstFace.modeActions.setDraft('kept across registration')
      expect(localStorage.getItem(`dsh.conversation.mode-draft.v1.replaceable.${ROOT}`)).toBe('kept across registration')
      const beforeDetach = attached.mock.calls.length
      unregister()
      expect(b.slots.entries('conversation.composer')).toHaveLength(before)
      expect(detached.mock.calls.length).toBe(beforeDetach)
      expect(attached.mock.calls.length - attachedBefore).toBe(1)
      expect(detached.mock.calls.length - detachedBefore).toBe(1)

      const secondSend = vi.fn<ComposerMode['send']>(async () => ({ kind: 'success' }))
      const unregisterSecond = b.runtime.ctx.conversation.composerModes.register({ ...first, send: secondSend })
      const secondEntry = b.slots.entries('conversation.composer').find(candidate => candidate.component === ModeComposer)!
      const secondFace = modeInject(secondEntry)(ROOT)
      expect(secondFace.hooks.modeInput.getSnapshot().draft).toBe('kept across registration')
      expect(attached.mock.calls.length - attachedBefore).toBe(2)
      secondFace.modeActions.submit()
      await vi.waitFor(() => { expect(secondSend).toHaveBeenCalledExactlyOnceWith(ROOT, 'kept across registration', expect.any(AbortSignal)) })
      expect(firstSend).not.toHaveBeenCalled()
      unregisterSecond()
      expect(b.slots.entries('conversation.composer')).toHaveLength(before)
      expect(detached.mock.calls.length - detachedBefore).toBe(2)
    } finally {
      binding.mockRestore()
      localStorage.clear()
      await b.runtime.dispose()
    }
  })

  it('restores a mode\'s saved draft, keeps modes apart, and refuses a Session without a binding', async () => {
    localStorage.setItem(`dsh.conversation.mode-draft.v1.probe.${ROOT}`, 'saved earlier')
    const b = await bench()
    const mode = (id: string): ComposerMode => ({ id, view: id, priority: 10, placeholder: () => id, send: async () => ({ kind: 'success' }) })
    b.runtime.ctx.conversation.composerModes.register(mode('probe'))
    b.runtime.ctx.conversation.composerModes.register(mode('other'))
    const [probe, other] = b.slots.entries('conversation.composer').filter(candidate => candidate.component === ModeComposer)
      .map(modeInject)
    expect(probe!(ROOT).hooks.modeInput.getSnapshot().draft).toBe('saved earlier')
    expect(other!(ROOT).hooks.modeInput.getSnapshot().draft).toBe('')
    expect(() => probe!('ghost' as SessionId)).toThrow(/resolved no binding/)
    localStorage.clear()
    await b.runtime.dispose()
  })

  it('fails loud for an unknown binding or an unloaded scoped service', async () => {
    const b = await bench()
    const entry = b.entryOf('conversation.composer.bar')
    const injectBar = entry.inject as unknown as (
      sessionId: SessionId | undefined,
    ) => ComposerBarInjected
    expect(() => { injectBar('ghost' as SessionId).stop!() }).toThrow(/resolved no binding/)

    const absent = injectBar(undefined)
    expect(absent.keyboard).toBeUndefined()
    expect(absent.toggleCommandMenu).toBeUndefined()
    expect(absent.stop).toBeUndefined()
    expect(absent.hooks.notices.getSnapshot()).toBeNull()
    expect(absent.hooks.lexicon.getSnapshot().size).toBe(0)
    expect(absent.hooks.menuLauncher.getSnapshot()).toBeNull()

    const stop = injectBar(ROOT).stop!
    await b.feature.dispose()
    expect(() => { stop() }).toThrow(/unavailable through the session scope/)
    await b.runtime.dispose()
  })

  it('moves a draft only when Workspace navigation changes Session', async () => {
    const b = await bench()
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('carry me')
    expect(b.composerApi(ROOT).addFiles?.([
      new File([Uint8Array.of(1)], 'draft.pdf', { type: 'application/pdf' }),
    ])).toBeNull()
    await vi.waitFor(() => { expect(b.rootUpload).toHaveBeenCalledOnce() })

    b.connectWorkspace.mockResolvedValueOnce(ROOT)
    await b.selectWorkspace(ROOT, 'workspace-1' as WorkspaceId)
    expect(b.opened).toHaveBeenCalledWith(ROOT)
    expect(state.getSnapshot().draft).toBe('carry me')

    const other = 'other-1' as SessionId
    const targetUpload = vi.fn(() => Promise.resolve({
      ok: true,
      value: {
        receiptId: 'target-receipt' as never,
        file: { attachmentId: 'target-file' as never, name: 'draft.pdf', bytes: 1 },
      },
    }))
    b.uploads.set(other, targetUpload)
    await b.runtime.sessions.add({ id: other, session: {} })
    b.connectWorkspace.mockResolvedValueOnce(other)
    await b.selectWorkspace(ROOT, 'workspace-2' as WorkspaceId)
    expect(b.opened).toHaveBeenCalledWith(other)
    expect(state.getSnapshot().draft).toBe('')
    expect(b.inputApi(other).state.getSnapshot().draft).toBe('carry me')
    await vi.waitFor(() => { expect(targetUpload).toHaveBeenCalledOnce() })
    expect(b.inputApi(other).state.getSnapshot().attachmentIds).toHaveLength(1)
    await b.runtime.dispose()
  })

  it('leaves a draft whose message is still being sent with its Session', async () => {
    const b = await bench()
    const pending = Promise.withResolvers<Awaited<ReturnType<ISession['prompt']>>>()
    b.sessionFake.prompt.mockReturnValueOnce(pending.promise)
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('in flight')
    actions.submit()
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledOnce() })
    expect(state.getSnapshot().phase).toBe('sending')
    const other = 'sending-target' as SessionId
    await b.runtime.sessions.add({ id: other, session: {} })
    b.connectWorkspace.mockResolvedValueOnce(other)
    await b.selectWorkspace(ROOT, 'workspace-sending' as WorkspaceId)
    expect(b.opened).toHaveBeenCalledWith(other)
    expect(b.inputApi(other).state.getSnapshot().draft).toBe('')
    expect(state.getSnapshot().draft).toBe('in flight')
    pending.resolve({ ok: true, value: { accepted: true } })
    await vi.waitFor(() => { expect(state.getSnapshot()).toMatchObject({ phase: 'plain', draft: '' }) })
    await b.runtime.dispose()
  })

  it('carries structured references through Workspace selection without flattening them', async () => {
    const b = await bench()
    const draft = {
      text: 'carry @one.ts',
      references: [{ source: 'reference', ref: '@one.ts', label: 'one.ts', appearance: 'file' as const,
        clipboardText: '@one.ts', offset: 6, length: 7 }],
    }
    const shell = b.inputApi(ROOT).actions as SessionInputShell
    shell.setDraft(draft)
    const other = 'structured-target' as SessionId
    await b.runtime.sessions.add({ id: other, session: {} })
    b.connectWorkspace.mockResolvedValueOnce(other)
    await b.selectWorkspace(ROOT, 'workspace-structured' as WorkspaceId)
    expect(b.inputApi(other).state.getSnapshot().draft).toBe(draft.text)
    expect(b.inputApi(other).state.getSnapshot().occurrences).toMatchObject(draft.references)
    expect(b.inputApi(ROOT).state.getSnapshot().draft).toBe('')
    expect(b.inputApi(ROOT).state.getSnapshot().occurrences).toEqual([])
    await b.runtime.dispose()
  })

  it('supports no-Session navigation and propagates Workspace connection failure', async () => {
    const b = await bench()
    b.connectWorkspace.mockResolvedValueOnce(ROOT)
    await b.selectWorkspace(undefined, 'workspace-0' as WorkspaceId)
    expect(b.opened).toHaveBeenCalledWith(ROOT)

    const opens = b.opened.mock.calls.length
    b.connectWorkspace.mockRejectedValueOnce(new Error('offline'))
    await expect(b.selectWorkspace(ROOT, 'workspace-4' as WorkspaceId))
      .rejects.toThrow('offline')
    expect(b.opened).toHaveBeenCalledTimes(opens)
    await b.runtime.dispose()
  })

  it('projects the dynamic View registration ledger', async () => {
    const b = await bench()
    const source = b.viewSource(ROOT)
    const before = source.getSnapshot()
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)
    const removeNamed = b.slots.register(
      { name: 'conversation.view', id: 'trajectory', order: 5, label: 'Trajectory' },
      (() => null) as never,
    )
    await vi.waitFor(() => {
      expect(source.getSnapshot()).toEqual([{ id: 'trajectory', label: 'Trajectory' }])
    })
    expect(listener).toHaveBeenCalledOnce()
    expect(source.getSnapshot()).not.toBe(before)

    const removeBare = b.slots.register(
      { name: 'conversation.view', id: 'bare', order: 6 },
      (() => null) as never,
    )
    await vi.waitFor(() => {
      expect(source.getSnapshot().map(view => view.label)).toEqual(['Trajectory', 'bare'])
    })
    removeNamed()
    removeBare()
    unsubscribe()
    await b.runtime.dispose()
  })
})
