/** Compact status card for the vendored Compound skills. */
import type { ReactNode } from 'react'
import {
  Button, IconCheckCircleOutlineRegular, IconCloseOutlineRegular, IconDownloadOutlineRegular,
  IconInfoOutlineRegular, IconLoadingOutlineRegular, IconRefreshOutlineRegular, Modal,
} from '@yharness/client-ui-primitives'
import type { InjectFace, PropsLocale } from '@yharness/client-ui-slots'
import type { CompoundUpdateFace } from './controller.ts'
import { GitHubAccessForm } from './GitHubAccessForm.tsx'
import css from './UpdatePanel.module.css'

/**
 * Render the installed version and, only for a published release, its steps.
 *
 * An unreachable upstream is ordinary information rather than a warning: the
 * card keeps one quiet line with the installed version and moves the technical
 * reason into the line's tooltip. When the host can name a repository the token
 * could unlock, the access form replaces that line and explains the next step.
 * The update block and its steps appear only when a release can be applied.
 * @param props - locale plus the indicator's data and actions.
 * @returns the card, or null while it is closed.
 */
export function UpdatePanel({ t, useUpdate, hide, refresh, apply, connectGitHub }: PropsLocale<'compoundUpdate'> & InjectFace<CompoundUpdateFace>): ReactNode {
  const open = useUpdate(state => state.open)
  const phase = useUpdate(state => state.phase)
  const status = useUpdate(state => state.status)
  const progress = useUpdate(state => state.apply)
  if (!open) return null
  const githubRef = status?.githubCredentialRef
  const showAccessForm = status !== null && githubRef !== undefined && connectGitHub !== undefined
  return (
    <Modal open onClose={hide} title={t('title')} headless className={css.card as string}>
      <div className={css.heading}>
        <span className={css.titleIcon} aria-hidden="true"><IconDownloadOutlineRegular size={16} /></span>
        <h2 className={css.title}>{t('title')}</h2>
        {status !== null && <span className={css.version}>{status.vendored}</span>}
      </div>
      {phase === 'loading' && <p className={css.line} role="status" aria-live="polite">
        <span className={css.lineIcon} aria-hidden="true"><IconLoadingOutlineRegular className={css.spinner} size={14} /></span>
        <span>{t('checking')}</span>
      </p>}
      {status !== null && status.error !== null && !showAccessForm && <p className={css.line} role="status" aria-live="polite" title={status.error}>
        <span className={css.lineIcon} aria-hidden="true"><IconInfoOutlineRegular size={14} /></span>
        <span>{t('installedUnavailable', { vendored: status.vendored })}</span>
      </p>}
      {status !== null && status.error === null && <p
        className={`${css.line} ${status.updateAvailable ? css.lineAvailable : css.lineCurrent}`}
        role="status"
        aria-live="polite"
      >
        <span className={css.lineIcon} aria-hidden="true">
          {status.updateAvailable
            ? <IconDownloadOutlineRegular size={14} />
            : <IconCheckCircleOutlineRegular size={14} />}
        </span>
        <span>
          {status.updateAvailable
            ? t('available', { upstream: status.upstream ?? '', vendored: status.vendored })
            : t('installedCurrent', { vendored: status.vendored })}
        </span>
      </p>}
      {showAccessForm && <GitHubAccessForm
        refName={githubRef}
        repository={status.repository}
        connect={connectGitHub}
        t={t}
      />}
      {status?.updateAvailable === true && <>
        <h3 className={css.subtitle}>{t('stepsTitle')}</h3>
        <p className={css.detail}>{t('restartHint')}</p>
        {progress.phase === 'failed' && <p className={css.detail}>{t('updateFailed', { reason: progress.error ?? '' })}</p>}
        <p className={css.detail}>
          {t('repository')}: <a className={css.link} href={`https://github.com/${status.repository}`} target="_blank" rel="noreferrer">{status.repository}</a>
        </p>
      </>}
      <div className={css.actions}>
        {status?.updateAvailable === true && <Button variant="primary" size="sm" icon={<IconDownloadOutlineRegular size={14} />} disabled={progress.phase === 'running' || progress.phase === 'done'} aria-busy={progress.phase === 'running'} onClick={apply}>
          {progress.phase === 'running'
            ? t('updating')
            : progress.phase === 'done' ? t('updated') : t('update', { upstream: status.upstream ?? '' })}
        </Button>}
        <Button variant="ghost" size="sm" icon={<IconRefreshOutlineRegular size={14} />} onClick={refresh}>{t('refresh')}</Button>
        <Button variant="ghost" size="sm" icon={<IconCloseOutlineRegular size={14} />} onClick={hide}>{t('close')}</Button>
      </div>
    </Modal>
  )
}
