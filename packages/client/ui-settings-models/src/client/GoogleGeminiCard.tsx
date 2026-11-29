/** API-key setup and additive catalog refresh for Google AI Studio. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { LlmDiscoveredModel, SettingsNamespaceView } from '@yharness/api-remotes/client'
import { IconChevronRightOutlineRegular, IconRefreshOutlineRegular } from '@yharness/client-ui-primitives'
import type { JsonValue } from '@yharness/util-values'
import { apiKeyFailure } from './apiKey.ts'
import type { en } from './locales.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import styles from './ModelsSection.module.css'

/** The dedicated AI Studio route, separate from Google Vertex AI. */
export const googleGeminiProvider = 'google-gemini'

const baseURL = 'https://generativelanguage.googleapis.com/v1beta/openai'
const api = 'openai-completions'
const keyRef = 'GOOGLE_GEMINI_API_KEY'
const settingsPath = ['providers', googleGeminiProvider]
const emptyModels: readonly JsonValue[] = []

/** Read the preset's saved profile. An existing route with different settings remains editable as a custom provider.
 * @param namespace - the effective pi-ai settings.
 * @param schema - the settings path reader.
 * @returns the saved model list, undefined for a new route, or null for a conflicting route.
 */
export function googleGeminiModels(
  namespace: SettingsNamespaceView, schema: SettingsSchemaOperations,
): readonly JsonValue[] | undefined | null {
  const profile = schema.getPath(namespace.value, settingsPath)
  if (profile === undefined) return undefined
  if (schema.getPath(profile, ['baseURL']) !== baseURL || schema.getPath(profile, ['api']) !== api
    || schema.getPath(profile, ['apiKeyEnv']) !== keyRef) return null
  const models = schema.getPath(profile, ['models'])
  return Array.isArray(models) ? models : emptyModels
}

