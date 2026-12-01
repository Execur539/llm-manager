/**
 * Keeps a file dropped on the wrong part of the window from replacing the app.
 *
 * Electron's default for a file dropped on a page is to navigate the window to that file. The
 * attach drop zone calls preventDefault itself, but only while it is enabled and only over its
 * own area, so a drop on the sidebar, or while attaching is switched off, took the whole UI away.
 */

/** True when a drag carries files (as opposed to dragged text or an in-page element). */
export function isFileDrag(types: ArrayLike<string> | null | undefined): boolean {
  return !!types && Array.prototype.includes.call(types, 'Files')
}

/** Stops the browser's own handling of a stray file drag or drop anywhere in the window. */
export function blockStrayFileDrops(target: Pick<Window, 'addEventListener'>): void {
  const stop = (e: Event): void => {
    if (isFileDrag((e as DragEvent).dataTransfer?.types)) e.preventDefault()
  }
  target.addEventListener('dragover', stop)
  target.addEventListener('drop', stop)
}
