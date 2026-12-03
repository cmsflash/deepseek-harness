/**
 * Thread alert policy: which live thread events become notifications, the text
 * and buttons each device gets, and answers that arrive from those buttons.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-client-ui-session-status'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionOption, AskUserQuestionRequestEvent,
} from '@deepseek-ai/dsh-user-questions/types'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Copy } from './copy.ts'
import { notificationTag as tagOf } from './notification.ts'
import { assistantText, plainExcerpt, toolSummary, truncate } from './text.ts'
import type {
  WebPushAction, WebPushAnswerResult, WebPushDeviceId, WebPushEventPreferences, WebPushInteractionId, WebPushMessage,
  WebPushShowMessage,
} from './types.ts'

/** Alert kinds a device can select. */
export type AlertKind = keyof WebPushEventPreferences

/**
 * Threads whose turn ends and progress alert:
 * - `waiting`: top-level threads (not nested under another thread, or nested but reporting to the user directly)
 *   once nothing works for them any more: no attached Report or subagent turn and no background job of theirs runs;
 * - `top-level`: every turn end of a top-level thread;
 * - `all`: every thread, nested Reports included.
 * Archived threads never alert about turn ends. Questions and approvals alert from every thread.
 */
export type AlertScope = 'waiting' | 'top-level' | 'all'

/** Timing and scope of alerts, resolved from the plugin Config. */
export interface AlertPolicy {
  /**
   * Milliseconds a thread must stay without a new turn after a turn ends before its finished or failed alert is
   * sent; the alert is dropped when a visible page acknowledged reading the turn meanwhile.
   */
  readonly quietMs: number
  /** Milliseconds between a question or approval and its alert; nothing is sent when it was answered meanwhile. */
  readonly interactionDelayMs: number
  /** Milliseconds a turn runs before its first progress notification. */
  readonly progressDelayMs: number
  /** Milliseconds between progress checks of one running turn; an unchanged turn sends nothing. */
  readonly progressIntervalMs: number
  readonly scope: AlertScope
  /** Seconds a push service keeps an undelivered alert. */
  readonly alertTtlSeconds: number
}

/** One registered device as the policy sees it. */
export interface AlertDevice {
  readonly deviceId: WebPushDeviceId
  /** Action buttons the device renders; 0 also means it neither replaces tagged notifications nor closes them on request. */
  readonly maxActions: number
  readonly events: WebPushEventPreferences
  /** Notification text in the device's language. */
  readonly copy: Copy
}

/**
 * How a push service treats one message. No message carries an RFC 8030 `Topic`: FCM treats it as a
 * collapse key and throttles collapsible messages to a burst of 20 per device, then one every 3 minutes.
 */
export interface AlertDelivery {
  readonly ttlSeconds: number
  readonly urgency: 'normal' | 'high'
}

/** Where the policy sends messages. */
export interface AlertOutbox {
  /** @returns the registered devices. */
  devices(): readonly AlertDevice[]
  /**
   * Queue one message; messages to one device leave in order, and a queued silent
   * progress message is replaced by a later one with the same tag.
   * @param deviceId - receiving device.
   * @param message - decrypted payload.
   * @param delivery - push service options.
   */
  enqueue(deviceId: WebPushDeviceId, message: WebPushMessage, delivery: AlertDelivery): void
}

/** Optional Host services the policy reads at each decision. */
interface PolicyServices {
  /** Whether a visible, focused page acknowledged reading the thread through `turn`. */
  read(sessionId: SessionId, turn: number): boolean
  /** Whether the thread is archived. */
  archived(sessionId: SessionId): boolean
  /** Whether the thread is nested under another thread without reporting to the user directly. */
  nested(sessionId: SessionId): boolean
  /** Whether an attached Report's turn, a subagent's turn, or a background job of the thread or of those still runs. */
  busy(sessionId: SessionId): boolean
}

interface RunningTurn {
  readonly session: Session
  readonly turn: number
  readonly startedAt: number
  step: number
  activity: string | undefined
  text: string | undefined
  /** Step and activity of the last progress message, so an unchanged turn sends nothing. */
  shown: string | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  readonly calls: Map<string, { readonly name: string; readonly arguments: string }>
}

