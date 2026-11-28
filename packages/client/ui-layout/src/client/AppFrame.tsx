/**
 * Three-column shell frame, registered into the built-in 'root' slot (the web
 * shell renders only 'root'). Owns the grid tracks (sidebar | center |
 * rightbar), the drag handles (pointer capture + rAF throttle), the column
 * solve (columns.ts), and the child-slot render decisions: the sidebar slot
 * receives live parameters from that solve. The root-scoped main slot selects
 * the Conversation or a global panel. Each column occupant owns its Session
 * binding and reports the geometry it needs.
 *
 * The right column is a track, not a box: its occupant draws its panel anchored
 * to the frame's right edge at the resolved normal width, and the
 * track only decides whether the centre makes room for it. The occupant reports
 * shown/track/fullscreen through `ctx.layout`; fullscreen keeps the reported
 * track but hides the outer resize handle. The frame publishes the left
 * column's grid width as `--dsh-sidebar-width` so a fullscreen occupant can
 * leave that column uncovered. At or below MOBILE_MAX, outside the desktop app,
 * the frame instead stacks the full-screen thread list and thread page in one
 * track; the fullscreen right panel is a third level. phone-history.ts supplies
 * platform back actions.
 * Everything arrives through the framework shares — zero cordis or framework
 * imports, zero self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import { CENTER_MIN, clampWidth, computeColumns, MOBILE_MAX, RIGHTBAR_DEFAULT_RATIO, RIGHTBAR_MAX_RATIO, RIGHTBAR_MIN, SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_DRAWER_BREAKPOINT } from './columns.ts'
import { DocumentTitle } from './DocumentTitle.tsx'
import { desktopApp } from './phone-history.ts'
import type { createLayoutStore } from './stores.ts'
import css from './AppFrame.module.css'

/** Browser posture and frame commands supplied by the root registration. */
export interface AppFrameInjected {
  hooks: { foldedLandscape: HostObservable<boolean> }
  /** Leave the phone layout's current view for the one below it. */
  navigateBack: () => void
}

/** Full composed props: runtime, child slots, store, locale, and injected posture. */
export type AppFrameProps =
  & PropsRuntime<'root'>
  & PropsRenderSlots<'sidebar' | 'main' | 'rightbar' | 'shell.bottom' | 'shell.overlay' | 'shell.leading'>
  & PropsStore<ReturnType<typeof createLayoutStore>>
  & PropsLocale<'common'>
  & InjectFace<AppFrameInjected>

/**
 * Inert attribute props. React 18 forwards `inert` only as a string, and React 19 treats an empty
 * string as false; a non-empty string sets the attribute under both. Typed `object` because React 18's
 * DOM types omit `inert` and React 19's declare it boolean.
 */
function inertProps(inert: boolean): object {
  return inert ? { inert: 'inert' } : {}
}

/** Touch distance from the left edge that starts a back swipe. */
const EDGE_SWIPE_ZONE = 24
/** Share of the frame width past which a released back swipe completes. */
const EDGE_SWIPE_COMMIT_RATIO = 0.35
/** Release speed in px/ms past which a back swipe completes at any distance. */
const EDGE_SWIPE_FLICK = 0.5

/** Whether the page runs as an iOS home-screen app without Safari's own gesture. */
function standaloneIos(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true
}

/** Center column grid item (session-body building block). */
function CenterColumn(props: { children?: ReactNode; inert: boolean }) {
  return <div className={css.centerCol} {...inertProps(props.inert)}>{props.children}</div>
}

/** Subscribe to the main key without subscribing the column frame to each panel id. */
function MainPanel({ usePanelInfo, renderSlot }: Pick<PropsRuntime<'root'>, 'usePanelInfo'> & PropsRenderSlots<'main'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  return <div className={css.mainPanel} data-global-panel={panelId !== null || undefined}>
    {renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })}
  </div>
}

/**
 * Right column grid item. Zero-width unless the occupant asked for a track; the
 * occupant's panel is positioned against the column's right edge, which never
 * moves, so it can hang over the centre when there is no track.
 */
function RightbarColumn(props: { children?: ReactNode; inert: boolean }) {
  return <div className={css.rightbarCol} data-rightbar-col {...inertProps(props.inert)}>{props.children}</div>
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: { side: 'sidebar' | 'rightbar'; left: number; onStart: () => void; onDrag: (dx: number) => void; onEnd: () => void }) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null)
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

  const endDrag = useCallback(() => {
    const active = capture.current
    if (active === null) return
    capture.current = null
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  useEffect(() => endDrag, [endDrag])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current !== null) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    capture.current = { element: e.currentTarget, id: e.pointerId }
    origin.current = e.clientX
    latest.current = e.clientX
    callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    latest.current = e.clientX
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    callbacks.current.onDrag(e.clientX - origin.current)
    endDrag()
  }, [endDrag])
  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id === e.pointerId) endDrag()
  }, [endDrag])

  return (
    <div
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    />
  )
}

