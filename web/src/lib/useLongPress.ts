import { useCallback, useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'

interface LongPressOptions {
  onLongPress?: () => void
  enabled?: boolean
  delay?: number
  moveTolerance?: number
}

/**
 * Touch-friendly long press that cancels when the finger scrolls or leaves the target.
 * Call `consumeClick()` from the element's click handler so the click generated after a
 * successful long press does not also open the photo or follow the album link.
 */
export function useLongPress({
  onLongPress,
  enabled = true,
  delay = 520,
  moveTolerance = 10,
}: LongPressOptions) {
  const timerRef = useRef<number | null>(null)
  const startRef = useRef<{ x: number; y: number } | null>(null)
  const firedRef = useRef(false)
  const callbackRef = useRef(onLongPress)

  useEffect(() => {
    callbackRef.current = onLongPress
  }, [onLongPress])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    startRef.current = null
  }, [])

  useEffect(() => clearTimer, [clearTimer])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled || event.button !== 0 || !callbackRef.current) return
      clearTimer()
      firedRef.current = false
      startRef.current = { x: event.clientX, y: event.clientY }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        startRef.current = null
        firedRef.current = true
        navigator.vibrate?.(8)
        callbackRef.current?.()
      }, delay)
    },
    [clearTimer, delay, enabled],
  )

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!startRef.current) return
      if (Math.hypot(event.clientX - startRef.current.x, event.clientY - startRef.current.y) > moveTolerance) {
        clearTimer()
      }
    },
    [clearTimer, moveTolerance],
  )

  const consumeClick = useCallback(() => {
    if (!firedRef.current) return false
    firedRef.current = false
    return true
  }, [])

  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (enabled) event.preventDefault()
    },
    [enabled],
  )

  return {
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp: clearTimer,
      onPointerCancel: clearTimer,
      onPointerLeave: clearTimer,
      onContextMenu,
    },
    consumeClick,
  }
}
