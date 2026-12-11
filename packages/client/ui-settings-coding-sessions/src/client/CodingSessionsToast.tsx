/** Transient native-session outcomes outlive the Settings page. */
import type { ReactNode } from 'react'
import { Toast, IconWarningOutlineRegular } from '@yharness/client-ui-primitives'
import type { InjectFace, PropsLocale } from '@yharness/client-ui-slots'
import type { CodingSessionsFace } from './controller.ts'
/** @param props - retained notice, dismissal, and localized copy. @returns settled feedback through the shared shell toast. */
export function CodingSessionsToast({ useCodingSessions, dismissNotice, t }: InjectFace<Pick<CodingSessionsFace, 'hooks' | 'dismissNotice'>> & PropsLocale<'codingSessions'>): ReactNode {
  const notice = useCodingSessions(state => state.notice)
  if (notice === null) return null
  return notice.kind === 'failed' ? <Toast key={notice.seq} text={t(notice.kind)} icon={<IconWarningOutlineRegular />} onDone={dismissNotice} />
    : <Toast key={notice.seq} text={t(notice.kind)} tone="success" onDone={dismissNotice} />
}
