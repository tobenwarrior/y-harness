/** Owner-only setup for the private Compound Skills release repository. */
import { useState, type ReactNode } from 'react'
import { Button, Input } from '@yharness/client-ui-primitives'
import type { PropsLocale } from '@yharness/client-ui-slots'
import css from './UpdatePanel.module.css'

interface GitHubAccessFormProps extends PropsLocale<'compoundUpdate'> {
  refName: string
  repository: string
  connect: (ref: string, token: string) => Promise<boolean>
}

const tokenPattern = /^github_pat_[A-Za-z0-9_]+$/u

/**
 * Accept a fine-grained read token without retaining it after submission.
 * @param props - Host credential reference, repository and write operation.
 * @returns the private release access form.
 */
export function GitHubAccessForm({ refName, repository, connect, t }: GitHubAccessFormProps): ReactNode {
  const [token, setToken] = useState('')
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const busy = state === 'saving'
  const credential = token.trim()
  const params = new URLSearchParams({
    name: 'Y Harness Compound Skills',
    target_name: repository.split('/')[0] ?? '',
    contents: 'read',
  })
  return <form className={css.githubForm} onSubmit={async (event) => {
    event.preventDefault()
    if (busy || !tokenPattern.test(credential)) return
    setState('saving')
    setToken('')
    try {
      setState(await connect(refName, credential) ? 'saved' : 'failed')
    } catch {
      setState('failed')
    }
  }}>
    <p className={css.detail}>{t('githubAccess', { repository })}</p>
    <p className={css.detail}>{t('githubTokenScope')}</p>
    <a className={css.link} href={`https://github.com/settings/personal-access-tokens/new?${params}`} target="_blank" rel="noreferrer">
      {t('githubCreateToken')}
    </a>
    <Input type="password" autoComplete="new-password" aria-label={t('githubTokenLabel')} disabled={busy} value={token}
      onChange={(event) => { setToken(event.currentTarget.value); setState('idle') }} />
    {state === 'saved' && <p className={css.detail} role="status">{t('githubRejected')}</p>}
    {state === 'failed' && <p className={css.detail} role="alert">{t('githubSaveFailed')}</p>}
    <Button variant="primary" size="sm" type="submit" disabled={busy || !tokenPattern.test(credential)} aria-busy={busy}>
      {t(busy ? 'githubConnecting' : 'githubConnect')}
    </Button>
  </form>
}
