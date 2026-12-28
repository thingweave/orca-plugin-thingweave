import { storageKey, redirectUri, resource } from '../shared/profile.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Host, Snapshot } from '../shared/protocol.ts'
import { Failure, origin, type Send } from './http-client.ts'
export const STUDIO_CLIENT_NAME = 'ThingWeave Studio (Orca)'
const clientKey = storageKey('studio.oauth.client.v1'),
  secretKey = storageKey('thingweave.oauth.tokens.v1'),
  hasSignedInKey = storageKey('studio.auth.hasSignedIn.v1'),
  cacheKey = storageKey('studio.cache.projects.v1')
const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')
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
  state: string
  stateHash: string
  handoffSecret: string
  flowId: string
  verifier: string
  redirect: string
  clientId: string
  startedAt: number
  deadlineAt: number
  closed: boolean
  polling: boolean
  pollAgain: boolean
  pollError: boolean
  pollTimer?: ReturnType<typeof setTimeout>
  timeoutTimer: ReturnType<typeof setTimeout>
}
type PollResponse =
  | { status: 'pending' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'ready'; code?: string; iss?: string }
const random = () => randomBytes(32).toString('base64url')
type AuthAction = 'login' | 'expired' | 'cancel' | 'suspend' | 'denied' | 'timeout' | 'poll_error' | 'begin'
type AuthOptions = {
  pollDelays?: [number, number, number]
  flowTimeoutMs?: number
}
type DiskReadResult =
  | { kind: 'found'; tokens: Tokens }
  | { kind: 'empty' }
  | { kind: 'unavailable' }
  | { kind: 'read_failed' }
