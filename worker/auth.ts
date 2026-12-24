import { createServer, type Server } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Host, Snapshot } from '../shared/protocol.ts'
import { Failure, origin, type Send } from './http-client.ts'
const clientKey = 'studio.oauth.client.v1',
  secretKey = 'thingweave.oauth.tokens.v1',
  hasSignedInKey = 'studio.auth.hasSignedIn.v1',
  cacheKey = 'studio.cache.projects.v1'
const redirectUri = 'http://127.0.0.1/callback',
  resource = origin + '/mcp'
type Client = { clientId: string; registeredAt: number; redirectUri: string }
export type Tokens = {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  clientId: string
  grantedScopes: string[]
  session: string
  email?: string
}
export function validateStoredTokens(raw: unknown): Tokens | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (typeof value.accessToken !== 'string' || !value.accessToken) return null
  if (typeof value.refreshToken !== 'string' || !value.refreshToken) return null
  if (typeof value.expiresAtMs !== 'number' || !Number.isFinite(value.expiresAtMs)) return null
  if (typeof value.clientId !== 'string' || !value.clientId) return null
  if (!Array.isArray(value.grantedScopes) || !value.grantedScopes.every((s) => typeof s === 'string'))
    return null
  if (typeof value.session !== 'string' || !value.session) return null
  if (value.email !== undefined && typeof value.email !== 'string') return null
  return {
    accessToken: value.accessToken,
    refreshToken: value.refreshToken,
    expiresAtMs: value.expiresAtMs,
    clientId: value.clientId,
    grantedScopes: [...value.grantedScopes],
    session: value.session,
    ...(value.email !== undefined ? { email: value.email } : {}),
  }
}
function parseStoredTokens(raw: string | null | undefined): Tokens | null {
  if (!raw) return null
  try {
    return validateStoredTokens(JSON.parse(raw))
  } catch {
    return null
  }
}
type Flow = {
  server: Server
  state: string
  flowId: string
  verifier: string
  redirect: string
  clientId: string
  timer: ReturnType<typeof setTimeout>
}
const random = () => randomBytes(32).toString('base64url')
type DiskReadResult =
  | { kind: 'found'; tokens: Tokens }
  | { kind: 'empty' }
  | { kind: 'unavailable' }
  | { kind: 'read_failed' }
