import { onBeforeUnmount } from "vue"

export interface LongPressPoint {
  x: number
  y: number
  target: HTMLElement
}

const HOLD_MS = 500
const SLOP = 10
const SETTLE_MS = 600
const IGNORED = "button, input, label"

// Touch long press that behaves like a right click: swallows the trailing click and the native contextmenu
export function useLongPress(onPress: (point: LongPressPoint) => void) {
  let timer = 0
  let settle = 0
  let startX = 0
  let startY = 0
  let target: HTMLElement | null = null
  let fired = false
  let touching = false

  function cancel() {
    clearTimeout(timer)
    timer = 0
    target = null
    window.removeEventListener("scroll", cancel, true)
  }

  function onPointerdown(e: PointerEvent) {
    if (e.pointerType !== "touch" || !e.isPrimary) return
    clearTimeout(settle)
    cancel()
    touching = true
    fired = false
    const el = e.target as HTMLElement
    if (el.closest(IGNORED)) return
    startX = e.clientX
    startY = e.clientY
    target = el
    window.addEventListener("scroll", cancel, true)
    timer = window.setTimeout(() => {
      const t = target
      cancel()
      if (!t) return
      fired = true
      navigator.vibrate?.(10)
      onPress({ x: startX, y: startY, target: t })
    }, HOLD_MS)
  }

  function onPointermove(e: PointerEvent) {
    if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > SLOP) cancel()
  }

  function end() {
    cancel()
    clearTimeout(settle)
    settle = window.setTimeout(() => {
      touching = false
      fired = false
    }, SETTLE_MS)
  }

  function onClickCapture(e: MouseEvent) {
    if (!fired) return
    fired = false
    e.preventDefault()
    e.stopPropagation()
  }

  // True for the contextmenu a touch long press produces natively (Android Chrome)
  function isTouchContextMenu(e: MouseEvent) {
    return touching || (e as PointerEvent).pointerType === "touch"
  }

  onBeforeUnmount(() => {
    cancel()
    clearTimeout(settle)
  })

  return { onPointerdown, onPointermove, onPointerup: end, onPointercancel: end, onClickCapture, isTouchContextMenu }
}
