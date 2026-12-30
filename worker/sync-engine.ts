import { storageKey } from '../shared/profile.ts'
import {
  blank,
  afterWrite,
  agents,
  compareSemver,
  STUDIO_VERSION,
  UPDATE_COMMAND,
  type AgentKind,
  type Binding,
  type CommunityBomItem,
  type CommunityCandidateSummary,
  type CommunityPublicLicensePolicy,
  type CommunityPublicSolution,
  type CommunityPublishReceipt,
  type CommunitySourceLineage,
  type Dispatch,
  type GitRepo,
  type LaunchEvent,
  type Requests,
  type WorkspaceInfo,
  type Draft,
  type Fields,
  type Detail,
  type Host,
  type Locale,
  type Mutation,
  type Project,
  type Snapshot,
  type Sync,
  type Workspace,
} from '../shared/protocol.ts'
import { Failure, type mcp, type Send } from './http-client.ts'
import {
  botBridgeBrief,
  bomCsv,
  buildBotEnvelope,
  buildInitialItemSopProgress,
  taskBrief,
  type Part,
  input,
  summarize,
  partAdvice,
  type ImpactPart,
  type Result,
} from './estimate.ts'
import { createBotLoopStore } from './bot-loop-store.ts'
import {
  computeBomSnapshotHash,
  sameScope,
  type BotRunFileUpdate,
  type BotRunState,
  type BotScope,
} from '../shared/bot-loop-contract.ts'
import { STUDIO_CLIENT_NAME, type authentication } from './auth.ts'
import { lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative } from 'node:path'

const preferredKey = storageKey('studio.preferredAgent.v1')
const csvPath = 'hardware/bom.csv'
const snapshotPath = '.thingweave/project.snapshot.json'
const infoPath = '.thingweave/project.json'
function local(ws: WorkspaceInfo) {
  return (ws.hostId === null || ws.hostId === 'local') && isAbsolute(ws.path)
}

async function stat(path: string) {
  return lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
}