export function authentication(
  api: Host,
  send: Send,
  changed: (action: 'login' | 'expired' | 'cancel' | 'suspend') => Promise<void>,
  now = Date.now,
  schedule: (action: () => Promise<boolean>) => Promise<boolean> = (action) => action(),
) {
  let client: Client | undefined, registering: Promise<Client> | undefined, refreshing: Promise<void> | undefined
  let tokens: Tokens | undefined,
    flow: Flow | undefined,
    epoch = 0,
    secure = false,
    expired = false,
    explicitSignOut = false,
    reason: Snapshot['auth']['reason'],
    persistFailureCount = 0,
    needsPersist = false,
    email = ''
  let saving = Promise.resolve()
  const supportsKeyring = () => api.host.has('secrets.protection') && Boolean(api.secrets?.set)
  const emitLog = (message: string) => {
    try {
      api.log?.(message)
    } catch {}
  }
  const removeStorage = (key: string) =>
    Promise.resolve(api.storage.delete ? api.storage.delete(key) : api.storage.set(key, null))
  async function readHadSignedIn() {
    if ((await api.storage.get(hasSignedInKey)) === true) return true
    const cached = (await api.storage.get(cacheKey)) as { session?: unknown } | null
    return typeof cached?.session === 'string' && cached.session.length > 0
  }
  async function probeProtection() {
    let ok = false
    try {
      ok =
        api.host.has('secrets.protection') &&
        (await api.host.call('secrets.protection')).status === 'os-keyring'
    } catch {
      ok = false
    }
    secure = ok
    return ok
  }
  async function readDiskTokens(): Promise<DiskReadResult> {
    if (!api.host.has('secrets.protection') || !api.secrets?.get) return { kind: 'empty' }
    const ok = await probeProtection()
    if (!ok) return { kind: 'unavailable' }
    try {
      const raw = await Promise.resolve(api.secrets.get(secretKey))
      if (raw === null || raw === undefined || raw === '') return { kind: 'empty' }
      const parsed = parseStoredTokens(raw)
      return parsed ? { kind: 'found', tokens: parsed } : { kind: 'read_failed' }
    } catch {
      return { kind: 'read_failed' }
    }
  }
  const persist = () => {
    const next = tokens
    saving = saving
      .catch(() => {})
      .then(async () => {
        if (!next) {
          persistFailureCount = 0
          needsPersist = false
          // Protection may have been lost since the last successful keyring write.
          await api.secrets?.delete(secretKey).catch(() => {})
          return
        }
        if (!supportsKeyring()) {
          secure = false
          persistFailureCount = 0
          needsPersist = false
          return
        }
        const ok = await probeProtection()
        if (ok && api.secrets?.set) {
          try {
            await api.secrets.set(secretKey, JSON.stringify(next))
            if (persistFailureCount > 0) emitLog('auth.persist: recovered')
            persistFailureCount = 0
            needsPersist = false
          } catch {
            needsPersist = true
            persistFailureCount++
            emitLog('auth.persist: write_failed')
          }
        } else {
          needsPersist = true
          persistFailureCount++
          emitLog('auth.persist: write_failed')
        }
      })
    return saving
  }
  async function flushPersist(timeoutMs = 2500) {
    const pending = saving.catch(() => {})
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await pending
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
      timer.unref?.()
    })
    try {
      await Promise.race([pending, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  async function retryPersist() {
    if (!tokens || !needsPersist) return false
    await persist()
    return !needsPersist
  }
  async function register() {
    const saved = (await api.storage.get(clientKey)) as Client | null
    if (saved?.redirectUri === redirectUri && now() - saved.registeredAt < 179 * 86400000) return saved
    const data = await send<{ client_id: string }>('/oauth/register', {
      client_name: 'ThingWeave Studio (Orca)',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    })
    const entry = { clientId: data.client_id, registeredAt: now(), redirectUri }
    await api.storage.set(clientKey, entry)
    return entry
  }
  const warm = () =>
    (registering ??= register()
      .then((value) => (client = value))
      .finally(() => {
        registering = undefined
      }))
  async function init() {
    const ok = await probeProtection()
    const hadPrior = await readHadSignedIn().catch(() => false)
    if (ok && api.secrets?.get) {
      try {
        const raw = await api.secrets.get(secretKey)
        if (raw !== null && raw !== undefined && raw !== '') {
          const parsed = parseStoredTokens(raw)
          if (parsed) {
            tokens = parsed
            email = parsed.email ?? ''
            expired = false
            explicitSignOut = false
            reason = undefined
            await Promise.resolve(api.storage.set(hasSignedInKey, true)).catch(() => {})
          } else {
            reason = 'keyring_read_failed'
            emitLog('auth.init: invalid_stored_tokens')
          }
        } else {
          reason = undefined
        }
      } catch {
        if (hadPrior && !explicitSignOut) {
          reason = 'keyring_read_failed'
          emitLog('auth.init: keyring_read_failed')
        } else {
          reason = undefined
        }
      }
    } else if (hadPrior && !explicitSignOut) {
      reason = 'keyring_unavailable'
      emitLog('auth.init: keyring_unavailable')
    } else {
      reason = undefined
    }
    void warm().catch(() => {})
  }
  async function hydrateIfNeeded() {
    if (tokens || flow || explicitSignOut) return false
    const ok = await probeProtection()
    const hadPrior = await readHadSignedIn().catch(() => false)
    if (!ok) {
      reason = hadPrior ? 'keyring_unavailable' : undefined
      return false
    }
    if (!api.secrets?.get) {
      reason = undefined
      return false
    }
    try {
      const raw = await api.secrets.get(secretKey)
      if (raw === null || raw === undefined || raw === '') {
        reason = expired ? 'session_expired' : undefined
        return false
      }
      const parsed = parseStoredTokens(raw)
      if (!parsed) {
        reason = 'keyring_read_failed'
        emitLog('auth.hydrate: invalid_stored_tokens')
        return false
      }
      tokens = parsed
      email = parsed.email ?? ''
      expired = false
      reason = undefined
      needsPersist = false
      persistFailureCount = 0
      await Promise.resolve(api.storage.set(hasSignedInKey, true)).catch(() => {})
      emitLog('auth.hydrate: recovered')
      return true
    } catch {
      if (hadPrior && !explicitSignOut) {
        reason = 'keyring_read_failed'
        emitLog('auth.hydrate: keyring_read_failed')
      } else {
        reason = undefined
      }
      return false
    }
  }
  function view(): Snapshot['auth'] {
    return {
      status: flow ? 'signing_in' : tokens ? 'authenticated' : expired ? 'expired' : 'signed_out',
      email,
      temporary: !secure,
      canWrite: !!tokens?.grantedScopes.includes('project:write'),
      session: tokens?.session ?? '',
      ...(tokens ? {} : reason ? { reason } : {}),
      ...(tokens && persistFailureCount >= 2 ? { persistPending: true } : {}),
    }
  }
  function close() {
    if (flow) {
      clearTimeout(flow.timer)
      flow.server.close()
      flow.server.closeAllConnections?.()
      flow = undefined
    }
  }
  async function logoutInternal(asExplicit: boolean) {
    epoch++
    close()
    tokens = undefined
    refreshing = undefined
    email = ''
    persistFailureCount = 0
    needsPersist = false
    if (asExplicit) {
      explicitSignOut = true
      expired = false
      reason = undefined
    } else {
      explicitSignOut = false
      expired = true
      reason = 'session_expired'
    }
    await removeStorage(hasSignedInKey).catch(() => {})
    await persist()
  }
  const logout = () => logoutInternal(true)
  async function expireSession(logMessage: string) {
    try {
      await logoutInternal(false)
    } finally {
      expired = true
      reason = 'session_expired'
      emitLog(logMessage)
      await changed('expired')
    }
  }
  async function handleInvalidClient() {
    client = undefined
    await removeStorage(clientKey).catch(() => {})
    await expireSession('auth.refresh: invalid_client')
  }
  async function suspendOnDiskCheckFailure(kind: 'unavailable' | 'read_failed') {
    epoch++
    close()
    tokens = undefined
    refreshing = undefined
    email = ''
    persistFailureCount = 0
    needsPersist = false
    expired = false
    explicitSignOut = false
    reason = kind === 'unavailable' ? 'keyring_unavailable' : 'keyring_read_failed'
    emitLog('auth.refresh: disk_check_failed')
    await changed('suspend')
  }
  async function exchange(clientId: string, values: Record<string, string>, generation: number, prior?: Tokens) {
    const data = await send<{ access_token: string; refresh_token?: string; expires_in: number; scope?: string }>(
      '/oauth/token',
      new URLSearchParams({ ...values, client_id: clientId, resource }),
    )
    if (epoch !== generation || !data.access_token || !Number.isFinite(data.expires_in)) throw new Failure(401)
    const preservedEmail = prior?.email ?? (email || undefined)
    tokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? prior?.refreshToken ?? '',
      expiresAtMs: now() + data.expires_in * 1000,
      clientId,
      grantedScopes: data.scope?.split(' ') ?? prior?.grantedScopes ?? [],
      session: prior?.session ?? randomUUID(),
      ...(preservedEmail !== undefined ? { email: preservedEmail } : {}),
    }
    expired = false
    explicitSignOut = false
    reason = undefined
    needsPersist = true
    await Promise.resolve(api.storage.set(hasSignedInKey, true)).catch(() => {})
    await persist()
  }
  function refresh(prior: Tokens) {
    if (prior !== tokens) return Promise.resolve()
    if (refreshing) return refreshing
    const generation = epoch
    refreshing = exchange(
      prior.clientId,
      { grant_type: 'refresh_token', refresh_token: prior.refreshToken },
      generation,
      prior,
    )
      .catch(async (error) => {
        if (epoch !== generation) throw error
        if (error instanceof Failure && error.status === 400 && error.message === 'invalid_grant') {
          const disk = await readDiskTokens()
          if (disk.kind === 'unavailable' || disk.kind === 'read_failed') {
            await suspendOnDiskCheckFailure(disk.kind)
            throw error
          }
          if (disk.kind === 'found' && disk.tokens.refreshToken !== prior.refreshToken) {
            const diskTokens = disk.tokens
            tokens = diskTokens
            if (diskTokens.email !== undefined) email = diskTokens.email
            needsPersist = false
            persistFailureCount = 0
            emitLog('auth.refresh: adopted_newer_disk_token')
            try {
              await exchange(
                diskTokens.clientId,
                { grant_type: 'refresh_token', refresh_token: diskTokens.refreshToken },
                generation,
                diskTokens,
              )
              return
            } catch (retryError) {
              if (epoch === generation && retryError instanceof Failure) {
                if (retryError.status === 400 && retryError.message === 'invalid_grant') {
                  await expireSession('auth.refresh: invalid_grant')
                } else if (retryError.status === 401 && retryError.message === 'invalid_client') {
                  await handleInvalidClient()
                }
              }
              throw retryError
            }
          }
          await expireSession('auth.refresh: invalid_grant')
        } else if (error instanceof Failure && error.status === 401 && error.message === 'invalid_client') {
          await handleInvalidClient()
        }
        throw error
      })
      .finally(() => {
        if (epoch === generation) refreshing = undefined
      })
    return refreshing
  }
  async function authorize<T>(request: (access: string) => Promise<T>): Promise<T> {
    if (!tokens) throw new Failure(401)
    const generation = epoch
    if (tokens.expiresAtMs - now() <= 45000) await refresh(tokens)
    else if (needsPersist) await retryPersist()
    const current = tokens
    if (!current || generation !== epoch) throw new Failure(401)
    try {
      return await request(current.accessToken)
    } catch (error) {
      if (!(error instanceof Failure) || error.status !== 401 || generation !== epoch) throw error
      await refresh(current)
      if (!tokens || generation !== epoch) throw new Failure(401)
      return request(tokens.accessToken)
    }
  }
  async function identify() {
    const current = tokens
    try {
      const data = await authorize((access) =>
        send<{ email?: string; scopes?: string[] }>('/mcp/whoami', undefined, access),
      )
      if (tokens && current?.session === tokens.session) {
        email = data.email ?? ''
        if (data.scopes) tokens.grantedScopes = data.scopes
        if (email && tokens.email !== email) {
          tokens.email = email
          needsPersist = true
          await persist()
        }
      }
    } catch (error) {
      if (!(error instanceof Failure && [404, 405].includes(error.status))) throw error
    }
  }
  function callbackParams(active: Flow, callbackUrl: string) {
    if (callbackUrl.length > 8192) return null
    try {
      const url = new URL(callbackUrl)
      decodeURIComponent(url.search)
      if (
        url.origin + url.pathname !== active.redirect ||
        url.hash ||
        url.searchParams.get('state') !== active.state
      )
        return null
      return url.searchParams
    } catch {
      return null
    }
  }
  async function complete(flowId: string, callbackUrl: string) {
    const active = flow
    if (!active || active.flowId !== flowId) return false
    const code = callbackParams(active, callbackUrl)?.get('code')
    if (!code) return false
    close()
    const generation = ++epoch
    explicitSignOut = false
    reason = undefined
    try {
      await probeProtection()
      await exchange(
        active.clientId,
        { grant_type: 'authorization_code', code, redirect_uri: active.redirect, code_verifier: active.verifier },
        generation,
      )
      email = ''
      refreshing = undefined
      await changed('login')
      return true
    } catch {
      if (generation === epoch) await changed('cancel')
      return false
    }
  }
  async function begin() {
    const generation = epoch
    const { clientId } = client && now() - client.registeredAt < 179 * 86400000 ? client : await warm()
    close()
    const verifier = random(),
      state = random(),
      flowId = randomUUID()
    const server = createServer((req, res) => {
      res.setHeader('Connection', 'close')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      if (req.method !== 'GET' || !req.url?.startsWith('/callback?') || flow?.flowId !== flowId) {
        res.writeHead(400).end()
        return
      }
      const callback = flow.redirect + req.url.slice('/callback'.length)
      const params = callbackParams(flow, callback)
      if (!params || (!params.get('code') && !params.has('error'))) {
        res.writeHead(400).end()
        return
      }
      if (params.has('error')) {
        res.end('Return to Orca. 请返回 Orca。', () => {
          if (flow?.flowId === flowId) {
            close()
            void changed('cancel')
          }
        })
        return
      }
      res.end('Return to Orca to finish signing in. 可关闭此页并返回 Orca。', () => {
        void schedule(() => complete(flowId, callback)).catch(() => {})
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    server.unref()
    const address = server.address()
    if (!address || typeof address === 'string') throw new Failure(500)
    if (generation !== epoch) {
      server.close()
      throw new Failure(401)
    }
    close()
    const redirect = 'http://127.0.0.1:' + address.port + '/callback'
    const timer = setTimeout(() => {
      close()
      void changed('cancel')
    }, 300000)
    timer.unref()
    flow = { server, state, flowId, verifier, redirect, clientId, timer }
    const args = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      state,
      resource,
      scope: 'read project:write offline_access',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    return { authorizeUrl: origin + '/authorize?' + args, flowId }
  }
  return {
    init,
    view,
    identify,
    authorize,
    begin,
    complete,
    logout,
    close,
    warm,
    flushPersist,
    hydrateIfNeeded,
    retryPersist,
  }
}