/** Sidebar nesting the scope rules read. */
interface Nesting {
  readonly parents: Readonly<Record<SessionId, SessionId>>
  readonly detached: ReadonlySet<SessionId>
  readonly archived: ReadonlySet<SessionId>
}

const NO_NESTING: Nesting = { parents: {}, detached: new Set(), archived: new Set() }

interface PendingInteraction {
  readonly id: WebPushInteractionId
  readonly kind: 'question' | 'approval'
  readonly session: Session
  /** Withdraws the request forwarded to pages once a notification button answered it. */
  readonly withdraw: AbortController
  /** Whether a notification button may answer: the forwarded request carries `withdraw`'s signal. */
  readonly answerable: boolean
  /** The notification for one device. */
  readonly message: (device: AlertDevice) => WebPushShowMessage
  /** Settle the waiting answerer with the answer one action stands for; false for an unknown action. */
  readonly settle: (action: string) => boolean
  readonly sentTo: Set<WebPushDeviceId>
  answeredBy: WebPushDeviceId | undefined
  timer: ReturnType<typeof setTimeout> | undefined
}

/** A notification button answered before the page did; the forwarded request is withdrawn with this reason. */
class AnsweredFromNotification extends Error {
  override readonly name = 'AnsweredFromNotification'
}

const TITLE_LIMIT = 120
/** Longest notification body, in grapheme clusters. */
export const BODY_LIMIT = 300
const ACTION_LIMIT = 40
const ACTIVITY_LIMIT = 80
/** Longest single detail line of a notification body, in grapheme clusters. */
export const DETAIL_LIMIT = 160

/**
 * Name a thread in notification titles.
 * @param ctx - Host context supplying the optional Session title service.
 * @param session - the thread, when it is loaded.
 * @param copy - the device's notification text.
 * @returns the thread's latest logged title, or the untitled text, truncated.
 */
export function threadTitle(ctx: Context, session: Session | undefined, copy: Copy): string {
  const title = session === undefined ? undefined : ctx.get('sessionTitle')?.get(session)?.title.trim()
  return truncate(title === undefined || title === '' ? copy('thread.untitled') : title, TITLE_LIMIT)
}

/** Live thread events, waiting questions and approvals, and the alerts they produce. */
export class ThreadAlerts {
  private readonly turns = new Map<SessionId, RunningTurn>()
  private readonly endings = new Map<SessionId, ReturnType<typeof setTimeout>>()
  private readonly progressShown = new Map<SessionId, Set<WebPushDeviceId>>()
  private readonly interactions = new Map<WebPushInteractionId, PendingInteraction>()
  private readonly services: PolicyServices