async function workspaceFile(
  ws: WorkspaceInfo | undefined,
  path: typeof csvPath | typeof infoPath | typeof snapshotPath,
  action: { write: string; current?: () => boolean } | { remove: string },
) {
  if (!ws || !local(ws) || ws.path.split(/[\\/]/).includes('..')) return false
  if (!(await lstat(ws.path)).isDirectory()) return false
  const root = await realpath(ws.path)
  const [folder, name] = path.split('/')
  const dir = join(root, folder),
    file = join(dir, name)
  const rel = relative(root, file)
  if (isAbsolute(rel) || rel.startsWith('..')) return false
  if (!(await stat(dir)) && 'write' in action) await mkdir(dir)
  if (!(await stat(dir))?.isDirectory() || (await realpath(dir)) !== dir) return false
  const entry = await stat(file)
  if (entry && !entry.isFile()) return false
  if ('remove' in action) {
    if (!entry || JSON.parse(await readFile(file, 'utf8')).project_id !== action.remove) return false
    await unlink(file)
    await rmdir(dir).catch(() => {})
  } else {
    const temp = join(dir, '.' + crypto.randomUUID())
    await writeFile(temp, action.write, { flag: 'wx', mode: 0o600 })
    try {
      if ((await realpath(dir)) !== dir) return false
      if (action.current && !action.current()) return false
      await rename(temp, file)
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
  return true
}

const botFileNameRe = /^[a-zA-Z0-9._-]{1,120}\.json$/
async function workspaceBotFile(
  ws: WorkspaceInfo | undefined,
  subdir: 'bot-inbox' | 'bot-runs',
  fileName: string,
  action: { write: string } | { read: true },
): Promise<boolean | string | null> {
  if (!ws || !local(ws) || ws.path.split(/[\\/]/).includes('..') || !botFileNameRe.test(fileName))
    return 'read' in action ? null : false
  if (!(await lstat(ws.path)).isDirectory()) return 'read' in action ? null : false
  const root = await realpath(ws.path)
  const baseDir = join(root, '.thingweave')
  const dir = join(baseDir, subdir)
  const file = join(dir, fileName)
  const rel = relative(root, file)
  if (isAbsolute(rel) || rel.startsWith('..')) return 'read' in action ? null : false
  if ('read' in action) {
    const baseEntry = await stat(baseDir)
    if (!baseEntry?.isDirectory() || (await realpath(baseDir)) !== baseDir) return null
    const dirEntry = await stat(dir)
    if (!dirEntry?.isDirectory() || (await realpath(dir)) !== dir) return null
    const entry = await stat(file)
    if (!entry?.isFile()) return null
    return readFile(file, 'utf8')
  }
  if (!(await stat(baseDir))) await mkdir(baseDir)
  if (!(await stat(baseDir))?.isDirectory() || (await realpath(baseDir)) !== baseDir) return false
  if (!(await stat(dir))) await mkdir(dir)
  if (!(await stat(dir))?.isDirectory() || (await realpath(dir)) !== dir) return false
  const entry = await stat(file)
  if (entry && !entry.isFile()) return false
  const temp = join(dir, '.' + crypto.randomUUID())
  await writeFile(temp, action.write, { flag: 'wx', mode: 0o600 })
  try {
    if ((await realpath(dir)) !== dir) return false
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
  return true
}

export function studioClientLabel(clientId: string | null | undefined): string | null {
  const id = (clientId ?? '').trim()
  if (!id) return null
  const tag = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'client'
  return `${STUDIO_CLIENT_NAME} (${tag})`
}
export function isCurrentStudioConnectionClient(
  rowClient: unknown,
  clientId?: string | null,
): boolean {
  if (typeof rowClient !== 'string' || !rowClient) return false
  const expected = studioClientLabel(clientId)
  if (!expected) return false
  if (rowClient === expected) return true
  return rowClient.toLowerCase() === STUDIO_CLIENT_NAME.toLowerCase()
}
export function injectProject(bindings: Map<string, Binding>, event: LaunchEvent) {
  const bound = event.workspaceId && bindings.get(event.workspaceId)
  if (!bound) return event
  return {
    ...event,
    env: { ...event.env, THINGWEAVE_PROJECT_ID: bound.projectId, THINGWEAVE_PROJECT_TITLE: bound.title },
  }
}
const cacheKey = storageKey('studio.cache.projects.v1'),
  queueKey = storageKey('studio.syncQueue.v1'),
  linksKey = storageKey('studio.workspaceLinks.v1'),
  localeKey = storageKey('studio.locale.v1'),
  guestKey = storageKey('studio.guestDraft.v1'),
  updateKey = storageKey('studio.updateCheck.v1'),
  lineageKey = storageKey('studio.communityLineage.v1'),
  rejectedDraftsKey = storageKey('studio.rejectedReuseDrafts.v1')
type LineageCache = {
  account?: string
  session: string
  byProject: Record<string, CommunitySourceLineage>
  nonRetryable?: string[]
  migratedKeys?: string[]
}
function parseCommunityLineage(raw: unknown): CommunitySourceLineage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const slug = typeof rec.slug === 'string' ? rec.slug.trim() : ''
  const revision = typeof rec.revision === 'string' ? rec.revision.trim() : ''
  if (!slug || !revision) return undefined
  const revision_label =
    typeof rec.revision_label === 'string' && rec.revision_label.trim()
      ? rec.revision_label.trim()
      : undefined
  const reused_at =
    typeof rec.reused_at === 'string' && rec.reused_at.trim() ? rec.reused_at.trim() : undefined
  return {
    slug,
    revision,
    ...(revision_label ? { revision_label } : {}),
    ...(reused_at ? { reused_at } : {}),
  }
}
function parseLineageCache(
  raw: unknown,
  account: string | null | undefined,
): { byProject: Record<string, CommunitySourceLineage>; nonRetryable: string[]; migratedKeys: string[] } {
  if (!account || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { byProject: {}, nonRetryable: [], migratedKeys: [] }
  }
  const rec = raw as Record<string, unknown>
  const owner = typeof rec.account === 'string' && rec.account ? rec.account : rec.session
  if (owner !== account || !rec.byProject || typeof rec.byProject !== 'object') {
    return { byProject: {}, nonRetryable: [], migratedKeys: [] }
  }
  const out: Record<string, CommunitySourceLineage> = {}
  for (const [id, entry] of Object.entries(rec.byProject as Record<string, unknown>)) {
    const parsed = parseCommunityLineage(entry)
    if (parsed) out[id] = parsed
  }
  const nonRetryable = Array.isArray(rec.nonRetryable)
    ? rec.nonRetryable.filter((id): id is string => typeof id === 'string' && id in out)
    : []
  const migratedKeys = Array.isArray(rec.migratedKeys)
    ? rec.migratedKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
    : []
  return { byProject: out, nonRetryable, migratedKeys }
}
function parseRejectedDraftsCache(
  raw: unknown,
  account: string | null | undefined,
): {
  byProject: Record<string, Partial<Fields>>
  lineageByProject: Record<string, CommunitySourceLineage>
  migratedSessions: string[]
} {
  if (!account || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { byProject: {}, lineageByProject: {}, migratedSessions: [] }
  }
  const rec = raw as Record<string, unknown>
  const owner = typeof rec.account === 'string' && rec.account ? rec.account : rec.session
  if (owner !== account || !rec.byProject || typeof rec.byProject !== 'object') {
    return { byProject: {}, lineageByProject: {}, migratedSessions: [] }
  }
  const lineageByProject: Record<string, CommunitySourceLineage> = {}
  if (rec.lineageByProject && typeof rec.lineageByProject === 'object' && !Array.isArray(rec.lineageByProject)) {
    for (const [id, entry] of Object.entries(rec.lineageByProject as Record<string, unknown>)) {
      const parsed = parseCommunityLineage(entry)
      if (parsed) lineageByProject[id] = parsed
    }
  }
  const migratedSessions = Array.isArray(rec.migratedSessions)
    ? rec.migratedSessions.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : []
  return {
    byProject: { ...(rec.byProject as Record<string, Partial<Fields>>) },
    lineageByProject,
    migratedSessions,
  }
}
const updateTtlMs = 6 * 60 * 60 * 1000
const updateRetryBackoffMs = 5 * 60 * 1000
type UpdateCheckState = { checkedAt: number; latestVersion: string | null; dismissedVersion?: string }
function parseUpdateState(raw: unknown): UpdateCheckState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.checkedAt !== 'number' || !Number.isFinite(rec.checkedAt)) return undefined
  const latestVersion =
    typeof rec.latestVersion === 'string' && compareSemver(rec.latestVersion, '0.0.0') !== null
      ? rec.latestVersion
      : null
  const dismissedVersion =
    typeof rec.dismissedVersion === 'string' && rec.dismissedVersion.length > 0
      ? rec.dismissedVersion
      : undefined
  return {
    checkedAt: rec.checkedAt,
    latestVersion,
    ...(dismissedVersion ? { dismissedVersion } : {}),
  }
}
type Preferences = { shipping_country?: string | null; solderless_only?: boolean | null }
type Remote = {
  workbench?: Detail['workbench']
  project: {
    title: string
    requirements_version?: number
    record_revision: number
    studio_preferences?: Preferences
    community_source?: unknown
    source_solution?: unknown
    lineage?: unknown
    requirements: {
      studio_preferences?: Preferences
      community_source?: unknown
      source_solution?: unknown
      lineage?: unknown
      purpose: string | null
      budget: Fields['budget']
      quantity: number | null
      constraints: string
      specifications: string | null
      materials: string
      delivery_date: string | null
    }
  }
  latest_bom_snapshot?: { snapshot_seq: number; result_digest?: string; result?: MirrorResult } | null
  latest_snapshot?: Saved | null
  requirement_impact_review?: {
    affected_parts: ImpactPart[]
    changed_constraints: { shipping_country: string | null; solderless_required: boolean }
  }
}
type Pending = Mutation & {
  rejected?: boolean
  uncertainInitialBom?: boolean
  uncertainReq?: boolean
  preWriteValues?: Partial<Fields>
  expectedCompleteDevice?: boolean
  expectedEstimateInputs?: {
    country: string
    qty: number
    solderless: boolean
    budget: Fields['budget']
  }
  discardLineageOnDrop?: boolean
  conflict?: boolean
  cleanupRejectedOnly?: boolean
  lineageOnly?: boolean
  account?: string
  communityLineage?: CommunitySourceLineage
}
type Cache = { session: string; projects: Project[]; connections: Record<string, string> }
type MirrorLine = NonNullable<Result['lines']>[number] & {
  pack_size?: number
  packs_needed?: number
  line_subtotal_usd?: number | null
  reference_quote?: { packs_needed?: number }
}
type MirrorResult = { lines?: MirrorLine[] }
type Saved = {
  snapshot?: { snapshot_seq?: number; result_digest?: string }
  input?: Record<string, unknown> & {
    pasted_bom?: string
    items?: Part[]
    enclosure_constraints?: Record<string, unknown>
  }
  result?: Omit<Result, 'lines'> & MirrorResult
}
function snapshotJson(id: string, remote: Remote, saved?: Saved | null) {
  const { project, latest_bom_snapshot: latest } = remote
  const req = project.requirements
  const lines = latest?.result?.lines ?? saved?.result?.lines ?? []
  const payload = {
    project_id: id,
    requirements_version: project.requirements_version ?? null,
    record_revision: project.record_revision,
    snapshot_seq: latest?.snapshot_seq ?? null,
    result_digest: latest?.result_digest ?? saved?.snapshot?.result_digest ?? null,
    requirements: {
      budget: req.budget ?? null,
      quantity: req.quantity ?? null,
      delivery_date: req.delivery_date ?? null,
      constraints: req.constraints ?? null,
      studio_preferences: preferences(project) ?? null,
    },
    bom: lines.map((line) => ({
      line_id: line.line_id,
      mpn: line.mpn ?? null,
      quantity: line.quantity,
      pack_size: line.pack_size ?? line.reference_quote?.pack_size ?? null,
      packs_needed: line.packs_needed ?? line.reference_quote?.packs_needed ?? null,
      pricing_status: line.pricing_status ?? null,
      line_subtotal_usd: line.line_subtotal_usd ?? null,
      reference_quote: line.reference_quote ?? null,
    })),
  }
  const canonical = JSON.stringify(payload, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
  const snapshot_sha256 = createHash('sha256').update(canonical).digest('hex')
  return (
    JSON.stringify(
      {
        schema_version: 1,
        readonly: true,
        ...payload,
        synced_at: new Date().toISOString(),
        snapshot_sha256,
      },
      null,
      2,
    ) + '\n'
  )
}
const strippedSavedInputKeys = new Set([
  'pasted_bom',
  'items',
  'project_id',
  'save_mode',
  'request_key',
  'target_project_id',
  'connection_id',
])
function preservedSnapshotInput(savedInput?: Saved['input']): Record<string, unknown> {
  if (!savedInput || typeof savedInput !== 'object') return {}
  const preserved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(savedInput)) {
    if (strippedSavedInputKeys.has(key) || value === undefined) continue
    preserved[key] = structuredClone(value)
  }
  return preserved
}
function partsText(items?: { name: string; quantity?: number }[]) {
  if (!items?.length) return undefined
  return [
    'name,quantity',
    ...items.map(
      ({ name, quantity }) =>
        '"' + name.replace(/[\r\n]+/g, ' ').replaceAll('"', '""') + '",' + (quantity ?? 1),
    ),
  ].join('\n')
}
function preferences(project: Remote['project']) {
  return project.studio_preferences ?? project.requirements.studio_preferences
}
function assemblyFields(remote: Remote, row?: Project, fallback = false) {
  const conditions = remote.requirement_impact_review?.changed_constraints
  const prefs = preferences(remote.project)
  const country = conditions?.shipping_country ?? prefs?.shipping_country
  return {
    country: country === undefined ? (row?.shipping_country ?? '') : (country ?? ''),
    solderless: conditions?.solderless_required ?? prefs?.solderless_only ?? row?.solderless_hint ?? fallback,
  }
}
export function engine(
  api: Host,
  auth: ReturnType<typeof authentication>,
  call: ReturnType<typeof mcp>,
  send?: Send,
  now = Date.now,
) {
  type Capabilities = NonNullable<Detail['capabilities']>
  const defaultCapabilities = (): Capabilities => ({
    save: false,
    analyze: false,
    conditionalBom: false,
    communityPublish: false,
    communityCatalog: false,
  })
  const publicCapabilityRetryBackoffMs = 5 * 60 * 1000
  let discovery: Promise<Capabilities> | undefined
  let discoveredAuth: Capabilities | undefined
  let discoveredPublicCatalog: boolean | undefined
  let publicDiscovery: Promise<void> | undefined
  let lastPublicDiscoveryFailureAt = 0
  const effectiveCommunityCatalog = () =>
    Boolean(discoveredAuth?.communityCatalog || discoveredPublicCatalog)
  const effectiveCommunityPublish = () =>
    Boolean(auth.view().session && discoveredAuth?.communityPublish)
  function capabilities() {
    if (!call.capabilities) return undefined
    if (!discovery) {
      const prevCatalog = effectiveCommunityCatalog()
      const prevPublish = effectiveCommunityPublish()
      const probe = call
        .capabilities()
        .then((raw) => {
          const normalized: Capabilities = {
            save: Boolean(raw.save),
            analyze: Boolean(raw.analyze),
            conditionalBom: Boolean(raw.conditionalBom),
            communityPublish: Boolean(raw.communityPublish),
            communityCatalog: Boolean(raw.communityCatalog),
          }
          if (discovery === probe) {
            discoveredAuth = normalized
            if (
              !closed &&
              (prevCatalog !== effectiveCommunityCatalog() || prevPublish !== effectiveCommunityPublish())
            ) {
              notify()
            }
          }
          return normalized
        })
        .catch(() => {
          if (discovery === probe) discovery = undefined
          return defaultCapabilities()
        })
      discovery = probe
    }
    return discovery
  }
  function probePublicCapabilities(force = false): Promise<void> {
    if (!call.publicCapabilities || closed) return Promise.resolve()
    if (publicDiscovery) return publicDiscovery
    if (!force) {
      if (discoveredPublicCatalog !== undefined) return Promise.resolve()
      if (lastPublicDiscoveryFailureAt && now() - lastPublicDiscoveryFailureAt < publicCapabilityRetryBackoffMs)
        return Promise.resolve()
    }
    const prevCatalog = effectiveCommunityCatalog()
    publicDiscovery = (async () => {
      try {
        const res = await call.publicCapabilities(updateAbort.signal)
        if (closed) return
        discoveredPublicCatalog = Boolean(res?.communityCatalog)
        lastPublicDiscoveryFailureAt = 0
        if (prevCatalog !== effectiveCommunityCatalog()) notify()
      } catch {
        lastPublicDiscoveryFailureAt = now()
      } finally {
        publicDiscovery = undefined
      }
    })()
    return publicDiscovery
  }
  const runId = crypto.randomUUID()
  let seq = 0,
    mutationVersion = 0,
    quickRunSeq = 0,
    guestWrite = Promise.resolve(),
    last = -Infinity,
    closed = false,
    projects: Project[] = [],
    workspaces: Workspace[] = [],
    queue: Pending[] = [],
    sync: Sync = { kind: 'idle' },
    savedLocale: Locale | undefined,
    guest: Draft | undefined,
    openId: string | undefined,
    updateState: UpdateCheckState | undefined,
    updateInFlight: Promise<void> | undefined,
    lastUpdateFailureAt = 0
  const updateAbort = new AbortController()
  let links: Record<string, string> = {},
    connections: Record<string, string> = {},
    communityLineage: Record<string, CommunitySourceLineage> = {},
    rejectedReuseDrafts: Record<string, Partial<Fields>> = {},
    rejectedReuseLineage: Record<string, CommunitySourceLineage> = {}
  let rejectedDraftsCacheDirty = false
  const dirtyRejectedProjects = new Set<string>()
  let rejectedDraftsLock = Promise.resolve()
  const serializeRejectedDrafts = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = rejectedDraftsLock.then(fn, fn)
    rejectedDraftsLock = run.then(
      () => {},
      () => {},
    )
    return run
  }
  const unpersistedLineageNonRetryable = new Set<string>()
  const provisionalProjects = new Map<string, number>()
  const expiredProvisionalProjects = new Set<string>()
  const migratedSessionDraftKeys = new Set<string>()
  const migratedLineageKeys = new Set<string>()
  const activeCreatingProjects = new Set<string>()
  const clearedPendingReuse = new Set<string>()
  const activeCreateRevisions = new Map<string, { preWrite: number; confirmed?: number } | undefined>()
  const accountKey = () => {
    const user = auth.view()
    const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
    return email || user.session || ''
  }
  const rejectedDraftsKeyFor = (account = accountKey()) =>
    account ? `${rejectedDraftsKey}.${account}` : ''
  const lineageKeyFor = (account = accountKey()) =>
    account ? `${lineageKey}.${account}` : ''
  const saveLineageCache = (throwOnError = false) => {
    const session = auth.view().session
    const account = accountKey()
    const key = lineageKeyFor(account)
    if (!session || !account || !key) return Promise.resolve()
    const payload: LineageCache = {
      account,
      session,
      byProject: communityLineage,
      ...(unpersistedLineageNonRetryable.size
        ? { nonRetryable: [...unpersistedLineageNonRetryable] }
        : {}),
      ...(migratedLineageKeys.size ? { migratedKeys: [...migratedLineageKeys] } : {}),
    }
    const writePromise = Promise.resolve().then(() => storage.set(key, payload))
    return throwOnError ? writePromise : writePromise.catch(() => {})
  }
  async function loadAccountLineageIntoState() {
    const account = accountKey()
    const session = auth.view().session
    const key = lineageKeyFor(account)
    const fromAccount = key
      ? parseLineageCache(await storage.get(key), account)
      : { byProject: {}, nonRetryable: [], migratedKeys: [] }
    for (const k of fromAccount.migratedKeys) migratedLineageKeys.add(k)
    const sessionLKey = session && account && session !== account ? lineageKeyFor(session) : ''
    const fromSessionKey =
      sessionLKey && !migratedLineageKeys.has(sessionLKey)
        ? parseLineageCache(await storage.get(sessionLKey), session)
        : { byProject: {}, nonRetryable: [], migratedKeys: [] }
    const fromLegacy =
      session && !migratedLineageKeys.has(lineageKey)
        ? parseLineageCache(await storage.get(lineageKey), session)
        : { byProject: {}, nonRetryable: [], migratedKeys: [] }
    communityLineage = { ...fromLegacy.byProject, ...fromSessionKey.byProject, ...fromAccount.byProject }
    unpersistedLineageNonRetryable.clear()
    for (const id of [...fromLegacy.nonRetryable, ...fromSessionKey.nonRetryable, ...fromAccount.nonRetryable]) {
      if (id in communityLineage) unpersistedLineageNonRetryable.add(id)
    }
  }
  const saveRejectedDraftsCache = (throwOnError = false) => {
    const account = accountKey()
    const key = rejectedDraftsKeyFor(account)
    if (!account || !key) return Promise.resolve()
    const payload = {
      account,
      byProject: rejectedReuseDrafts,
      ...(Object.keys(rejectedReuseLineage).length ? { lineageByProject: rejectedReuseLineage } : {}),
      ...(migratedSessionDraftKeys.size ? { migratedSessions: [...migratedSessionDraftKeys] } : {}),
    }
    const writePromise = Promise.resolve()
      .then(() => storage.set(key, payload))
      .then(() => {
        rejectedDraftsCacheDirty = false
        dirtyRejectedProjects.clear()
      })
    return throwOnError ? writePromise : writePromise.catch(() => {})
  }
  const isQueueEntryOwnedByActiveAccount = (entry: Pending) => {
    const activeAccount = accountKey()
    const activeSession = auth.view().session
    if (!activeAccount && !activeSession) return false
    if (entry.account) {
      return entry.account === activeAccount || (Boolean(activeSession) && entry.account === activeSession)
    }
    return projects.some((p) => p.id === entry.id && !p.deleted_at)
  }
  function applyPendingRejectedCleanups() {
    for (const entry of queue) {
      if (!entry.cleanupRejectedOnly || !isQueueEntryOwnedByActiveAccount(entry)) continue
      if (entry.communityLineage && !(entry.id in communityLineage)) {
        communityLineage[entry.id] = entry.communityLineage
      }
      const draft = rejectedReuseDrafts[entry.id]
      if (draft) {
        for (const key of Object.keys(entry.patch) as (keyof Fields)[]) {
          delete draft[key]
        }
        if (!Object.keys(draft).length) delete rejectedReuseDrafts[entry.id]
      }
      if (!rejectedReuseDrafts[entry.id] || 'materials' in entry.patch) {
        if (rejectedReuseLineage[entry.id] && !(entry.id in communityLineage)) {
          communityLineage[entry.id] = rejectedReuseLineage[entry.id]
        }
        delete rejectedReuseLineage[entry.id]
      }
      dirtyRejectedProjects.add(entry.id)
      rejectedDraftsCacheDirty = true
    }
  }
  function restoreRejectedDraftsAndLineage(loaded: ReturnType<typeof parseRejectedDraftsCache>) {
    rejectedReuseDrafts = loaded.byProject
    rejectedReuseLineage = loaded.lineageByProject
    for (const s of loaded.migratedSessions) migratedSessionDraftKeys.add(s)
    for (const [id, lineage] of Object.entries(rejectedReuseLineage)) {
      if (id in rejectedReuseDrafts && !(id in communityLineage)) {
        communityLineage[id] = lineage
      }
    }
    applyPendingRejectedCleanups()
  }
  function extractCloudLineage(remote: Remote): CommunitySourceLineage | undefined {
    const wbExt =
      remote.workbench &&
      typeof remote.workbench === 'object' &&
      'workbench_revision' in remote.workbench &&
      remote.workbench.extensions &&
      typeof remote.workbench.extensions === 'object'
        ? (remote.workbench.extensions as Record<string, unknown>).community_source
        : undefined
    return (
      parseCommunityLineage(remote.project.community_source) ??
      parseCommunityLineage(remote.project.source_solution) ??
      parseCommunityLineage(remote.project.lineage) ??
      parseCommunityLineage(remote.project.requirements.community_source) ??
      parseCommunityLineage(remote.project.requirements.source_solution) ??
      parseCommunityLineage(remote.project.requirements.lineage) ??
      parseCommunityLineage(wbExt)
    )
  }
  function extractSourceLineage(remote: Remote, id: string): CommunitySourceLineage | undefined {
    const cloud = extractCloudLineage(remote)
    if (cloud) {
      let lineageChanged = false
      if (id in communityLineage) {
        delete communityLineage[id]
        void saveLineageCache()
        lineageChanged = true
      }
      if (id in rejectedReuseLineage) {
        delete rejectedReuseLineage[id]
        void saveRejectedDraftsCache()
      }
      void lineageChanged
      return { ...cloud, persistence: 'cloud' }
    }
    const local = communityLineage[id] ?? rejectedReuseLineage[id]
    return local ? { ...local, persistence: 'local_unpersisted' } : undefined
  }
  const storage = api.storage
  const botStore = createBotLoopStore(storage)
  function visibleUpdate(): Snapshot['update'] {
    const latest = updateState?.latestVersion
    if (!latest) return undefined
    if (compareSemver(latest, STUDIO_VERSION) !== 1) return undefined
    if (updateState?.dismissedVersion === latest) return undefined
    return { currentVersion: STUDIO_VERSION, latestVersion: latest, command: UPDATE_COMMAND }
  }
  function notify() {
    api.panels?.post?.('studio.updated', { runId, seq: ++seq, resync: true })
  }
  function close() {
    closed = true
    updateAbort.abort()
  }
  function checkForUpdate(force = false): Promise<void> {
    if (!send || closed) return Promise.resolve()
    if (updateInFlight) return updateInFlight
    if (!force) {
      if (updateState && now() - updateState.checkedAt < updateTtlMs) return Promise.resolve()
      if (lastUpdateFailureAt && now() - lastUpdateFailureAt < updateRetryBackoffMs) return Promise.resolve()
    }
    const before = visibleUpdate()
    updateInFlight = (async () => {
      try {
        const res = await send<{ catalog_version?: unknown }>(
          '/api/plugin-release/orca',
          undefined,
          undefined,
          updateAbort.signal,
        )
        if (closed) return
        const latestVersion =
          typeof res?.catalog_version === 'string' && compareSemver(res.catalog_version, '0.0.0') !== null
            ? res.catalog_version
            : null
        const next: UpdateCheckState = {
          checkedAt: now(),
          latestVersion,
          ...(updateState?.dismissedVersion ? { dismissedVersion: updateState.dismissedVersion } : {}),
        }
        updateState = next
        lastUpdateFailureAt = 0
        await Promise.resolve()
          .then(() => storage.set(updateKey, next))
          .catch(() => {})
        if (JSON.stringify(before) !== JSON.stringify(visibleUpdate())) notify()
      } catch {
        lastUpdateFailureAt = now()
      } finally {
        updateInFlight = undefined
      }
    })()
    return updateInFlight
  }
  async function dismissUpdate(version: string) {
    if (typeof version !== 'string' || !version.trim()) return snapshot()
    const next: UpdateCheckState = {
      checkedAt: updateState?.checkedAt ?? now(),
      latestVersion: updateState?.latestVersion ?? null,
      dismissedVersion: version.trim(),
    }
    updateState = next
    await Promise.resolve()
      .then(() => storage.set(updateKey, next))
      .catch(() => {})
    notify()
    return snapshot()
  }
  async function hydrateAuth() {
    const recovered = await auth.hydrateIfNeeded?.()
    if (recovered) {
      const cached = (await storage.get(cacheKey)) as Cache | null
      if (cached && cached.session === auth.view().session) {
        projects = cached.projects
        connections = cached.connections
      }
      await loadAccountLineageIntoState()
      restoreRejectedDraftsAndLineage(
        parseRejectedDraftsCache(
          rejectedDraftsKeyFor() ? await storage.get(rejectedDraftsKeyFor()) : null,
          accountKey(),
        ),
      )
      for (const entry of queue) {
        if (
          entry.lineageOnly &&
          entry.communityLineage &&
          !(entry.id in communityLineage) &&
          isQueueEntryOwnedByActiveAccount(entry) &&
          projects.some((p) => p.id === entry.id && !p.deleted_at)
        ) {
          communityLineage[entry.id] = entry.communityLineage
        }
        if (
          !entry.lineageOnly &&
          !entry.cleanupRejectedOnly &&
          entry.discardLineageOnDrop &&
          projects.some((p) => p.id === entry.id && !p.deleted_at)
        ) {
          provisionalProjects.set(entry.id, Math.max(provisionalProjects.get(entry.id) ?? 0, 6))
        }
      }
      for (const id of Object.keys(rejectedReuseDrafts)) {
        if (projects.some((p) => p.id === id && !p.deleted_at)) {
          provisionalProjects.set(id, Math.max(provisionalProjects.get(id) ?? 0, 6))
        }
      }
      const persistedConflict = queue.find(
        (entry) => entry.conflict && projects.some((p) => p.id === entry.id && !p.deleted_at),
      )
      if (persistedConflict && sync.kind === 'idle') sync = { kind: 'conflict', id: persistedConflict.id }
      await reconcile()
    }
    return Boolean(recovered)
  }
  function snapshot(consume = false): Snapshot {
    const user = auth.view()
    const update = visibleUpdate()
    const value = {
      runId,
      seq: ++seq,
      auth: user,
      ...(update ? { update } : {}),
      sync,
      workspaces,
      gitProjects,
      preferredAgent,
      focusedWorkspaceId,
      focusedLinkedProjectId: focusedWorkspaceId
        ? (bindings.get(focusedWorkspaceId)?.projectId ?? null)
        : null,
      capabilities: {
        canCreateWorkspace: api.host.has('workspace.create') && api.host.has('project.list'),
        canLaunchAgent: api.host.has('agent.launch'),
        canSendTerminal: api.host.has('terminal.sendText'),
        canOpenEditor: api.host.has('editor.open'),
        communityCatalog: effectiveCommunityCatalog(),
        communityPublish: effectiveCommunityPublish(),
      },
      guest,
      savedLocale,
      openId,
      botLoop: botStore.summary(),
      projects: user.session
        ? projects.map((p) => ({
            ...p,
            workspace: links[p.id],
            pending: queue.some((m) => m.id === p.id && !m.lineageOnly && !m.cleanupRejectedOnly),
          }))
        : [],
    }
    if (consume) openId = undefined
    return JSON.parse(JSON.stringify(value))
  }
  const bindings = new Map<string, Binding>()
  const workspaceInfo = new Map<string, WorkspaceInfo>()
  let gitProjects: GitRepo[] = []
  let preferredAgent: AgentKind = 'codex'
  let focusedWorkspaceId: string | null = null
  async function work(eventFocus?: string) {
    const host = api.host
    if (host.has('project.list')) {
      const repos = await host.call('project.list').catch(() => null)
      gitProjects = (repos?.projects ?? [])
        .filter((p) => p.kind === 'git' && !p.hidden)
        .map(({ id, name, hostId }) => ({ id, name, hostId }))
    }
    if (!host.has('workspace.list')) return
    const context = host.has('workspace.readContext')
      ? await host.call('workspace.readContext').catch(() => null)
      : null
    const { workspaces: all } = await host.call('workspace.list')
    focusedWorkspaceId =
      eventFocus ??
      context?.workspaceId ??
      (all.some((w) => w.id === focusedWorkspaceId) ? focusedWorkspaceId : null)
    const newlyListed = all.some((w) => !workspaceInfo.has(w.id) && bindings.has(w.id))
    workspaceInfo.clear()
    for (const w of all) workspaceInfo.set(w.id, w)
    workspaces = all
      .map((w) => ({
        id: w.id,
        name: w.name,
        branch: w.branch,
        isLocal: local(w),
        isFocused: w.id === focusedWorkspaceId,
      }))
      .sort((a, b) => Number(b.isFocused) - Number(a.isFocused))
    if (newlyListed) await reconcile(true)
  }
  const mirrorReads = new Map<string, symbol>()
  function beginMirrorRead(id: string): { ws: string; token: symbol } | null {
    const ws = links[id]
    const workspace = workspaceInfo.get(ws)
    if (!workspace || !local(workspace) || bindings.get(ws)?.projectId !== id) return null
    const token = Symbol()
    mirrorReads.set(ws, token)
    return { ws, token }
  }
  function endMirrorRead(read: { ws: string; token: symbol } | null) {
    if (read && mirrorReads.get(read.ws) === read.token) mirrorReads.delete(read.ws)
  }
  async function refreshMirror(id: string, remote?: Remote, saved?: Saved | null, readToken?: symbol) {
    const ws = links[id]
    const workspace = workspaceInfo.get(ws)
    if (!workspace || !local(workspace) || bindings.get(ws)?.projectId !== id) return
    const read = readToken ?? Symbol()
    if (!readToken) mirrorReads.set(ws, read)
    const current = () => mirrorReads.get(ws) === read && bindings.get(ws)?.projectId === id
    if (!current()) return
    try {
      remote ??= await latestProject(id)
      const latest = remote.latest_bom_snapshot
      if (!latest || !current()) return
      saved ??= remote.latest_snapshot
      if (!latest.result && !saved)
        saved = await connected<Saved>(id, 'project_get', { snapshot_seq: latest.snapshot_seq })
      if (saved?.snapshot?.snapshot_seq !== undefined && saved.snapshot.snapshot_seq !== latest.snapshot_seq)
        return
      if (current())
        await workspaceFile(workspace, snapshotPath, { write: snapshotJson(id, remote, saved), current })
    } catch {
      // A local mirror failure must never cause a successful cloud mutation to be retried.
    } finally {
      if (current()) mirrorReads.delete(ws)
    }
  }
  async function reconcile(force = false) {
    const previous = new Map(bindings)
    bindings.clear()
    let changed = false
    for (const [id, ws] of Object.entries(links)) {
      const p = projects.find((p) => p.id === id)
      if (p?.deleted_at || bindings.has(ws)) {
        delete links[id]
        changed = true
      } else if (p && auth.view().session)
        bindings.set(ws, { projectId: id, title: p.title, snapshotSeq: p.latest_snapshot_seq })
    }
    if (changed) await storage.set(linksKey, links)
    for (const [ws, old] of previous) {
      if (bindings.get(ws)?.projectId !== old.projectId) {
        mirrorReads.delete(ws)
        await workspaceFile(workspaceInfo.get(ws), snapshotPath, { remove: old.projectId }).catch(() => false)
        await workspaceFile(workspaceInfo.get(ws), infoPath, { remove: old.projectId }).catch(() => false)
      }
    }
    for (const [ws, bound] of bindings) {
      const old = previous.get(ws)
      if (
        !force &&
        old?.projectId === bound.projectId &&
        old.title === bound.title &&
        old.snapshotSeq === bound.snapshotSeq
      )
        continue
      const write =
        JSON.stringify(
          {
            schema_version: 1,
            project_id: bound.projectId,
            title: bound.title,
            snapshot_seq: bound.snapshotSeq ?? null,
            updated_at: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n'
      await workspaceFile(workspaceInfo.get(ws), infoPath, { write }).catch(() => false)
      if (
        old?.projectId === bound.projectId &&
        old.snapshotSeq !== bound.snapshotSeq &&
        connections[bound.projectId]
      )
        void refreshMirror(bound.projectId)
    }
  }
  async function workspaceChanged(removedId?: string, eventFocus?: string) {
    if (removedId) {
      const bound = bindings.get(removedId)
      if (bound) await link(bound.projectId, null)
    }
    await work(eventFocus)
  }
  async function storageChanged(key: string) {
    if (key !== linksKey && key !== cacheKey) return
    const cached = (await storage.get(cacheKey)) as Cache | null
    projects = cached && cached.session === auth.view().session ? cached.projects : []
    connections = projects.length ? cached!.connections : {}
    links = ((await storage.get(linksKey)) as typeof links) ?? {}
    for (const entry of queue) {
      if (
        entry.lineageOnly &&
        entry.communityLineage &&
        !(entry.id in communityLineage) &&
        isQueueEntryOwnedByActiveAccount(entry) &&
        projects.some((p) => p.id === entry.id && !p.deleted_at)
      ) {
        communityLineage[entry.id] = entry.communityLineage
      }
      if (
        !entry.lineageOnly &&
        !entry.cleanupRejectedOnly &&
        entry.discardLineageOnDrop &&
        !provisionalProjects.has(entry.id) &&
        !expiredProvisionalProjects.has(entry.id) &&
        projects.some((p) => p.id === entry.id && !p.deleted_at)
      ) {
        provisionalProjects.set(entry.id, 6)
      }
    }
    for (const id of Object.keys(rejectedReuseDrafts)) {
      if (
        !provisionalProjects.has(id) &&
        !expiredProvisionalProjects.has(id) &&
        projects.some((p) => p.id === id && !p.deleted_at)
      ) {
        provisionalProjects.set(id, 6)
      }
    }
    await reconcile()
  }
  async function init() {
    const agent = (await storage.get(preferredKey)) as AgentKind
    if (agents.includes(agent)) preferredAgent = agent
    const preference = await storage.get(localeKey)
    savedLocale = preference === 'zh' || preference === 'en' ? preference : undefined
    const cached = (await storage.get(cacheKey)) as Cache | null
    if (cached && cached.session === auth.view().session) {
      projects = cached.projects
      connections = cached.connections
    }
    links = ((await storage.get(linksKey)) as typeof links) ?? {}
    await loadAccountLineageIntoState()
    queue = ((await storage.get(queueKey)) as Pending[]) ?? []
    restoreRejectedDraftsAndLineage(
      parseRejectedDraftsCache(
        rejectedDraftsKeyFor() ? await storage.get(rejectedDraftsKeyFor()) : null,
        accountKey(),
      ),
    )
    for (const entry of queue) {
      if (
        entry.lineageOnly &&
        entry.communityLineage &&
        !(entry.id in communityLineage) &&
        isQueueEntryOwnedByActiveAccount(entry) &&
        projects.some((p) => p.id === entry.id && !p.deleted_at)
      ) {
        communityLineage[entry.id] = entry.communityLineage
      }
      if (
        !entry.lineageOnly &&
        !entry.cleanupRejectedOnly &&
        entry.discardLineageOnDrop &&
        projects.some((p) => p.id === entry.id && !p.deleted_at)
      ) {
        provisionalProjects.set(entry.id, Math.max(provisionalProjects.get(entry.id) ?? 0, 6))
      }
    }
    for (const id of Object.keys(rejectedReuseDrafts)) {
      if (projects.some((p) => p.id === id && !p.deleted_at)) {
        provisionalProjects.set(id, Math.max(provisionalProjects.get(id) ?? 0, 6))
      }
    }
    const persistedConflict = queue.find(
      (entry) => entry.conflict && projects.some((p) => p.id === entry.id && !p.deleted_at),
    )
    if (persistedConflict) sync = { kind: 'conflict', id: persistedConflict.id }
    guest = ((await storage.get(guestKey)) as Draft) ?? undefined
    updateState = parseUpdateState(await storage.get(updateKey))
    for (const key of ['thingweave.studio.localize.v1', 'thingweave.studio.state.v1'].map(storageKey)) {
      const old = (await storage.get(key)) as {
        locale?: unknown
        pastedBom?: string
        shippingCountry?: string
        bom?: { name: string; quantity: number }[]
      } | null
      if (!old) continue
      if (
        key === storageKey('thingweave.studio.state.v1') &&
        !savedLocale &&
        (old.locale === 'zh' || old.locale === 'en')
      )
        await setLocale(old.locale)
      const materials = old.pastedBom || partsText(old.bom)
      if (materials) {
        const draft = {
          fields: { ...blank, materials, country: old.shippingCountry ?? '' },
          locale: 'en' as const,
          requestKey: crypto.randomUUID(),
        }
        if (!guest) {
          guest = draft
          await storage.set(guestKey, draft)
        } else if (guest.fields.materials !== materials) await storage.set(guestKey + '.' + key, draft)
      }
      await storage.delete(key)
    }
    await botStore.init()
    await work().catch(() => {})
    await reconcile()
  }
  async function setLocale(next: Locale | null) {
    if (next !== 'zh' && next !== 'en' && next !== null) throw new Failure(400)
    if (next === null) await storage.delete(localeKey)
    else await storage.set(localeKey, next)
    savedLocale = next ?? undefined
    return snapshot()
  }
  async function clear() {
    discovery = undefined
    discoveredAuth = undefined
    mutationVersion++
    quickRunSeq++
    projects = []
    connections = {}
    communityLineage = {}
    rejectedReuseDrafts = {}
    rejectedReuseLineage = {}
    rejectedDraftsCacheDirty = false
    dirtyRejectedProjects.clear()
    provisionalProjects.clear()
    expiredProvisionalProjects.clear()
    migratedSessionDraftKeys.clear()
    migratedLineageKeys.clear()
    activeCreatingProjects.clear()
    clearedPendingReuse.clear()
    activeCreateRevisions.clear()
    last = 0
    sync = { kind: 'idle' }
    openId = undefined
    await botStore.clearAll()
    await reconcile()
    await storage.delete(cacheKey)
  }
  const cache = () =>
    storage.set(cacheKey, { session: auth.view().session, projects, connections, fetchedAt: Date.now() })
  async function fetchProjectsList(): Promise<Project[]> {
    try {
      return (
        await call<{ projects: Project[] }>('projects_list', {
          include_archived: true,
          include_trashed: true,
        })
      ).projects
    } catch (e) {
      if (!(e instanceof Failure && e.status === 400)) throw e
      return (await call<{ projects: Project[] }>('projects_list')).projects
    }
  }
  type ListedConnection = { project_id: string; connection_id: string; client?: string }
  async function fetchConnectionsList() {
    return call<{ connections: ListedConnection[] }>('connections_list').catch(
      () => null,
    )
  }
  async function applyProjects(
    rows: Project[],
    connData?: { connections: ListedConnection[] } | null,
    expectedMutationVersion?: number,
  ) {
    if (expectedMutationVersion !== undefined && mutationVersion !== expectedMutationVersion) return false
    for (const row of rows) {
      if (
        !activeCreatingProjects.has(row.id) &&
        !queue.some(
          (entry) =>
            entry.id === row.id &&
            !entry.lineageOnly &&
            !entry.cleanupRejectedOnly &&
            entry.discardLineageOnDrop,
        ) &&
        !(row.id in rejectedReuseDrafts)
      ) {
        provisionalProjects.delete(row.id)
      }
    }
    const missingProvisional: Project[] = []
    for (const [id, grace] of provisionalProjects) {
      if (rows.some((r) => r.id === id)) continue
      const row = projects.find((p) => p.id === id)
      if (!row) {
        if (!activeCreatingProjects.has(id)) provisionalProjects.delete(id)
        continue
      }
      if (row.deleted_at) {
        provisionalProjects.delete(id)
        continue
      }
      if (activeCreatingProjects.has(id)) {
        expiredProvisionalProjects.delete(id)
        provisionalProjects.set(id, 6)
        missingProvisional.push(row)
      } else if (grace > 0) {
        provisionalProjects.set(id, grace - 1)
        missingProvisional.push(row)
      } else {
        provisionalProjects.delete(id)
        expiredProvisionalProjects.add(id)
      }
    }
    projects = [
      ...missingProvisional,
      ...rows.map((row) => ({
        ...row,
        keywords: projects.find((p) => p.id === row.id)?.keywords ?? '',
      })),
    ]
    for (const id of Object.keys(connections))
      if (!activeCreatingProjects.has(id) && !projects.some((p) => p.id === id && !p.deleted_at))
        delete connections[id]
    let removed = false
    for (const [ws, bound] of bindings) {
      if (!projects.some((p) => p.id === bound.projectId) && links[bound.projectId] === ws) {
        delete links[bound.projectId]
        removed = true
      }
    }
    if (removed) await storage.set(linksKey, links)
    await reconcile()
    if (expectedMutationVersion !== undefined && mutationVersion !== expectedMutationVersion) return false
    if (connData?.connections) {
      const activeClientId = auth.clientId?.()
      const expectedLabel = studioClientLabel(activeClientId)
      const nextConnections: Record<string, string> = {}
      const exactMatches = new Set<string>()
      if (expectedLabel) {
        for (const item of connData.connections) {
          if (!projects.some((p) => p.id === item.project_id && !p.deleted_at)) continue
          if (!isCurrentStudioConnectionClient(item.client, activeClientId)) continue
          const isExact = item.client === expectedLabel
          if (!nextConnections[item.project_id] || (isExact && !exactMatches.has(item.project_id))) {
            nextConnections[item.project_id] = item.connection_id
            if (isExact) exactMatches.add(item.project_id)
          }
        }
      }
      connections = nextConnections
    }
    if (expectedMutationVersion !== undefined && mutationVersion !== expectedMutationVersion) return false
    await cache()
    return true
  }
  async function list() {
    const rows = await fetchProjectsList()
    const connData = !auth.view().canWrite ? await fetchConnectionsList() : null
    await applyProjects(rows, connData)
  }
  function requireWrite() {
    if (!auth.view().canWrite) throw new Failure(403)
  }
  async function connected<T>(
    id: string,
    name: string,
    params: object = {},
    retry = true,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw new Failure(503, 'cancelled')
    if (!projects.some((row) => row.id === id && !row.deleted_at)) throw new Failure(404)
    if (!connections[id]) {
      requireWrite()
      const bound = await call<{ connection_id: string }>('project_bind', { project_id: id }, false, signal)
      connections[id] = bound.connection_id
      await cache()
    }
    try {
      if (signal?.aborted) throw new Failure(503, 'cancelled')
      return await call<T>(name, { ...params, connection_id: connections[id] }, false, signal)
    } catch (e) {
      if (
        retry &&
        !signal?.aborted &&
        e instanceof Failure &&
        ['connection_invalid', 'connection_expired_during_read', 'summary_write_forbidden'].includes(
          e.message,
        )
      ) {
        delete connections[id]
        return connected(id, name, params, false, signal)
      }
      throw e
    }
  }
  type SaveWorkbenchInternalResult =
    | { ok: true; data: Extract<Requests['workbench.save'][1], { workbench: unknown }> }
    | {
        ok: false
        error: Extract<Requests['workbench.save'][1], { error: string }>['error']
        status?: number
        message?: string
      }
  async function saveWorkbenchInternal(
    v: Requests['workbench.save'][0],
  ): Promise<SaveWorkbenchInternalResult> {
    if (!auth.view().canWrite) return { ok: false, error: 'missing_project_write_scope', status: 403 }
    if (!(await capabilities())?.save) return { ok: false, error: 'unavailable' }
    try {
      const data = await connected<Extract<Requests['workbench.save'][1], { workbench: unknown }>>(
        v.projectId,
        'workbench_save',
        {
          project_id: v.projectId,
          expected_snapshot_seq: v.snapshotSeq,
          expected_version: v.revision,
          expected_workbench_revision: v.workbenchRevision,
          request_key: v.requestKey,
          changes: v.changes,
          extensions: v.extensions,
        },
      )
      return { ok: true, data }
    } catch (error) {
      if (error instanceof Failure) {
        if (error.status === 409) return { ok: false, error: 'conflict', status: 409, message: error.message }
        if (error.status === 429) return { ok: false, error: 'limit', status: 429, message: error.message }
        if (error.message === 'missing_project_write_scope')
          return { ok: false, error: 'missing_project_write_scope', status: error.status, message: error.message }
        return { ok: false, error: 'unavailable', status: error.status, message: error.message }
      }
      return {
        ok: false,
        error: 'unavailable',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }
  async function saveWorkbench(v: Requests['workbench.save'][0]): Promise<Requests['workbench.save'][1]> {
    const res = await saveWorkbenchInternal(v)
    return res.ok ? res.data : { error: res.error }
  }
  async function analyze(
    v: Requests['workbench.analyzeRelations'][0],
    signal: AbortSignal,
  ): Promise<Requests['workbench.analyzeRelations'][1]> {
    if (!(await capabilities())?.analyze) return { error: 'unavailable' }
    try {
      return await connected(
        v.projectId,
        'workbench_analyze_relations',
        {
          project_id: v.projectId,
          snapshot_seq: v.snapshotSeq ?? undefined,
          request_id: v.requestId,
          selected_material_ids: v.selectedMaterialIds,
          question: v.question,
          locale: v.locale,
          shipping_country: v.shippingCountry,
          relations: v.relations,
          adopted_relation_ids: v.adoptedRelationIds,
        },
        true,
        signal,
      )
    } catch (error) {
      return { error: error instanceof Failure && error.message === 'timeout' ? 'timeout' : 'unavailable' }
    }
  }
  function uncertainBomMatchesSnapshot(
    m: Pending,
    remote: Remote,
    savedSnap: Saved | null | undefined,
    row?: Project,
  ): boolean {
    if (!m.uncertainInitialBom) return false
    const latestSeq = remote.latest_bom_snapshot?.snapshot_seq
    if (latestSeq === undefined || latestSeq !== (m.seq ?? 0) + 1 || remote.project.record_revision !== m.revision) {
      return false
    }
    const req = remote.project.requirements
    const remoteMaterials =
      savedSnap?.input?.pasted_bom ??
      (savedSnap?.input?.items?.length ? bomCsv(savedSnap.input.items) : undefined)
    const snapInput = savedSnap?.input as Record<string, unknown> | undefined
    const reqPrefs = assemblyFields(remote, row)
    const expectedCountry = m.expectedEstimateInputs
      ? m.expectedEstimateInputs.country
      : m.patch.country !== undefined
        ? m.patch.country
        : reqPrefs.country
    const expectedQty = m.expectedEstimateInputs
      ? m.expectedEstimateInputs.qty
      : m.patch.qty !== undefined
        ? m.patch.qty
        : (req.quantity ?? 1)
    const expectedSolderless = m.expectedEstimateInputs
      ? m.expectedEstimateInputs.solderless
      : m.patch.solderless !== undefined
        ? m.patch.solderless
        : reqPrefs.solderless
    const expectedBudget = m.expectedEstimateInputs
      ? m.expectedEstimateInputs.budget
      : m.patch.budget !== undefined
        ? m.patch.budget
        : req.budget
    const snapCountry =
      typeof snapInput?.shipping_country === 'string' ? snapInput.shipping_country : ''
    const snapQty =
      typeof snapInput?.quantity_multiplier === 'number' ? snapInput.quantity_multiplier : 1
    return (
      remoteMaterials === m.patch.materials &&
      (typeof snapInput?.request_key !== 'string' || snapInput.request_key === m.requestKey) &&
      snapCountry === (expectedCountry || '') &&
      snapQty === (expectedQty ?? 1) &&
      Boolean(snapInput?.solderless_only) === Boolean(expectedSolderless) &&
      (snapInput?.budget_amount ?? null) === (expectedBudget?.amount ?? null) &&
      (snapInput?.budget_currency ?? null) === (expectedBudget?.currency ?? null) &&
      Boolean(snapInput?.require_complete_device) === Boolean(m.expectedCompleteDevice)
    )
  }
  async function latestProject(id: string) {
    try {
      return await connected<Remote>(id, 'project_get', { include_latest_snapshot: true })
    } catch (e) {
      if (!(e instanceof Failure && e.status === 400)) throw e
      return connected<Remote>(id, 'project_get')
    }
  }
  async function detail(id: string, locale: Locale, snapshotSeq?: number): Promise<Detail> {
    const startMutationVersion = mutationVersion
    const startSession = auth.view().session
    const startDraftSnapshot =
      id in rejectedReuseDrafts ? JSON.stringify(rejectedReuseDrafts[id]) : undefined
    const mirrorRead = beginMirrorRead(id)
    try {
      const remote = snapshotSeq ? await connected<Remote>(id, 'project_get') : await latestProject(id)
      const {
        project,
        latest_bom_snapshot,
        latest_snapshot,
        requirement_impact_review: review,
      } = remote
      const row = projects.find((p) => p.id === id)
      if (!row) throw new Failure(404)
      const req = project.requirements
      const seq = snapshotSeq ?? latest_bom_snapshot?.snapshot_seq ?? row.latest_snapshot_seq ?? null
      const inlineMatches =
        !snapshotSeq &&
        latest_snapshot &&
        (latest_snapshot.snapshot?.snapshot_seq === undefined ||
          latest_snapshot.snapshot.snapshot_seq === seq)
      const saved = seq
        ? inlineMatches
          ? latest_snapshot
          : await connected<Saved>(id, 'project_get', { snapshot_seq: seq })
        : null
      if (latest_bom_snapshot && mirrorRead)
        await refreshMirror(id, remote, seq === latest_bom_snapshot.snapshot_seq ? saved : null, mirrorRead.token)
      const items = saved?.input?.items
      const materials = saved?.input?.pasted_bom ?? (items?.length ? bomCsv(items) : (req.materials ?? ''))
      const fields = {
        title: project.title,
        purpose: req.purpose ?? '',
        budget: req.budget,
        qty: req.quantity,
        ...assemblyFields(remote, row),
        materials,
      }
      const impact = new Map(review?.affected_parts.map((p) => [p.line_id, partAdvice(p, locale)]))
      const check = saved?.result ? summarize(saved.result, locale, false, impact) : undefined
      for (const line of check?.lines ?? []) {
        if (line.quote) line.quote.shippingCountry ??= fields.country || null
      }
      row.keywords = materials.slice(0, 1500)
      const sourceLineage = extractSourceLineage(remote, id)
      const pendingAll = !snapshotSeq
        ? queue.filter(
            (entry) =>
              entry.id === id &&
              !entry.cleanupRejectedOnly &&
              !entry.lineageOnly,
          )
        : []
      const hasPendingReuseBom = pendingAll.some(
        (entry) =>
          entry.discardLineageOnDrop &&
          typeof entry.patch.materials === 'string' &&
          entry.patch.materials.length > 0,
      )
      const hasQueuedBomCorrection =
        id in rejectedReuseDrafts &&
        'materials' in rejectedReuseDrafts[id] &&
        !hasUnresolvedRejectedRequirements(id) &&
        pendingAll.some(
          (entry) => typeof entry.patch.materials === 'string' && entry.patch.materials.length > 0,
        )
      const queuedReqDraft: Partial<Fields> = {}
      const suppressedRejectedReqKeys = new Set<keyof Fields>()
      if (!snapshotSeq && id in rejectedReuseDrafts) {
        for (const entry of pendingAll) {
          for (const [k, val] of Object.entries(entry.patch)) {
            if (k !== 'materials' && val !== undefined) {
              Object.assign(queuedReqDraft, { [k]: val })
              if (k in rejectedReuseDrafts[id]) suppressedRejectedReqKeys.add(k as keyof Fields)
            }
          }
        }
      }
      const hasQueuedReqCorrection = Object.keys(queuedReqDraft).length > 0
      const pendingEntries = seq === null || hasPendingReuseBom || hasQueuedBomCorrection ? pendingAll : []
      const pendingReuseBomCount = pendingEntries.filter(
        (entry) =>
          typeof entry.patch.materials === 'string' &&
          entry.patch.materials.length > 0 &&
          !uncertainBomMatchesSnapshot(
            entry,
            remote,
            seq === latest_bom_snapshot?.snapshot_seq ? saved : null,
            row,
          ),
      ).length
      const pendingReuseDraft: Partial<Fields> | undefined =
        hasPendingReuseBom || hasQueuedBomCorrection
          ? Object.assign({}, ...pendingEntries.map((entry) => entry.patch))
          : hasQueuedReqCorrection
            ? queuedReqDraft
            : undefined
      let rejectedReuseDraft: Partial<Fields> | undefined
      if (!snapshotSeq && id in rejectedReuseDrafts) {
        const rawDraft = rejectedReuseDrafts[id]
        const filtered: Partial<Fields> = {}
        let droppedMatching = false
        for (const k of Object.keys(rawDraft) as (keyof Fields)[]) {
          if (k === 'materials' && hasQueuedBomCorrection) continue
          if (k !== 'materials' && suppressedRejectedReqKeys.has(k)) continue
          if (k === 'materials' || JSON.stringify(rawDraft[k]) !== JSON.stringify(fields[k])) {
            Object.assign(filtered, { [k]: rawDraft[k] })
          } else {
            droppedMatching = true
          }
        }
        if (
          droppedMatching &&
          mutationVersion === startMutationVersion &&
          auth.view().session === startSession
        ) {
          await serializeRejectedDrafts(async () => {
            if (
              mutationVersion !== startMutationVersion ||
              auth.view().session !== startSession ||
              (startDraftSnapshot !== undefined &&
                JSON.stringify(rejectedReuseDrafts[id]) !== startDraftSnapshot)
            ) {
              return
            }
            const current = rejectedReuseDrafts[id]
            if (!current) return
            for (const k of Object.keys(current) as (keyof Fields)[]) {
              if (
                k !== 'materials' &&
                !suppressedRejectedReqKeys.has(k) &&
                JSON.stringify(current[k]) === JSON.stringify(fields[k])
              ) {
                delete current[k]
              }
            }
            if (!Object.keys(current).length) {
              delete rejectedReuseDrafts[id]
              delete rejectedReuseLineage[id]
            }
            await saveRejectedDraftsCache(true).catch(() => {
              dirtyRejectedProjects.add(id)
              rejectedDraftsCacheDirty = true
            })
          })
        }
        if (Object.keys(filtered).length) {
          if (hasUnresolvedRejectedRequirements(id)) {
            const blockedBom = pendingAll
              .filter(
                (entry) =>
                  !entry.uncertainInitialBom &&
                  typeof entry.patch.materials === 'string' &&
                  entry.patch.materials.length > 0,
              )
              .at(-1)
            if (blockedBom?.patch.materials !== undefined) {
              filtered.materials = blockedBom.patch.materials
            }
          }
          rejectedReuseDraft = filtered
        }
      }
      return {
        id,
        enclosure: saved?.input?.enclosure_constraints
          ? JSON.stringify(saved.input.enclosure_constraints)
          : undefined,
        revision: project.record_revision,
        seq,
        ...(pendingReuseDraft ? { pendingReuseDraft, pendingReuseBomCount } : {}),
        ...(clearedPendingReuse.has(id) && !pendingReuseDraft ? { pendingReuseCleared: true } : {}),
        ...(rejectedReuseDraft ? { rejectedReuseDraft } : {}),
        ...(sourceLineage ? { sourceLineage } : {}),
        ...(!snapshotSeq
          ? {
              workbench: remote.workbench,
              capabilities: await capabilities()?.then((caps) => ({
                ...caps,
                communityCatalog: Boolean(caps.communityCatalog || discoveredPublicCatalog),
              })),
            }
          : {}),
        fields,
        history: [],
        impact: [...impact.values()],
        ...(check ? { check } : {}),
      }
    } finally {
      endMirrorRead(mirrorRead)
    }
  }
  async function history(id: string): Promise<Detail['history']> {
    const data = await connected<{ snapshots: Detail['history'] }>(id, 'project_get', {
      snapshot_seq: 'list',
    })
    return data.snapshots.map(({ snapshot_seq, created_at }) => ({ snapshot_seq, created_at }))
  }
  async function calculate(
    draft: Draft,
    save = false,
    id?: string,
    preservedInput?: Record<string, unknown>,
  ) {
    const guest = !auth.view().session
    if (save) requireWrite()
    const computed = input(draft.fields, draft.locale)
    const merged: Record<string, unknown> = { ...(preservedInput ?? {}) }
    for (const [key, value] of Object.entries(computed)) {
      if (value !== undefined) merged[key] = value
    }
    if (
      preservedInput &&
      typeof preservedInput.require_complete_device === 'boolean' &&
      preservedInput.require_complete_device &&
      !draft.fields.solderless
    ) {
      merged.require_complete_device = true
    }
    const data = await call<Result>(
      'localize_hardware_bom',
      {
        ...merged,
        save_mode: save ? 'auto' : 'none',
        ...(save ? { request_key: draft.requestKey, target_project_id: id } : {}),
      },
      guest,
    )
    if (
      save &&
      (!data.saved_project?.project_id || !(data.saved_project.auto_saved || data.saved_project.replayed))
    )
      throw new Failure(409)
    return data
  }
  function persistGuest(runSeq: number, ownedDraft: Draft) {
    const next = guestWrite
      .catch(() => {})
      .then(async () => {
        if (quickRunSeq !== runSeq || guest !== ownedDraft || auth.view().session) return
        await storage.set(guestKey, structuredClone(ownedDraft))
      })
    guestWrite = next
    return next
  }
  async function quick(draft: Draft) {
    const publicMode = !auth.view().session
    const runSeq = ++quickRunSeq
    let ownedDraft: Draft | undefined
    if (publicMode) {
      ownedDraft = {
        fields: structuredClone(draft.fields),
        locale: draft.locale,
        requestKey: draft.requestKey,
      }
      guest = ownedDraft
      await persistGuest(runSeq, ownedDraft)
    }
    const result = summarize(await calculate(draft), draft.locale, publicMode)
    if (publicMode && ownedDraft && quickRunSeq === runSeq && guest === ownedDraft && !auth.view().session) {
      ownedDraft.result = result
      await persistGuest(runSeq, ownedDraft)
    }
    return result
  }
  async function claim() {
    if (!guest) throw new Failure(400)
    mutationVersion++
    quickRunSeq++
    const draft = guest
    const id = (await calculate(draft, true)).saved_project!.project_id!
    await list()
    const project = await detail(id, draft.locale)
    await guestWrite.catch(() => {})
    await storage.delete(guestKey)
    guest = undefined
    if (draft.fields.purpose && draft.fields.title && project.revision === 1) {
      await patch({
        id,
        locale: draft.locale,
        requestKey: draft.requestKey + '-purpose',
        previousTitle: project.fields.title,
        revision: project.revision,
        seq: project.seq,
        patch: { title: draft.fields.title, purpose: draft.fields.purpose },
      })
      if (sync.kind === 'idle') return detail(id, draft.locale)
    }
    return project
  }
  const readPhaseErrors = new WeakSet<Failure>()
  async function readInWrite<T>(fn: () => Promise<T> | T): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof Failure) readPhaseErrors.add(error)
      throw error
    }
  }
  async function write(m: Pending): Promise<ReturnType<typeof afterWrite> | void> {
    const { id, patch, revision, requestKey, locale } = m
    const remote = await readInWrite(() =>
      patch.materials !== undefined || m.uncertainInitialBom
        ? latestProject(id)
        : connected<Remote>(id, 'project_get'),
    ),
      req = remote.project.requirements
    if (patch.materials !== undefined) {
      if (
        m.uncertainInitialBom &&
        remote.latest_bom_snapshot != null &&
        remote.latest_bom_snapshot.snapshot_seq !== m.seq
      ) {
        const latestSeq = remote.latest_bom_snapshot.snapshot_seq
        if (latestSeq !== (m.seq ?? 0) + 1 || remote.project.record_revision !== revision) {
          throw new Failure(409)
        }
        let savedSnap = remote.latest_snapshot
        if (
          !savedSnap ||
          (savedSnap.snapshot?.snapshot_seq !== undefined && savedSnap.snapshot.snapshot_seq !== latestSeq)
        ) {
          savedSnap = await readInWrite(() =>
            connected<Saved>(id, 'project_get', { snapshot_seq: latestSeq }),
          )
        }
        const row = projects.find((p) => p.id === id)
        if (uncertainBomMatchesSnapshot(m, remote, savedSnap, row)) {
          await refreshMirror(id, remote, savedSnap)
          if (row) {
            row.record_revision = remote.project.record_revision
            row.latest_snapshot_seq = latestSeq
            row.title = remote.project.title
          }
          return {
            ...afterWrite(m),
            seq: latestSeq,
          }
        }
        throw new Failure(409)
      }
      const row = projects.find((p) => p.id === id)!
      const fields = {
        ...blank,
        ...assemblyFields(remote, row),
        budget: req.budget,
        qty: req.quantity,
        ...patch,
      }
      if (
        remote.project.record_revision !== revision ||
        m.seq !== (remote.latest_bom_snapshot?.snapshot_seq ?? null)
      )
        throw new Failure(409)
      let preserveCompleteDevice = false
      const remoteSeq = remote.latest_bom_snapshot?.snapshot_seq ?? null
      if (remoteSeq !== null) {
        let savedSnap = remote.latest_snapshot
        if (
          !savedSnap ||
          (savedSnap.snapshot?.snapshot_seq !== undefined && savedSnap.snapshot.snapshot_seq !== remoteSeq)
        ) {
          savedSnap = await readInWrite(() =>
            connected<Saved>(id, 'project_get', { snapshot_seq: remoteSeq }),
          )
        }
        preserveCompleteDevice =
          !fields.solderless && savedSnap?.input?.require_complete_device === true
      }
      const conditions = (await readInWrite(() => capabilities()))?.conditionalBom
        ? {
            expected_version: revision,
            expected_snapshot_seq: m.seq,
            ...(preserveCompleteDevice ? { require_complete_device: true } : {}),
          }
        : preserveCompleteDevice
          ? { require_complete_device: true }
          : undefined
      if (
        (m.discardLineageOnDrop || m.id in rejectedReuseDrafts || m.id in rejectedReuseLineage) &&
        (!m.uncertainInitialBom ||
          m.expectedCompleteDevice !== preserveCompleteDevice ||
          !m.expectedEstimateInputs)
      ) {
        m.uncertainInitialBom = true
        m.expectedCompleteDevice = preserveCompleteDevice
        m.expectedEstimateInputs = {
          country: fields.country || '',
          qty: fields.qty ?? 1,
          solderless: Boolean(fields.solderless),
          budget: fields.budget ? { ...fields.budget } : null,
        }
        await storage.set(queueKey, queue)
      }
      await calculate({ fields, locale, requestKey }, true, id, conditions)
      row.record_revision = remote.project.record_revision
      row.latest_snapshot_seq = (m.seq ?? 0) + 1
      row.title = remote.project.title
      await refreshMirror(id)
      return
    }
    if (
      patch.title !== undefined &&
      remote.project.title !== patch.title &&
      remote.project.title !== m.previousTitle
    )
      throw new Failure(409)
    if (patch.title !== undefined && remote.project.title !== patch.title) {
      try {
        await connected(id, 'project_rename', { title: patch.title, expected_title: m.previousTitle })
      } catch (error) {
        if (!(error instanceof Failure && error.status === 400)) throw error
        // Older Workers reject expected_title. Recheck before the unguarded retry.
        const current = await readInWrite(() => connected<Remote>(id, 'project_get'))
        if (current.project.title !== m.previousTitle) throw new Failure(409)
        await connected(id, 'project_rename', { title: patch.title })
      }
    }
    let reqVersion: number | undefined
    const wroteReq = Object.keys(patch).some((key) => key !== 'title')
    if (wroteReq) {
      const preWriteSnapshot: Partial<Fields> = {
        title: remote.project.title,
        purpose: req.purpose ?? '',
        budget: req.budget ?? null,
        qty: typeof req.quantity === 'number' && Number.isFinite(req.quantity) ? req.quantity : 1,
        ...assemblyFields(remote, projects.find((p) => p.id === id)),
      }
      if (patch.country !== undefined || patch.solderless !== undefined)
        req.studio_preferences = {
          ...preferences(remote.project),
          ...(patch.country !== undefined ? { shipping_country: patch.country || null } : {}),
          ...(patch.solderless !== undefined ? { solderless_only: patch.solderless } : {}),
        }
      if (patch.budget !== undefined) req.budget = patch.budget
      if (patch.purpose !== undefined) req.purpose = patch.purpose || null
      if (patch.qty !== undefined) req.quantity = patch.qty
      try {
        const reqRes = await connected<{ version?: number; revision?: number } | undefined>(
          id,
          'requirements_submit',
          {
            requirements: req,
            expected_version: revision,
            request_key: requestKey,
          },
        )
        if (typeof reqRes?.version === 'number') reqVersion = reqRes.version
        else if (typeof reqRes?.revision === 'number') reqVersion = reqRes.revision
      } catch (err) {
        if (
          !(
            err instanceof Failure &&
            (err.status === 400 || err.status === 413 || err.status === 422 || err.status === 409)
          ) &&
          (!m.uncertainReq || !m.preWriteValues)
        ) {
          m.uncertainReq = true
          m.preWriteValues ??= preWriteSnapshot
          await Promise.resolve()
            .then(() => storage.set(queueKey, queue))
            .catch(() => {})
        }
        throw err
      }
    }
    const nextRowRevision = wroteReq
      ? reqVersion ?? Math.max(remote.project.record_revision, revision) + 1
      : remote.project.record_revision
    if (wroteReq && activeCreateRevisions.has(requestKey)) {
      activeCreateRevisions.set(requestKey, {
        preWrite: Math.max(remote.project.record_revision, revision),
        ...(reqVersion !== undefined ? { confirmed: reqVersion } : {}),
      })
    }
    const row = projects.find((p) => p.id === id)
    if (row) {
      row.record_revision = nextRowRevision
      if (remote.latest_bom_snapshot?.snapshot_seq !== undefined) {
        row.latest_snapshot_seq = remote.latest_bom_snapshot.snapshot_seq
      }
      row.title = patch.title ?? remote.project.title
    }
    await refreshMirror(id)
    if (wroteReq && reqVersion !== undefined) {
      return {
        ...afterWrite(m),
        revision: nextRowRevision,
      }
    }
  }
  const isPayloadRejectedError = (e: unknown): e is Failure =>
    e instanceof Failure &&
    !readPhaseErrors.has(e) &&
    (e.status === 400 || e.status === 413 || e.status === 422)
  function fail(e: unknown, id?: string) {
    if (e instanceof Failure && e.message === 'connection_revoked_rebind_blocked') sync = { kind: 'revoked' }
    else if (id && e instanceof Failure && e.status === 409) sync = { kind: 'conflict', id }
    else if (e instanceof Failure && (e.status === 429 || e.status >= 500))
      sync = {
        kind: 'offline',
        pendingCount: queue.filter(
          (m) => !m.lineageOnly && !m.cleanupRejectedOnly && projects.some((p) => p.id === m.id),
        ).length,
      }
    else sync = { kind: 'error' }
  }
  const hasUnresolvedRejectedRequirements = (id: string) =>
    id in rejectedReuseDrafts &&
    Object.keys(rejectedReuseDrafts[id]).some((k) => k !== 'materials')
  let flushInFlight: Promise<Snapshot> | undefined
  async function flushPendingLineage() {
    if (!auth.view().canWrite) return
    const pendingEntries = Object.entries(communityLineage).filter(
      ([id]) =>
        !activeCreatingProjects.has(id) &&
        !unpersistedLineageNonRetryable.has(id) &&
        !(id in rejectedReuseDrafts && 'materials' in rejectedReuseDrafts[id]) &&
        !queue.some((entry) => entry.id === id && !entry.lineageOnly && !entry.cleanupRejectedOnly) &&
        projects.some((p) => p.id === id && !p.deleted_at),
    )
    if (!pendingEntries.length) return
    if (!(await capabilities())?.save) return
    let lineageChanged = false
    let cacheChanged = false
    for (const [id, lineageWire] of pendingEntries) {
      try {
        const remote = await latestProject(id)
        if (id in rejectedReuseDrafts) {
          const row = projects.find((p) => p.id === id)
          const req = remote.project.requirements
          const cloudReqs: Partial<Fields> = {
            title: remote.project.title,
            purpose: req.purpose ?? '',
            budget: req.budget,
            qty: req.quantity,
            ...assemblyFields(remote, row),
          }
          await serializeRejectedDrafts(async () => {
            const current = rejectedReuseDrafts[id]
            if (!current) return
            let changed = false
            for (const k of Object.keys(current) as (keyof Fields)[]) {
              if (k !== 'materials' && JSON.stringify(current[k]) === JSON.stringify(cloudReqs[k])) {
                delete current[k]
                changed = true
              }
            }
            if (!Object.keys(current).length) {
              delete rejectedReuseDrafts[id]
              delete rejectedReuseLineage[id]
              changed = true
            }
            if (changed) {
              await saveRejectedDraftsCache(true).catch(() => {
                dirtyRejectedProjects.add(id)
                rejectedDraftsCacheDirty = true
              })
            }
          })
          if (id in rejectedReuseDrafts) continue
        }
        const existingCloud = extractCloudLineage(remote)
        if (existingCloud) {
          delete communityLineage[id]
          lineageChanged = true
          continue
        }
        const wb =
          remote.workbench && typeof remote.workbench === 'object' && 'workbench_revision' in remote.workbench
            ? remote.workbench
            : undefined
        if (!wb) continue
        const saveRes = await saveWorkbenchInternal({
          projectId: id,
          snapshotSeq: remote.latest_bom_snapshot?.snapshot_seq ?? null,
          revision: remote.project.record_revision,
          workbenchRevision: wb.workbench_revision,
          requestKey: `lineage-${id}-${wb.workbench_revision}`,
          changes: [],
          extensions: {
            ...(wb.extensions ?? {}),
            community_source: lineageWire,
          },
        })
        if (!saveRes.ok) {
          api.log?.(
            `flushPendingLineage failed for ${id}: error=${saveRes.error} status=${saveRes.status ?? 'n/a'}`,
          )
          if (saveRes.status === 400) {
            unpersistedLineageNonRetryable.add(id)
            cacheChanged = true
          }
          continue
        }
        const confirmed =
          saveRes.data.workbench &&
          typeof saveRes.data.workbench === 'object' &&
          'extensions' in saveRes.data.workbench &&
          saveRes.data.workbench.extensions &&
          typeof saveRes.data.workbench.extensions === 'object'
            ? parseCommunityLineage(
                (saveRes.data.workbench.extensions as Record<string, unknown>).community_source,
              )
            : undefined
        if (confirmed && confirmed.slug === lineageWire.slug && confirmed.revision === lineageWire.revision) {
          delete communityLineage[id]
          lineageChanged = true
        } else {
          unpersistedLineageNonRetryable.add(id)
          cacheChanged = true
          api.log?.(`flushPendingLineage unconfirmed for ${id}: server did not persist community_source`)
        }
      } catch (error) {
        api.log?.(
          `flushPendingLineage error for ${id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    if (lineageChanged || cacheChanged) {
      await saveLineageCache()
      if (lineageChanged) notify()
    }
  }
  function migrateDeferredReuseRejection(id: string) {
    return serializeRejectedDrafts(async () => {
      const dropped = queue.filter(
        (entry) =>
          entry.id === id &&
          !entry.lineageOnly &&
          !entry.cleanupRejectedOnly &&
          (entry.rejected || entry.discardLineageOnDrop),
      )
      const droppedSet = new Set(dropped)
      const remainingBomCorrection = queue
        .filter(
          (entry) =>
            !droppedSet.has(entry) &&
            entry.id === id &&
            !entry.lineageOnly &&
            !entry.cleanupRejectedOnly &&
            typeof entry.patch.materials === 'string' &&
            entry.patch.materials.length > 0,
        )
        .at(-1)?.patch.materials
      const nextDraft: Partial<Fields> = Object.assign(
        {},
        rejectedReuseDrafts[id],
        ...dropped.map((entry) => entry.patch),
        ...(remainingBomCorrection !== undefined && 'materials' in (rejectedReuseDrafts[id] ?? {})
          ? [{ materials: remainingBomCorrection }]
          : []),
      )
      const associatedLineage =
        communityLineage[id] ??
        rejectedReuseLineage[id] ??
        dropped.find((entry) => entry.communityLineage)?.communityLineage
      const nextByProject = { ...rejectedReuseDrafts }
      if (Object.keys(nextDraft).length) nextByProject[id] = nextDraft
      else delete nextByProject[id]
      const nextLineageByProject = { ...rejectedReuseLineage }
      if (associatedLineage && Object.keys(nextDraft).length) {
        nextLineageByProject[id] = associatedLineage
      } else {
        delete nextLineageByProject[id]
      }
      const nextQueue = queue.filter((entry) => !droppedSet.has(entry))
      const account = accountKey()
      const key = rejectedDraftsKeyFor(account)
      if (account && key) {
        await storage.set(key, {
          account,
          byProject: nextByProject,
          ...(Object.keys(nextLineageByProject).length
            ? { lineageByProject: nextLineageByProject }
            : {}),
          ...(migratedSessionDraftKeys.size ? { migratedSessions: [...migratedSessionDraftKeys] } : {}),
        })
      }
      try {
        await storage.set(queueKey, nextQueue)
      } catch (error) {
        if (account && key) {
          await Promise.resolve()
            .then(() =>
              storage.set(key, {
                account,
                byProject: rejectedReuseDrafts,
                ...(Object.keys(rejectedReuseLineage).length
                  ? { lineageByProject: rejectedReuseLineage }
                  : {}),
                ...(migratedSessionDraftKeys.size
                  ? { migratedSessions: [...migratedSessionDraftKeys] }
                  : {}),
              }),
            )
            .catch(() => {})
        }
        throw error
      }
      rejectedReuseDrafts = nextByProject
      rejectedReuseLineage = nextLineageByProject
      rejectedDraftsCacheDirty = false
      dirtyRejectedProjects.clear()
      queue = nextQueue
      if (nextByProject[id] && projects.some((p) => p.id === id && !p.deleted_at)) {
        expiredProvisionalProjects.delete(id)
        provisionalProjects.set(id, Math.max(provisionalProjects.get(id) ?? 0, 6))
      } else {
        provisionalProjects.delete(id)
      }
    })
  }
  async function reconcileAccountRejectedDraftsCache(sessionId: string) {
    const email = typeof auth.view().email === 'string' ? auth.view().email.trim().toLowerCase() : ''
    const canonicalAccount = email || sessionId
    const canonicalKey = rejectedDraftsKeyFor(canonicalAccount)
    if (!canonicalAccount || !canonicalKey) return
    const wasDirty = rejectedDraftsCacheDirty
    const diskCanonical = parseRejectedDraftsCache(await storage.get(canonicalKey), canonicalAccount)
    for (const s of diskCanonical.migratedSessions) migratedSessionDraftKeys.add(s)
    const sessionKey = email && sessionId && email !== sessionId ? rejectedDraftsKeyFor(sessionId) : ''
    const alreadyMigrated = Boolean(sessionKey && migratedSessionDraftKeys.has(sessionKey))
    const diskSession =
      sessionKey && !alreadyMigrated
        ? parseRejectedDraftsCache(await storage.get(sessionKey), sessionId)
        : { byProject: {}, lineageByProject: {}, migratedSessions: [] }
    const mergedByProject: Record<string, Partial<Fields>> = { ...diskCanonical.byProject }
    for (const [id, draft] of Object.entries(diskSession.byProject)) {
      mergedByProject[id] = { ...(mergedByProject[id] ?? {}), ...draft }
    }
    if (wasDirty) {
      for (const id of dirtyRejectedProjects) {
        if (id in rejectedReuseDrafts) mergedByProject[id] = structuredClone(rejectedReuseDrafts[id])
        else delete mergedByProject[id]
      }
    }
    for (const [id, draft] of Object.entries(rejectedReuseDrafts)) {
      if (!(wasDirty && dirtyRejectedProjects.has(id))) {
        mergedByProject[id] = { ...(mergedByProject[id] ?? {}), ...draft }
      }
    }
    const mergedLineage: Record<string, CommunitySourceLineage> = {
      ...diskCanonical.lineageByProject,
      ...diskSession.lineageByProject,
      ...rejectedReuseLineage,
    }
    if (wasDirty) {
      for (const id of dirtyRejectedProjects) {
        if (id in rejectedReuseLineage) mergedLineage[id] = structuredClone(rejectedReuseLineage[id])
        else delete mergedLineage[id]
      }
    }
    restoreRejectedDraftsAndLineage({
      byProject: mergedByProject,
      lineageByProject: mergedLineage,
      migratedSessions: [...migratedSessionDraftKeys],
    })
    if (wasDirty) rejectedDraftsCacheDirty = true
    if (
      wasDirty ||
      Object.keys(diskSession.byProject).length ||
      Object.keys(diskSession.lineageByProject).length ||
      Object.keys(rejectedReuseDrafts).length > Object.keys(diskCanonical.byProject).length
    ) {
      await saveRejectedDraftsCache(true).catch(() => {
        rejectedDraftsCacheDirty = true
      })
    }
    if (!rejectedDraftsCacheDirty && sessionKey && (Object.keys(diskSession.byProject).length || Object.keys(diskSession.lineageByProject).length || alreadyMigrated)) {
      const deleted = await Promise.resolve()
        .then(() => storage.delete(sessionKey))
        .then(
          () => true,
          () => false,
        )
      if (deleted) {
        if (migratedSessionDraftKeys.delete(sessionKey)) {
          await saveRejectedDraftsCache(true).catch(() => {
            rejectedDraftsCacheDirty = true
          })
        }
      } else if (!migratedSessionDraftKeys.has(sessionKey)) {
        migratedSessionDraftKeys.add(sessionKey)
        await saveRejectedDraftsCache(true).catch(() => {
          rejectedDraftsCacheDirty = true
        })
      }
    }
  }
  async function runFlush() {
    if (sync.kind === 'conflict') {
      const conflictId = sync.id
      if (!projects.some((p) => p.id === conflictId && !p.deleted_at)) {
        sync = { kind: 'idle' }
      }
    }
    if (!auth.view().canWrite || sync.kind === 'conflict') return snapshot()
    const persistedConflict = queue.find(
      (entry) => entry.conflict && projects.some((p) => p.id === entry.id && !p.deleted_at),
    )
    if (persistedConflict) {
      sync = { kind: 'conflict', id: persistedConflict.id }
      return snapshot()
    }
    let wroteAny = false
    let deferredReuseRejected = false
    const deferredProjects = new Set<string>()
    while (true) {
      const m = queue.find(
        (entry) =>
          !deferredProjects.has(entry.id) &&
          projects.some((p) => p.id === entry.id && !p.deleted_at) &&
          !(activeCreatingProjects.has(entry.id) && entry.patch.materials !== undefined) &&
          !(
            !entry.lineageOnly &&
            !entry.cleanupRejectedOnly &&
            entry.patch.materials !== undefined &&
            hasUnresolvedRejectedRequirements(entry.id)
          ) &&
          ((!entry.lineageOnly && !entry.cleanupRejectedOnly) ||
            isQueueEntryOwnedByActiveAccount(entry)),
      )
      if (!m) break
      if (
        !m.cleanupRejectedOnly &&
        !m.lineageOnly &&
        !activeCreatingProjects.has(m.id) &&
        m.rejected &&
        (m.discardLineageOnDrop ||
          m.id in rejectedReuseDrafts ||
          queue.some(
            (entry) =>
              entry.id === m.id &&
              !entry.lineageOnly &&
              !entry.cleanupRejectedOnly &&
              entry.discardLineageOnDrop,
          ))
      ) {
        try {
          mutationVersion++
          sync = { kind: 'syncing' }
          await migrateDeferredReuseRejection(m.id)
          deferredReuseRejected = true
          continue
        } catch (e) {
          fail(e, m.id)
          if (sync.kind !== 'revoked') await flushPendingLineage()
          return snapshot()
        }
      }
      try {
        mutationVersion++
        sync = { kind: 'syncing' }
        if (m.lineageOnly) {
          if (
            m.communityLineage &&
            !(m.id in communityLineage) &&
            projects.some((p) => p.id === m.id && !p.deleted_at)
          ) {
            communityLineage[m.id] = m.communityLineage
          }
          if (m.id in communityLineage) {
            await saveLineageCache(true)
          }
          queue = queue.filter((other) => other !== m)
          await storage.set(queueKey, queue)
          continue
        }
        if (m.cleanupRejectedOnly) {
          let needsLineagePersist = false
          await serializeRejectedDrafts(async () => {
            if (m.communityLineage && !(m.id in communityLineage)) {
              communityLineage[m.id] = m.communityLineage
              needsLineagePersist = true
            } else if (m.communityLineage && m.id in communityLineage) {
              needsLineagePersist = true
            }
            if (m.id in rejectedReuseDrafts) {
              const draft = rejectedReuseDrafts[m.id]
              for (const key of Object.keys(m.patch) as (keyof Fields)[]) {
                delete draft[key]
              }
              if (!Object.keys(draft).length) delete rejectedReuseDrafts[m.id]
            }
            if (!rejectedReuseDrafts[m.id] || 'materials' in m.patch) {
              if (rejectedReuseLineage[m.id] && !(m.id in communityLineage)) {
                communityLineage[m.id] = rejectedReuseLineage[m.id]
                needsLineagePersist = true
              } else if (rejectedReuseLineage[m.id] && m.id in communityLineage) {
                needsLineagePersist = true
              }
              delete rejectedReuseLineage[m.id]
            }
            if (needsLineagePersist) {
              await saveLineageCache(true)
            }
            await saveRejectedDraftsCache(true)
          })
          queue = queue.filter((other) => other !== m)
          await storage.set(queueKey, queue)
          continue
        }
        const committedBaseline = await write(m)
        wroteAny = true
        mutationVersion++
        const baseline = committedBaseline ?? afterWrite(m)
        for (const entry of queue) if (entry.id === m.id) Object.assign(entry, baseline)
        const associatedLineage = m.communityLineage ?? rejectedReuseLineage[m.id]
        let lineageCacheFailed = false
        if (associatedLineage && !activeCreatingProjects.has(m.id)) {
          if (!(m.id in communityLineage)) communityLineage[m.id] = associatedLineage
          try {
            await saveLineageCache(true)
          } catch {
            lineageCacheFailed = true
          }
        }
        if (m.id in rejectedReuseDrafts || m.id in rejectedReuseLineage) {
          try {
            await serializeRejectedDrafts(async () => {
              const prevDraft = rejectedReuseDrafts[m.id]
              if (prevDraft) {
                for (const key of Object.keys(m.patch) as (keyof Fields)[]) {
                  delete prevDraft[key]
                }
                if (!Object.keys(prevDraft).length) delete rejectedReuseDrafts[m.id]
              }
              if (!rejectedReuseDrafts[m.id] || 'materials' in m.patch) {
                delete rejectedReuseLineage[m.id]
              }
              await saveRejectedDraftsCache(true)
            })
          } catch (persistErr) {
            dirtyRejectedProjects.add(m.id)
            rejectedDraftsCacheDirty = true
            m.cleanupRejectedOnly = true
            m.account = accountKey()
            if (associatedLineage && !m.communityLineage) {
              m.communityLineage = associatedLineage
            }
            await Promise.resolve()
              .then(() => storage.set(queueKey, queue))
              .catch(() => {})
            throw persistErr
          }
        }
        if (lineageCacheFailed) {
          m.lineageOnly = true
          m.account = accountKey()
          if (associatedLineage && !m.communityLineage) {
            m.communityLineage = associatedLineage
          }
          await Promise.resolve()
            .then(() => storage.set(queueKey, queue))
            .catch(() => {})
          throw new Failure(503)
        }
        queue = queue.filter((other) => other !== m)
        await storage.set(queueKey, queue)
      } catch (e) {
        const isPayloadRejected = !m.cleanupRejectedOnly && !m.lineageOnly && isPayloadRejectedError(e)
        if (isPayloadRejected) {
          m.rejected = true
          await storage.set(queueKey, queue)
          if (
            !activeCreatingProjects.has(m.id) &&
            (m.discardLineageOnDrop ||
              m.id in rejectedReuseDrafts ||
              queue.some(
                (entry) =>
                  entry.id === m.id &&
                  !entry.lineageOnly &&
                  !entry.cleanupRejectedOnly &&
                  entry.discardLineageOnDrop,
              ))
          ) {
            await migrateDeferredReuseRejection(m.id)
            deferredReuseRejected = true
            continue
          }
        }
        if (
          e instanceof Failure &&
          e.status === 409 &&
          (m.discardLineageOnDrop || m.id in rejectedReuseDrafts) &&
          !m.conflict
        ) {
          m.conflict = true
          await storage.set(queueKey, queue)
        }
        if (e instanceof Failure && e.status === 404 && provisionalProjects.has(m.id)) {
          deferredProjects.add(m.id)
          continue
        }
        fail(e, m.id)
        if (sync.kind !== 'revoked') {
          await flushPendingLineage()
        }
        return snapshot()
      }
    }
    const hasBlockedBom = queue.some(
      (entry) =>
        projects.some((p) => p.id === entry.id && !p.deleted_at) &&
        !entry.lineageOnly &&
        !entry.cleanupRejectedOnly &&
        entry.patch.materials !== undefined &&
        hasUnresolvedRejectedRequirements(entry.id),
    )
    sync =
      deferredReuseRejected || hasBlockedBom || deferredProjects.size > 0
        ? { kind: 'error' }
        : { kind: 'idle' }
    if (wroteAny) await list()
    await flushPendingLineage()
    if (deferredReuseRejected || hasBlockedBom || deferredProjects.size > 0) notify()
    return snapshot()
  }
  function flush(): Promise<Snapshot> {
    if (flushInFlight) {
      return flushInFlight.then(() => {
        const hasPending = queue.some(
          (entry) =>
            projects.some((p) => p.id === entry.id && !p.deleted_at) &&
            !(
              !entry.lineageOnly &&
              !entry.cleanupRejectedOnly &&
              entry.patch.materials !== undefined &&
              hasUnresolvedRejectedRequirements(entry.id)
            ) &&
            ((!entry.lineageOnly && !entry.cleanupRejectedOnly) ||
              isQueueEntryOwnedByActiveAccount(entry)),
        )
        if (sync.kind === 'idle' && hasPending) return flush()
        return snapshot()
      })
    }
    const promise = runFlush()
    flushInFlight = promise
    return promise.finally(() => {
      if (flushInFlight === promise) flushInFlight = undefined
    })
  }
  async function patch(m: Mutation) {
    requireWrite()
    if (!projects.some((row) => row.id === m.id && !row.deleted_at)) throw new Failure(404)
    if (m.patch.materials !== undefined) {
      clearedPendingReuse.delete(m.id)
    }
    if (!queue.some((entry) => entry.requestKey === m.requestKey)) {
      if (m.patch.title !== undefined && (m.patch.title.trim().length < 2 || m.patch.title.length > 100))
        throw new Failure(400)
      if (m.patch.materials !== undefined && (!m.patch.materials.trim() || m.patch.materials.length > 16000))
        throw new Failure(400)
      mutationVersion++
      const projectQueue = queue.filter(
        (entry) => entry.id === m.id && !entry.lineageOnly && !entry.cleanupRejectedOnly,
      )
      const tail = projectQueue.at(-1)
      const first = projectQueue[0]
      // A definitive rejection can be corrected. An uncertain write must keep its original payload and key.
      if (first?.rejected && 'materials' in first.patch === 'materials' in m.patch) {
        Object.assign(first.patch, m.patch)
        first.requestKey = m.requestKey
        delete first.rejected
      } else if (
        projectQueue.length > 1 &&
        tail &&
        !tail.uncertainReq &&
        tail.patch.materials === undefined &&
        m.patch.materials === undefined
      )
        Object.assign(tail.patch, m.patch)
      else {
        const blockedBomIdx =
          m.patch.materials === undefined && hasUnresolvedRejectedRequirements(m.id)
            ? queue.findIndex(
                (entry) =>
                  entry.id === m.id &&
                  !entry.lineageOnly &&
                  !entry.cleanupRejectedOnly &&
                  entry.patch.materials !== undefined,
              )
            : -1
        if (blockedBomIdx >= 0) queue.splice(blockedBomIdx, 0, structuredClone(m))
        else queue.push(structuredClone(m))
      }
      await storage.set(queueKey, queue)
    }
    return flush()
  }
  function discardRejectedDraft({
    id,
    fields: targetFields,
  }: Requests['project.discardRejectedDraft'][0]) {
    return serializeRejectedDrafts(async () => {
      const wantDropMaterials = !targetFields?.length || targetFields.includes('materials')
      const discardedReqKeys = new Set<keyof Fields>(
        (targetFields?.length
          ? targetFields
          : (Object.keys(rejectedReuseDrafts[id] ?? {}) as (keyof Fields)[])
        ).filter((k) => k !== 'materials'),
      )
      const hadRejectedMaterials = Boolean(
        rejectedReuseDrafts[id] && 'materials' in rejectedReuseDrafts[id],
      )
      const isBlockedBomEntry = (entry: Pending) =>
        entry.id === id &&
        !entry.lineageOnly &&
        !entry.cleanupRejectedOnly &&
        !entry.uncertainInitialBom &&
        entry.patch.materials !== undefined &&
        (entry.discardLineageOnDrop || hadRejectedMaterials || hasUnresolvedRejectedRequirements(id))
      const hasBlockedBom = wantDropMaterials && queue.some(isBlockedBomEntry)
      const touchesDiscardedReq = (entry: Pending) =>
        entry.id === id &&
        !entry.lineageOnly &&
        !entry.cleanupRejectedOnly &&
        discardedReqKeys.size > 0 &&
        Object.keys(entry.patch).some((k) => discardedReqKeys.has(k as keyof Fields))
      const hasQueuedDiscardedReqs = queue.some(touchesDiscardedReq)
      if (id in rejectedReuseDrafts || id in rejectedReuseLineage || hasBlockedBom || hasQueuedDiscardedReqs) {
        const draft = rejectedReuseDrafts[id]
        const hadRejectedInitialBom = Boolean(
          (draft && 'materials' in draft) ||
            queue.some((entry) => isBlockedBomEntry(entry) && entry.discardLineageOnDrop),
        )
        const dropMaterials = hadRejectedInitialBom && wantDropMaterials
        const nextDraft = draft ? { ...draft } : {}
        if (targetFields?.length) {
          for (const key of targetFields) delete nextDraft[key]
        } else {
          for (const key of Object.keys(nextDraft) as (keyof Fields)[]) delete nextDraft[key]
        }
        const nextByProject = { ...rejectedReuseDrafts }
        if (Object.keys(nextDraft).length) nextByProject[id] = nextDraft
        else delete nextByProject[id]
        let nextQueue = queue
        const updateQueue = hasBlockedBom || hasQueuedDiscardedReqs
        if (updateQueue) {
          const builtQueue: Pending[] = []
          const compensatingRevert: Partial<Fields> = {}
          let lastUncertainIdx = -1
          let lastUncertainEntry: Pending | undefined
          for (const entry of queue) {
            if (hasBlockedBom && isBlockedBomEntry(entry)) continue
            if (!touchesDiscardedReq(entry)) {
              builtQueue.push(entry)
              continue
            }
            if (entry.uncertainReq) {
              builtQueue.push(entry)
              lastUncertainIdx = builtQueue.length - 1
              lastUncertainEntry = entry
              for (const k of discardedReqKeys) {
                if (k in entry.patch && entry.preWriteValues && k in entry.preWriteValues) {
                  Object.assign(compensatingRevert, { [k]: entry.preWriteValues[k] })
                }
              }
              continue
            }
            const nextPatch: Partial<Fields> = { ...entry.patch }
            for (const k of discardedReqKeys) delete nextPatch[k]
            if (Object.keys(nextPatch).length > 0) {
              builtQueue.push({
                ...entry,
                patch: nextPatch,
                requestKey: crypto.randomUUID(),
              })
            }
          }
          if (lastUncertainEntry && Object.keys(compensatingRevert).length > 0 && lastUncertainIdx >= 0) {
            const baseline = afterWrite(lastUncertainEntry)
            const revertEntry: Pending = {
              id,
              revision: baseline.revision,
              previousTitle: baseline.previousTitle,
              seq: baseline.seq,
              locale: lastUncertainEntry.locale,
              requestKey: crypto.randomUUID(),
              patch: compensatingRevert,
            }
            builtQueue.splice(lastUncertainIdx + 1, 0, revertEntry)
          }
          nextQueue = builtQueue
          await storage.set(queueKey, nextQueue)
        }
        const rollbackQueue = async () => {
          if (updateQueue) {
            await Promise.resolve()
              .then(() => storage.set(queueKey, queue))
              .catch(() => {})
          }
        }
        const account = accountKey()
        const key = rejectedDraftsKeyFor(account)
        const nextLineageByProject = { ...rejectedReuseLineage }
        const promotedLineage =
          !dropMaterials && !(id in communityLineage) && rejectedReuseLineage[id] && !nextByProject[id]
            ? rejectedReuseLineage[id]
            : undefined
        if (dropMaterials || !nextByProject[id]) delete nextLineageByProject[id]
        const prevNonRetryable = [...unpersistedLineageNonRetryable]
        let nextLineage = communityLineage
        if (promotedLineage) {
          nextLineage = { ...communityLineage, [id]: promotedLineage }
        } else if (dropMaterials && id in communityLineage) {
          nextLineage = { ...communityLineage }
          delete nextLineage[id]
        }
        let draftsUpdated = false
        if ((id in rejectedReuseDrafts || id in rejectedReuseLineage) && account && key) {
          try {
            await storage.set(key, {
              account,
              byProject: nextByProject,
              ...(Object.keys(nextLineageByProject).length
                ? { lineageByProject: nextLineageByProject }
                : {}),
              ...(migratedSessionDraftKeys.size ? { migratedSessions: [...migratedSessionDraftKeys] } : {}),
            })
            draftsUpdated = true
          } catch (error) {
            await rollbackQueue()
            throw error
          }
        }
        if (promotedLineage || (dropMaterials && id in communityLineage)) {
          const nextNonRetryable = dropMaterials
            ? prevNonRetryable.filter((other) => other !== id)
            : prevNonRetryable
          const session = auth.view().session
          const lKey = lineageKeyFor(account)
          if (session && account && lKey) {
            try {
              await storage.set(lKey, {
                account,
                session,
                byProject: nextLineage,
                ...(nextNonRetryable.length ? { nonRetryable: nextNonRetryable } : {}),
                ...(migratedLineageKeys.size ? { migratedKeys: [...migratedLineageKeys] } : {}),
              })
            } catch (error) {
              if (draftsUpdated && account && key) {
                await Promise.resolve()
                  .then(() =>
                    storage.set(key, {
                      account,
                      byProject: rejectedReuseDrafts,
                      ...(Object.keys(rejectedReuseLineage).length
                        ? { lineageByProject: rejectedReuseLineage }
                        : {}),
                      ...(migratedSessionDraftKeys.size
                        ? { migratedSessions: [...migratedSessionDraftKeys] }
                        : {}),
                    }),
                  )
                  .catch(() => {})
              }
              await rollbackQueue()
              throw error
            }
          }
        }
        if (updateQueue) {
          queue = nextQueue
        }
        if (
          sync.kind === 'conflict' &&
          sync.id === id &&
          !queue.some((entry) => entry.id === id && !entry.lineageOnly && !entry.cleanupRejectedOnly)
        ) {
          sync = { kind: 'idle' }
        }
        if (promotedLineage) {
          communityLineage = nextLineage
        } else if (dropMaterials && id in communityLineage) {
          communityLineage = nextLineage
          unpersistedLineageNonRetryable.delete(id)
        }
        if (wantDropMaterials && (hadRejectedInitialBom || hasBlockedBom)) {
          clearedPendingReuse.add(id)
        }
        rejectedReuseDrafts = nextByProject
        rejectedReuseLineage = nextLineageByProject
        rejectedDraftsCacheDirty = false
        dirtyRejectedProjects.clear()
      }
      return snapshot()
    })
  }
  async function resolve(id: string, keep: boolean) {
    requireWrite()
    if (sync.kind !== 'conflict' || sync.id !== id) throw new Failure(409)
    mutationVersion++
    if (keep) {
      const pending = queue.filter((m) => m.id === id && !m.lineageOnly && !m.cleanupRejectedOnly)
      if (!pending.length) {
        sync = { kind: 'idle' }
        return flush()
      }
      const cloud = await detail(id, pending[0].locale)
      const pendingSet = new Set(pending)
      const nextQueue = queue.map((entry) => {
        if (!pendingSet.has(entry)) return entry
        const nextEntry = structuredClone(entry)
        delete nextEntry.uncertainInitialBom
        delete nextEntry.expectedEstimateInputs
        delete nextEntry.uncertainReq
        delete nextEntry.preWriteValues
        delete nextEntry.conflict
        Object.assign(nextEntry, {
          revision: cloud.revision,
          seq: cloud.seq,
          previousTitle: cloud.fields.title,
          requestKey: crypto.randomUUID(),
        })
        return nextEntry
      })
      await storage.set(queueKey, nextQueue)
      queue = nextQueue
    } else {
      const dropLineage =
        queue.some(
          (m) =>
            m.id === id &&
            !m.lineageOnly &&
            !m.cleanupRejectedOnly &&
            m.discardLineageOnDrop &&
            m.patch.materials !== undefined,
        ) || Boolean(rejectedReuseDrafts[id] && 'materials' in rejectedReuseDrafts[id])
      const prevQueue = [...queue]
      const hadRejectedDraft = id in rejectedReuseDrafts
      const prevRejectedDraft = hadRejectedDraft
        ? structuredClone(rejectedReuseDrafts[id])
        : undefined
      const hadRejectedLineage = id in rejectedReuseLineage
      const prevRejectedLineage = hadRejectedLineage
        ? structuredClone(rejectedReuseLineage[id])
        : undefined
      const hadCommunityLineage = id in communityLineage
      const prevCommunityLineage = hadCommunityLineage
        ? structuredClone(communityLineage[id])
        : undefined
      const prevNonRetryable = unpersistedLineageNonRetryable.has(id)
      const prevDirty = rejectedDraftsCacheDirty
      const prevSync = sync
      const prevClearedPendingReuse = clearedPendingReuse.has(id)
      const rollbackResolveDiscard = async () => {
        queue = prevQueue
        sync = prevSync
        if (prevClearedPendingReuse) clearedPendingReuse.add(id)
        else clearedPendingReuse.delete(id)
        const nextDrafts = { ...rejectedReuseDrafts }
        if (hadRejectedDraft && prevRejectedDraft) nextDrafts[id] = prevRejectedDraft
        else delete nextDrafts[id]
        rejectedReuseDrafts = nextDrafts
        const nextRejectedLineage = { ...rejectedReuseLineage }
        if (hadRejectedLineage && prevRejectedLineage) nextRejectedLineage[id] = prevRejectedLineage
        else delete nextRejectedLineage[id]
        rejectedReuseLineage = nextRejectedLineage
        const nextCommunity = { ...communityLineage }
        if (hadCommunityLineage && prevCommunityLineage) nextCommunity[id] = prevCommunityLineage
        else delete nextCommunity[id]
        communityLineage = nextCommunity
        if (prevNonRetryable) unpersistedLineageNonRetryable.add(id)
        else unpersistedLineageNonRetryable.delete(id)
        rejectedDraftsCacheDirty = prevDirty
        if (prevDirty) dirtyRejectedProjects.add(id)
        await saveRejectedDraftsCache(true).catch(() => {
          dirtyRejectedProjects.add(id)
          rejectedDraftsCacheDirty = true
        })
        await saveLineageCache(true).catch(() => {})
      }
      if (dropLineage) {
        const nextQueue = queue.filter((m) => m.id !== id)
        try {
          queue = nextQueue
          await discardRejectedDraft({ id })
          if (id in communityLineage) {
            const nextLineage = { ...communityLineage }
            delete nextLineage[id]
            const nextNonRetryable = [...unpersistedLineageNonRetryable].filter((other) => other !== id)
            const session = auth.view().session
            const account = accountKey()
            const lKey = lineageKeyFor(account)
            if (session && account && lKey) {
              await storage.set(lKey, {
                account,
                session,
                byProject: nextLineage,
                ...(nextNonRetryable.length ? { nonRetryable: nextNonRetryable } : {}),
                ...(migratedLineageKeys.size ? { migratedKeys: [...migratedLineageKeys] } : {}),
              })
            }
            communityLineage = nextLineage
            unpersistedLineageNonRetryable.delete(id)
          }
          await storage.set(queueKey, nextQueue)
        } catch (error) {
          await rollbackResolveDiscard()
          throw error
        }
        provisionalProjects.delete(id)
        clearedPendingReuse.add(id)
      } else {
        const nextQueue = queue.filter((m) => m.id !== id || Boolean(m.lineageOnly))
        try {
          if (!(id in communityLineage) && rejectedReuseLineage[id]) {
            communityLineage = { ...communityLineage, [id]: rejectedReuseLineage[id] }
            await saveLineageCache(true)
          }
          const nonBomFields = Object.keys(rejectedReuseDrafts[id] ?? {}).filter(
            (k): k is keyof Fields => k !== 'materials',
          )
          queue = nextQueue
          if (nonBomFields.length) {
            await discardRejectedDraft({ id, fields: nonBomFields })
          }
          await storage.set(queueKey, nextQueue)
        } catch (error) {
          await rollbackResolveDiscard()
          throw error
        }
        if (!rejectedReuseDrafts[id]) provisionalProjects.delete(id)
        clearedPendingReuse.add(id)
      }
    }
    sync = { kind: 'idle' }
    return flush()
  }
  let refreshInFlight: { force: boolean; login: boolean; promise: Promise<Snapshot> } | undefined
  async function runRefresh(force = false, login = false) {
    try {
      void checkForUpdate()
      void probePublicCapabilities(force)
      await work().catch(() => {})
      if (!auth.view().session) await hydrateAuth()
      else await auth.retryPersist?.()
      const startSession = auth.view().session
      const startMutationVersion = mutationVersion
      if (!startSession || (!force && !login && now() - last < 5000)) return snapshot()
      if (force || login) discovery = undefined
      const [, rows, connData] = await Promise.all([
        auth.identify(),
        fetchProjectsList(),
        fetchConnectionsList(),
        capabilities()?.catch(() => undefined),
      ])
      if (auth.view().session !== startSession || mutationVersion !== startMutationVersion) return snapshot()
      const applied = await applyProjects(rows, connData, startMutationVersion)
      if (!applied || auth.view().session !== startSession || mutationVersion !== startMutationVersion) {
        return snapshot()
      }
      {
        const email = typeof auth.view().email === 'string' ? auth.view().email.trim().toLowerCase() : ''
        const canonicalAccount = email || startSession
        const canonicalKey = lineageKeyFor(canonicalAccount)
        if (canonicalAccount && canonicalKey) {
          const diskCanonical = parseLineageCache(await storage.get(canonicalKey), canonicalAccount)
          for (const k of diskCanonical.migratedKeys) migratedLineageKeys.add(k)
          const sessionKey = email && startSession && email !== startSession ? lineageKeyFor(startSession) : ''
          const sessionAlreadyMigrated = Boolean(sessionKey && migratedLineageKeys.has(sessionKey))
          const legacyAlreadyMigrated = migratedLineageKeys.has(lineageKey)
          const diskSession =
            sessionKey && !sessionAlreadyMigrated
              ? parseLineageCache(await storage.get(sessionKey), startSession)
              : { byProject: {}, nonRetryable: [], migratedKeys: [] }
          const diskLegacy = !legacyAlreadyMigrated
            ? parseLineageCache(await storage.get(lineageKey), startSession)
            : { byProject: {}, nonRetryable: [], migratedKeys: [] }
          const mergedLineage = {
            ...diskCanonical.byProject,
            ...diskLegacy.byProject,
            ...diskSession.byProject,
            ...communityLineage,
          }
          const hasChanges =
            Object.keys(diskSession.byProject).length > 0 ||
            Object.keys(diskLegacy.byProject).length > 0 ||
            Object.keys(mergedLineage).length > Object.keys(communityLineage).length ||
            Object.keys(communityLineage).length > Object.keys(diskCanonical.byProject).length
          communityLineage = mergedLineage
          for (const id of [...diskCanonical.nonRetryable, ...diskLegacy.nonRetryable, ...diskSession.nonRetryable]) {
            if (id in communityLineage) unpersistedLineageNonRetryable.add(id)
          }
          const savedCanonical = hasChanges
            ? await saveLineageCache(true).then(
                () => true,
                () => false,
              )
            : true
          if (savedCanonical) {
            let markersChanged = false
            if (sessionKey && (Object.keys(diskSession.byProject).length > 0 || sessionAlreadyMigrated)) {
              const deleted = await Promise.resolve()
                .then(() => storage.delete(sessionKey))
                .then(
                  () => true,
                  () => false,
                )
              if (deleted) {
                if (migratedLineageKeys.delete(sessionKey)) markersChanged = true
              } else if (!migratedLineageKeys.has(sessionKey)) {
                migratedLineageKeys.add(sessionKey)
                markersChanged = true
              }
            }
            if (Object.keys(diskLegacy.byProject).length > 0 || legacyAlreadyMigrated) {
              const deleted = await Promise.resolve()
                .then(() => storage.delete(lineageKey))
                .then(
                  () => true,
                  () => false,
                )
              if (deleted) {
                if (migratedLineageKeys.delete(lineageKey)) markersChanged = true
              } else if (!migratedLineageKeys.has(lineageKey)) {
                migratedLineageKeys.add(lineageKey)
                markersChanged = true
              }
            }
            if (markersChanged) {
              await saveLineageCache(true).catch(() => {})
            }
          }
        }
      }
      await serializeRejectedDrafts(async () => {
        await reconcileAccountRejectedDraftsCache(startSession)
        if (rejectedDraftsCacheDirty) {
          await saveRejectedDraftsCache(true).catch(() => {
            rejectedDraftsCacheDirty = true
          })
        }
      })
      last = now()
      const persistedConflict = queue.find(
        (entry) => entry.conflict && projects.some((p) => p.id === entry.id && !p.deleted_at),
      )
      const currentConflictId = sync.kind === 'conflict' ? sync.id : ''
      if (persistedConflict) {
        sync = { kind: 'conflict', id: persistedConflict.id }
      } else if (
        currentConflictId &&
        !projects.some((p) => p.id === currentConflictId && !p.deleted_at)
      ) {
        sync = { kind: 'idle' }
      } else if (sync.kind !== 'conflict' && !queue.length && mutationVersion === startMutationVersion) {
        sync = { kind: 'idle' }
      }
      notify()
      if (login && guest?.result && auth.view().canWrite) {
        openId = (await claim()).id
        if (sync.kind !== 'idle') return snapshot()
      }
      const hasRetryableLineage = Object.keys(communityLineage).some(
        (id) =>
          !unpersistedLineageNonRetryable.has(id) &&
          !(id in rejectedReuseDrafts && 'materials' in rejectedReuseDrafts[id]) &&
          projects.some((p) => p.id === id && !p.deleted_at),
      )
      return queue.length || hasRetryableLineage ? await flush() : snapshot()
    } catch (e) {
      fail(e)
      return snapshot()
    }
  }
  function refresh(force = false, login = false): Promise<Snapshot> {
    if (refreshInFlight) {
      const canCoalesce = (!force || refreshInFlight.force) && (!login || refreshInFlight.login)
      if (canCoalesce) return refreshInFlight.promise
      const nextForce = force || refreshInFlight.force
      const nextLogin = login || refreshInFlight.login
      const chained = refreshInFlight.promise.then(
        () => runRefresh(nextForce, nextLogin),
        () => runRefresh(nextForce, nextLogin),
      )
      const entry = { force: nextForce, login: nextLogin, promise: chained }
      refreshInFlight = entry
      chained.finally(() => {
        if (refreshInFlight === entry) refreshInFlight = undefined
      })
      return chained
    }
    const promise = runRefresh(force, login)
    const entry = { force, login, promise }
    refreshInFlight = entry
    promise.finally(() => {
      if (refreshInFlight === entry) refreshInFlight = undefined
    })
    return promise
  }
  async function retryAuth() {
    if (!auth.view().session) {
      const recovered = await hydrateAuth()
      if (recovered) return await refresh(true)
      notify()
      return snapshot()
    }
    await auth.retryPersist?.()
    return await refresh(true)
  }
  async function create(
    draft: Draft,
    hooks?: {
      onCreated?: (id: string) => void
      onReqCommitted?: (revision: number) => void
      onBomAttempt?: (baseRevision: number) => void
      onBomCommitted?: () => void
      communityLineage?: CommunitySourceLineage
    },
  ) {
    requireWrite()
    const createSession = auth.view().session
    mutationVersion++
    const { fields, requestKey, locale } = draft
    const { project_id: id, connection_id } = await call<{ project_id: string; connection_id: string }>(
      'project_create',
      { title: fields.title, request_key: requestKey },
    )
    if (auth.view().session !== createSession) throw new Failure(401)
    if (hooks?.onCreated) {
      expiredProvisionalProjects.delete(id)
      provisionalProjects.set(id, 6)
      activeCreatingProjects.add(id)
    }
    try {
      hooks?.onCreated?.(id)
      connections[id] = connection_id
      const reqPatch = {
        purpose: fields.purpose,
        country: fields.country,
        qty: fields.qty,
        budget: fields.budget,
        solderless: fields.solderless,
      }
      const reqRequestKey = requestKey + '-req'
      const preQueuedBom = Boolean(hooks?.communityLineage && fields.materials)
      let preQueuedReqEntry: Pending | undefined
      let preQueuedBomEntry: Pending | undefined
      if (preQueuedBom) {
        clearedPendingReuse.delete(id)
        if (!projects.some((p) => p.id === id)) {
          projects.unshift({
            id,
            title: fields.title,
            deleted_at: null,
            archived_at: null,
            updated_at: new Date(now()).toISOString(),
            record_revision: 1,
            shipping_country: null,
            budget: null,
            quantity: 1,
            solderless_hint: false,
            latest_snapshot_seq: null,
            keywords: fields.materials.slice(0, 1500),
          })
          await cache()
        }
        const addedEntries: Pending[] = []
        if (!queue.some((entry) => entry.requestKey === reqRequestKey)) {
          preQueuedReqEntry = {
            id,
            revision: 1,
            previousTitle: fields.title,
            seq: null,
            locale,
            requestKey: reqRequestKey,
            discardLineageOnDrop: true,
            communityLineage: hooks!.communityLineage,
            patch: reqPatch,
          }
          queue.push(preQueuedReqEntry)
          addedEntries.push(preQueuedReqEntry)
        }
        if (!queue.some((entry) => entry.requestKey === requestKey)) {
          preQueuedBomEntry = {
            id,
            revision: 1,
            previousTitle: fields.title,
            seq: null,
            locale,
            requestKey,
            discardLineageOnDrop: true,
            communityLineage: hooks!.communityLineage,
            patch: { materials: fields.materials },
          }
          queue.push(preQueuedBomEntry)
          addedEntries.push(preQueuedBomEntry)
        }
        try {
          await storage.set(queueKey, queue)
        } catch (err) {
          if (addedEntries.length) {
            const addedSet = new Set(addedEntries)
            queue = queue.filter((entry) => !addedSet.has(entry))
          }
          throw err
        }
      }
      await readInWrite(() => list()).catch((e) => {
        if (hooks?.onCreated && e instanceof Failure && (e.status === 408 || e.status === 429 || e.status >= 500))
          return
        throw e
      })
      if (hooks?.onCreated && !projects.some((p) => p.id === id)) {
        projects.unshift({
          id,
          title: fields.title,
          deleted_at: null,
          archived_at: null,
          updated_at: new Date(now()).toISOString(),
          record_revision: 1,
          shipping_country: null,
          budget: null,
          quantity: 1,
          solderless_hint: false,
          latest_snapshot_seq: null,
          keywords: fields.materials.slice(0, 1500),
        })
        await cache()
      }
      const project = await readInWrite(() => detail(id, locale)).catch((e) => {
        if (
          hooks?.onCreated &&
          e instanceof Failure &&
          (e.status === 404 || e.status === 408 || e.status === 429 || e.status >= 500)
        ) {
          return {
            id,
            revision: 1,
            seq: null,
            fields: { ...fields },
            impact: [],
            history: [],
          } satisfies Detail
        }
        throw e
      })
      const m = {
        id,
        revision: project.revision,
        previousTitle: project.fields.title || fields.title,
        seq: null,
        locale,
        requestKey: reqRequestKey,
        ...(hooks?.communityLineage
          ? { discardLineageOnDrop: true, communityLineage: hooks.communityLineage }
          : {}),
      }
      activeCreateRevisions.set(m.requestKey, undefined)
      let reqState: { preWrite: number; confirmed?: number } | undefined
      if (preQueuedBom) {
        let queueUpdated = false
        for (const entry of [preQueuedReqEntry, preQueuedBomEntry]) {
          if (!entry) continue
          if (entry.revision !== project.revision || entry.previousTitle !== m.previousTitle) {
            entry.revision = project.revision
            entry.previousTitle = m.previousTitle
            queueUpdated = true
          }
        }
        if (queueUpdated) {
          await storage.set(queueKey, queue)
        }
        try {
          await flush()
        } finally {
          reqState = activeCreateRevisions.get(m.requestKey)
          activeCreateRevisions.delete(m.requestKey)
          if (reqState) {
            hooks?.onReqCommitted?.(reqState.confirmed ?? reqState.preWrite + 1)
          }
        }
      } else {
        try {
          await patch({
            ...m,
            patch: reqPatch,
          })
        } finally {
          reqState = activeCreateRevisions.get(m.requestKey)
          activeCreateRevisions.delete(m.requestKey)
          if (reqState) {
            hooks?.onReqCommitted?.(reqState.confirmed ?? reqState.preWrite + 1)
          }
        }
      }
      const resolvedReqRevision = reqState
        ? reqState.confirmed ?? reqState.preWrite + 1
        : undefined
      const hasPendingReq = queue.some((entry) => entry.id === id && entry.requestKey === m.requestKey)
      if (fields.materials && !hasPendingReq) {
        const baseRevision =
          resolvedReqRevision ??
          projects.find((p) => p.id === id)?.record_revision ??
          afterWrite({ ...m, patch: reqPatch }).revision
        hooks?.onBomAttempt?.(baseRevision)
        const pendingBomEntry = queue.find((entry) => entry.id === id && entry.requestKey === requestKey)
        if (pendingBomEntry) {
          pendingBomEntry.revision = baseRevision
          pendingBomEntry.uncertainInitialBom = true
          pendingBomEntry.expectedCompleteDevice = false
          pendingBomEntry.expectedEstimateInputs = {
            country: fields.country || '',
            qty: fields.qty ?? 1,
            solderless: Boolean(fields.solderless),
            budget: fields.budget ? { ...fields.budget } : null,
          }
          await storage.set(queueKey, queue)
        }
        const cond = (await capabilities())?.conditionalBom
          ? {
              expected_version: baseRevision,
              expected_snapshot_seq: null,
            }
          : undefined
        try {
          await calculate(draft, true, id, cond)
        } catch (bomError) {
          if (pendingBomEntry) {
            if (isPayloadRejectedError(bomError)) {
              pendingBomEntry.rejected = true
              await Promise.resolve()
                .then(() => storage.set(queueKey, queue))
                .catch(() => {})
              await migrateDeferredReuseRejection(id)
              sync = { kind: 'error' }
            } else if (bomError instanceof Failure) {
              if (bomError.status === 409) {
                pendingBomEntry.conflict = true
                await Promise.resolve()
                  .then(() => storage.set(queueKey, queue))
                  .catch(() => {})
              }
              fail(bomError, id)
            }
          }
          throw bomError
        }
        if (auth.view().session !== createSession) throw new Failure(401)
        let lineageSaved = !(hooks?.communityLineage && !(id in communityLineage))
        if (hooks?.communityLineage && !(id in communityLineage)) {
          communityLineage[id] = hooks.communityLineage
          lineageSaved = await saveLineageCache(true).then(
            () => true,
            () => false,
          )
        }
        if (auth.view().session !== createSession) throw new Failure(401)
        const row = projects.find((p) => p.id === id)
        if (row && row.latest_snapshot_seq === null) row.latest_snapshot_seq = 1
        hooks?.onBomCommitted?.()
        if (pendingBomEntry) {
          if (lineageSaved) {
            const nextQueue = queue.filter((entry) => entry !== pendingBomEntry)
            try {
              await storage.set(queueKey, nextQueue)
              queue = nextQueue
            } catch {
              pendingBomEntry.lineageOnly = true
              pendingBomEntry.account = accountKey()
              delete pendingBomEntry.uncertainInitialBom
              await Promise.resolve()
                .then(() => storage.set(queueKey, queue))
                .catch(() => {})
            }
          } else {
            pendingBomEntry.lineageOnly = true
            pendingBomEntry.account = accountKey()
            delete pendingBomEntry.uncertainInitialBom
            await Promise.resolve()
              .then(() => storage.set(queueKey, queue))
              .catch(() => {})
          }
        }
      }
      return await detail(id, locale)
    } catch (error) {
      activeCreateRevisions.delete(`${requestKey}-req`)
      if (
        !queue.some((entry) => entry.id === id && !entry.lineageOnly && !entry.cleanupRejectedOnly) &&
        !(id in rejectedReuseDrafts) &&
        !(error instanceof Failure && (error.status === 429 || error.status >= 500))
      ) {
        provisionalProjects.delete(id)
      }
      throw error
    } finally {
      activeCreatingProjects.delete(id)
    }
  }
  async function archive(id: string, archived: boolean) {
    requireWrite()
    mutationVersion++
    await connected(id, archived ? 'project_archive' : 'project_unarchive')
    return refresh(true)
  }
  async function link(id: string, workspace: string | null, created = false) {
    if (!projects.some((p) => p.id === id && !p.deleted_at)) throw new Failure(404)
    if (workspace) {
      if (!created && !workspaceInfo.has(workspace)) throw new Failure(404)
      for (const [other, ws] of Object.entries(links)) if (ws === workspace) delete links[other]
      links[id] = workspace
    } else delete links[id]
    await reconcile()
    await storage.set(linksKey, links)
    return snapshot()
  }
  async function renameProject({ id, title, previousTitle }: Requests['project.rename'][0]) {
    requireWrite()
    mutationVersion++
    await connected(id, 'project_rename', { title, expected_title: previousTitle })
    await list()
    return snapshot()
  }
  async function moveToTrash({ id }: Requests['project.moveToTrash'][0]) {
    requireWrite()
    if (queue.some((m) => m.id === id && !m.lineageOnly && !m.cleanupRejectedOnly)) throw new Failure(409)
    const unboundWorkspaceId = links[id] ?? null
    const result = await call<{ deleted_at: string; purge_after: string }>('project_delete', {
      project_id: id,
    })
    mutationVersion++
    provisionalProjects.delete(id)
    delete connections[id]
    const row = projects.find((p) => p.id === id)
    if (row)
      Object.assign(row, {
        deleted_at: result.deleted_at,
        purge_after: result.purge_after,
        days_remaining: Math.max(0, Math.ceil((Date.parse(result.purge_after) - Date.now()) / 86400000)),
      })
    delete links[id]
    await reconcile()
    await storage.set(linksKey, links)
    await cache()
    return { snapshot: snapshot(), unboundWorkspaceId }
  }
  async function restore({ id, relinkWorkspaceId }: Requests['project.restore'][0]) {
    requireWrite()
    await call('project_restore', { project_id: id })
    mutationVersion++
    provisionalProjects.delete(id)
    delete connections[id]
    await list()
    await work().catch(() => {})
    if (
      relinkWorkspaceId &&
      workspaceInfo.has(relinkWorkspaceId) &&
      !Object.values(links).includes(relinkWorkspaceId)
    )
      return link(id, relinkWorkspaceId)
    return snapshot()
  }
  async function purge({ id, confirm }: Requests['project.purge'][0]) {
    requireWrite()
    if (confirm !== true || typeof id !== 'string' || !send) throw new Failure(400)
    await auth.authorize((token) => send('/api/studio/trash/purge', { project_id: id, confirm }, token))
    if (id in communityLineage) {
      delete communityLineage[id]
      await saveLineageCache()
    }
    if (id in rejectedReuseDrafts || id in rejectedReuseLineage) {
      delete rejectedReuseDrafts[id]
      delete rejectedReuseLineage[id]
      await saveRejectedDraftsCache(true).catch(() => {
        dirtyRejectedProjects.add(id)
        rejectedDraftsCacheDirty = true
      })
    }
    const prevQueueLen = queue.length
    queue = queue.filter((m) => m.id !== id)
    if (queue.length !== prevQueueLen) {
      await Promise.resolve()
        .then(() => storage.set(queueKey, queue))
        .catch(() => {})
    }
    provisionalProjects.delete(id)
    mutationVersion++
    await list()
    return snapshot()
  }
  async function emptyTrash({ confirm }: Requests['projects.emptyTrash'][0]) {
    requireWrite()
    if (confirm !== true || !send) throw new Failure(400)
    const trashedIds = new Set(projects.filter((p) => p.deleted_at).map((p) => p.id))
    let purgedCount = 0,
      failedCount = 0,
      remainingCount = 0
    let emptyErr: unknown
    try {
      for (let page = 0; page < 10; page++) {
        const r = await auth.authorize((token) =>
          send<{ purged_count: number; failed_count: number; remaining_count: number }>(
            '/api/studio/trash/empty',
            { confirm },
            token,
          ),
        )
        purgedCount += r.purged_count
        failedCount += r.failed_count
        remainingCount = r.remaining_count
        if (!remainingCount || failedCount) break
      }
    } catch (error) {
      emptyErr = error
    }
    if (emptyErr && !purgedCount) throw emptyErr
    mutationVersion++
    let listErr: unknown
    try {
      await list()
    } catch (error) {
      listErr = error
    }
    const liveIds = new Set(projects.map((p) => p.id))
    const purgedIds = listErr
      ? !emptyErr && !remainingCount && !failedCount
        ? trashedIds
        : new Set<string>()
      : new Set([...trashedIds].filter((id) => !liveIds.has(id)))
    let lineagePruned = false
    for (const id of Object.keys(communityLineage)) {
      if (purgedIds.has(id)) {
        delete communityLineage[id]
        unpersistedLineageNonRetryable.delete(id)
        lineagePruned = true
      }
    }
    if (lineagePruned) await saveLineageCache()
    let draftsPruned = false
    for (const id of Object.keys(rejectedReuseDrafts)) {
      if (purgedIds.has(id)) {
        delete rejectedReuseDrafts[id]
        draftsPruned = true
      }
    }
    for (const id of Object.keys(rejectedReuseLineage)) {
      if (purgedIds.has(id)) {
        delete rejectedReuseLineage[id]
        draftsPruned = true
      }
    }
    if (draftsPruned) {
      await saveRejectedDraftsCache(true).catch(() => {
        for (const id of purgedIds) dirtyRejectedProjects.add(id)
        rejectedDraftsCacheDirty = true
      })
    }
    if (purgedIds.size) {
      const prevLen = queue.length
      queue = queue.filter((m) => !purgedIds.has(m.id))
      if (queue.length !== prevLen) {
        await Promise.resolve()
          .then(() => storage.set(queueKey, queue))
          .catch(() => {})
      }
      for (const id of purgedIds) provisionalProjects.delete(id)
    }
    if (emptyErr) throw emptyErr
    if (listErr) throw listErr
    return { snapshot: snapshot(), purgedCount, failedCount, remainingCount }
  }
  async function remember(agent: AgentKind) {
    preferredAgent = agent
    await Promise.resolve()
      .then(() => storage.set(preferredKey, agent))
      .catch(() => {})
  }
  async function createAndLink(v: Requests['workspace.createAndLink'][0]) {
    const repo = gitProjects.find((p) => p.id === v.gitProjectId)
    if (
      !repo ||
      !agents.includes(v.agent) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/.test(v.name) ||
      /\.\.|\/\.|\/\/|\.lock(?:\/|$)|[./]$/.test(v.name)
    )
      throw new Failure(400)
    const prompt = taskBrief(await detail(v.projectId, v.locale), v)
    const host = api.host
    const created =
      host.has('workspace.create') &&
      (await host
        .call('workspace.create', {
          projectId: repo.id,
          hostId: repo.hostId ?? undefined,
          name: v.name,
          agent: v.agent,
          prompt,
          open: true,
        })
        .catch(() => null))
    if (!created || !created.workspaceId) return { fallbackPrompt: prompt, degradedReason: 'unavailable' }
    await remember(v.agent)
    await work().catch(() => {})
    return {
      workspaceId: created.workspaceId,
      terminalId: created.terminalId,
      snapshot: await link(v.projectId, created.workspaceId, true),
    }
  }
  async function listTerminals({ projectId }: Requests['workspace.listTerminals'][0]) {
    const workspaceId = links[projectId],
      host = api.host
    if (!workspaceId || bindings.get(workspaceId)?.projectId !== projectId) return { terminals: [] }
    const result =
      host.has('terminal.list') && (await host.call('terminal.list', { workspaceId }).catch(() => null))
    if (result && result.terminals)
      return { terminals: result.terminals.map(({ id, title }) => ({ id, title })) }
    const ctx =
      host.has('workspace.readContext') && (await host.call('workspace.readContext').catch(() => null))
    return { terminals: ctx && ctx.workspaceId === workspaceId ? (ctx.terminals ?? []) : [] }
  }
  async function dispatch(v: Dispatch): Promise<Requests['agent.dispatch'][1]> {
    const d = await detail(v.projectId, v.locale)
    const prompt = taskBrief(d, v)
    const workspaceId = links[v.projectId],
      host = api.host
    const fallback = { ok: true, mode: 'copy' as const, prompt }
    if (v.mode === 'copy') return fallback
    if (v.mode === 'orca_bot') {
      const confirmOnlyPrompt = taskBrief(d, v, false, true)
      if (!workspaceId || bindings.get(workspaceId)?.projectId !== v.projectId) {
        return {
          ok: false,
          mode: 'orca_bot',
          prompt: confirmOnlyPrompt,
          degradedReason: 'no_workspace',
          bridgeMode: 'terminal_workspace_bridge',
        }
      }
      if (v.recoverTaskRunId) {
        const found = botStore.findRunById(v.recoverTaskRunId)
        if (!found || found.run.projectId !== v.projectId || found.run.workspaceId !== workspaceId) {
          return {
            ok: false,
            mode: 'orca_bot',
            prompt: confirmOnlyPrompt,
            degradedReason: 'run_not_found',
            bridgeMode: 'terminal_workspace_bridge',
          }
        }
        const inboxPath = found.run.inboxPath ?? `.thingweave/bot-inbox/${found.run.taskRunId}.json`
        const bridgePrompt = botBridgeBrief(found.run, inboxPath, v.locale, false)
        const agent = v.agent ?? preferredAgent
        if (!agents.includes(agent) || !host.has('agent.launch')) {
          return {
            ok: false,
            mode: 'orca_bot',
            prompt: bridgePrompt,
            taskRunId: found.run.taskRunId,
            requestKey: found.run.requestKey,
            degradedReason: 'launch_unavailable',
            bridgeMode: 'terminal_workspace_bridge',
            inboxPath,
          }
        }
        try {
          const launched = await host.call('agent.launch', { workspaceId, agent, prompt: bridgePrompt })
          await remember(agent)
          if (host.has('workspace.open')) await host.call('workspace.open', { workspaceId }).catch(() => {})
          if (host.has('terminal.focus'))
            await host.call('terminal.focus', { terminalId: launched.terminalId }).catch(() => {})
          const updatedRun: BotRunState = {
            ...found.run,
            bridgeStatus: 'sent_to_terminal',
            terminalId: launched.terminalId,
            updatedAt: new Date().toISOString(),
          }
          await botStore.upsertRun(updatedRun)
          notify()
          return {
            ok: true,
            mode: 'orca_bot',
            prompt: bridgePrompt,
            terminalId: launched.terminalId,
            taskRunId: updatedRun.taskRunId,
            requestKey: updatedRun.requestKey,
            deduplicated: false,
            bridgeMode: 'terminal_workspace_bridge',
            inboxPath,
          }
        } catch {
          return {
            ok: false,
            mode: 'orca_bot',
            prompt: bridgePrompt,
            taskRunId: found.run.taskRunId,
            requestKey: found.run.requestKey,
            degradedReason: 'launch_unavailable',
            bridgeMode: 'terminal_workspace_bridge',
            inboxPath,
          }
        }
      }
      const { terminals } = await listTerminals(v)
      const explicitTerminalId =
        v.terminalId?.trim() ||
        (v.targetSessionId && !v.targetSessionId.startsWith('workspace:') ? v.targetSessionId.trim() : '')
      const hasExplicitSession = Boolean(explicitTerminalId || v.targetSessionId?.trim())
      const preferredTerminal = hasExplicitSession
        ? explicitTerminalId
          ? terminals.find((t) => t.id === explicitTerminalId)
          : undefined
        : terminals.find((t) => /orca|bot|codex|claude|gemini|agent/i.test(t.title ?? '')) ?? terminals[0]
      const targetSessionId =
        v.targetSessionId?.trim() || explicitTerminalId || preferredTerminal?.id || `workspace:${workspaceId}`
      const scope: BotScope = { workspaceId, projectId: v.projectId, targetSessionId }
      const envelope = buildBotEnvelope({
        detail: d,
        task: v,
        workspaceId,
        targetSessionId,
        selectedLineKeys: v.selectedLineKeys,
      })
      const existing = botStore.findActiveByRequestKey(scope, envelope.requestKey)
      if (existing) {
        const inboxPath = existing.inboxPath ?? `.thingweave/bot-inbox/${existing.taskRunId}.json`
        return {
          ok: true,
          mode: 'orca_bot',
          prompt: botBridgeBrief(envelope, inboxPath, v.locale, false),
          terminalId: existing.terminalId,
          taskRunId: existing.taskRunId,
          requestKey: existing.requestKey,
          deduplicated: true,
          bridgeMode: 'terminal_workspace_bridge',
          inboxPath,
          envelope,
        }
      }
      const inboxFile = `${envelope.taskRunId}.json`
      const inboxPath = `.thingweave/bot-inbox/${inboxFile}`
      const inboxPayload = JSON.stringify(envelope, null, 2) + '\n'
      const written = await workspaceBotFile(workspaceInfo.get(workspaceId), 'bot-inbox', inboxFile, {
        write: inboxPayload,
      }).catch(() => false)
      if (!written) {
        // Cannot write the workspace envelope or read staged bot-runs back, so confirmation gating
        // cannot be supported here. Stop the controlled task instead of sending any auto-write brief.
        return {
          ok: false,
          mode: 'orca_bot',
          prompt: confirmOnlyPrompt,
          degradedReason:
            hasExplicitSession && !preferredTerminal
              ? 'target_session_unavailable'
              : 'inbox_write_unavailable',
          bridgeMode: 'terminal_workspace_bridge',
        }
      }
      const bridgePrompt = botBridgeBrief(envelope, inboxPath, v.locale, false)
      let sentToTerminal = false
      let terminalId: string | undefined
      if (preferredTerminal && host.has('terminal.sendText')) {
        const sent = await host
          .call('terminal.sendText', {
            terminalId: preferredTerminal.id,
            text: botBridgeBrief(envelope, inboxPath, v.locale, true),
            enter: true,
          })
          .catch(() => ({ accepted: false }))
        if (sent.accepted) {
          sentToTerminal = true
          terminalId = preferredTerminal.id
          if (host.has('terminal.focus'))
            await host.call('terminal.focus', { terminalId }).catch(() => {})
        }
      }
      const now = new Date().toISOString()
      const runState: BotRunState = {
        taskRunId: envelope.taskRunId,
        requestKey: envelope.requestKey,
        projectId: v.projectId,
        workspaceId,
        targetSessionId,
        recordRevision: d.revision,
        bomSnapshotSeq: d.seq,
        bomSnapshotHash: envelope.bomSnapshotHash,
        bridgeMode: 'terminal_workspace_bridge',
        bridgeStatus: sentToTerminal ? 'sent_to_terminal' : 'inbox_only_fallback',
        ...(terminalId ? { terminalId } : {}),
        inboxPath,
        status: 'pending',
        items: buildInitialItemSopProgress(d, v.locale, envelope.stlVerificationState),
        createdAt: now,
        updatedAt: now,
      }
      await botStore.upsertRun(runState)
      notify()
      return {
        ok: true,
        mode: 'orca_bot',
        prompt: bridgePrompt,
        ...(terminalId ? { terminalId } : {}),
        ...(sentToTerminal
          ? {}
          : {
              degradedReason:
                hasExplicitSession && !preferredTerminal ? 'target_session_unavailable' : 'no_active_terminal',
            }),
        taskRunId: envelope.taskRunId,
        requestKey: envelope.requestKey,
        deduplicated: false,
        bridgeMode: 'terminal_workspace_bridge',
        inboxPath,
        envelope,
      }
    }
    try {
      if (!workspaceId || bindings.get(workspaceId)?.projectId !== v.projectId) throw new Failure(404)
      let terminalId: string
      if (v.mode === 'launch') {
        const agent = v.agent ?? preferredAgent
        if (!agents.includes(agent) || !host.has('agent.launch')) throw new Failure(403)
        terminalId = (await host.call('agent.launch', { workspaceId, agent, prompt })).terminalId
        await remember(agent)
        if (host.has('workspace.open')) await host.call('workspace.open', { workspaceId }).catch(() => {})
      } else {
        if (
          !v.terminalId ||
          !host.has('terminal.sendText') ||
          !(await listTerminals(v)).terminals.some((t) => t.id === v.terminalId)
        )
          throw new Failure(403)
        terminalId = v.terminalId
        const sent = await host.call('terminal.sendText', {
          terminalId,
          text: taskBrief(d, v, true),
          enter: true,
        })
        if (!sent.accepted) throw new Failure(403)
      }
      if (host.has('terminal.focus')) await host.call('terminal.focus', { terminalId }).catch(() => {})
      return { ok: true, mode: v.mode, prompt, terminalId }
    } catch {
      return { ...fallback, degradedReason: 'unavailable' }
    }
  }
  async function botGetState(v: Requests['bot.getState'][0]): Promise<Requests['bot.getState'][1]> {
    const wsId = v.workspaceId !== undefined ? v.workspaceId : (links[v.projectId] ?? null)
    let runs = botStore.getRunsForProject(v.projectId, wsId, v.targetSessionId)
    if (wsId) {
      const ws = workspaceInfo.get(wsId)
      let mutated = false
      for (const run of runs) {
        if (run.status !== 'pending' && run.status !== 'running' && run.status !== 'pending_confirm') continue
        const raw = await workspaceBotFile(ws, 'bot-runs', `${run.taskRunId}.json`, { read: true }).catch(
          () => null,
        )
        if (typeof raw !== 'string') continue
        try {
          const parsed = JSON.parse(raw) as BotRunFileUpdate
          const updated = await botStore.applyRunFileUpdate(wsId, parsed)
          if (updated?.changed) mutated = true
        } catch {}
      }
      if (mutated) {
        runs = botStore.getRunsForProject(v.projectId, wsId, v.targetSessionId)
        notify()
      }
    }
    const isActionableProposal = (run: BotRunState) =>
      Boolean(
        run.proposal &&
          (run.proposal.status === 'pending_confirm' ||
            run.proposal.status === 'conflict' ||
            run.proposal.status === 'failed' ||
            run.proposal.status === 'applying'),
      )
    const activeRun =
      runs.find((r) => isActionableProposal(r)) ??
      runs.find((r) => r.status === 'running') ??
      runs.find((r) => r.status === 'pending') ??
      runs[0] ??
      null
    const hasActiveWork = runs.some(
      (r) => r.status === 'pending' || r.status === 'running' || r.proposal?.status === 'pending_confirm',
    )
    return { runs, activeRun, hasActiveWork }
  }
  async function botStageProposal(
    v: Requests['bot.stageProposal'][0],
  ): Promise<Requests['bot.stageProposal'][1]> {
    // Unconfirmed proposals are strictly staged in plugin storage; never mutate BOM or call localize_hardware_bom here.
    const staged = await botStore.stageProposal({
      taskRunId: v.taskRunId,
      scope: {
        workspaceId: v.workspaceId,
        projectId: v.projectId,
        targetSessionId: v.targetSessionId,
      },
      baseRecordRevision: v.baseRecordRevision,
      baseSnapshotSeq: v.baseSnapshotSeq,
      proposedMaterials: v.proposedMaterials,
      summary: v.summary,
      changes: v.changes,
      items: v.items,
      proposalId: v.proposalId,
    })
    if (!staged) throw new Failure(409)
    notify()
    return staged
  }
  async function botConfirmWriteback(
    v: Requests['bot.confirmWriteback'][0],
  ): Promise<Requests['bot.confirmWriteback'][1]> {
    requireWrite()
    const expectedScope: BotScope = {
      workspaceId: v.workspaceId,
      projectId: v.projectId,
      targetSessionId: v.targetSessionId,
    }
    const found = botStore.findProposal({
      proposalId: v.proposalId,
      taskRunId: v.taskRunId,
      scope: expectedScope,
    })
    if (found?.ambiguous) throw new Failure(409, 'proposal_stale')
    if (!found) throw new Failure(404, 'proposal_stale')
    const actualScope: BotScope = {
      workspaceId: found.proposal.workspaceId,
      projectId: found.proposal.projectId,
      targetSessionId: found.proposal.targetSessionId,
    }
    if (!sameScope(actualScope, expectedScope)) throw new Failure(403)
    if (v.taskRunId && found.run.taskRunId !== v.taskRunId) throw new Failure(409, 'proposal_stale')
    if (
      found.proposal.status !== 'pending_confirm' &&
      found.proposal.status !== 'conflict' &&
      found.proposal.status !== 'failed'
    ) {
      throw new Failure(409, 'proposal_stale')
    }
    const actualMaterialsHash =
      found.proposal.proposedMaterialsHash ?? computeBomSnapshotHash(found.proposal.proposedMaterials)
    if (v.expectedMaterialsHash && actualMaterialsHash !== v.expectedMaterialsHash) {
      throw new Failure(409, 'proposal_stale')
    }
    if (v.expectedBaseRevision !== undefined && found.proposal.baseRecordRevision !== v.expectedBaseRevision) {
      throw new Failure(409, 'proposal_stale')
    }
    if (
      v.expectedBaseSnapshotSeq !== undefined &&
      found.proposal.baseSnapshotSeq !== v.expectedBaseSnapshotSeq
    ) {
      throw new Failure(409, 'proposal_stale')
    }
    const taskRunId = found.run.taskRunId
    const mirrorRead = beginMirrorRead(v.projectId)
    let remote: Remote
    try {
      remote = await connected<Remote>(v.projectId, 'project_get')
    } catch (e) {
      endMirrorRead(mirrorRead)
      throw e
    }
    const remoteRevision = remote.project.record_revision
    const remoteSnapshotSeq = remote.latest_bom_snapshot?.snapshot_seq ?? null
    if (
      !v.rebaseToLatest &&
      (remoteRevision !== found.proposal.baseRecordRevision ||
        remoteSnapshotSeq !== found.proposal.baseSnapshotSeq)
    ) {
      if (mirrorRead) await refreshMirror(v.projectId, remote, undefined, mirrorRead.token)
      endMirrorRead(mirrorRead)
      const conflicted = (await botStore.updateProposal(v.proposalId, expectedScope, {
        taskRunId,
        status: 'conflict',
        conflictReason: `Remote revision ${remoteRevision} (snapshot ${remoteSnapshotSeq ?? 'none'}) differs from base revision ${found.proposal.baseRecordRevision} (snapshot ${found.proposal.baseSnapshotSeq ?? 'none'}).`,
        remoteRevision,
        remoteSnapshotSeq,
      }))!
      notify()
      return { status: 'conflict', proposal: conflicted }
    }
    endMirrorRead(mirrorRead)
    await botStore.updateProposal(v.proposalId, expectedScope, { taskRunId, status: 'applying' })
    const row = projects.find((p) => p.id === v.projectId)
    const req = remote.project.requirements
    const snapshotSeq = remoteSnapshotSeq ?? row?.latest_snapshot_seq ?? null
    const requestKey = `bot-wb-${taskRunId}-${found.proposal.proposalId}-${v.rebaseToLatest ? remoteRevision : found.proposal.baseRecordRevision}`
    try {
      const saved = snapshotSeq
        ? await connected<Saved>(v.projectId, 'project_get', { snapshot_seq: snapshotSeq })
        : null
      const preserved = preservedSnapshotInput(saved?.input)
      const fields: Fields = {
        ...blank,
        title: remote.project.title,
        purpose: req.purpose ?? '',
        ...assemblyFields(remote, row, preserved.solderless_only === true),
        budget: req.budget,
        qty:
          req.quantity ??
          (typeof preserved.quantity_multiplier === 'number' ? preserved.quantity_multiplier : null),
        materials: found.proposal.proposedMaterials,
      }
      mutationVersion++
      await calculate({ fields, locale: v.locale, requestKey }, true, v.projectId, preserved)
      await list()
      const updatedDetail = await detail(v.projectId, v.locale)
      const applied = (await botStore.updateProposal(v.proposalId, expectedScope, {
        taskRunId,
        status: 'applied',
        remoteRevision: updatedDetail.revision,
        remoteSnapshotSeq: updatedDetail.seq,
        runStatus: 'completed',
      }))!
      notify()
      return { status: 'applied', proposal: applied, snapshot: snapshot(), detail: updatedDetail }
    } catch (error) {
      const detailMessage = error instanceof Error ? error.message : 'Writeback failed'
      const failed = (await botStore.updateProposal(v.proposalId, expectedScope, {
        taskRunId,
        status: 'failed',
        errorDetail: detailMessage,
      }))!
      notify()
      return { status: 'failed', proposal: failed }
    }
  }
  async function botDismissProposal(
    v: Requests['bot.dismissProposal'][0],
  ): Promise<Requests['bot.dismissProposal'][1]> {
    const expectedScope: BotScope = {
      workspaceId: v.workspaceId,
      projectId: v.projectId,
      targetSessionId: v.targetSessionId,
    }
    const found = botStore.findProposal({
      proposalId: v.proposalId,
      taskRunId: v.taskRunId,
      scope: expectedScope,
    })
    if (found?.ambiguous) throw new Failure(409, 'proposal_stale')
    if (!found) throw new Failure(404, 'proposal_stale')
    const actualScope: BotScope = {
      workspaceId: found.proposal.workspaceId,
      projectId: found.proposal.projectId,
      targetSessionId: found.proposal.targetSessionId,
    }
    if (!sameScope(actualScope, expectedScope)) throw new Failure(403)
    if (v.taskRunId && found.run.taskRunId !== v.taskRunId) throw new Failure(409, 'proposal_stale')
    if (found.proposal.status === 'applied' || found.proposal.status === 'applying')
      throw new Failure(409, 'proposal_stale')
    const actualMaterialsHash =
      found.proposal.proposedMaterialsHash ?? computeBomSnapshotHash(found.proposal.proposedMaterials)
    if (v.expectedMaterialsHash && actualMaterialsHash !== v.expectedMaterialsHash) {
      throw new Failure(409, 'proposal_stale')
    }
    const dismissed = await botStore.updateProposal(v.proposalId, expectedScope, {
      taskRunId: found.run.taskRunId,
      status: 'dismissed',
      runStatus: 'completed',
    })
    if (!dismissed) throw new Failure(404)
    notify()
    return dismissed
  }
  async function syncToRepo({
    projectId,
    locale,
  }: Requests['bom.syncToRepo'][0]): Promise<Requests['bom.syncToRepo'][1]> {
    const hasPendingBomOrConflict =
      (sync.kind === 'conflict' && sync.id === projectId) ||
      queue.some(
        (entry) =>
          entry.id === projectId &&
          !entry.lineageOnly &&
          !entry.cleanupRejectedOnly &&
          (entry.patch.materials !== undefined || entry.conflict),
      ) ||
      Boolean(rejectedReuseDrafts[projectId]?.materials)
    if (hasPendingBomOrConflict) throw new Failure(409)
    const { fields, pendingReuseDraft } = await detail(projectId, locale)
    if (pendingReuseDraft?.materials) throw new Failure(409)
    const materials = fields.materials
    if (!materials.trim()) throw new Failure(400)
    const csv = bomCsv(materials),
      workspaceId = links[projectId]
    const written = await workspaceFile(workspaceInfo.get(workspaceId), csvPath, { write: csv }).catch(
      () => false,
    )
    const opened =
      written &&
      api.host.has('editor.open') &&
      !!(await api.host.call('editor.open', { workspaceId, path: csvPath }).catch(() => null))?.opened
    return { mode: written ? 'written' : 'fallback', opened, path: csvPath, csv }
  }
  async function open(id: string) {
    await work()
    const workspaceId = links[id]
    if (
      !projects.some((p) => p.id === id) ||
      !workspaces.some((w) => w.id === workspaceId) ||
      !api.host.has('workspace.open')
    )
      return false
    return (await api.host.call('workspace.open', { workspaceId })).opened
  }
  const publicLicenses = new Set<CommunityPublicLicensePolicy>(['cc_by_4_0', 'mit', 'cern_ohl_p_2'])
  function quoteCsvCell(value: string) {
    return /[",\r\n]|\\$/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
  }
  function communityBomToCsv(items: CommunityBomItem[], locale: Locale) {
    const header =
      locale === 'zh' ? '名称,数量,型号,采购状态,备注' : 'name,quantity,mpn,purchase,notes'
    const optionalLabel = locale === 'zh' ? '可选' : 'optional'
    const rows = items
      .filter((item) => item && (item.name_zh || item.name_en || item.mpn || item.role))
      .map((item) => {
        const rawName = (
          (locale === 'zh' ? item.name_zh || item.name_en : item.name_en || item.name_zh) || item.role
        )
          .replace(/[\r\n]+/g, ' ')
          .trim()
        const qty = Number.isFinite(item.qty) && item.qty > 0 ? Math.trunc(item.qty) : 1
        const sku = (item.mpn || item.part_id || '').replace(/[\r\n]+/g, ' ').trim()
        const purchase = item.required === false ? optionalLabel : ''
        const notes = (item.notes ?? '').trim()
        return [
          quoteCsvCell(rawName),
          String(qty),
          quoteCsvCell(sku),
          quoteCsvCell(purchase),
          quoteCsvCell(notes),
        ].join(',')
      })
    return rows.length ? [header, ...rows].join('\n') : ''
  }
  async function searchCommunity(
    v: Requests['community.search'][0],
  ): Promise<Requests['community.search'][1]> {
    if (!send) return { ok: false, error: 'unavailable' }
    const slug = v?.slug?.trim() ?? ''
    const query = v?.query?.trim() ?? ''
    if (query.length > 200) return { ok: false, error: 'invalid_query' }
    const params = new URLSearchParams()
    if (slug) params.set('slug', slug)
    else if (query) params.set('q', query)
    const qs = params.toString()
    const path = (qs ? `/api/solutions/public?${qs}` : '/api/solutions/public') as
      | '/api/solutions/public'
      | `/api/solutions/public?${string}`
    try {
      type PublicRes = {
        ok?: boolean
        query?: string
        total?: number
        solution?: CommunityPublicSolution
        solutions?: CommunityPublicSolution[]
      }
      const data = auth.view().session
        ? await auth
            .authorize((access) => send<PublicRes>(path, undefined, access))
            .catch(() => send<PublicRes>(path))
        : await send<PublicRes>(path)
      if (slug) {
        if (!data.solution) return { ok: false, error: 'not_found' }
        return { ok: true, query: slug, total: 1, solutions: [data.solution] }
      }
      const list = Array.isArray(data.solutions) ? data.solutions : []
      return {
        ok: true,
        query: typeof data.query === 'string' ? data.query : query,
        total: typeof data.total === 'number' ? data.total : list.length,
        solutions: list,
      }
    } catch (error) {
      if (error instanceof Failure) {
        if (error.status === 429 || error.message === 'RATE_LIMITED')
          return { ok: false, error: 'rate_limited' }
        if (error.status === 400 || error.message === 'INVALID_QUERY')
          return { ok: false, error: 'invalid_query' }
        if (error.status === 404 && error.message === 'SOLUTION_NOT_FOUND')
          return { ok: false, error: 'not_found' }
      }
      return { ok: false, error: 'unavailable' }
    }
  }
  async function reuseCommunity(
    v: Requests['community.reuse'][0],
  ): Promise<Requests['community.reuse'][1]> {
    if (!auth.view().session) return { ok: false, error: 'sign_in_required' }
    if (!auth.view().canWrite) return { ok: false, error: 'missing_project_write_scope' }
    const startSession = auth.view().session
    const sessionChanged = () => auth.view().session !== startSession
    const slug = v.slug.trim()
    if (!slug) return { ok: false, error: 'not_found' }
    const requestedRevision = v.revision.trim()
    const lookup = await searchCommunity({ slug })
    if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
    if (!lookup.ok) return { ok: false, error: lookup.error === 'not_found' ? 'not_found' : 'unavailable' }
    const sol = lookup.solutions[0]
    if (!sol) return { ok: false, error: 'not_found' }
    const authoritativeRevision = (sol.revision || '').trim()
    if (!authoritativeRevision) return { ok: false, error: 'unavailable' }
    if (requestedRevision && requestedRevision !== authoritativeRevision) {
      return {
        ok: false,
        error: 'revision_changed',
        requestedRevision,
        currentRevision: authoritativeRevision,
      }
    }
    const bomItems = Array.isArray(sol.bom_items) ? sol.bom_items : []
    const materials = communityBomToCsv(bomItems, v.locale)
    if (!materials) return { ok: false, error: 'empty_bom' }
    const authoritativeSlug = (sol.slug || slug).trim()
    const title = (
      (v.locale === 'zh' ? sol.title_zh || sol.title_en : sol.title_en || sol.title_zh) ||
      authoritativeSlug
    ).trim()
    const summary = (
      (v.locale === 'zh' ? sol.summary_zh || sol.summary_en : sol.summary_en || sol.summary_zh) ||
      ''
    ).trim()
    const defaultCountry = (sol.default_country || '').trim()
    const revTag = authoritativeRevision.startsWith('v') ? authoritativeRevision : `v${authoritativeRevision}`
    const safeTitle = (title || authoritativeSlug).slice(0, 96)
    const lineage =
      v.locale === 'zh'
        ? `复用自社区方案 ${authoritativeSlug}@${revTag}`
        : `Reused from community solution ${authoritativeSlug}@${revTag}`
    const purpose = summary ? `${lineage} — ${summary}`.slice(0, 480) : lineage
    const draftFields: Fields = {
      ...blank,
      title: safeTitle,
      purpose,
      country: defaultCountry,
      qty: 1,
      materials,
    }
    const lineageWire: CommunitySourceLineage = {
      slug: authoritativeSlug,
      revision: authoritativeRevision,
      revision_label: (sol.revision_label || authoritativeRevision).trim(),
      reused_at: new Date(now()).toISOString(),
    }
    let createdProjectId: string | null = null
    let reqCommittedRevision: number | null = null
    let bomAttempted = false
    let bomBaseRevision: number | null = null
    let bomCommitted = false
    const hasDefinitiveFailure = (id: string) =>
      queue.some((entry) => entry.id === id && !entry.lineageOnly && !entry.cleanupRejectedOnly && entry.rejected)
    function buildLocalFallbackDetail(id: string): Detail {
      const row = projects.find((p) => p.id === id)
      return {
        id,
        revision: Math.max(row?.record_revision ?? 1, bomBaseRevision ?? reqCommittedRevision ?? 1),
        seq: row?.latest_snapshot_seq ?? (bomCommitted ? 1 : null),
        incompleteDetail: true,
        fields: { ...draftFields },
        impact: [],
        history: [],
      }
    }
    async function persistCommunityLineageAndReturn(
      initialCreated: Detail,
    ): Promise<Requests['community.reuse'][1]> {
      if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
      let created = initialCreated
      let persistedInCloud = false
      if (
        created.workbench &&
        typeof created.workbench === 'object' &&
        'workbench_revision' in created.workbench &&
        created.capabilities?.save
      ) {
        const wb = created.workbench
        const saveWbRes = await saveWorkbenchInternal({
          projectId: created.id,
          snapshotSeq: created.seq,
          revision: created.revision,
          workbenchRevision: wb.workbench_revision,
          requestKey: v.requestKey + '-lineage',
          changes: [],
          extensions: {
            ...(wb.extensions ?? {}),
            community_source: lineageWire,
          },
        })
        if (!saveWbRes.ok) {
          api.log?.(
            `community.reuse lineage save deferred for ${created.id}: error=${saveWbRes.error} status=${saveWbRes.status ?? 'n/a'}`,
          )
          if (saveWbRes.status === 400) {
            unpersistedLineageNonRetryable.add(created.id)
          }
        } else {
          const savedWb = saveWbRes.data
          created = {
            ...created,
            workbench: savedWb.workbench,
          }
          const confirmed =
            savedWb.workbench &&
            typeof savedWb.workbench === 'object' &&
            'extensions' in savedWb.workbench &&
            savedWb.workbench.extensions &&
            typeof savedWb.workbench.extensions === 'object'
              ? parseCommunityLineage(
                  (savedWb.workbench.extensions as Record<string, unknown>).community_source,
                )
              : undefined
          if (
            confirmed &&
            confirmed.slug === authoritativeSlug &&
            confirmed.revision === authoritativeRevision
          ) {
            persistedInCloud = true
          } else {
            unpersistedLineageNonRetryable.add(created.id)
            api.log?.(
              `community.reuse lineage unconfirmed for ${created.id}: server did not persist community_source`,
            )
          }
        }
      }
      if (persistedInCloud) {
        unpersistedLineageNonRetryable.delete(created.id)
        if (created.id in communityLineage) {
          delete communityLineage[created.id]
          await saveLineageCache()
        }
      } else {
        communityLineage[created.id] = lineageWire
        await saveLineageCache()
      }
      const sourceLineage: CommunitySourceLineage = {
        ...lineageWire,
        persistence: persistedInCloud ? 'cloud' : 'local_unpersisted',
      }
      return {
        ok: true,
        detail: { ...created, sourceLineage },
        sourceSlug: authoritativeSlug,
        sourceRevision: authoritativeRevision,
        lineagePersisted: persistedInCloud,
      }
    }
    async function queuePendingBomAndReturn(
      baseDetail?: Detail | null,
      isConflict = false,
    ): Promise<Requests['community.reuse'][1]> {
      const prevSync = sync
      if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
      const id = baseDetail?.id ?? createdProjectId!
      clearedPendingReuse.delete(id)
      const row = projects.find((p) => p.id === id)
      const revision = bomAttempted
        ? (bomBaseRevision ?? baseDetail?.revision ?? row?.record_revision ?? 1)
        : (reqCommittedRevision ?? baseDetail?.revision ?? row?.record_revision ?? 1)
      const seq = null
      expiredProvisionalProjects.delete(id)
      provisionalProjects.set(id, Math.max(provisionalProjects.get(id) ?? 0, 6))
      if (!row) {
        const hasConfirmedReqs = reqCommittedRevision !== null && Boolean(baseDetail)
        projects.unshift({
          id,
          title: safeTitle,
          deleted_at: null,
          archived_at: null,
          updated_at: new Date(now()).toISOString(),
          record_revision: revision,
          shipping_country: hasConfirmedReqs ? (baseDetail?.fields.country || null) : null,
          budget: hasConfirmedReqs ? (baseDetail?.fields.budget ?? null) : null,
          quantity: hasConfirmedReqs ? (baseDetail?.fields.qty ?? 1) : 1,
          solderless_hint: hasConfirmedReqs ? Boolean(baseDetail?.fields.solderless) : false,
          latest_snapshot_seq: seq,
          keywords: materials.slice(0, 1500),
        })
      } else if (!row.keywords) {
        row.keywords = materials.slice(0, 1500)
      }
      const hasPendingReq = queue.some(
        (entry) =>
          entry.id === id &&
          !entry.lineageOnly &&
          !entry.cleanupRejectedOnly &&
          entry.discardLineageOnDrop &&
          entry.patch.materials === undefined,
      )
      const existingBom = queue.find((entry) => entry.id === id && entry.patch.materials !== undefined)
      const addedEntries: Pending[] = []
      if (reqCommittedRevision === null && !hasPendingReq) {
        const reqEntry: Pending = {
          id,
          revision: baseDetail?.revision ?? row?.record_revision ?? 1,
          previousTitle: baseDetail?.fields.title || safeTitle,
          seq: null,
          locale: v.locale,
          requestKey: v.requestKey + '-req',
          discardLineageOnDrop: true,
          communityLineage: lineageWire,
          ...(isConflict ? { conflict: true } : {}),
          patch: {
            purpose: draftFields.purpose,
            country: draftFields.country,
            qty: draftFields.qty,
            budget: draftFields.budget,
            solderless: draftFields.solderless,
          },
        }
        const bomIdx = existingBom ? queue.indexOf(existingBom) : -1
        if (bomIdx >= 0) queue.splice(bomIdx, 0, reqEntry)
        else queue.push(reqEntry)
        addedEntries.push(reqEntry)
      }
      const markedExistingBomConflict = Boolean(existingBom && isConflict && !existingBom.conflict)
      if (!existingBom) {
        const bomEntry: Pending = {
          id,
          revision,
          previousTitle: baseDetail?.fields.title || safeTitle,
          seq,
          locale: v.locale,
          requestKey: bomAttempted ? v.requestKey : v.requestKey + '-bom',
          discardLineageOnDrop: true,
          communityLineage: lineageWire,
          ...(isConflict ? { conflict: true } : {}),
          ...(bomAttempted
            ? {
                uncertainInitialBom: true,
                expectedEstimateInputs: {
                  country: draftFields.country || '',
                  qty: draftFields.qty ?? 1,
                  solderless: Boolean(draftFields.solderless),
                  budget: draftFields.budget ? { ...draftFields.budget } : null,
                },
              }
            : {}),
          patch: { materials },
        }
        queue.push(bomEntry)
        addedEntries.push(bomEntry)
      } else if (markedExistingBomConflict) {
        existingBom!.conflict = true
      }
      if (addedEntries.length || markedExistingBomConflict) {
        try {
          await storage.set(queueKey, queue)
        } catch {
          if (addedEntries.length) {
            const addedSet = new Set(addedEntries)
            queue = queue.filter((entry) => !addedSet.has(entry))
          }
          if (markedExistingBomConflict) {
            delete existingBom!.conflict
          }
          sync =
            prevSync.kind === 'conflict' &&
            prevSync.id === id &&
            !queue.some((entry) => entry.id === id && !entry.lineageOnly && !entry.cleanupRejectedOnly)
              ? { kind: 'idle' }
              : prevSync
          const hasExistingPendingBom = queue.some(
            (entry) =>
              entry.id === id &&
              !entry.lineageOnly &&
              !entry.cleanupRejectedOnly &&
              entry.patch.materials !== undefined,
          )
          if (hasExistingPendingBom || id in rejectedReuseDrafts) {
            communityLineage[id] = lineageWire
            await saveLineageCache()
          } else {
            delete communityLineage[id]
            provisionalProjects.delete(id)
          }
          await Promise.resolve()
            .then(() => cache())
            .catch(() => {})
          return { ok: false, error: 'unavailable' }
        }
      }
      communityLineage[id] = lineageWire
      if (isConflict) {
        sync = { kind: 'conflict', id }
      }
      await saveLineageCache()
      await Promise.resolve()
        .then(() => cache())
        .catch(() => {})
      await reconcile().catch(() => {})
      if (sync.kind !== 'conflict' && sync.kind !== 'revoked' && sync.kind !== 'error') {
        sync = {
          kind: 'offline',
          pendingCount: queue.filter(
            (entry) =>
              !entry.lineageOnly &&
              !entry.cleanupRejectedOnly &&
              projects.some((p) => p.id === entry.id),
          ).length,
        }
      }
      notify()
      const sourceLineage: CommunitySourceLineage = {
        ...lineageWire,
        persistence: 'local_unpersisted',
      }
      const pendingDetail: Detail = {
        id,
        revision,
        seq,
        pendingReuseBomCount: queue.filter(
          (entry) =>
            entry.id === id &&
            !entry.lineageOnly &&
            !entry.cleanupRejectedOnly &&
            typeof entry.patch.materials === 'string' &&
            entry.patch.materials.length > 0,
        ).length,
        ...(baseDetail?.capabilities ? { capabilities: baseDetail.capabilities } : {}),
        ...(baseDetail?.fields.materials === materials && baseDetail?.check
          ? { check: baseDetail.check }
          : {}),
        ...(baseDetail?.fields.materials === materials && baseDetail?.workbench
          ? { workbench: baseDetail.workbench }
          : {}),
        ...(baseDetail?.fields.materials === materials && baseDetail?.enclosure
          ? { enclosure: baseDetail.enclosure }
          : {}),
        impact: baseDetail?.fields.materials === materials ? (baseDetail?.impact ?? []) : [],
        history: baseDetail?.fields.materials === materials ? (baseDetail?.history ?? []) : [],
        fields: {
          ...draftFields,
          ...(baseDetail?.fields.title ? { title: baseDetail.fields.title } : {}),
        },
        sourceLineage,
      }
      return {
        ok: true,
        detail: pendingDetail,
        sourceSlug: authoritativeSlug,
        sourceRevision: authoritativeRevision,
        lineagePersisted: false,
        bomPendingSync: true,
      }
    }
    try {
      const created = await create(
        {
          fields: draftFields,
          locale: v.locale,
          requestKey: v.requestKey,
        },
        {
          communityLineage: lineageWire,
          onCreated: (id) => {
            createdProjectId = id
          },
          onReqCommitted: (revision) => {
            reqCommittedRevision = revision
          },
          onBomAttempt: (baseRevision) => {
            bomAttempted = true
            bomBaseRevision = baseRevision
          },
          onBomCommitted: () => {
            bomCommitted = true
          },
        },
      )
      if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
      const pendingForProject = queue.some(
        (entry) => entry.id === created.id && !entry.lineageOnly && !entry.cleanupRejectedOnly,
      )
      if (hasDefinitiveFailure(created.id)) {
        await migrateDeferredReuseRejection(created.id)
        sync = { kind: 'error' }
        notify()
        const fetched = await detail(created.id, v.locale).catch(
          (): Detail => ({
            ...buildLocalFallbackDetail(created.id),
            fields: { ...blank, title: safeTitle },
            ...(created.id in rejectedReuseDrafts
              ? { rejectedReuseDraft: { ...rejectedReuseDrafts[created.id] } }
              : {}),
            sourceLineage:
              created.id in communityLineage
                ? { ...communityLineage[created.id], persistence: 'local_unpersisted' }
                : { ...lineageWire, persistence: 'local_unpersisted' },
          }),
        )
        if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
        return {
          ok: true,
          detail: fetched,
          sourceSlug: authoritativeSlug,
          sourceRevision: authoritativeRevision,
          lineagePersisted: false,
        }
      }
      const detailHasCommittedBom = created.seq !== null && created.fields.materials === materials
      const bomPersisted = !pendingForProject && (bomCommitted || detailHasCommittedBom)
      if (!bomPersisted) {
        const hasConflict =
          (sync.kind === 'conflict' && sync.id === created.id) ||
          queue.some((entry) => entry.id === created.id && entry.conflict)
        return await queuePendingBomAndReturn(created, hasConflict)
      }
      if (bomCommitted && created.seq === null) {
        return await persistCommunityLineageAndReturn({
          ...buildLocalFallbackDetail(created.id),
          ...(created.capabilities ? { capabilities: created.capabilities } : {}),
          ...(created.workbench ? { workbench: created.workbench } : {}),
        })
      }
      return await persistCommunityLineageAndReturn(created)
    } catch (error) {
      if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
      if (createdProjectId && bomCommitted) {
        const fetched = await detail(createdProjectId, v.locale).catch(() => null)
        if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
        const usableFetched =
          fetched && fetched.seq !== null
            ? fetched
            : {
                ...buildLocalFallbackDetail(createdProjectId),
                ...(fetched?.capabilities ? { capabilities: fetched.capabilities } : {}),
                ...(fetched?.workbench ? { workbench: fetched.workbench } : {}),
              }
        return await persistCommunityLineageAndReturn(usableFetched)
      }
      if (error instanceof Failure && error.message === 'missing_project_write_scope') {
        if (createdProjectId && !bomCommitted) {
          const fetched = await detail(createdProjectId, v.locale).catch(() => null)
          if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
          if (
            fetched ||
            queue.some(
              (entry) =>
                entry.id === createdProjectId && !entry.lineageOnly && !entry.cleanupRejectedOnly,
            )
          ) {
            return await queuePendingBomAndReturn(fetched)
          }
        }
        return { ok: false, error: 'missing_project_write_scope' }
      }
      if (createdProjectId && !bomCommitted && createdProjectId in rejectedReuseDrafts) {
        const fetched = await detail(createdProjectId, v.locale).catch(
          (): Detail => {
            const draft = rejectedReuseDrafts[createdProjectId!]
            const reqRejected = Object.keys(draft).some((k) => k !== 'materials')
            return {
              ...buildLocalFallbackDetail(createdProjectId!),
              fields: reqRejected ? { ...blank, title: safeTitle } : { ...draftFields, materials: '' },
              rejectedReuseDraft: { ...draft },
              sourceLineage:
                createdProjectId! in communityLineage
                  ? { ...communityLineage[createdProjectId!], persistence: 'local_unpersisted' }
                  : { ...lineageWire, persistence: 'local_unpersisted' },
            }
          },
        )
        if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
        return {
          ok: true,
          detail: fetched,
          sourceSlug: authoritativeSlug,
          sourceRevision: authoritativeRevision,
          lineagePersisted: false,
        }
      }
      if (createdProjectId && hasDefinitiveFailure(createdProjectId)) {
        await migrateDeferredReuseRejection(createdProjectId)
        sync = { kind: 'error' }
        notify()
        const fetched = await detail(createdProjectId, v.locale).catch(
          (): Detail => ({
            ...buildLocalFallbackDetail(createdProjectId!),
            fields: { ...blank, title: safeTitle },
            ...(createdProjectId! in rejectedReuseDrafts
              ? { rejectedReuseDraft: { ...rejectedReuseDrafts[createdProjectId!] } }
              : {}),
            sourceLineage:
              createdProjectId! in communityLineage
                ? { ...communityLineage[createdProjectId!], persistence: 'local_unpersisted' }
                : { ...lineageWire, persistence: 'local_unpersisted' },
          }),
        )
        if (sessionChanged()) return { ok: false, error: 'sign_in_required' }
        return {
          ok: true,
          detail: fetched,
          sourceSlug: authoritativeSlug,
          sourceRevision: authoritativeRevision,
          lineagePersisted: false,
        }
      }
      if (
        createdProjectId &&
        (!(
          error instanceof Failure &&
          !readPhaseErrors.has(error) &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 409 &&
          error.status !== 429
        ) ||
          queue.some(
            (entry) =>
              entry.id === createdProjectId && !entry.lineageOnly && !entry.cleanupRejectedOnly,
          ))
      ) {
        const fetched = await detail(createdProjectId, v.locale).catch(() => null)
        const pendingForFetched = queue.some(
          (entry) =>
            entry.id === createdProjectId && !entry.lineageOnly && !entry.cleanupRejectedOnly,
        )
        const expectedBaselineRevision = bomBaseRevision ?? reqCommittedRevision ?? 1
        if (
          !(error instanceof Failure && error.status === 409) &&
          bomAttempted &&
          !pendingForFetched &&
          fetched &&
          fetched.seq === 1 &&
          fetched.revision === expectedBaselineRevision &&
          fetched.fields.materials === materials
        ) {
          const remote = await latestProject(createdProjectId).catch(() => null)
          const snapInput = remote?.latest_snapshot?.input as Record<string, unknown> | undefined
          const remoteMaterials =
            remote?.latest_snapshot?.input?.pasted_bom ??
            (remote?.latest_snapshot?.input?.items?.length
              ? bomCsv(remote.latest_snapshot.input.items)
              : undefined)
          const snapCountry = typeof snapInput?.shipping_country === 'string' ? snapInput.shipping_country : ''
          const snapQty = typeof snapInput?.quantity_multiplier === 'number' ? snapInput.quantity_multiplier : 1
          const snapMatches = Boolean(
            remote &&
              remote.latest_bom_snapshot?.snapshot_seq === 1 &&
              remote.project.record_revision === expectedBaselineRevision &&
              remoteMaterials === materials &&
              (typeof snapInput?.request_key !== 'string' || snapInput.request_key === v.requestKey) &&
              snapCountry === (draftFields.country || '') &&
              snapQty === (draftFields.qty ?? 1) &&
              Boolean(snapInput?.solderless_only) === Boolean(draftFields.solderless) &&
              (snapInput?.budget_amount ?? null) === (draftFields.budget?.amount ?? null) &&
              (snapInput?.budget_currency ?? null) === (draftFields.budget?.currency ?? null) &&
              Boolean(snapInput?.require_complete_device) === false,
          )
          if (snapMatches) {
            return await persistCommunityLineageAndReturn(fetched)
          }
          return await queuePendingBomAndReturn(fetched)
        }
        if (error instanceof Failure && error.status === 409) {
          return await queuePendingBomAndReturn(fetched, true)
        }
        return await queuePendingBomAndReturn(fetched)
      }
      return { ok: false, error: 'unavailable' }
    }
  }
  async function getCommunityPublishStatus(
    v: Requests['community.publishStatus'][0],
  ): Promise<Requests['community.publishStatus'][1]> {
    if (!auth.view().session) return { ok: false, error: 'sign_in_required' }
    if (!send) return { ok: false, error: 'unavailable' }
    const projectId = v.projectId.trim()
    if (!projectId) return { ok: false, error: 'unavailable' }
    const qs = new URLSearchParams({ project_id: projectId }).toString()
    const path = `/api/solutions/candidates?${qs}` as `/api/solutions/candidates?${string}`
    try {
      const data = await auth.authorize((access) =>
        send<{ candidates?: CommunityCandidateSummary[] }>(path, undefined, access),
      )
      const candidates = Array.isArray(data.candidates) ? data.candidates : []
      let receipts: CommunityPublishReceipt[] = []
      const targetSolutionId = v.solutionId?.trim() || candidates[0]?.solution_id || ''
      if (targetSolutionId) {
        const receiptQs = new URLSearchParams({
          project_id: projectId,
          solution_id: targetSolutionId,
        }).toString()
        const receiptPath =
          `/api/solutions/candidates/publish?${receiptQs}` as `/api/solutions/candidates/publish?${string}`
        const receiptData = await auth
          .authorize((access) => send<{ receipts?: CommunityPublishReceipt[] }>(receiptPath, undefined, access))
          .catch(() => null)
        if (receiptData && Array.isArray(receiptData.receipts)) {
          receipts = receiptData.receipts
        }
      }
      return { ok: true, candidates, receipts }
    } catch (error) {
      if (error instanceof Failure) {
        if (
          error.status === 401 ||
          error.message === 'unauthenticated' ||
          error.message === 'invalid_origin'
        ) {
          return { ok: false, error: 'web_auth_required' }
        }
      }
      return { ok: false, error: 'unavailable' }
    }
  }
  async function requestCommunityPublish(
    v: Requests['community.publishRequest'][0],
  ): Promise<Requests['community.publishRequest'][1]> {
    if (!auth.view().session) return { ok: false, error: 'sign_in_required' }
    if (!v.explicitPublicConsent || !v.licenseAcknowledged || !v.unverifiedNoticeAcknowledged) {
      return { ok: false, error: 'consent_required' }
    }
    if (!publicLicenses.has(v.licensePolicy)) {
      return { ok: false, error: 'license_not_eligible' }
    }
    const reviewedSha = v.reviewedProjectionSha256?.trim() ?? ''
    if (!reviewedSha) {
      return { ok: false, error: 'projection_changed' }
    }
    if (!send) return { ok: false, error: 'unavailable' }
    const displayName = v.anonymous
      ? 'ThingWeave Community Member'
      : v.authorDisplayName?.trim() || undefined
    try {
      const data = await auth.authorize((access) =>
        send<{
          ok?: boolean
          publish_request?: {
            solution_id: string
            revision: string
            slug: string
            community_publish_state: 'pending_public_review'
            request: {
              request_id: string
              author_display_name: string
              license_spdx: string
            }
          }
        }>(
          '/api/solutions/candidates/publish',
          {
            action: 'request_public_review',
            project_id: v.projectId,
            solution_id: v.solutionId,
            revision: v.revision,
            reviewed_projection_sha256: reviewedSha,
            license_policy: v.licensePolicy,
            explicit_public_consent: true,
            license_acknowledged: true,
            unverified_notice_acknowledged: true,
            ...(displayName ? { author_display_name: displayName } : {}),
            ...(v.reason?.trim() ? { reason: v.reason.trim() } : {}),
          },
          access,
        ),
      )
      const req = data.publish_request
      if (!req) return { ok: false, error: 'unavailable' }
      return {
        ok: true,
        solutionId: req.solution_id,
        revision: req.revision,
        slug: req.slug,
        communityPublishState: 'pending_public_review',
        requestId: req.request.request_id,
        authorDisplayName: req.request.author_display_name,
        licenseSpdx: req.request.license_spdx,
      }
    } catch (error) {
      if (error instanceof Failure) {
        switch (error.message) {
          case 'PUBLIC_CONSENT_REQUIRED':
          case 'LICENSE_ACK_REQUIRED':
          case 'UNVERIFIED_NOTICE_ACK_REQUIRED':
            return { ok: false, error: 'consent_required' }
          case 'LICENSE_NOT_PUBLIC_ELIGIBLE':
            return { ok: false, error: 'license_not_eligible' }
          case 'INVALID_AUTHOR_DISPLAY_NAME':
            return { ok: false, error: 'invalid_author_name' }
          case 'PROJECTION_CHANGED_RE_REVIEW_REQUIRED':
            return { ok: false, error: 'projection_changed' }
          case 'CANDIDATE_ALREADY_PUBLISHED':
            return { ok: false, error: 'already_published' }
          case 'CANDIDATE_ARCHIVED':
            return { ok: false, error: 'archived' }
          case 'CANDIDATE_NOT_FOUND':
            return { ok: false, error: 'not_found' }
          case 'unauthenticated':
          case 'invalid_origin':
            return { ok: false, error: 'web_auth_required' }
          default:
            if (error.status === 401) return { ok: false, error: 'web_auth_required' }
            if (error.status === 404) return { ok: false, error: 'not_found' }
        }
      }
      return { ok: false, error: 'unavailable' }
    }
  }
  async function unpublishCommunity(
    v: Requests['community.unpublish'][0],
  ): Promise<Requests['community.unpublish'][1]> {
    if (!auth.view().session) return { ok: false, error: 'sign_in_required' }
    if (!send) return { ok: false, error: 'unavailable' }
    try {
      const data = await auth.authorize((access) =>
        send<{
          ok?: boolean
          unpublish?: {
            solution_id: string
            revision: string
            community_publish_state: 'withdrawn'
            receipt?: { receipt_id?: string } | null
          }
        }>(
          '/api/solutions/candidates/unpublish',
          {
            project_id: v.projectId,
            solution_id: v.solutionId,
            ...(v.revision ? { revision: v.revision } : {}),
            ...(v.reason?.trim() ? { reason: v.reason.trim() } : {}),
          },
          access,
        ),
      )
      const res = data.unpublish
      if (!res) return { ok: false, error: 'unavailable' }
      return {
        ok: true,
        solutionId: res.solution_id,
        revision: res.revision,
        communityPublishState: 'withdrawn',
        receiptId: res.receipt?.receipt_id ?? null,
      }
    } catch (error) {
      if (error instanceof Failure) {
        switch (error.message) {
          case 'SOLUTION_ALREADY_WITHDRAWN':
          case 'SOLUTION_ALREADY_ARCHIVED':
            return { ok: false, error: 'already_withdrawn' }
          case 'UNPUBLISH_NOT_AUTHORIZED':
            return { ok: false, error: 'not_authorized' }
          case 'CANDIDATE_NOT_FOUND':
            return { ok: false, error: 'not_found' }
          case 'unauthenticated':
          case 'invalid_origin':
            return { ok: false, error: 'web_auth_required' }
          default:
            if (error.status === 401) return { ok: false, error: 'web_auth_required' }
            if (error.status === 403) return { ok: false, error: 'not_authorized' }
            if (error.status === 404) return { ok: false, error: 'not_found' }
        }
      }
      return { ok: false, error: 'unavailable' }
    }
  }
  return {
    init,
    bindings,
    storageChanged,
    workspaceChanged,
    createAndLink,
    dispatch,
    botGetState,
    botStageProposal,
    botConfirmWriteback,
    botDismissProposal,
    syncToRepo,
    listTerminals,
    moveToTrash,
    restore,
    purge,
    emptyTrash,
    rename: renameProject,
    setLocale,
    snapshot,
    notify,
    refresh,
    flush,
    clear,
    patch,
    saveWorkbench,
    analyze,
    detail,
    history,
    claim,
    quick,
    create,
    resolve,
    discardRejectedDraft,
    archive,
    link,
    open,
    searchCommunity,
    reuseCommunity,
    getCommunityPublishStatus,
    requestCommunityPublish,
    unpublishCommunity,
    fail,
    checkForUpdate,
    probePublicCapabilities,
    dismissUpdate,
    hydrateAuth,
    retryAuth,
    close,
  }
}
