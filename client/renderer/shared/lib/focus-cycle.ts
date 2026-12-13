import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/** 模态与侧栏里可参与 Tab 循环的元素。 */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, audio[controls], video[controls], [tabindex="0"]'

export function cycleTabFocus(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
  container: HTMLElement | null | undefined,
  selector: string,
  wrapOutside = false
): void {
  if (event.key !== 'Tab' || !container) {
    return
  }

  const focusable = Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    element => !element.hasAttribute('disabled') && element.getClientRects().length > 0
  )

  const first = focusable[0]
  const last = focusable.at(-1)
  const active = document.activeElement
  const outside = wrapOutside && !container.contains(active)

  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault()
    first?.focus()
  }
}

export function createFocusCycleHandler(
  selector: string = FOCUSABLE_SELECTOR,
  wrapOutside = false
): (event: ReactKeyboardEvent<HTMLElement>) => void {
  return (event: ReactKeyboardEvent<HTMLElement>): void => {
    cycleTabFocus(event, event.currentTarget, selector, wrapOutside)
  }
}

function nextButton(event: ReactKeyboardEvent, group: Element, selector: string) {
  const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>(selector))
  const current = buttons.findIndex(button => button === document.activeElement)
  const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1

  const index =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (current + step + buttons.length) % buttons.length

  event.preventDefault()
  event.stopPropagation()

  return buttons[index]
}

export function moveMenuFocus(event: ReactKeyboardEvent<HTMLElement>): void {
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    nextButton(event, event.currentTarget, 'button:not(:disabled)')?.focus()
  }
}

export function selectByArrow(event: ReactKeyboardEvent<HTMLButtonElement>): void {
  const button = event.currentTarget
  const tab = button.role === 'tab'

  if (
    !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) &&
    (tab || !['ArrowDown', 'ArrowUp'].includes(event.key))
  ) {
    return
  }

  const group = button.closest(tab ? '[role=tablist]' : '[role=radiogroup]')

  if (!group) {
    return
  }

  const next = nextButton(event, group, tab ? 'button[role=tab]:enabled' : 'button[role=radio]:enabled')

  if (next && next !== button) {
    next.focus()
    next.click()
  }
}
