// @vitest-environment jsdom

import { webcrypto } from 'node:crypto'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@yharness/client-test-runtime'
import { codingWorkerWire, type CodingWorkerLaunch } from '@yharness/bots/coding-worker-wire'
import { en } from '../src/client/locales.ts'
import { WorkersPanel } from '../src/client/WorkersPanel.tsx'

const t = makeTranslate(en)
const HOST_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID = '22222222-2222-4222-8222-222222222222'
const PROVIDER = 'codex'
const MODEL = 'codex-mini'
const MODEL_INDEX = JSON.stringify([PROVIDER, MODEL])
const WORKER_SESSION = 'session-33333333-3333-4333-8333-333333333333'

const inventory = {
  host: { id: HOST_ID, role: 'mac' as const },
  projects: [{ id: PROJECT_ID, name: 'Y Harness', revision: 'a'.repeat(64) }],
  models: [{ provider: PROVIDER, model: MODEL, name: 'Codex Mini', runtime: 'Codex' }],
  defaultModel: { provider: PROVIDER, model: MODEL },
  workers: [],
}

afterEach(() => {
  cleanup()
  delete window.dshCodingWorkers
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function bridgeFixture() {
  const calls: CodingWorkerLaunch[] = []
  const launch = vi.fn(async (request: CodingWorkerLaunch) => {
    calls.push(request)
    if (calls.length === 1) throw new Error('worker rejected')
    return codingWorkerWire.receipt.parse({
      host: request.spec.host, sessionId: WORKER_SESSION, branch: 'worker-branch', label: request.spec.label,
    })
  })
  const bridge = {
    subscribe: vi.fn(() => () => {}),
    inventory: vi.fn(async () => ({ mac: inventory, cloud: null })),
    launch,
    open: vi.fn(async () => {}),
  }
  Object.assign(window, { dshCodingWorkers: bridge })
  vi.stubGlobal('crypto', webcrypto)
  return { bridge, calls }
}

function fillRow(row: HTMLElement, role: string, task: string): void {
  const selectors = within(row).getAllByRole('combobox')
  fireEvent.change(selectors[1]!, { target: { value: PROJECT_ID } })
  fireEvent.change(selectors[2]!, { target: { value: MODEL_INDEX } })
  fireEvent.change(within(row).getByLabelText(en.agentsRole), { target: { value: role } })
  fireEvent.change(within(row).getByLabelText(en.agentsTask), { target: { value: task } })
}

describe('WorkersPanel swarm launch', () => {
  it('blocks partial launches and retries one rejected row with its original request id', async () => {
    const { bridge, calls } = bridgeFixture()
    render(<WorkersPanel t={t} />)
    const swarm = screen.getByRole('region', { name: en.agentsSwarm })
    await waitFor(() => { expect(bridge.inventory).toHaveBeenCalled() })
    await waitFor(() => { expect(within(swarm).getAllByRole('option', { name: 'Y Harness' }).length).toBeGreaterThan(0) })

    fireEvent.click(within(swarm).getByRole('button', { name: en.agentsAddWorker }))
    const initialRows = within(swarm).getAllByRole('group')
    expect(initialRows).toHaveLength(2)
    fillRow(initialRows[0]!, 'Planner', 'Plan the change.')

    fireEvent.click(within(swarm).getByRole('button', { name: en.agentsLaunchAll }))
    expect(bridge.launch).not.toHaveBeenCalled()
    expect(await screen.findByText(en.agentsSwarmIncomplete)).toBeTruthy()

    const rows = within(swarm).getAllByRole('group')
    fillRow(rows[1]!, 'Reviewer', 'Review the change.')
    fireEvent.click(within(swarm).getByRole('button', { name: en.agentsLaunchAll }))
    await waitFor(() => { expect(bridge.launch).toHaveBeenCalledTimes(2) })
    expect(calls[0]?.spec.task).toContain('Role: Planner')
    expect(calls[1]?.spec.task).toContain('Role: Reviewer')
    expect(await screen.findByText(en.agentsSwarmFailed)).toBeTruthy()
    expect(screen.queryByText(/Attempt/u)).toBeNull()
    expect(screen.queryByRole('button', { name: /Retry/u })).toBeNull()
    fireEvent.click(within(rows[1]!).getByRole('button', { name: en.agentsOpenChat }))
    expect(bridge.open).toHaveBeenCalledWith(codingWorkerWire.address.parse({
      host: inventory.host, sessionId: WORKER_SESSION,
    }))

    fireEvent.click(within(swarm).getByRole('button', { name: en.agentsLaunchAll }))
    await waitFor(() => { expect(bridge.launch).toHaveBeenCalledTimes(3) })
    expect(calls[2]?.id).toBe(calls[0]?.id)
    expect(calls[2]?.spec.task).toBe(calls[0]?.spec.task)
  })
})
