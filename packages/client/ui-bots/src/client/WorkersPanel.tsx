/** Native Mac coding-worker desk and paired Bot result link. */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Button, IconBranchOutlineRegular, StateDot } from '@yharness/client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@yharness/client-ui-slots'
import { randomUUID } from '@yharness/util-crypto'
import {
  CODING_WORKER_CHAT_PATH, codingWorkerLink, codingWorkerWire,
  type CodingWorkerAddress, type CodingWorkerDesk, type CodingWorkerLaunch, type CodingWorkerReceipt, type CodingWorkerSettlement,
} from '@yharness/bots/coding-worker-wire'
import css from './WorkersPanel.module.css'
import card from './BotVaultRequestCard.module.css'

interface WorkersBridge {
  readonly subscribe: (listener: (sessionId: string) => void) => () => void
  readonly inventory?: () => Promise<unknown>
  readonly launch?: (launch: CodingWorkerLaunch) => Promise<unknown>
  readonly open?: (address: CodingWorkerAddress) => Promise<void>
}

declare global {
  interface Window {
    dshCodingWorkers?: WorkersBridge
  }
}

const HOSTS = ['mac', 'cloud'] as const
const POLL_MS = 4_000
const MAX_TASK_LENGTH = 12_000

type SwarmRowState = 'draft' | 'pending' | 'submitted' | 'failed'

interface SwarmRow {
  readonly id: string
  readonly host: 'mac' | 'cloud'
  readonly projectId: string
  readonly modelIndex: string
  readonly role: string
  readonly task: string
  readonly request: CodingWorkerLaunch | null
  readonly receipt: CodingWorkerReceipt | null
  readonly state: SwarmRowState
}

function newSwarmRow(host: 'mac' | 'cloud' = 'mac'): SwarmRow {
  return {
    id: randomUUID(), host, projectId: '', modelIndex: '', role: '', task: '', request: null, receipt: null, state: 'draft',
  }
}

function workerTask(role: string, task: string): string {
  const prefix = 'Role: ' + role.trim() + '\n\n'
  return prefix + task.trim().slice(0, Math.max(1, MAX_TASK_LENGTH - prefix.length))
}

/** @returns The sidebar's existing branch icon at the requested size. */
export function WorkersPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconBranchOutlineRegular size={size} />
}

/**
 * Show live Host availability, registered projects, and worktree Sessions.
 * @param props - the Bot locale seat.
 * @returns the Mac-only Agents panel.
 */