export function authentication(
  api: Host,
  send: Send,
  changed: (action: AuthAction) => Promise<void>,
  now = Date.now,
  schedule: (action: () => Promise<boolean>) => Promise<boolean> = (action) => action(),
  options: AuthOptions = {},
) {
  const pollDelays: [number, number, number] = options.pollDelays ?? [1000, 1500, 2000]
  const flowTimeoutMs = options.flowTimeoutMs ?? 180_000
  let client: Client | undefined, registering: Promise<Client> | undefined, refreshing: Promise<void> | undefined
  let tokens: Tokens | undefined,
    flow: Flow | undefined,
    epoch = 0,
    secure = false,
    expired = false,
    explicitSignOut = false,
    reason: Snapshot['auth']['reason'],
    flowNotice: Snapshot['auth']['flowNotice'],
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
      client_name: STUDIO_CLIENT_NAME,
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
      ...(!tokens && !flow && flowNotice ? { flowNotice } : {}),
      ...(flow?.pollError ? { pollError: true } : {}),
    }
  }
  function close() {
    if (flow) {
      flow.closed = true
      if (flow.pollTimer !== undefined) clearTimeout(flow.pollTimer)
      clearTimeout(flow.timeoutTimer)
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
    flowNotice = undefined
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
    flowNotice = undefined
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
  function validIss(iss: string | null | undefined) {
    return iss === null || iss === undefined || iss === origin
  }
  function validCode(code: string | null | undefined): code is string {
    return typeof code === 'string' && code.length >= 1 && code.length <= 4096
  }
  function pollDelayFor(target: Flow) {
    const elapsed = Math.max(0, now() - target.startedAt)
    if (elapsed < 15_000) return pollDelays[0]
    if (elapsed < 60_000) return pollDelays[1]
    return pollDelays[2]
  }
  function schedulePoll(target: Flow) {
    if (target.closed || flow !== target) return
    if (target.pollTimer !== undefined) clearTimeout(target.pollTimer)
    const remaining = target.deadlineAt - now()
    if (remaining <= 0) {
      void finishTimeout(target)
      return
    }
    const delay = Math.min(pollDelayFor(target), remaining)
    target.pollTimer = setTimeout(() => {
      target.pollTimer = undefined
      void pollOnce(target)
    }, delay)
    target.pollTimer.unref?.()
  }
  async function finishDenied(target: Flow) {
    if (target.closed || flow !== target) return false
    close()
    flowNotice = 'cancelled'
    await changed('denied')
    return false
  }
  async function finishTimeout(target: Flow) {
    if (target.closed || flow !== target) return false
    close()
    flowNotice = 'timed_out'
    await changed('timeout')
    return false
  }
  async function finishWithCode(target: Flow, code: string) {
    if (target.closed || flow !== target) return false
    close()
    const generation = ++epoch
    explicitSignOut = false
    reason = undefined
    flowNotice = undefined
    try {
      await probeProtection()
      await exchange(
        target.clientId,
        { grant_type: 'authorization_code', code, redirect_uri: target.redirect, code_verifier: target.verifier },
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
  async function pollOnce(target: Flow): Promise<boolean> {
    if (target.closed || flow !== target || target.polling) return false
    if (now() >= target.deadlineAt) return finishTimeout(target)
    target.polling = true
    let rerun = false
    try {
      const data = await send<PollResponse>('/oauth/studio-handoff/poll', {
        state_hash: target.stateHash,
        handoff_secret: target.handoffSecret,
      })
      if (target.closed || flow !== target) return false
      if (data.status === 'ready') {
        if (!validCode(data.code) || !validIss(data.iss)) {
          target.pollError = true
          await changed('poll_error')
          return false
        }
        return await schedule(() => finishWithCode(target, data.code!))
      }
      if (data.status === 'denied') return await finishDenied(target)
      if (data.status === 'expired') return await finishTimeout(target)
      if (target.pollAgain && !target.closed && flow === target) {
        target.pollAgain = false
        rerun = true
      } else {
        schedulePoll(target)
      }
      return true
    } catch (error) {
      if (target.closed || flow !== target) return false
      if (error instanceof Failure && (error.status === 404 || error.message === 'expired')) {
        return await finishTimeout(target)
      }
      target.pollError = true
      await changed('poll_error')
      if (error instanceof Failure && error.status === 403) return false
      if (target.pollAgain && !target.closed && flow === target) {
        target.pollAgain = false
        rerun = true
      } else {
        schedulePoll(target)
      }
      return false
    } finally {
      target.polling = false
      if (rerun && !target.closed && flow === target) {
        void pollOnce(target)
      }
    }
  }
  async function pollNow() {
    const target = flow
    if (!target || target.closed) return false
    if (target.pollTimer !== undefined) {
      clearTimeout(target.pollTimer)
      target.pollTimer = undefined
    }
    if (target.polling) {
      target.pollAgain = true
      return true
    }
    await pollOnce(target)
    return true
  }
  function cancelFlow() {
    if (!flow) return
    close()
    flowNotice = undefined
    void changed('cancel')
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
    if (!active || active.closed || active.flowId !== flowId) return false
    const params = callbackParams(active, callbackUrl)
    if (!params) return false
    const code = params.get('code')
    if (!code && params.has('error')) {
      return finishDenied(active)
    }
    if (!validCode(code) || !validIss(params.get('iss'))) return false
    return finishWithCode(active, code)
  }
  async function begin() {
    const generation = epoch
    close()
    flowNotice = undefined
    let currentClient =
      client && now() - client.registeredAt < 179 * 86400000 ? client : await warm()
    if (generation !== epoch) throw new Failure(401)
    const verifier = random(),
      state = random(),
      handoffSecret = random(),
      flowId = randomUUID(),
      stateHash = sha256Hex(state),
      secretHash = sha256Hex(handoffSecret)
    const startHandoff = (clientId: string) =>
      send<{ ok: boolean; expires_in?: number }>('/oauth/studio-handoff/start', {
        client_id: clientId,
        state_hash: stateHash,
        secret_hash: secretHash,
      })
    try {
      await startHandoff(currentClient.clientId)
    } catch (error) {
      if (error instanceof Failure && error.status === 403 && error.message === 'studio_client_required') {
        client = undefined
        await removeStorage(clientKey).catch(() => {})
        currentClient = await warm()
        if (generation !== epoch) throw new Failure(401)
        await startHandoff(currentClient.clientId)
      } else {
        throw error
      }
    }
    if (generation !== epoch) throw new Failure(401)
    close()
    const startedAt = now()
    const deadlineAt = startedAt + flowTimeoutMs
    const entry: Flow = {
      state,
      stateHash,
      handoffSecret,
      flowId,
      verifier,
      redirect: redirectUri,
      clientId: currentClient.clientId,
      startedAt,
      deadlineAt,
      closed: false,
      polling: false,
      pollAgain: false,
      pollError: false,
      timeoutTimer: setTimeout(() => {
        void finishTimeout(entry)
      }, flowTimeoutMs),
    }
    entry.timeoutTimer.unref?.()
    flow = entry
    schedulePoll(entry)
    await changed('begin')
    const args = new URLSearchParams({
      response_type: 'code',
      client_id: currentClient.clientId,
      redirect_uri: redirectUri,
      state,
      resource,
      scope: 'read project:write offline_access',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    return { authorizeUrl: origin + '/authorize?' + args, flowId }
  }
  function clientId() {
    return tokens?.clientId ?? ''
  }
  return {
    init,
    view,
    clientId,
    identify,
    authorize,
    begin,
    complete,
    pollNow,
    cancelFlow,
    logout,
    close,
    warm,
    flushPersist,
    hydrateIfNeeded,
    retryPersist,
  }
}