/** The three-column frame (see module doc). */
export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  useFoldedLandscape,
  actions,
  renderSlot,
  navigateBack,
  t,
}: AppFrameProps) {
  const layoutInfo = useStore(state => state.layoutInfo)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const viewport = layoutInfo.viewportWidth
  const foldedLandscape = useFoldedLandscape(matches => matches)

  // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
  useLayoutEffect(() => {
    const el = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return
    let raf: number | null = null
    let disposed = false
    const measure = () => {
      const width = el.getBoundingClientRect().width
      if (width > 0) actions.setViewportWidth(width)
    }
    measure()
    const scheduleMeasure = () => {
      if (disposed) return
      raf ??= requestAnimationFrame(() => {
        raf = null
        measure()
      })
    }
    const observer = new ResizeObserver(scheduleMeasure)
    observer.observe(el)
    // An emulated viewport change can leave the observed box without an observer callback.
    window.addEventListener('resize', scheduleMeasure)
    return () => {
      disposed = true
      observer.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [actions])

  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const phone = viewport <= MOBILE_MAX && !desktopApp()
  const drawer = viewport < SIDEBAR_DRAWER_BREAKPOINT && !phone && !windowsTitlebar
  const centeredSidebar = foldedLandscape && viewport >= SIDEBAR_DRAWER_BREAKPOINT
  const sidebarCollapsed = narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0
  const drawerOpen = drawer && !sidebarCollapsed
  // Entering drawer mode from a collapsed rail hides the backing immediately.
  const [sidebarTransition, setSidebarTransition] = useState({ drawer, collapsed: sidebarCollapsed, instant: true })
  if (sidebarTransition.drawer !== drawer || sidebarTransition.collapsed !== sidebarCollapsed) {
    setSidebarTransition({ drawer, collapsed: sidebarCollapsed, instant: drawer && sidebarCollapsed && sidebarTransition.collapsed })
  }
  const sidebarPreference = sidebarCollapsed
    ? 0
    : layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : layoutInfo.sidebar
  const rightbarPreference = layoutInfo.rightbar ?? viewport * RIGHTBAR_DEFAULT_RATIO
  // Desktop reopen controls occupy the frame's shell.leading seat (macOS) or
  // the Windows caption row; neither platform keeps an icon rail.
  const darwin = document.documentElement.dataset.platform === 'darwin'
  const collapsedWidth = drawer || phone || darwin || windowsTitlebar ? 0 : SIDEBAR_COLLAPSED
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  const normal = computeColumns(
    viewport, !layoutInfo.rightbarShown && narrow ? 0 : sidebarPreference, rightbarPreference, collapsedWidth, centeredSidebar,
  )
  const cols = computeColumns(
    viewport, drawer || phone ? 0 : sidebarPreference, layoutInfo.rightbarTrack ? rightbarPreference : 0, collapsedWidth, centeredSidebar,
  )
  const colsRef = useRef(cols)
  colsRef.current = cols
  const rightbarWidth = useRef(normal.rightbar)
  rightbarWidth.current = normal.rightbar

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0)
  const rightbarBase = useRef(0)
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false)
  // Track easing is scoped to discrete open/close and fold changes: data-animating
  // goes up when the sidebar presentation or the rightbar track flips and comes down
  // at transition end (timeout as the reduced-motion/covered-frame fallback).
  // Steady-state viewport updates stay instant (AppFrame.module.css), and so
  // does a toggle arriving together with a viewport change — that is the
  // responsive auto-collapse firing mid window-resize, where easing would
  // chase the live window edge. The counter restarts the settle window when a
  // re-toggle interrupts a running transition.
  const [animating, setAnimating] = useState(0)
  const trackToggle = `${sidebarCollapsed}:${layoutInfo.rightbarTrack}:${centeredSidebar}`
  const previousToggle = useRef(trackToggle)
  const previousViewport = useRef(viewport)
  // Arm the transition before child layout effects measure the new column widths.
  const animateTracks = previousViewport.current === viewport && (animating > 0 || previousToggle.current !== trackToggle)
  useLayoutEffect(() => {
    const viewportChanged = previousViewport.current !== viewport
    previousViewport.current = viewport
    if (viewportChanged) {
      previousToggle.current = trackToggle
      setAnimating(0)
      return
    }
    if (previousToggle.current === trackToggle) return
    previousToggle.current = trackToggle
    setAnimating(token => token + 1)
  }, [trackToggle, viewport])
  useEffect(() => {
    if (animating === 0) return
    const frame = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (frame === null) return
    const settle = () => { setAnimating(0) }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === frame && event.propertyName === 'grid-template-columns') settle()
    }
    frame.addEventListener('transitionend', onTransitionEnd)
    const timer = setTimeout(settle, 600)
    return () => {
      frame.removeEventListener('transitionend', onTransitionEnd)
      clearTimeout(timer)
    }
  }, [animating])
  const onDragEnd = useCallback(() => { setDragging(false) }, [])
  const onSidebarStart = useCallback(() => { sidebarBase.current = colsRef.current.sidebar; setDragging(true) }, [])
  const onSidebarDrag = useCallback((dx: number) => {
    actions.setSidebar(sidebarBase.current + dx)
  }, [actions])
  const onRightbarStart = useCallback(() => { rightbarBase.current = rightbarWidth.current; setDragging(true) }, [])
  const onRightbarDrag = useCallback((dx: number) => {
    actions.setRightbar(rightbarBase.current - dx)
  }, [actions])
  const productTitle = process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')
  // The rendered template lets the grid solve the squeeze natively: the centre
  // declares its protected minimum and the right column bids up to the clamped
  // preference, so a window resize lands in the same layout pass as the frame
  // edge. The JS solve lags the viewport by a ResizeObserver + rAF frame; when
  // it priced the squeeze itself, the centre column absorbed each width change
  // whole and was corrected two frames later — visible jitter. cols keeps only
  // the discrete decisions (track present, collapse state) and the drag base.
  const rightbarMax = cols.rightbar === 0 ? 0 : clampWidth(rightbarPreference, RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO)
  const sidebarWidth = phone
    ? viewport
    : drawer
      ? Math.min(layoutInfo.sidebar || SIDEBAR_DEFAULT, Math.max(0, viewport - 48))
      : cols.sidebar
  const sidebarAnimating = animateTracks && !dragging
  const sidebar = useMemo(() => renderSlot('sidebar', {
    collapsed: phone ? false : sidebarCollapsed,
    width: sidebarWidth,
    drawer,
    animating: sidebarAnimating,
  }), [renderSlot, phone, sidebarCollapsed, sidebarWidth, drawer, sidebarAnimating])
  const main = useMemo(() => (
    <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />
  ), [usePanelInfo, renderSlot])
  const overlays = useMemo(() => renderSlot('shell.overlay', {}), [renderSlot])
  // The leading seat serves drawers and fully hidden macOS sidebars.
  // Windows native captions keep their controls in the caption row instead.
  // AppFrame.module.css reserves clearance for the seat's rendered controls.
  const leading = useMemo(() => renderSlot('shell.leading', {}), [renderSlot])
  const leadingMounted = drawer || darwin && sidebarCollapsed
  const listShown = phone && !sidebarCollapsed
  const threadPageRef = useRef<HTMLDivElement | null>(null)
  const swipeLevel = phone && !listShown
    ? layoutInfo.rightbarShown ? 'panel' : 'thread'
    : null
  const navigateBackRef = useRef(navigateBack)
  navigateBackRef.current = navigateBack

  // The back swipe follows the finger through a frame custom property, not
  // React state, so a drag renders nothing. Release animates to the end
  // position, then clears the attributes; a completed swipe leaves the views
  // in the state the back action selected, so clearing moves nothing.
  useEffect(() => {
    const frame = frameRef.current
    const page = threadPageRef.current
    /* v8 ignore next -- both refs are attached by effect time: the frame and the thread page render unconditionally. */
    if (frame === null || page === null) return
    if (swipeLevel === null || !standaloneIos()) return
    let gesture: { x: number; y: number; time: number; dx: number; tracking: boolean | null } | null = null
    let settle: ReturnType<typeof setTimeout> | null = null
    const clear = () => {
      delete frame.dataset.swipe
      delete frame.dataset.swipeRelease
      frame.style.removeProperty('--dsh-phone-swipe')
    }
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (event.touches.length !== 1 || touch === undefined || touch.clientX > EDGE_SWIPE_ZONE || settle !== null) return
      gesture = { x: touch.clientX, y: touch.clientY, time: event.timeStamp, dx: 0, tracking: null }
    }
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (gesture === null || touch === undefined) return
      const dx = touch.clientX - gesture.x
      const dy = touch.clientY - gesture.y
      if (gesture.tracking === null) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
        gesture.tracking = dx > Math.abs(dy)
        if (!gesture.tracking) { gesture = null; return }
        frame.dataset.swipe = swipeLevel
      }
      event.preventDefault()
      gesture.dx = Math.max(0, dx)
      gesture.time = event.timeStamp
      frame.style.setProperty('--dsh-phone-swipe', `${gesture.dx}px`)
    }
    const onEnd = (event: TouchEvent) => {
      const ended = gesture
      gesture = null
      if (ended?.tracking !== true) return
      const width = frame.getBoundingClientRect().width
      const elapsed = Math.max(1, event.timeStamp - ended.time)
      const touch = event.changedTouches[0]
      const speed = touch === undefined ? 0 : (touch.clientX - ended.x - ended.dx) / elapsed
      const commit = event.type === 'touchend'
        && (ended.dx > width * EDGE_SWIPE_COMMIT_RATIO || (ended.dx > 0 && speed > EDGE_SWIPE_FLICK))
      frame.dataset.swipeRelease = ''
      frame.style.setProperty('--dsh-phone-swipe', commit ? `${width}px` : '0px')
      if (commit) navigateBackRef.current()
      settle = setTimeout(() => { settle = null; clear() }, 400)
    }
    page.addEventListener('touchstart', onStart, { passive: true })
    page.addEventListener('touchmove', onMove, { passive: false })
    page.addEventListener('touchend', onEnd)
    page.addEventListener('touchcancel', onEnd)
    return () => {
      page.removeEventListener('touchstart', onStart)
      page.removeEventListener('touchmove', onMove)
      page.removeEventListener('touchend', onEnd)
      page.removeEventListener('touchcancel', onEnd)
      // A completed swipe changes the level, which reruns this effect: the
      // pending settle still owns clearing the attributes it set.
      if (settle !== null) {
        const pending = settle
        settle = null
        clearTimeout(pending)
        setTimeout(clear, 400)
      } else {
        clear()
      }
    }
  }, [swipeLevel])

  return (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        '--dsh-sidebar-width': `${phone ? 0 : cols.sidebar}px`,
        gridTemplateColumns: phone
          ? 'minmax(0, 1fr)'
          : `${cols.sidebar}px minmax(${cols.rightbar === 0 ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${rightbarMax}px)`,
      } as CSSProperties}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-sidebar-drawer={drawer || undefined}
      data-phone-view={phone || undefined}
      data-sidebar-instant={drawer && sidebarCollapsed && sidebarTransition.instant || undefined}
      data-rightbar-collapsed={cols.rightbar === 0 || undefined}
      data-rightbar-fullscreen={layoutInfo.rightbarFullscreen || undefined}
      data-rightbar-instant={layoutInfo.rightbarInstant || undefined}
      data-dragging={dragging || undefined}
      data-animating={animateTracks || undefined}
    >
      <DocumentTitle
        productTitle={productTitle}
        useSessions={useSessions}
        usePanelInfo={usePanelInfo}
      />
      {drawer && <div className={css.drawerMask} data-sidebar-mask aria-hidden="true"
        onClick={drawerOpen ? () => { actions.toggleSidebar() } : undefined} />}
      <div className={css.sidebarCol}
        style={drawer || phone ? { width: sidebarWidth } : undefined}
        data-open={listShown || undefined}
        aria-hidden={phone && sidebarCollapsed ? true : undefined}
        {...inertProps((drawer || phone) && sidebarCollapsed)}>
        {sidebar}
      </div>
      <div
        ref={threadPageRef}
        className={css.threadPage}
        data-thread-page
        aria-hidden={listShown || undefined}
        {...inertProps(listShown || drawerOpen)}
      >
        {phone && (
          <button
            type="button"
            className={css.backButton}
            aria-label={t('back')}
            onClick={() => { navigateBack() }}
          >
            <IconChevronLeftOutlineRegular size={20} />
          </button>
        )}
        <CenterColumn inert={drawerOpen}>{main}</CenterColumn>
        <RightbarColumn inert={drawerOpen}>
          {renderSlot('rightbar', { width: normal.rightbar, viewportWidth: viewport, canShow: !phone && normal.rightbar > 0, phoneView: phone })}
        </RightbarColumn>
      </div>
      <div className={css.bottomRow} data-shell-bottom {...inertProps(drawerOpen)}>
        {renderSlot('shell.bottom', {})}
      </div>
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {leadingMounted && (
        <div className={css.leadingSeat} data-shell-leading {...inertProps(drawerOpen)}>
          {leading}
        </div>
      )}
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {!drawer && !phone && !centeredSidebar && !sidebarCollapsed && <DragHandle side="sidebar" left={cols.sidebar} onStart={onSidebarStart} onDrag={onSidebarDrag} onEnd={onDragEnd} />}
      {!phone && layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && normal.rightbar > 0 && (
        <DragHandle side="rightbar" left={viewport - normal.rightbar} onStart={onRightbarStart} onDrag={onRightbarDrag} onEnd={onDragEnd} />
      )}
    </div>
  )
}
