/** Configure window chrome in the isolated Cloud Web document. */

import { markDocumentPlatform, syncWindowFullscreen } from './preload-platform.ts'
import {
  CLOUD_BOT_STORAGE_KEY,
  CLOUD_CODE_SELECTION_KEY,
  CLOUD_NAVIGATION_ARGUMENT,
  CLOUD_NAVIGATION_RESTORED_KEY,
  CLOUD_PANEL_STORAGE_KEY,
  readCloudNavigationState,
} from './cloud-navigation.ts'

function readCloudNavigationSeed(): ReturnType<typeof readCloudNavigationState> {
  if (location.pathname !== '/') return undefined
  const argument = process.argv.find(value => value.startsWith(CLOUD_NAVIGATION_ARGUMENT))
  if (argument === undefined) return undefined
  try {
    const payload: unknown = JSON.parse(decodeURIComponent(argument.slice(CLOUD_NAVIGATION_ARGUMENT.length)))
    if (typeof payload !== 'object' || payload === null || !('origin' in payload) || !('navigation' in payload)
      || payload.origin !== location.origin) return undefined
    return readCloudNavigationState(payload.navigation)
  } catch {
    return undefined
  }
}

function restoreCloudNavigation(): void {
  if (process.isMainFrame !== true) return
  const navigation = readCloudNavigationSeed()
  if (navigation === undefined) return
  try {
    if (sessionStorage.getItem(CLOUD_NAVIGATION_RESTORED_KEY) !== null) return
    if (navigation.panel !== null && sessionStorage.getItem(CLOUD_PANEL_STORAGE_KEY) === null) {
      sessionStorage.setItem(CLOUD_PANEL_STORAGE_KEY, navigation.panel)
    }
    if (navigation.bot !== null && sessionStorage.getItem(CLOUD_BOT_STORAGE_KEY) === null) {
      sessionStorage.setItem(CLOUD_BOT_STORAGE_KEY, navigation.bot)
    }
    sessionStorage.setItem(CLOUD_NAVIGATION_RESTORED_KEY, '1')
    if (navigation.session !== undefined && localStorage.getItem(CLOUD_CODE_SELECTION_KEY) === null) {
      localStorage.setItem(CLOUD_CODE_SELECTION_KEY, JSON.stringify(navigation.session))
    }
  } catch {
    // Cloud still loads when renderer storage is unavailable.
  }
}

restoreCloudNavigation()

syncWindowFullscreen()

// The Cloud document uses Web shortcuts and has no native keyboard bridge.
const installCaption = (): void => {
  const style = document.createElement('style')
  style.textContent = `
    html { --yh-cloud-caption-height: 36px; --dsh-frame-overlay-top: calc(20px + var(--yh-cloud-caption-height)); }
    html[data-fullscreen] { --yh-cloud-caption-height: 0px; }
    html body {
      box-sizing: border-box;
      padding-block-start: var(--yh-cloud-caption-height);
      background-color: var(--yh-alias-bg-base, var(--dsh-boot-bg, Canvas));
    }
    body::before {
      content: '';
      position: fixed;
      inset: 0 0 auto;
      height: var(--yh-cloud-caption-height);
      pointer-events: none;
      -webkit-app-region: drag;
    }
  `
  document.head.append(style)
}
if (process.platform === 'darwin') markDocumentPlatform('cloud')
else if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', installCaption, { once: true })
else installCaption()
