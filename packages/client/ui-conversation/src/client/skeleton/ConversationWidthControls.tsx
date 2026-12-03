/** Adaptive width shared by the transcript and composer. */

/**
 * Publish the main chat canvas width on its frame until the canvas unmounts.
 * The module path also keeps incremental Cloud releases compatible.
 * @param body - the mounted chat canvas.
 * @returns a callback that removes the width and disconnects the observer.
 */
export function observeConversationWidth(body: HTMLDivElement): () => void {
  const target = body.parentElement ?? body
  const publishWidth = (): void => {
    target.style.setProperty('--dsh-conversation-column-width', `${body.offsetWidth}px`)
  }
  publishWidth()
  const observer = new ResizeObserver(publishWidth)
  observer.observe(body)
  return () => {
    observer.disconnect()
    target.style.removeProperty('--dsh-conversation-column-width')
  }
}
