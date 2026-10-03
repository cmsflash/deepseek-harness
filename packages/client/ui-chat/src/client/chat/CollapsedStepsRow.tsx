import { Fragment, memo, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatFlowSlotProps, CollapsedMetricOwnerProps } from '../contract/slots.ts'
import { formatDuration } from './StatsPills.tsx'
import { formatTokens } from './token-format.ts'
import type { CollapsedStepMetrics } from './step-collapse.ts'
import css from './CollapsedStepsRow.module.css'

/** Props of one collapsed-steps summary row. */
export interface CollapsedStepsRowProps {
  /** Backend turn owning the hidden steps. */
  turn: number
  /** Step of the human input starting this response group. */
  startStep: number
  /** Node keys this row hides, passed to contributors so they fold the same set. */
  keys: readonly string[]
  metrics: CollapsedStepMetrics
  expanded: boolean
  /** Whether this group's withheld steps are being read back right now. */
  loading: boolean
  onToggle: () => void
  /** Contributed figures, rendered after every built-in one. */
  renderSlot: ChatFlowSlotProps['renderSlot']
  /** The owning flow's locale seat. */
  t: ChatFlowSlotProps['t']
}

/**
 * One row standing in for a response group's settled steps: the work they
 * did, and the control that reveals them. Expansion is all-or-nothing for the
 * group, so the disclosure control is the only affordance and needs no
 * per-step state.
 *
 * The control and the figures are siblings rather than nested, so a
 * contributed figure may carry its own interactive content without landing
 * inside a button.
 */
export const CollapsedStepsRow = memo(function CollapsedStepsRow({
  turn, startStep, keys, metrics, expanded, loading, onToggle, renderSlot, t,
}: CollapsedStepsRowProps) {
  const parts: ReactNode[] = []
  if (metrics.elapsedMs > 0) {
    parts.push(<span key="elapsed" className={css.metric}>{formatDuration(metrics.elapsedMs, t)}</span>)
  }
  // A group hiding only context records no model call; "0 steps" would mislead.
  if (metrics.steps > 0) {
    parts.push(<span key="steps" className={css.metric}>{t('collapse.steps', { count: metrics.steps })}</span>)
  }
  if (metrics.calls > 0) {
    parts.push(<span key="calls" className={css.metric}>{t('collapse.calls', { count: metrics.calls })}</span>)
  }
  if (metrics.contextInjections > 0) {
    parts.push(
      <span key="context" className={css.metric}>
        {t(metrics.contextInjections === 1 ? 'collapse.contextInjection' : 'collapse.contextInjections', {
          count: metrics.contextInjections,
        })}
      </span>,
    )
  }
  const tokens = metrics.inputTokens + metrics.outputTokens
  if (tokens > 0) {
    parts.push(
      <span key="tokens" className={css.metric}>
        {t('collapse.tokens', {
          total: formatTokens(tokens, t),
          input: formatTokens(metrics.inputTokens, t),
          output: formatTokens(metrics.outputTokens, t),
        })}
      </span>,
    )
  }
  if (metrics.added > 0 || metrics.removed > 0) {
    parts.push(
      <span key="lines" className={css.metric}>
        <span className={css.added}>{t('collapse.linesAdded', { added: metrics.added })}</span>
        {' / '}
        <span className={css.removed}>{t('collapse.linesRemoved', { removed: metrics.removed })}</span>
      </span>,
    )
  }
  if (metrics.files > 0) {
    parts.push(<span key="files" className={css.metric}>{t('collapse.files', { count: metrics.files })}</span>)
  }
  const owner: CollapsedMetricOwnerProps = { turn, startStep, keys, steps: metrics.steps, calls: metrics.calls }
  return (
    <div className={css.row} data-collapsed-turn={turn} data-collapsed-group={`${String(turn)}:${String(startStep)}`}>
      <button
        type="button"
        className={css.disclosure}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className={css.chevron} aria-hidden>
          {expanded ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
        </span>
        <span className={css.metrics}>
          {parts.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && <span className={css.sep} aria-hidden>·</span>}
              {part}
            </Fragment>
          ))}
          {loading && (
            <>
              {parts.length > 0 && <span className={css.sep} aria-hidden>·</span>}
              <span className={css.metric} role="status">{t('loading')}</span>
            </>
          )}
        </span>
      </button>
      {/* Contributed figures follow every built-in one, so a plugin never has
          to reserve an order band against figures this row may add later. */}
      <span className={css.contributed}>
        {renderSlot('conversation.chat.collapsedMetric', owner)}
      </span>
    </div>
  )
})