export function WorkersPanel({ t }: PropsLocale<'bots'>): ReactNode {
  const bridge = window.dshCodingWorkers
  const inventory = bridge?.inventory
  const launch = bridge?.launch
  const open = bridge?.open
  const [desk, setDesk] = useState<CodingWorkerDesk | null>(null)
  const [host, setHost] = useState<'mac' | 'cloud'>('mac')
  const [projectId, setProjectId] = useState('')
  const [modelIndex, setModelIndex] = useState('')
  const [label, setLabel] = useState('')
  const [task, setTask] = useState('')
  const [attempt, setAttempt] = useState<CodingWorkerLaunch | null>(null)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<'failed' | 'submitted' | 'open-failed' | null>(null)
  const [swarmRows, setSwarmRows] = useState<SwarmRow[]>(() => [newSwarmRow()])
  const [swarmNotice, setSwarmNotice] = useState<'submitted' | 'failed' | 'empty' | 'incomplete' | null>(null)

  useEffect(() => {
    if (inventory === undefined) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      try {
        const next = codingWorkerWire.desk.parse(await inventory())
        if (!stopped) setDesk(next)
      } catch (_error) {
        if (!stopped) setDesk({ mac: null, cloud: null })
      } finally {
        if (!stopped) timer = setTimeout(() => { void refresh() }, POLL_MS)
      }
    }
    void refresh()
    return () => { stopped = true; clearTimeout(timer) }
  }, [inventory])

  const inventoryForHost = desk?.[host]
  const project = inventoryForHost?.projects.find(item => item.id === projectId)
  const modelKey = (provider: string, model: string): string => JSON.stringify([provider, model])
  const model = inventoryForHost?.models.find(item => modelKey(item.provider, item.model) === modelIndex)
  const hostTitle = (value: 'mac' | 'cloud'): string => t(value === 'mac' ? 'environmentThisMac' : 'environmentCloud')
  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (launch === undefined || pending || inventoryForHost == null || project === undefined || model === undefined) return
    const spec = codingWorkerWire.spec.safeParse({
      host: inventoryForHost.host, project, label, task, model: { provider: model.provider, model: model.model },
    })
    if (!spec.success) return
    const request = attempt !== null && JSON.stringify(attempt.spec) === JSON.stringify(spec.data)
      ? attempt : { id: codingWorkerWire.requestId.parse(randomUUID()), spec: spec.data }
    setAttempt(request)
    setPending(true)
    setNotice(null)
    try {
      codingWorkerWire.receipt.parse(await launch(request))
      setNotice('submitted')
      setAttempt(null)
      setLabel('')
      setTask('')
    } catch (_error) {
      setNotice('failed')
    } finally {
      setPending(false)
    }
  }
  const openWorker = async (address: CodingWorkerAddress): Promise<void> => {
    try {
      await open?.(address)
    } catch (_error) {
      setNotice('open-failed')
    }
  }

  const rowSpec = (row: SwarmRow) => {
    const current = desk?.[row.host]
    const project = current?.projects.find(item => item.id === row.projectId)
    const model = current?.models.find(item => modelKey(item.provider, item.model) === row.modelIndex)
    const role = row.role.trim()
    const task = row.task.trim()
    if (current == null || project === undefined || model === undefined || role === '' || task === '') return undefined
    const result = codingWorkerWire.spec.safeParse({
      host: current.host, project, model: { provider: model.provider, model: model.model }, label: role, task: workerTask(role, task),
    })
    return result.success ? result.data : undefined
  }

  const updateSwarmRow = (id: string, patch: Partial<SwarmRow>): void => {
    setSwarmRows(rows => rows.map(row => row.id === id ? { ...row, ...patch } : row))
  }

  const launchSwarmRow = async (row: SwarmRow, spec: CodingWorkerLaunch['spec']): Promise<boolean> => {
    if (launch === undefined) return false
    const request = row.request !== null && JSON.stringify(row.request.spec) === JSON.stringify(spec)
      ? row.request : { id: codingWorkerWire.requestId.parse(randomUUID()), spec }
    updateSwarmRow(row.id, { request, receipt: null, state: 'pending' })
    try {
      const receipt = codingWorkerWire.receipt.parse(await launch(request))
      updateSwarmRow(row.id, { receipt, state: 'submitted' })
      return true
    } catch (_error) {
      updateSwarmRow(row.id, { state: 'failed' })
      return false
    }
  }

  const launchSwarm = async (): Promise<void> => {
    if (launch === undefined) return
    const pendingRows = swarmRows.filter(row => row.state !== 'pending' && row.state !== 'submitted')
    const candidates = pendingRows.flatMap((row) => {
      const spec = rowSpec(row)
      return spec === undefined ? [] : [{ row, spec }]
    })
    if (candidates.length !== pendingRows.length) {
      setSwarmNotice('incomplete')
      return
    }
    if (candidates.length === 0) {
      setSwarmNotice('empty')
      return
    }
    setSwarmNotice(null)
    const results = await Promise.all(candidates.map(({ row, spec }) => launchSwarmRow(row, spec)))
    setSwarmNotice(results.every(Boolean) ? 'submitted' : 'failed')
  }

  return (
    <section className={css.page} aria-label={t('agentsPanel')}>
      <h1>{t('agentsPanel')}</h1>
      <div className={css.hosts}>
        {HOSTS.map((role) => {
          const current = desk?.[role]
          return <div key={role} className={css.host}>
            <strong>{hostTitle(role)}</strong>
            <span><StateDot state={current == null ? 'idle' : 'done'} size={8} />{
              t(desk === null ? 'agentsChecking' : current === null ? 'agentsDisconnected' : 'agentsConnected')
            }</span>
          </div>
        })}
      </div>
      <form className={css.form} onSubmit={(event) => { void submit(event) }}>
        <h2>{t('agentsLaunch')}</h2>
        <fieldset disabled={pending}>
          <div className={css.selectors}>
            <label>{t('agentsHost')}
              <select value={host} onChange={(event) => {
                setHost(event.currentTarget.value === 'cloud' ? 'cloud' : 'mac')
                setProjectId('')
                setModelIndex('')
              }}>
                {HOSTS.map(role => <option key={role} value={role} disabled={desk?.[role] == null}>{hostTitle(role)}</option>)}
              </select>
            </label>
            <label>{t('agentsProject')}
              <select required disabled={inventoryForHost == null} value={project?.id ?? ''} onChange={(event) => { setProjectId(event.currentTarget.value) }}>
                <option value="">{t(inventoryForHost?.projects.length === 0 ? 'agentsNoProjects' : 'agentsSelectProject')}</option>
                {inventoryForHost?.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label>{t('agentsModel')}
              <select required disabled={inventoryForHost == null} value={model === undefined ? '' : modelIndex} onChange={(event) => { setModelIndex(event.currentTarget.value) }}>
                <option value="">{t(inventoryForHost?.models.length === 0 ? 'agentsNoModels' : 'agentsSelectModel')}</option>
                {inventoryForHost?.models.map((item) => {
                  const key = modelKey(item.provider, item.model)
                  return <option key={key} value={key}>{item.runtime} · {item.name}</option>
                })}
              </select>
            </label>
          </div>
          <label>{t('workerLabel')}<input value={label} onChange={(event) => { setLabel(event.currentTarget.value) }} required maxLength={80} /></label>
          <label>{t('agentsTask')}
            <textarea
              value={task} onChange={(event) => { setTask(event.currentTarget.value) }}
              required maxLength={MAX_TASK_LENGTH} rows={3}
            />
          </label>
          <Button type="submit" size="sm" variant="primary" disabled={project === undefined || model === undefined || !label.trim() || !task.trim()}>
            {t(pending ? 'agentsLaunching' : 'agentsLaunch')}
          </Button>
        </fieldset>
        {notice !== null && <p role={notice === 'submitted' ? 'status' : 'alert'}>
          {t(notice === 'submitted' ? 'agentsSubmitted' : notice === 'open-failed' ? 'agentsOpenFailed' : 'agentsLaunchFailed')}
        </p>}
      </form>
      <section className={css.form} aria-label={t('agentsSwarm')}>
        <h2>{t('agentsSwarm')}</h2>
        <p>{t('agentsSwarmDescription')}</p>
        <div className={css.swarmRows}>
          {swarmRows.map((row, index) => {
            const current = desk?.[row.host]
            const project = current?.projects.find(item => item.id === row.projectId)
            const selectedModel = current?.models.find(item => modelKey(item.provider, item.model) === row.modelIndex)
            const worker = row.receipt
            return <fieldset className={css.swarmRow} key={row.id} disabled={row.state === 'pending'}>
              <legend>{t('agentsWorkerNumber', { number: index + 1 })}</legend>
              <div className={css.selectors}>
                <label>{t('agentsHost')}
                  <select value={row.host} onChange={event => updateSwarmRow(row.id, {
                    host: event.currentTarget.value === 'cloud' ? 'cloud' : 'mac', projectId: '', modelIndex: '', state: 'draft', receipt: null,
                  })}>
                    {HOSTS.map(role => <option key={role} value={role} disabled={desk?.[role] == null}>{hostTitle(role)}</option>)}
                  </select>
                </label>
                <label>{t('agentsProject')}
                  <select value={project?.id ?? ''} disabled={current == null} onChange={event => updateSwarmRow(row.id, {
                    projectId: event.currentTarget.value, state: 'draft', receipt: null,
                  })}>
                    <option value="">{t(current?.projects.length === 0 ? 'agentsNoProjects' : 'agentsSelectProject')}</option>
                    {current?.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
                <label>{t('agentsModel')}
                  <select value={selectedModel === undefined ? '' : row.modelIndex} disabled={current == null} onChange={event => updateSwarmRow(row.id, {
                    modelIndex: event.currentTarget.value, state: 'draft', receipt: null,
                  })}>
                    <option value="">
                      {t(current?.models.length === 0 ? 'agentsNoModels' : 'agentsSelectModel')}
                    </option>
                    {current?.models.map((item) => {
                      const key = modelKey(item.provider, item.model)
                      return <option key={key} value={key}>{item.runtime} · {item.name}</option>
                    })}
                  </select>
                </label>
              </div>
              <label>{t('agentsRole')}<input value={row.role} onChange={event => updateSwarmRow(row.id, {
                role: event.currentTarget.value, state: 'draft', receipt: null,
              })} required maxLength={80} /></label>
              <label>{t('agentsTask')}<textarea value={row.task} onChange={event => updateSwarmRow(row.id, {
                task: event.currentTarget.value, state: 'draft', receipt: null,
              })} required maxLength={12_000} rows={3} /></label>
              <div className={css.swarmRowActions}>
                {row.state === 'pending' && <span>{t('agentsLaunching')}</span>}
                {worker !== null && <Button size="sm" variant="outline" onClick={() => {
                  void openWorker({ host: worker.host, sessionId: worker.sessionId })
                }}>{t('agentsOpenChat')}</Button>}
                <Button size="sm" variant="outline" disabled={swarmRows.length === 1} onClick={() => {
                  setSwarmRows(rows => rows.filter(item => item.id !== row.id))
                }}>{t('agentsRemoveWorker')}</Button>
              </div>
              {row.state === 'submitted' && worker !== null && <p role="status">{t('agentsOutcome', { label: worker.label, status: worker.branch })}</p>}
              {row.state === 'failed' && <p role="alert">{t('agentsSwarmRowFailed')}</p>}
            </fieldset>
          })}
        </div>
        <div className={css.swarmActions}>
          <Button type="button" size="sm" variant="outline" onClick={() => { setSwarmRows(rows => [...rows, newSwarmRow(host)]) }}>
            {t('agentsAddWorker')}
          </Button>
          <Button type="button" size="sm" variant="primary" onClick={() => { void launchSwarm() }} disabled={launch === undefined || swarmRows.every(row => row.state === 'pending' || row.state === 'submitted')}>
            {t('agentsLaunchAll')}
          </Button>
        </div>
        {swarmNotice !== null && <p role={swarmNotice === 'failed' ? 'alert' : 'status'}>
          {t(swarmNotice === 'submitted' ? 'agentsSwarmSubmitted' : swarmNotice === 'empty' ? 'agentsSwarmEmpty'
            : swarmNotice === 'incomplete' ? 'agentsSwarmIncomplete' : 'agentsSwarmFailed')}
        </p>}
      </section>
      {HOSTS.map((role) => {
        const current = desk?.[role]
        if (current == null) return null
        return <section className={css.workers} key={role}>
          <h2>{hostTitle(role)}</h2>
          {current.workers.length === 0 ? <p>{t('agentsNoWorkers')}</p> : <ul>
            {current.workers.map(worker => (
              <li key={worker.sessionId}>
                <div className={css.rowDetails}>
                  <strong>{worker.label}</strong>
                  <span>{worker.project} · <code>{worker.branch}</code></span>
                  <span>{t('agentsWorktree', { name: worker.worktree })}</span>
                  <span>{worker.model === null ? t('agentsModelUnknown')
                    : (current.models.find(item => item.provider === worker.model?.provider)?.runtime ?? worker.model.provider)
                      + ' · ' + worker.model.model}</span>
                </div>
                <span>{t(worker.status === 'running' ? 'agentsRunning' : worker.status === 'starting'
                  ? 'agentsStarting' : worker.status === 'failed' ? 'agentsFailed' : 'agentsIdle')}</span>
                <Button size="sm" variant="outline" onClick={() => { void openWorker({ host: worker.host, sessionId: worker.sessionId }) }}>
                  {t('agentsOpenChat')}
                </Button>
              </li>
            ))}
          </ul>}
        </section>
      })}
    </section>
  )
}

/**
 * Present the latest acknowledged paired result in its originating private Bot chat.
 * @param props - resolved conversation identity and locale.
 * @returns an owner-only worker status and native navigation link.
 */
export function PairedWorkerResult({ botChat, sessionId, t }: PropsRuntime<'conversation.composer.dock'> & PropsLocale<'bots'>): ReactNode {
  const enabled = botChat === true && window.dshCodingWorkers !== undefined
  const [state, setState] = useState<{ sessionId: string; result: CodingWorkerSettlement } | null>(null)
  useEffect(() => {
    if (!enabled) return
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      try {
        const response = await fetch(CODING_WORKER_CHAT_PATH.slice(1), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
          signal: lifetime.signal,
        })
        const result = response.ok ? codingWorkerWire.settlement.nullable().parse(await response.json()) : null
        if (!lifetime.signal.aborted) setState(result === null ? null : { sessionId, result })
      } catch (_error) {
        if (!lifetime.signal.aborted) setState(null)
      } finally {
        if (!lifetime.signal.aborted) timer = setTimeout(() => { void refresh() }, POLL_MS)
      }
    }
    void refresh()
    return () => { lifetime.abort(); clearTimeout(timer) }
  }, [enabled, sessionId])
  if (!enabled || state?.sessionId !== sessionId) return null
  const result = state.result
  const worker = result.state === 'finished' ? result.result : result.state === 'unconfirmed' ? result.receipt : undefined
  return (
    <section className={card.card} aria-label={t('agentsHandoff')}>
      <IconBranchOutlineRegular size={16} />
      <div className={card.content}>
        <span className={card.title}>{t('agentsHandoff')}</span>
        {result.state === 'finished'
          ? <span>{t('agentsOutcome', { label: result.result.label, status: result.result.status })}</span>
          : <span>{t(result.state === 'failed' ? 'agentsFailed' : 'agentsUnconfirmed')}</span>}
        {worker !== undefined && <a className={card.action} href={codingWorkerLink(worker)}>{t('agentsOpenChat')}</a>}
      </div>
    </section>
  )
}
