import { readState, run } from './control'
import { MODES } from './lib/modes'

const volume = (by: number) => {
  const now = (readState().video as { setVolume?: number } | undefined)?.setVolume ?? 30
  return run('volume', [Math.max(0, Math.min(100, now + by))])
}

/** Physical keys, so they sit in the same place on AZERTY and QWERTY. */
const KEYS: Record<string, () => Promise<unknown>> = {
  Space: () => run('togglecount'),
  ArrowRight: () => run('next'),
  ArrowLeft: () => run('prev'),
  ArrowUp: () => volume(10),
  ArrowDown: () => volume(-10),
  KeyR: () => run('restart'),
  KeyS: () => run('togglespeed'),
  KeyM: () => run('modes'),
  Escape: () => run('songs'),
  KeyL: () => run('songs'),
}

MODES.forEach((m, i) => (KEYS[`Digit${i + 1}`] = () => run('mode', [m.id])))

const typing = (el: HTMLElement) =>
  el.isContentEditable || el.matches('textarea, select, input:not([type=range]):not([type=checkbox]):not([type=button])')

export function initShortcuts(): () => void {
  // :focus-visible will not do: any key press turns it on for a clicked button.
  let tabbing = false
  const onPointer = () => (tabbing = false)
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') tabbing = true
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return
    const action = KEYS[e.code]
    const el = e.target instanceof HTMLElement ? e.target : null
    if (!action || (el && typing(el)) || document.querySelector('[role=dialog]')) return
    // Someone tabbing through the page expects Space to press the button.
    if (e.code === 'Space' && tabbing && el?.matches('button')) return
    e.preventDefault()
    // A button clicked earlier would otherwise be pressed again.
    if (e.code === 'Space') el?.blur()
    if (e.repeat && !e.code.startsWith('Arrow')) return
    if (e.repeat && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) return
    // Fails only while no video is open.
    action().catch(() => {})
  }
  window.addEventListener('keydown', onKey)
  window.addEventListener('pointerdown', onPointer)
  return () => {
    window.removeEventListener('keydown', onKey)
    window.removeEventListener('pointerdown', onPointer)
  }
}
