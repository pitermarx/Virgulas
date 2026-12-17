import { html } from 'htm/preact'
import { requestTakeover, tabLockState } from '../js/tabLock.js'

interface TabTakeoverScreenProps {
  onReady: () => void
}

/** The blocking screen a second tab shows while another tab owns the document. */
export const TabTakeoverScreen = ({ onReady }: TabTakeoverScreenProps) => {
  const waiting = tabLockState.value === 'waiting'

  async function takeOver() {
    if (waiting) return
    const acquired = await requestTakeover()
    if (acquired) onReady()
  }

  return html`
    <div class="tab-takeover" role="dialog" aria-modal="true" aria-labelledby="tab-takeover-title">
      <div class="tab-takeover-card">
        <h1 id="tab-takeover-title">Open in another tab</h1>
        <p>
          Virgulas is already open for editing in another tab. Taking over here locks the
          other tab first, so neither can overwrite the other.
        </p>
        <div class="tab-takeover-actions">
          <button type="button" class="lock-submit-btn" onClick=${takeOver} disabled=${waiting} autoFocus>
            ${waiting ? 'Waiting for the other tab…' : 'Take over here'}
          </button>
          <button type="button" class="toolbar-btn" onClick=${() => window.close()} disabled=${waiting}>
            Close this tab
          </button>
        </div>
        ${waiting && html`<p class="auth-hint" role="status">Close the other tab if it does not respond.</p>`}
      </div>
    </div>
  `
}
