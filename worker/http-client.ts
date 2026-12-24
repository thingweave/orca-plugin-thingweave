export const origin = 'https://thingweave.com'
export class Failure extends Error {
  status: number
  constructor(status: number, code = 'request_failed') {
    super(code)
    this.status = status
  }
}
export function createThingWeaveClient({
  testOptOut = false,
  transport = fetch,
  timeouts = {},
}: {
  testOptOut?: boolean
  transport?: typeof fetch
  timeouts?: Partial<Record<'poll' | 'release' | 'default', number>>
} = {}) {
  async function send<T>(
    path:
      | '/api/studio/trash/purge'
      | '/api/studio/trash/empty'
      | '/api/plugin-release/orca'
      | '/oauth/register'
      | '/oauth/token'
      | '/oauth/studio-handoff/start'
      | '/oauth/studio-handoff/poll'
      | '/mcp/whoami'
      | '/mcp/public'
      | '/mcp',
    body?: unknown,
    access?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const isHandoff = path.startsWith('/oauth/studio-handoff/')
    const headers = new Headers({ Accept: 'application/json, text/event-stream' })
    if (path === '/mcp/whoami' || path === '/api/plugin-release/orca' || isHandoff)
      headers.set('Accept', 'application/json')
    if (path.startsWith('/api/studio/') || isHandoff) headers.set('X-ThingWeave-Studio', '1')
    if (testOptOut) for (const name of ['X-ThingWeave-Test-Opt-Out', 'DNT', 'Sec-GPC']) headers.set(name, '1')
    if (access && path !== '/mcp/public' && path !== '/api/plugin-release/orca' && !isHandoff)
      headers.set('Authorization', 'Bearer ' + access)
    const form = body instanceof URLSearchParams
    if (body) headers.set('Content-Type', form ? 'application/x-www-form-urlencoded' : 'application/json')
    const controller = new AbortController()
    const timeoutMs =
      path === '/api/plugin-release/orca'
        ? (timeouts.release ?? 3000)
        : path === '/oauth/studio-handoff/poll'
          ? (timeouts.poll ?? 6000)
          : (timeouts.default ?? 15000)
    let rejectAbort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new Failure(503))
    })
    const onAbort = () => {
      controller.abort()
      rejectAbort()
    }
    const timer = setTimeout(onAbort, timeoutMs)
    timer.unref?.()
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let response: Response
    let rawText: string
    try {
      const fetchPromise = transport(origin + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body: form ? body : JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      })
      fetchPromise.catch(() => {})
      response = await Promise.race([fetchPromise, aborted])
      const textPromise = response.text()
      textPromise.catch(() => {})
      rawText = await Promise.race([textPromise, aborted])
    } catch {
      throw new Failure(503)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    let data: Record<string, unknown> | null = null
    try {
      const parsed: unknown = JSON.parse(rawText)
      data = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      data = null
    }
    const errorCode =
      typeof data?.error === 'string'
        ? data.error
        : typeof data?.status === 'string'
          ? data.status
          : undefined
    const safeErrorCode =
      response.status === 400 && errorCode === 'invalid_grant'
        ? 'invalid_grant'
        : response.status === 401 && errorCode === 'invalid_client'
          ? 'invalid_client'
          : response.status === 403 && errorCode === 'studio_client_required'
            ? 'studio_client_required'
            : response.status === 403 && errorCode === 'invalid_handoff_secret'
              ? 'invalid_handoff_secret'
              : response.status === 404 && errorCode === 'expired'
                ? 'expired'
                : response.status === 409 && errorCode === 'handoff_exists'
                  ? 'handoff_exists'
                  : undefined
    const statusOk =
      path === '/oauth/studio-handoff/start'
        ? response.status === 201
        : path === '/oauth/register'
          ? response.status === 200 || response.status === 201
          : response.status === 200
    if (!statusOk || !data) throw new Failure(response.ok ? 502 : response.status, safeErrorCode)
    return data as T
  }
  return send
}
export type Send = ReturnType<typeof createThingWeaveClient>
export function mcp(send: Send, authorize: <T>(request: (access: string) => Promise<T>) => Promise<T>) {
  return async function call<T>(name: string, args: object = {}, guest = false): Promise<T> {
    const request = {
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: { name, arguments: args },
    }
    type Rpc = { result?: { structuredContent: T; isError?: boolean; content: { text: string }[] } }
    const { result } = guest
      ? await send<Rpc>('/mcp/public', request)
      : await authorize((access) => send<Rpc>('/mcp', request, access))
    if (result?.isError) {
      const info = JSON.parse(result.content[0].text)
      throw new Failure(
        Number(info.status) || 400,
        [
          'pilot_capacity_limit',
          'version_conflict',
          'connection_invalid',
          'connection_expired_during_read',
          'connection_revoked_rebind_blocked',
          'summary_write_forbidden',
        ].includes(info.code)
          ? info.code
          : undefined,
      )
    }
    if (!result?.structuredContent) throw new Failure(502)
    return result.structuredContent
  }
}
