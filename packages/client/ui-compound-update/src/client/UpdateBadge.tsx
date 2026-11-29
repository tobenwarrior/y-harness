/** Sidebar-foot status control for a pending or failed Compound skills check. */
import type { ReactNode } from 'react'
import {
  IconDownloadOutlineRegular, IconWarningTriangleOutlineRegular, Tooltip,
} from '@yharness/client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@yharness/client-ui-slots'
import type {} from '@yharness/client-ui-sidebar/client'
import type { CompoundUpdateFace } from './controller.ts'
import css from './UpdateBadge.module.css'

/**
 * Render the update status control; nothing renders before the first reading
 * or after a successful check finds no pending revision. The host applies
 * Compound updates automatically, so a current-state button would be noise.
 * The expanded sidebar uses a contextual row label; the collapsed rail keeps
 * the compact icon action and its tooltip.
 * @param props - sidebar geometry, locale, and the indicator's data and actions.
 * @returns the status control, or null before the first reading/current state.
 */
export function UpdateBadge({ wide, t, useUpdate, show }: PropsRuntime<'sidebar.footer.action'> & PropsLocale<'compoundUpdate'> & InjectFace<CompoundUpdateFace>): ReactNode {
  const status = useUpdate(state => state.status)
  if (status === null || (status.error === null && !status.updateAvailable)) return null
  const failed = status.error !== null
  const title = failed ? t('badgeError') : t('badge')
  return <Tooltip label={title} side={wide ? 'top' : 'right'} delayMs={500} disabled={wide}>
    <button
      type="button"
      className={`${css.badge} ${wide ? css.wide : css.rail} ${failed ? css.error : css.available}`}
      onClick={show}
      aria-label={title}
      data-yh-part="compound-update"
    >
      <span className={css.icon} aria-hidden="true">
        {failed
          ? <IconWarningTriangleOutlineRegular size={14} />
          : <IconDownloadOutlineRegular size={14} />}
      </span>
      {wide && <span className={css.label}>{title}</span>}
    </button>
  </Tooltip>
}