function chatModels(candidates: readonly LlmDiscoveredModel[]): { id: string; name: string }[] {
  const seen = new Set<string>()
  return candidates.flatMap(({ id: resource, name }) => {
    const id = resource.replace(/^models\//u, '')
    if (!/^gemini-\d+(?:\.\d+)*-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
      || /-(?:audio|embedding|image|live|tts)(?:-|$)/.test(id) || seen.has(id)) return []
    seen.add(id)
    const label = id.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
    return [{ id, name: name || label }]
  })
}

interface GoogleGeminiCardProps {
  namespace: SettingsNamespaceView
  models: readonly JsonValue[] | undefined
  connected: boolean
  keyWritable: boolean
  readOnly: boolean
  operations: ModelsOperations
  schema: SettingsSchemaOperations
  t: (key: keyof typeof en) => string
  onSaved: () => Promise<void>
  onDelete?: () => void
}

/** Render the AI Studio key setup and refresh newly advertised chat models when Models opens.
 * @param props - Models settings and the current credential state.
 * @returns the Gemini provider row and its inline setup form.
 */
export function GoogleGeminiCard({
  namespace, models, connected, keyWritable, readOnly, operations, schema, t, onSaved, onDelete,
}: GoogleGeminiCardProps) {
  const [editing, setEditing] = useState(false)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; failed: boolean }>()
  const inFlight = useRef(false)
  const autoRefreshStarted = useRef(false)
  const keyFailure = apiKeyFailure(key)

  const sync = useCallback(async (newKey?: string, quiet = false): Promise<void> => {
    if (readOnly || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      const result = await operations.discoverModels(namespace.ns, {
        provider: googleGeminiProvider, baseURL, api, ...newKey === undefined ? {} : { apiKey: newKey },
      })
      const discovered = result.kind === 'found' ? chatModels(result.models) : []
      if (discovered.length === 0) {
        setNotice({ text: t(result.kind === 'refused' ? 'geminiDiscoveryFailed' : 'geminiNoModels'), failed: true })
        return
      }
      const existing = models ?? emptyModels
      const ids = new Set(existing.map(model => schema.getPath(model, ['id'])))
      const additions = discovered.filter(model => !ids.has(model.id))

      if (models === undefined || additions.length > 0) {
        const written = await operations.writeSettings(namespace.ns, models === undefined ? [{
          op: 'set', path: settingsPath, value: {
            displayName: t('geminiTitle'), baseURL, api, apiKeyEnv: keyRef, models: additions,
          },
        }] : [{ op: 'set', path: [...settingsPath, 'models'], value: [...existing, ...additions] }], namespace.revision)
        if (written.kind !== 'written') {
          setNotice({ text: t(written.kind === 'conflict' ? 'geminiConflict' : 'geminiSaveFailed'), failed: true })
          return
        }
      }
      if (newKey !== undefined) {
        const failure = await operations.storeCredential(keyRef, newKey)
        if (failure !== undefined) {
          await onSaved()
          setNotice({ text: t('geminiSaveFailed'), failed: true })
          return
        }
        autoRefreshStarted.current = true
        setKey('')
        setEditing(false)
      }
      if (newKey !== undefined || additions.length > 0) await onSaved()
      if (!quiet) setNotice({ text: t('geminiUpdated'), failed: false })
    } catch {
      setNotice({ text: t('geminiSaveFailed'), failed: true })
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [models, namespace.ns, namespace.revision, onSaved, operations, readOnly, schema, t])

  useEffect(() => {
    if (!connected || readOnly || autoRefreshStarted.current) return
    autoRefreshStarted.current = true
    void sync(undefined, true)
  }, [connected, readOnly, sync])

  return (
    <li className={styles['rowCard']} data-provider-open={editing || busy || notice !== undefined || undefined}>
      <div className={styles['rowHead']}>
        <div className={styles['providerSummary']}>
          <span className={styles['rowName']} data-yh-part="provider-model-label">{t('geminiTitle')}</span>
          <span className={styles['providerDetail']}>{t(connected ? 'geminiConnected' : 'geminiNeedsKey')}</span>
        </div>
        <div className={styles['rowActions']}>
          {connected && <button type="button" className={`${styles['secondaryButton']} ${styles['providerSecondaryAction']}`}
            aria-label={t('geminiRefresh')} disabled={busy || readOnly} onClick={() => { void sync() }}>
            <span className={styles['providerActionLabel']}>{t('geminiRefresh')}</span>
            <span className={styles['providerActionIcon']} aria-hidden="true"><IconRefreshOutlineRegular size={16} /></span>
          </button>}
          <button type="button" className={`${styles['secondaryButton']} ${styles['providerSelect']}`} disabled={busy || readOnly || !keyWritable}
            aria-expanded={editing} aria-label={t(connected ? 'geminiChangeKey' : 'geminiConnectLabel')}
            onClick={() => { setEditing(!editing); setKey(''); setNotice(undefined) }}>
            <span className={styles['providerActionLabel']}>{t(connected ? 'edit' : 'geminiConnect')}</span>
            <span className={styles['providerActionIcon']} aria-hidden="true"><IconChevronRightOutlineRegular size={16} /></span>
          </button>
        </div>
      </div>
      {(editing || busy || notice !== undefined) && <div className={styles['providerPanel']}>
        <div className={styles['providerPanelIntro']}>
          <span className={styles['rowName']}>{t('geminiTitle')}</span>
          <p className={styles['providerDetail']}>{t(connected ? 'geminiConnected' : 'geminiNeedsKey')}</p>
        </div>
        {editing && (
          <form className={styles['editor']} onSubmit={(event) => { event.preventDefault(); if (key && keyFailure === undefined) void sync(key.trim()) }}>
            <label className={styles['field']}>
              <span className={styles['fieldLabel']}>{t('keyInput')}</span>
              <input className={styles['input']} type="password" autoComplete="new-password" value={key} disabled={busy}
                onChange={(event) => { setKey(event.target.value) }} aria-invalid={keyFailure !== undefined} />
            </label>
            {keyFailure !== undefined && <p className={styles['error']} role="alert">{t(keyFailure)}</p>}
            <div className={styles['geminiActions']}>
              <a className={styles['linkButton']} href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">{t('geminiGetKey')}</a>
              <button type="submit" className={styles['primaryButton']} disabled={busy || !key || keyFailure !== undefined}>{t('geminiSaveKey')}</button>
              {onDelete !== undefined && <button type="button" className={styles['dangerButton']} disabled={busy || readOnly} onClick={onDelete}>
                {t('remove')}
              </button>}
            </div>
          </form>
        )}
        {busy && <p className={styles['providerDetail']} role="status">{t('geminiChecking')}</p>}
        {notice !== undefined && <p className={styles[notice.failed ? 'error' : 'savedNotice']} role={notice.failed ? 'alert' : 'status'}>{notice.text}</p>}
      </div>}
    </li>
  )
}