  /**
   * @param ctx - Host context supplying Session events and the answerer waterfalls, and the optional title,
   * nesting, reading, agent and job services.
   * @param policy - resolved timing and scope.
   * @param outbox - message queue of the registered devices.
   */
  constructor(
    private readonly ctx: Context,
    private readonly policy: AlertPolicy,
    private readonly outbox: AlertOutbox,
  ) {
    const nesting = (): Nesting => {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined) return NO_NESTING
      let parents: Readonly<Record<SessionId, SessionId>>
      try {
        parents = registry.sessionParents
      } catch {
        // The registry has not loaded its state yet; no thread is known to be nested or archived.
        return NO_NESTING
      }
      return { parents, detached: new Set(registry.detachedSessionIds), archived: new Set(registry.archivedSessionIds) }
    }
    this.services = {
      read: (sessionId, turn) => (ctx.get('sessionStatus')?.readState(sessionId)?.readTurn ?? 0) >= turn,
      archived: sessionId => nesting().archived.has(sessionId),
      nested: (sessionId) => {
        const { parents, detached } = nesting()
        return parents[sessionId] !== undefined && !detached.has(sessionId)
      },
      busy: (sessionId) => {
        const { parents, detached } = nesting()
        const agents = ctx.get('agents')?.list() ?? []
        const working = new Set<SessionId>([sessionId])
        for (let grew = true; grew;) {
          grew = false
          for (const [child, parent] of Object.entries(parents) as [SessionId, SessionId][]) {
            if (working.has(parent) && !working.has(child) && !detached.has(child)) {
              working.add(child)
              grew = true
            }
          }
          for (const agent of agents) {
            const { id, header } = agent.session
            const parent = header.origin === 'subagent' ? header.parentSession : undefined
            if (parent !== undefined && working.has(parent) && !working.has(id)) {
              working.add(id)
              grew = true
            }
          }
        }
        const running = new Set(agents.filter(agent => agent.status === 'running').map(agent => agent.session.id))
        const jobs = ctx.get('jobs')
        for (const id of working) {
          if (id !== sessionId && running.has(id)) return true
          if (jobs?.list(id).some(job => job.owner === id && (job.status === 'running' || job.status === 'stopping')) === true) return true
        }
        return false
      },
    }
  }

  /** Listen to live Session events and join the approval and question answerer chains ahead of the page answerer. */
  install(): void {
    this.ctx.on('session/event', (session, event) => { this.observe(session, event) })
    this.ctx.on('approval/request', (request, next) => this.approval(request, next), { prepend: true })
    this.ctx.on('user-questions/request', (request, next) => this.question(request, next), { prepend: true })
    this.ctx.effect(() => () => {
      for (const turn of this.turns.values()) clearTimeout(turn.timer)
      for (const timer of this.endings.values()) clearTimeout(timer)
      for (const pending of this.interactions.values()) clearTimeout(pending.timer)
      this.turns.clear()
      this.endings.clear()
      this.interactions.clear()
      this.progressShown.clear()
    }, 'web-push: alert timers')
  }

  /**
   * Answer a waiting question or approval with the button a device pressed.
   * @param interaction - the notification's interaction.
   * @param action - the pressed button's value.
   * @param deviceId - the device that pressed it, which then closes its own notification.
   * @returns `gone` when nothing waits for the answer any more.
   * @throws RemoteError `web-push/invalid-request` for an action the notification never offered.
   */
  answer(interaction: WebPushInteractionId, action: string, deviceId: WebPushDeviceId | undefined): WebPushAnswerResult {
    const pending = this.interactions.get(interaction)
    if (pending === undefined || !pending.answerable) return { outcome: 'gone' }
    pending.answeredBy = deviceId
    if (pending.settle(action)) {
      // The first answer wins; a second press in the same moment finds nothing waiting.
      this.interactions.delete(interaction)
      return { outcome: 'answered' }
    }
    pending.answeredBy = undefined
    throw new RemoteError('web-push/invalid-request', `web-push: interaction ${interaction} offers no action ${JSON.stringify(action)}`, {
      field: 'action',
    })
  }

  private observe(session: Session, event: SessionEvent): void {
    if (session.header.origin !== undefined) return
    switch (event.type) {
      case 'turn/start':
        this.started(session, event.data.turn, event.time)
        return
      case 'step/start': {
        const turn = this.turns.get(session.id)
        if (turn !== undefined) turn.step = event.data.step
        return
      }
      case 'tool/call': {
        const turn = this.turns.get(session.id)
        if (turn === undefined) return
        turn.calls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments })
        turn.activity = toolSummary(event.data.name, event.data.arguments, ACTIVITY_LIMIT)
        return
      }
      case 'assistant/message': {
        const turn = this.turns.get(session.id)
        const text = assistantText(event.data.message)
        if (turn !== undefined && text !== '') turn.text = text
        return
      }
      case 'turn/end':
        this.ended(session, event.data.turn, event.data.reason)
        return
      // Other events change nothing an alert shows.
      default:
        return
    }
  }

  private started(session: Session, turn: number, time: number): void {
    const ending = this.endings.get(session.id)
    if (ending !== undefined) {
      // The next turn continues the thread, so the previous turn's alert would arrive while it works.
      clearTimeout(ending)
      this.endings.delete(session.id)
    }
    clearTimeout(this.turns.get(session.id)?.timer)
    const running: RunningTurn = {
      session, turn, startedAt: time, step: 0, activity: undefined, text: undefined, shown: undefined, timer: undefined,
      calls: new Map(),
    }
    running.timer = setTimeout(() => { this.progress(running) }, this.policy.progressDelayMs)
    this.turns.set(session.id, running)
  }

  /** Whether turn ends and progress of the thread alert at all under the scope. */
  private inScope(sessionId: SessionId): boolean {
    if (this.services.archived(sessionId)) return false
    return this.policy.scope === 'all' || !this.services.nested(sessionId)
  }

  private progress(running: RunningTurn): void {
    running.timer = setTimeout(() => { this.progress(running) }, this.policy.progressIntervalMs)
    const sessionId = running.session.id
    if (!this.inScope(sessionId)) return
    const shown = `${running.step}\u0000${running.activity ?? ''}`
    if (shown === running.shown) return
    running.shown = shown
    const devices = this.progressShown.get(sessionId) ?? new Set<WebPushDeviceId>()
    const delivery: AlertDelivery = { ttlSeconds: Math.max(1, Math.ceil(this.policy.progressIntervalMs / 1000) * 2), urgency: 'normal' }
    for (const device of this.outbox.devices()) {
      if (!device.events.progress || device.maxActions === 0) continue
      const body = running.activity === undefined
        ? device.copy('body.progress', { step: Math.max(1, running.step) })
        : device.copy('body.progressActivity', { step: Math.max(1, running.step), activity: running.activity })
      this.outbox.enqueue(device.deviceId, {
        v: 1, type: 'show', tag: tagOf(sessionId), sessionId,
        title: device.copy('title.progress', { thread: this.threadTitle(running.session, device.copy) }),
        body, timestamp: running.startedAt, silent: true, renotify: false,
      }, delivery)
      devices.add(device.deviceId)
    }
    if (devices.size > 0) this.progressShown.set(sessionId, devices)
  }

  private ended(session: Session, turn: number, reason: Extract<SessionEvent, { type: 'turn/end' }>['data']['reason']): void {
    const running = this.turns.get(session.id)
    clearTimeout(running?.timer)
    this.turns.delete(session.id)
    let kind: AlertKind | undefined
    let body: (copy: Copy) => string = copy => copy('body.finished')
    switch (reason.kind) {
      case 'completed': {
        kind = 'finished'
        const text = running?.text === undefined ? undefined : plainExcerpt(running.text, BODY_LIMIT)
        if (text !== undefined && text !== '') body = () => text
        break
      }
      case 'error': {
        kind = 'failed'
        const message = truncate(reason.error.message.replace(/\s+/g, ' ').trim(), BODY_LIMIT)
        body = copy => message === '' ? copy('body.failed') : message
        break
      }
      case 'max-tokens':
        kind = 'failed'
        body = copy => copy('body.maxTokens')
        break
      // A stop the user asked for, a Host shutdown, a refused step, crash repair and fork seeds alert nobody.
      default:
        kind = undefined
    }
    clearTimeout(this.endings.get(session.id))
    this.endings.set(session.id, setTimeout(() => { this.finish(session, turn, kind, body) }, this.policy.quietMs))
  }

  private finish(session: Session, turn: number, kind: AlertKind | undefined, body: (copy: Copy) => string): void {
    this.endings.delete(session.id)
    const shown = this.progressShown.get(session.id)
    this.progressShown.delete(session.id)
    const alert = kind !== undefined
      && !this.services.read(session.id, turn)
      && this.inScope(session.id)
      && !(this.policy.scope === 'waiting' && this.services.busy(session.id))
      ? kind
      : undefined
    const delivery: AlertDelivery = { ttlSeconds: this.policy.alertTtlSeconds, urgency: 'high' }
    for (const device of this.outbox.devices()) {
      if (alert !== undefined && device.events[alert]) {
        this.outbox.enqueue(device.deviceId, {
          v: 1, type: 'show', tag: tagOf(session.id), sessionId: session.id,
          title: device.copy(alert === 'finished' ? 'title.finished' : 'title.failed', { thread: this.threadTitle(session, device.copy) }),
          body: body(device.copy), timestamp: Date.now(), silent: false, renotify: true,
        }, delivery)
      } else if (shown?.has(device.deviceId) === true) {
        this.outbox.enqueue(device.deviceId, {
          v: 1, type: 'close', tag: tagOf(session.id), sessionId: session.id,
          fallback: { title: this.threadTitle(session, device.copy), body: device.copy('body.finished') },
        }, { ...delivery, urgency: 'normal' })
      }
    }
  }

  private async approval(
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const session = request.agent.session
    if (session.header.origin !== undefined || !this.wanted('approval')) return next()
    const answered = Promise.withResolvers<ApprovalOutcome>()
    const outcomes = new Map<string, ApprovalOutcome>([['allow', 'allowed-once'], ['reject', 'rejected']])
    const detail = this.callDetail(session, request)
    const pending = this.open('approval', session, request, (device) => {
      const lines = [device.copy('body.approval', { tool: request.toolName })]
      if (detail !== undefined) lines.push(detail)
      const reason = request.reason?.trim()
      if (reason !== undefined && reason !== '') lines.push(truncate(reason, DETAIL_LIMIT))
      return this.interactionMessage(pending, device, 'title.approval', lines.join('\n'), [
        { action: 'allow', title: device.copy('action.allow') },
        { action: 'reject', title: device.copy('action.reject') },
      ])
    }, (action) => {
      const outcome = outcomes.get(action)
      if (outcome === undefined) return false
      answered.resolve(outcome)
      return true
    })
    return this.race(pending, next, answered.promise)
  }

  private async question(
    request: AskUserQuestionRequestEvent,
    next: () => Promise<AskUserQuestionAnswer>,
  ): Promise<AskUserQuestionAnswer> {
    const agent: Agent | undefined = request.agent
    const first = request.questions[0]
    if (agent === undefined || first === undefined || agent.session.header.origin !== undefined) return next()
    const intent = first.intent
    const kind = intent?.kind === 'approval' ? 'approval' : 'question'
    if (!this.wanted(kind)) return next()
    const session = agent.session
    const answered = Promise.withResolvers<AskUserQuestionAnswer>()
    const choices = request.questions.length === 1 && first.multiSelect !== true ? first.options ?? [] : []
    const pending = this.open(kind, session, request, (device) => {
      const actions = this.questionActions(first, choices, device)
      const lines = [truncate(first.question.trim(), BODY_LIMIT)]
      const detail = first.detail?.trim()
      if (intent?.kind === 'approval' && detail !== undefined && detail !== '') lines.push(truncate(detail, DETAIL_LIMIT))
      const options = first.options ?? []
      const buttons = pending.answerable ? Math.min(actions.length, device.maxActions) : 0
      if (options.length > buttons && intent?.kind !== 'approval') {
        const labels = options.map((option: AskUserQuestionOption) => option.label).join(' · ')
        lines.push(truncate(device.copy('body.options', { options: labels }), DETAIL_LIMIT))
      }
      return this.interactionMessage(pending, device, kind === 'approval' ? 'title.approval' : 'title.question', lines.join('\n'), actions)
    }, (action) => {
      const index = /^o(\d+)$/.exec(action)?.[1]
      const choice = index === undefined ? undefined : choices[Number(index)]
      if (choice === undefined) return false
      answered.resolve({ answers: [{ id: first.id, selected: [choice.label] }] })
      return true
    })
    return this.race(pending, next, answered.promise)
  }

  /**
   * Await the first of the page's answer and a notification button. A button
   * answer withdraws the request forwarded to pages through the signal
   * {@link open} wrote onto the request.
   */
  private async race<T>(pending: PendingInteraction, next: () => Promise<T>, answered: Promise<T>): Promise<T> {
    try {
      const fromPage = next().then(value => ({ value, notification: false }))
      const settled = await Promise.race([fromPage, answered.then(value => ({ value, notification: true }))])
      if (settled.notification) {
        // The withdrawn request rejects the forwarded answerer; that rejection is expected.
        fromPage.catch(() => undefined)
        pending.withdraw.abort(new AnsweredFromNotification('answered from a notification'))
      }
      return settled.value
    } finally {
      this.close(pending)
    }
  }

  private wanted(kind: AlertKind): boolean {
    return this.outbox.devices().some(device => device.events[kind])
  }

  /**
   * Register one waiting question or approval and schedule its notification. The waterfall passes
   * the one shared request object on, so a signal that also aborts when a notification button
   * answers is written onto it before delegating; a request that refuses the write gets
   * notifications without buttons.
   */
  private open(
    kind: 'question' | 'approval',
    session: Session,
    request: { readonly signal?: AbortSignal },
    message: (device: AlertDevice) => WebPushShowMessage,
    settle: (action: string) => boolean,
  ): PendingInteraction {
    const withdraw = new AbortController()
    const answerable = Reflect.set(request, 'signal', request.signal === undefined
      ? withdraw.signal
      : AbortSignal.any([request.signal, withdraw.signal]))
    const pending: PendingInteraction = {
      id: brandString<WebPushInteractionId>(randomUUID()), kind, session, withdraw, answerable, message, settle,
      sentTo: new Set(), answeredBy: undefined, timer: undefined,
    }
    this.interactions.set(pending.id, pending)
    pending.timer = setTimeout(() => { this.send(pending) }, this.policy.interactionDelayMs)
    return pending
  }

  private send(pending: PendingInteraction): void {
    pending.timer = undefined
    const delivery: AlertDelivery = { ttlSeconds: this.policy.alertTtlSeconds, urgency: 'high' }
    for (const device of this.outbox.devices()) {
      if (!device.events[pending.kind]) continue
      this.outbox.enqueue(device.deviceId, pending.message(device), delivery)
      pending.sentTo.add(device.deviceId)
    }
  }

  private close(pending: PendingInteraction): void {
    clearTimeout(pending.timer)
    this.interactions.delete(pending.id)
    const tag = tagOf(pending.session.id)
    const delivery: AlertDelivery = { ttlSeconds: this.policy.alertTtlSeconds, urgency: 'normal' }
    for (const device of this.outbox.devices()) {
      if (!pending.sentTo.has(device.deviceId) || device.deviceId === pending.answeredBy || device.maxActions === 0) continue
      this.outbox.enqueue(device.deviceId, { v: 1, type: 'close', tag, interaction: pending.id }, delivery)
    }
  }

  private interactionMessage(
    pending: PendingInteraction,
    device: AlertDevice,
    title: 'title.question' | 'title.approval',
    body: string,
    actions: readonly WebPushAction[],
  ): WebPushShowMessage {
    const sessionId = pending.session.id
    const shown = pending.answerable
      ? actions.slice(0, device.maxActions).map(action => ({ action: action.action, title: truncate(action.title, ACTION_LIMIT) }))
      : []
    return {
      v: 1, type: 'show', tag: tagOf(sessionId), sessionId,
      title: device.copy(title, { thread: this.threadTitle(pending.session, device.copy) }),
      body, timestamp: Date.now(), silent: false, renotify: true,
      ...shown.length === 0 ? {} : {
        interaction: pending.id,
        actions: shown,
        answerFailure: { title: device.copy('answerFailure.title'), body: device.copy('answerFailure.body') },
      },
    }
  }

  private questionActions(
    question: AskUserQuestionItem,
    choices: NonNullable<AskUserQuestionItem['options']>,
    device: AlertDevice,
  ): WebPushAction[] {
    const intent = question.intent
    if (intent?.kind === 'approval') {
      const approve = choices.findIndex(option => option.label === intent.approve)
      const reject = choices.findIndex(option => option.label === intent.reject)
      return [
        { action: `o${approve}`, title: device.copy('action.allow') },
        { action: `o${reject}`, title: device.copy('action.reject') },
      ].filter(action => action.action !== 'o-1')
    }
    return choices.map((option, index) => ({ action: `o${index}`, title: option.label }))
  }

  private callDetail(session: Session, request: ApprovalRequestEvent): string | undefined {
    if (request.callId === undefined) return undefined
    const call = this.turns.get(session.id)?.calls.get(request.callId)
    if (call === undefined) return undefined
    const summary = toolSummary(call.name, call.arguments, DETAIL_LIMIT + call.name.length + 2)
    return summary === call.name ? undefined : summary.slice(call.name.length + 2)
  }

  private threadTitle(session: Session, copy: Copy): string {
    return threadTitle(this.ctx, session, copy)
  }
}
