/** Host-scoped launch preference for a native coding agent. */
import { useId, useState, type ReactNode } from 'react'
import type { SettingsNamespaceView } from '@yharness/api-remotes/client'
import { SegmentedControl } from '@yharness/client-ui-primitives'
import type { ModelsSectionInjected } from './ModelsSection.tsx'
import type { ModelsOperations } from './operations.ts'
import styles from './ModelsSection.module.css'

interface NativeAgentModeProps {
  agent: 'claude' | 'codex'
  namespace: SettingsNamespaceView
  writable: boolean
  operations: ModelsOperations
  reload(): Promise<void>
  t: ModelsSectionInjected['t']
}

/**
 * Edit the selected agent's launch mode on the connected Host.
 * @param props - owner, current Host values, and fenced write operations.
 * @returns the Chat and CLI preference, or its latest save error.
 */
export function NativeAgentMode({ agent, namespace, writable, operations, reload, t }: NativeAgentModeProps): ReactNode {
  const id = useId()
  const field = agent === 'claude' ? 'claudeLaunchMode' : 'codexLaunchMode'
  const values = namespace.value
  const mode = values !== null && typeof values === 'object' && !Array.isArray(values) && values[field] === 'cli' ? 'cli' : 'chat'
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  return <div className={styles['launchPreference']}>
    <SegmentedControl
      id={id}
      label={t(agent === 'claude' ? 'claudeLaunchMode' : 'codexLaunchMode')}
      value={mode}
      disabled={busy || !writable}
      options={[{ value: 'chat', label: t('nativeChat') }, { value: 'cli', label: t('nativeCli') }]}
      onChange={(value) => {
        if (busy || !writable || value === mode) return
        setBusy(true)
        setFailure(undefined)
        void operations.writeSettings(namespace.ns, [{ op: 'set', path: [field], value }], namespace.revision)
          .then(async (result) => {
            if (result.kind !== 'written') setFailure(result.message)
            await reload()
          })
          .catch((error: unknown) => { setFailure(error instanceof Error ? error.message : String(error)) })
          .finally(() => { setBusy(false) })
      }}
    />
    {failure !== undefined && <span role="alert" className={styles['error']}>{failure}</span>}
  </div>
}
