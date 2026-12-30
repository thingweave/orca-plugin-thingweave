import { profile } from '../shared/profile.ts'
export const origin = profile.origin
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
      | '/api/solutions/public'
      | `/api/solutions/public?${string}`
      | '/api/solutions/candidates'
      | `/api/solutions/candidates?${string}`
      | '/api/solutions/candidates/publish'
      | `/api/solutions/candidates/publish?${string}`
      | '/api/solutions/candidates/unpublish'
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
    const isSolutionsPublic = path === '/api/solutions/public' || path.startsWith('/api/solutions/public?')
    const isSolutionsCandidate =
      path === '/api/solutions/candidates' ||
      path.startsWith('/api/solutions/candidates?') ||
      path === '/api/solutions/candidates/publish' ||
      path.startsWith('/api/solutions/candidates/publish?') ||
      path === '/api/solutions/candidates/unpublish'
    const headers = new Headers({ Accept: 'application/json, text/event-stream' })
    if (
      path === '/mcp/whoami' ||
      path === '/api/plugin-release/orca' ||
      isHandoff ||
      isSolutionsPublic ||
      isSolutionsCandidate
    )
      headers.set('Accept', 'application/json')
    if (path.startsWith('/api/studio/') || isHandoff || isSolutionsCandidate)
      headers.set('X-ThingWeave-Studio', '1')
    if (isSolutionsCandidate && body) headers.set('Origin', origin)
    if (testOptOut) for (const name of ['X-ThingWeave-Test-Opt-Out', 'DNT', 'Sec-GPC']) headers.set(name, '1')
    if (access && path !== '/mcp/public' && path !== '/api/plugin-release/orca' && !isHandoff)
      headers.set('Authorization', 'Bearer ' + access)
    const form = body instanceof URLSearchParams
    if (body) headers.set('Content-Type', form ? 'application/x-www-form-urlencoded' : 'application/json')
    const controller = new AbortController()
    const timeoutMs =
      path === '/api/plugin-release/orca'
        ? (timeouts.release ?? profile.timeouts.release)
        : path === '/oauth/studio-handoff/poll'
          ? (timeouts.poll ?? profile.timeouts.poll)
          : (timeouts.default ?? profile.timeouts.default)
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
      if (signal.aborted) {
        clearTimeout(timer)
        throw new Failure(503, 'cancelled')
      } else signal.addEventListener('abort', onAbort, { once: true })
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
      throw new Failure(
        503,
        signal?.aborted ? 'cancelled' : controller.signal.aborted ? 'timeout' : undefined,
      )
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
      typeof data?.code === 'string'
        ? data.code
        : typeof data?.error === 'string'
          ? data.error
          : typeof data?.status === 'string'
            ? data.status
            : undefined
    const safeCommunityCodes = new Set([
      'LICENSE_NOT_PUBLIC_ELIGIBLE',
      'PUBLIC_CONSENT_REQUIRED',
      'LICENSE_ACK_REQUIRED',
      'UNVERIFIED_NOTICE_ACK_REQUIRED',
      'PROJECTION_CHANGED_RE_REVIEW_REQUIRED',
      'INVALID_AUTHOR_DISPLAY_NAME',
      'CANDIDATE_ALREADY_PUBLISHED',
      'CANDIDATE_ARCHIVED',
      'CANDIDATE_NOT_FOUND',
      'UNPUBLISH_NOT_AUTHORIZED',
      'SOLUTION_ALREADY_WITHDRAWN',
      'SOLUTION_ALREADY_ARCHIVED',
      'REVISION_NOT_PUBLISHED_OR_PENDING',
      'SOLUTION_NOT_FOUND',
      'RATE_LIMITED',
      'INVALID_QUERY',
      'PUBLIC_SOLUTIONS_UNAVAILABLE',
      'REVIEWER_PERMISSION_REQUIRED',
      'unauthenticated',
      'invalid_origin',
    ])
    const safeErrorCode =
      (isSolutionsPublic || isSolutionsCandidate) && errorCode && safeCommunityCodes.has(errorCode)
        ? errorCode
        : response.status === 400 && errorCode === 'invalid_grant'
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
    if (response.status === 403 && data?.required_scope === 'project:write')
      throw new Failure(403, 'missing_project_write_scope')
    if (!statusOk || !data) throw new Failure(response.ok ? 502 : response.status, safeErrorCode)
    return data as T
  }
  return send
}
export type Send = ReturnType<typeof createThingWeaveClient>
const communityPublishTools = new Set([
  'solution_publish_prepare',
  'solution_candidate_publish',
  'community_solution_publish',
])
const communityCatalogTools = new Set([
  'search_community_solutions',
  'get_community_solution',
  'solutions_public_search',
  'public_solutions_search',
])
export function mcp(send: Send, authorize: <T>(request: (access: string) => Promise<T>) => Promise<T>) {
  type Tool = { name: string; inputSchema?: { properties?: Record<string, unknown> } }
  const hasAnyTool = (tools: Map<string, Tool>, names: Set<string>) =>
    [...names].some((name) => tools.has(name))
  async function capabilities() {
    const response = await authorize((access) =>
      send<{ result?: { tools?: Tool[] } }>(
        '/mcp',
        {
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method: 'tools/list',
          params: {},
        },
        access,
      ),
    )
    const tools = new Map((response.result?.tools ?? []).map((tool) => [tool.name, tool]))
    const fields = tools.get('localize_hardware_bom')?.inputSchema?.properties ?? {}
    return {
      save: tools.has('workbench_save'),
      analyze: tools.has('workbench_analyze_relations'),
      conditionalBom: 'expected_version' in fields && 'expected_snapshot_seq' in fields,
      communityPublish: hasAnyTool(tools, communityPublishTools),
      communityCatalog: hasAnyTool(tools, communityCatalogTools),
    }
  }
  async function publicCapabilities(signal?: AbortSignal) {
    const response = await send<{ result?: { tools?: Tool[] } }>(
      '/mcp/public',
      {
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method: 'tools/list',
        params: {},
      },
      undefined,
      signal,
    )
    const tools = new Map((response.result?.tools ?? []).map((tool) => [tool.name, tool]))
    return {
      communityCatalog: hasAnyTool(tools, communityCatalogTools),
    }
  }
  async function call<T>(name: string, args: object = {}, guest = false, signal?: AbortSignal): Promise<T> {
    const request = {
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: { name, arguments: args },
    }
    type Rpc = { result?: { structuredContent: T; isError?: boolean; content: { text: string }[] } }
    const { result } = guest
      ? await send<Rpc>('/mcp/public', request)
      : await authorize((access) => send<Rpc>('/mcp', request, access, signal))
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
          'missing_project_write_scope',
        ].includes(info.code)
          ? info.code
          : undefined,
      )
    }
    if (!result?.structuredContent) throw new Failure(502)
    return result.structuredContent
  }
  return Object.assign(call, { capabilities, publicCapabilities })
}
