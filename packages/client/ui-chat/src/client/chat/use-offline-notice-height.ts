/**
 * The offline notice's height, published for the Chat aside layer. Both stick
 * to the top of one scrollport, and CSS cannot offset a sticky element by the
 * height of a sibling.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * Keep `--dsh-chat-offline-height` on the notice's parent at the notice's height while the notice renders.
 * @param shown - whether the notice renders.
 * @returns the ref the notice element takes.
 */
export function useOfflineNoticeHeight(shown: boolean): RefObject<HTMLDivElement | null> {
  const notice = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = notice.current
    const frame = element?.parentElement
    if (element === null || frame === null || frame === undefined) return
    const publish = (): void => { frame.style.setProperty('--dsh-chat-offline-height', `${element.offsetHeight}px`) }
    publish()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(publish)
    observer?.observe(element)
    return () => {
      observer?.disconnect()
      frame.style.removeProperty('--dsh-chat-offline-height')
    }
  }, [shown])
  return notice
}
