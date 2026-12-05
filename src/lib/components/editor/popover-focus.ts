/**
 * Focus moves into a popover as it opens, so the keyboard is where the eyes
 * are. A button, never a field: a field would raise a phone's keyboard over
 * the popover. Tab is left free, since a click outside also closes it.
 */
export function popoverFocus(node: HTMLElement) {
	node.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}
