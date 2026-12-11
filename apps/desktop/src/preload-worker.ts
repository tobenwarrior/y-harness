/** Narrow native worker bridge for the Mac desk and both owner renderers' Session navigation. */
import { contextBridge, ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

/**
 * Install worker navigation for the trusted top frame.
 * @param desk - whether this preload owns the local Mac desk.
 */
export function exposeCodingWorkers(desk: boolean): void {
  if (!process.isMainFrame) return
  contextBridge.exposeInMainWorld('dshCodingWorkers', {
    subscribe: (listener: (sessionId: string) => void) => {
      const navigate = (_event: Electron.IpcRendererEvent, sessionId: string): void => { listener(sessionId) }
      ipcRenderer.on(DESKTOP_IPC.workerNavigate, navigate)
      return () => { ipcRenderer.off(DESKTOP_IPC.workerNavigate, navigate) }
    },
    ...(desk ? {
      inventory: () => ipcRenderer.invoke(DESKTOP_IPC.workerInventory),
      launch: (request: unknown) => ipcRenderer.invoke(DESKTOP_IPC.workerLaunch, request),
      open: (address: unknown) => ipcRenderer.invoke(DESKTOP_IPC.workerOpen, address),
    } : {}),
  })
}
