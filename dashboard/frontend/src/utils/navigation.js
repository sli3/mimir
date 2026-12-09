/**
 * Switch to `path` in place: push it onto the browser history, then fire a
 * `popstate` event so `AppRouter` renders the new page without a reload.
 *
 * @param {string} path - The pathname to show, e.g. '/radar'.
 */
export function navigate(path) {
  window.history.pushState({}, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/**
 * True for a plain primary-button click with no modifier key. Ctrl-, meta-,
 * shift-, alt- and middle-clicks return false, so the browser can still open
 * the link in a new tab or window.
 *
 * @param {MouseEvent|React.MouseEvent} event - The click event.
 * @returns {boolean}
 */
export function isPlainLeftClick(event) {
  return event.button === 0
    && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}
