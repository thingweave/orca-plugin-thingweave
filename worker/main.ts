import type { Host, Requests } from '../shared/protocol.ts'
import { authentication } from './auth.ts'
import { createThingWeaveClient, mcp } from './http-client.ts'
import { engine, injectProject } from './sync-engine.ts'
const credential =
  /\bBearer\s+\S+|(?:[?&]code|access_token|refresh_token|code_verifier|handoff_secret|secret_hash)=[^&\s]+|\b(?:ya29\.|1\/\/)[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i
function hasCredential(value: unknown) {
  return credential.test(JSON.stringify(value) ?? '')
}
function sanitized<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, item) => {
      if (
        /^(access_token|refresh_token|accessToken|refreshToken|code_verifier|authorization|handoff_secret|handoffSecret|secret_hash)$/i.test(
          key,
        )
      )
        return undefined
      return typeof item === 'string' && credential.test(item) ? '[redacted]' : item
    }),
  )
}
let stop: (() => Promise<void>) | undefined
export default async function activate(api: Host) {
  const send = createThingWeaveClient()
  let tail = Promise.resolve()
  const serial = <T>(task: () => Promise<T>) => {
    const result = tail.then(task)
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  const auth = authentication(
    api,
    send,
    async (action) => {
      if (action === 'login' || action === 'expired') await studio.clear()
      if (action === 'login') {
        await studio.refresh(true, true)
      }
      studio.notify()
    },
    Date.now,
    serial,
  )
  const studio = engine(api, auth, mcp(send, auth.authorize), send)
  const analyses = new Map<string, AbortController>()
  function cancelAll() {
    for (const controller of analyses.values()) controller.abort('cancelled')
    analyses.clear()
  }
  stop = async () => {
    cancelAll()
    studio.close()
    auth.close()
    await auth.flushPersist(2500)
  }
  await auth.init()
  await studio.init()
  api.hooks?.on('agent.launch.before', (event, next) => {
    let launch = event
    try {
      launch = injectProject(studio.bindings, event)
    } catch {}
    return next(launch)
  })
  api.storage.onDidChange?.(({ key }) => {
    void serial(() => studio.storageChanged(key)).catch(() => {})
  })
  const runRpc = async <K extends keyof Requests>(
    name: K,
    input: Requests[K][0],
    fn: (input: Requests[K][0]) => Promise<Requests[K][1]>,
  ) => {
    try {
      if (name !== 'auth.completeManual' && hasCredential(input)) throw new Error()
      return sanitized(await fn(input))
    } catch (error) {
      studio.fail(error)
      if (name !== 'studio.snapshot') studio.notify()
      throw new Error(
        error instanceof Error &&
        (error.message === 'pilot_capacity_limit' || error.message === 'proposal_stale')
          ? error.message
          : 'Studio request failed',
      )
    }
  }
  const handle = <K extends keyof Requests>(
    name: K,
    fn: (input: Requests[K][0]) => Promise<Requests[K][1]>,
  ) => api.panels.handle(name, (input) => serial(() => runRpc(name, input, fn)))
  const handleRead = <K extends keyof Requests>(
    name: K,
    fn: (input: Requests[K][0]) => Promise<Requests[K][1]>,
  ) => api.panels.handle(name, (input) => runRpc(name, input, fn))
  api.panels.handle('auth.begin', () => serial(() => auth.begin()))
  handleRead('auth.pollNow', () => auth.pollNow())
  handle('auth.cancelFlow', async () => {
    auth.cancelFlow()
    return studio.snapshot()
  })
  handle('auth.signOut', async () => {
    try {
      cancelAll()
      await auth.logout()
    } finally {
      await studio.clear()
      studio.notify()
    }
    return studio.snapshot()
  })
  handle('auth.retry', studio.retryAuth)
  handle('update.dismiss', (v) => studio.dismissUpdate(v.version))
  handle('auth.completeManual', (v) => auth.complete(v.flowId, v.callbackUrl))
  api.panels.handle('studio.snapshot', (v) => {
    const task = () =>
      runRpc('studio.snapshot', v, async (input) => {
        if (!auth.view().session) await studio.hydrateAuth()
        else await auth.retryPersist()
        void studio.checkForUpdate()
        void studio.probePublicCapabilities()
        if (input?.refresh) await studio.refresh()
        return studio.snapshot(true)
      })
    return v?.refresh ? serial(task) : task()
  })
  handle('locale.set', (v) => studio.setLocale(v.locale))
  handle('projects.refresh', () => studio.refresh(true))
  handle('project.create', studio.create)
  handleRead('project.get', (v) => studio.detail(v.id, v.locale, v.snapshot))
  handle('workbench.save', studio.saveWorkbench)
  handleRead('workbench.cancel', async ({ requestId }) => {
    const controller = analyses.get(requestId)
    controller?.abort('cancelled')
    return { cancelled: Boolean(controller) }
  })
  handleRead('workbench.analyzeRelations', async (input) => {
    const { requestId, timeoutMs } = input
    const controller = new AbortController()
    analyses.get(requestId)?.abort('cancelled')
    analyses.set(requestId, controller)
    const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
    try {
      const { signal } = controller
      const stopped = new Promise<{ error: 'timeout' | 'cancelled' }>((resolve) =>
        signal.addEventListener('abort', () => resolve({ error: signal.reason }), { once: true }),
      )
      return await Promise.race([studio.analyze(input, signal), stopped])
    } finally {
      clearTimeout(timer)
      if (analyses.get(requestId) === controller) analyses.delete(requestId)
    }
  })
  handleRead('project.history', (v) => studio.history(v.id))
  handle('project.patch', studio.patch)
  handle('project.estimateBom', studio.patch)
  handle('project.setArchived', (v) => studio.archive(v.id, v.archived))
  handle('project.resolveConflict', (v) => studio.resolve(v.id, v.keep))
  handle('project.discardRejectedDraft', studio.discardRejectedDraft)
  handleRead('estimate.runQuick', studio.quick)
  handle('estimate.claimDraft', studio.claim)
  handle('project.moveToTrash', studio.moveToTrash)
  handle('project.restore', studio.restore)
  handle('project.purge', studio.purge)
  handle('projects.emptyTrash', studio.emptyTrash)
  handle('project.rename', studio.rename)
  handle('workspace.createAndLink', studio.createAndLink)
  handleRead('workspace.listTerminals', studio.listTerminals)
  handle('agent.dispatch', studio.dispatch)
  handleRead('bot.getState', studio.botGetState)
  handle('bot.stageProposal', studio.botStageProposal)
  handle('bot.confirmWriteback', studio.botConfirmWriteback)
  handle('bot.dismissProposal', studio.botDismissProposal)
  handle('bom.syncToRepo', studio.syncToRepo)
  handle('workspace.link', (v) => studio.link(v.id, v.workspace))
  handle('workspace.openLinked', studio.open)
  handle('sync.flushQueue', studio.flush)
  handleRead('community.search', studio.searchCommunity)
  handle('community.reuse', studio.reuseCommunity)
  handleRead('community.publishStatus', studio.getCommunityPublishStatus)
  handle('community.publishRequest', studio.requestCommunityPublish)
  handle('community.unpublish', studio.unpublishCommunity)
  for (const event of ['workspace.created', 'workspace.removed', 'workspace.changed'] as const)
    api.events.on(event, (payload) =>
      serial(async () => {
        await studio.workspaceChanged(
          event === 'workspace.removed' ? payload?.workspaceId : undefined,
          payload?.context?.workspaceId,
        )
        studio.notify()
      }),
    )
}
export async function deactivate() {
  const fn = stop
  stop = undefined
  await fn?.()
}
