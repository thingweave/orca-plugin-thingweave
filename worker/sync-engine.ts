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
  lineageKey = storageKey('studio.communityLineage.v1')
type LineageCache = { session: string; byProject: Record<string, CommunitySourceLineage> }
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
function parseLineageCache(raw: unknown, session: string | null | undefined): Record<string, CommunitySourceLineage> {
  if (!session || !raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const rec = raw as Record<string, unknown>
  if (rec.session !== session || !rec.byProject || typeof rec.byProject !== 'object') return {}
  const out: Record<string, CommunitySourceLineage> = {}
  for (const [id, entry] of Object.entries(rec.byProject as Record<string, unknown>)) {
    const parsed = parseCommunityLineage(entry)
    if (parsed) out[id] = parsed
  }
  return out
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
type Pending = Mutation & { rejected?: boolean }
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
    communityLineage: Record<string, CommunitySourceLineage> = {}
  const saveLineageCache = () => {
    const session = auth.view().session
    if (!session) return Promise.resolve()
    const payload: LineageCache = { session, byProject: communityLineage }
    return Promise.resolve(storage.set(lineageKey, payload)).catch(() => {})
  }
  function extractSourceLineage(remote: Remote, id: string): CommunitySourceLineage | undefined {
    const wbExt =
      remote.workbench &&
      typeof remote.workbench === 'object' &&
      'workbench_revision' in remote.workbench &&
      remote.workbench.extensions &&
      typeof remote.workbench.extensions === 'object'
        ? (remote.workbench.extensions as Record<string, unknown>).community_source
        : undefined
    const cloud =
      parseCommunityLineage(remote.project.community_source) ??
      parseCommunityLineage(remote.project.source_solution) ??
      parseCommunityLineage(remote.project.lineage) ??
      parseCommunityLineage(remote.project.requirements.community_source) ??
      parseCommunityLineage(remote.project.requirements.source_solution) ??
      parseCommunityLineage(remote.project.requirements.lineage) ??
      parseCommunityLineage(wbExt)
    if (cloud) {
      if (id in communityLineage) {
        delete communityLineage[id]
        void saveLineageCache()
      }
      return { ...cloud, persistence: 'cloud' }
    }
    const local = communityLineage[id]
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
        await Promise.resolve(storage.set(updateKey, next)).catch(() => {})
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
    await Promise.resolve(storage.set(updateKey, next)).catch(() => {})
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
      communityLineage = parseLineageCache(await storage.get(lineageKey), auth.view().session)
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
        ? projects.map((p) => ({ ...p, workspace: links[p.id], pending: queue.some((m) => m.id === p.id) }))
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
    communityLineage = parseLineageCache(await storage.get(lineageKey), auth.view().session)
    queue = ((await storage.get(queueKey)) as Pending[]) ?? []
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
    last = 0
    sync = { kind: 'idle' }
    openId = undefined
    await botStore.clearAll()
    await reconcile()
    await storage.delete(cacheKey)
    await storage.delete(lineageKey)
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
    projects = rows.map((row) => ({
      ...row,
      keywords: projects.find((p) => p.id === row.id)?.keywords ?? '',
    }))
    for (const id of Object.keys(connections))
      if (!projects.some((p) => p.id === id && !p.deleted_at)) delete connections[id]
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
  async function saveWorkbench(v: Requests['workbench.save'][0]): Promise<Requests['workbench.save'][1]> {
    if (!auth.view().canWrite) return { error: 'missing_project_write_scope' }
    if (!(await capabilities())?.save) return { error: 'unavailable' }
    try {
      return await connected(v.projectId, 'workbench_save', {
        project_id: v.projectId,
        expected_snapshot_seq: v.snapshotSeq,
        expected_version: v.revision,
        expected_workbench_revision: v.workbenchRevision,
        request_key: v.requestKey,
        changes: v.changes,
        extensions: v.extensions,
      })
    } catch (error) {
      if (error instanceof Failure) {
        if (error.status === 409) return { error: 'conflict' }
        if (error.status === 429) return { error: 'limit' }
        if (error.message === 'missing_project_write_scope') return { error: error.message }
      }
      return { error: 'unavailable' }
    }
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
  async function latestProject(id: string) {
    try {
      return await connected<Remote>(id, 'project_get', { include_latest_snapshot: true })
    } catch (e) {
      if (!(e instanceof Failure && e.status === 400)) throw e
      return connected<Remote>(id, 'project_get')
    }
  }
  async function detail(id: string, locale: Locale, snapshotSeq?: number): Promise<Detail> {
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
      return {
        id,
        enclosure: saved?.input?.enclosure_constraints
          ? JSON.stringify(saved.input.enclosure_constraints)
          : undefined,
        revision: project.record_revision,
        seq,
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
  async function write(m: Mutation) {
    const { id, patch, revision, requestKey, locale } = m
    const remote = await connected<Remote>(id, 'project_get'),
      req = remote.project.requirements
    if (patch.materials !== undefined) {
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
      const conditions = (await capabilities())?.conditionalBom
        ? { expected_version: revision, expected_snapshot_seq: m.seq }
        : undefined
      await calculate({ fields, locale, requestKey }, true, id, conditions)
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
        const current = await connected<Remote>(id, 'project_get')
        if (current.project.title !== m.previousTitle) throw new Failure(409)
        await connected(id, 'project_rename', { title: patch.title })
      }
    }
    if (Object.keys(patch).some((key) => key !== 'title')) {
      if (patch.country !== undefined || patch.solderless !== undefined)
        req.studio_preferences = {
          ...preferences(remote.project),
          ...(patch.country !== undefined ? { shipping_country: patch.country || null } : {}),
          ...(patch.solderless !== undefined ? { solderless_only: patch.solderless } : {}),
        }
      if (patch.budget !== undefined) req.budget = patch.budget
      if (patch.purpose !== undefined) req.purpose = patch.purpose || null
      if (patch.qty !== undefined) req.quantity = patch.qty
      await connected(id, 'requirements_submit', {
        requirements: req,
        expected_version: revision,
        request_key: requestKey,
      })
    }
    await refreshMirror(id)
  }
  function fail(e: unknown, id?: string) {
    if (e instanceof Failure && e.message === 'connection_revoked_rebind_blocked') sync = { kind: 'revoked' }
    else if (id && e instanceof Failure && e.status === 409) sync = { kind: 'conflict', id }
    else if (e instanceof Failure && (e.status === 429 || e.status >= 500))
      sync = {
        kind: 'offline',
        pendingCount: queue.filter((m) => projects.some((p) => p.id === m.id)).length,
      }
    else sync = { kind: 'error' }
  }
  let flushInFlight: Promise<Snapshot> | undefined
  async function runFlush() {
    if (!auth.view().canWrite || sync.kind === 'conflict') return snapshot()
    let wroteAny = false
    while (true) {
      const m = queue.find((entry) => projects.some((p) => p.id === entry.id && !p.deleted_at))
      if (!m) break
      wroteAny = true
      try {
        mutationVersion++
        sync = { kind: 'syncing' }
        await write(m)
        mutationVersion++
        queue = queue.filter((other) => other !== m)
        const baseline = afterWrite(m)
        for (const entry of queue) if (entry.id === m.id) Object.assign(entry, baseline)
        await storage.set(queueKey, queue)
      } catch (e) {
        if (e instanceof Failure && e.status === 400) {
          m.rejected = true
          await storage.set(queueKey, queue)
        }
        fail(e, m.id)
        return snapshot()
      }
    }
    sync = { kind: 'idle' }
    if (wroteAny) await list()
    return snapshot()
  }
  function flush(): Promise<Snapshot> {
    if (flushInFlight) {
      return flushInFlight.then(() => {
        const hasPending = queue.some((entry) => projects.some((p) => p.id === entry.id && !p.deleted_at))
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
    if (!queue.some((entry) => entry.requestKey === m.requestKey)) {
      if (m.patch.title !== undefined && (m.patch.title.trim().length < 2 || m.patch.title.length > 100))
        throw new Failure(400)
      if (m.patch.materials !== undefined && (!m.patch.materials.trim() || m.patch.materials.length > 16000))
        throw new Failure(400)
      mutationVersion++
      const projectQueue = queue.filter((entry) => entry.id === m.id)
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
        tail.patch.materials === undefined &&
        m.patch.materials === undefined
      )
        Object.assign(tail.patch, m.patch)
      else queue.push(structuredClone(m))
      await storage.set(queueKey, queue)
    }
    return flush()
  }
  async function resolve(id: string, keep: boolean) {
    requireWrite()
    if (sync.kind !== 'conflict' || sync.id !== id) throw new Failure(409)
    mutationVersion++
    if (keep) {
      const pending = queue.filter((m) => m.id === id)
      const cloud = await detail(id, pending[0].locale)
      for (const entry of pending)
        Object.assign(entry, {
          revision: cloud.revision,
          seq: cloud.seq,
          previousTitle: cloud.fields.title,
          requestKey: crypto.randomUUID(),
        })
    } else queue = queue.filter((m) => m.id !== id)
    await storage.set(queueKey, queue)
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
      last = now()
      if (sync.kind !== 'conflict' && !queue.length && mutationVersion === startMutationVersion) {
        sync = { kind: 'idle' }
      }
      notify()
      if (login && guest?.result && auth.view().canWrite) {
        openId = (await claim()).id
        if (sync.kind !== 'idle') return snapshot()
      }
      return queue.length ? await flush() : snapshot()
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
  async function create(draft: Draft) {
    requireWrite()
    mutationVersion++
    const { fields, requestKey, locale } = draft
    const { project_id: id, connection_id } = await call<{ project_id: string; connection_id: string }>(
      'project_create',
      { title: fields.title, request_key: requestKey },
    )
    connections[id] = connection_id
    await list()
    const project = await detail(id, locale)
    const m = {
      id,
      revision: project.revision,
      previousTitle: fields.title,
      seq: null,
      locale,
      requestKey: requestKey + '-req',
    }
    await patch({
      ...m,
      patch: {
        purpose: fields.purpose,
        country: fields.country,
        qty: fields.qty,
        budget: fields.budget,
        solderless: fields.solderless,
      },
    })
    if (fields.materials && sync.kind === 'idle') await calculate(draft, true, id)
    return detail(id, locale)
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
    if (queue.some((m) => m.id === id)) throw new Failure(409)
    const unboundWorkspaceId = links[id] ?? null
    const result = await call<{ deleted_at: string; purge_after: string }>('project_delete', {
      project_id: id,
    })
    mutationVersion++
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
    mutationVersion++
    await list()
    return snapshot()
  }
  async function emptyTrash({ confirm }: Requests['projects.emptyTrash'][0]) {
    requireWrite()
    if (confirm !== true || !send) throw new Failure(400)
    let purgedCount = 0,
      failedCount = 0,
      remainingCount = 0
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
    mutationVersion++
    await list()
    return { snapshot: snapshot(), purgedCount, failedCount, remainingCount }
  }
  async function remember(agent: AgentKind) {
    preferredAgent = agent
    await Promise.resolve(storage.set(preferredKey, agent)).catch(() => {})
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
    const { fields } = await detail(projectId, locale)
    if (!fields.materials.trim()) throw new Failure(400)
    const csv = bomCsv(fields.materials),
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
    const slug = v.slug.trim()
    if (!slug) return { ok: false, error: 'not_found' }
    const requestedRevision = v.revision.trim()
    const lookup = await searchCommunity({ slug })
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
    try {
      let created = await create({
        fields: {
          ...blank,
          title: safeTitle,
          purpose,
          country: defaultCountry,
          qty: 1,
          materials,
        },
        locale: v.locale,
        requestKey: v.requestKey,
      })
      const pendingForProject = queue.some((entry) => entry.id === created.id)
      const bomPersisted =
        sync.kind === 'idle' &&
        !pendingForProject &&
        (created.seq !== null || Boolean(created.fields.materials.trim()))
      if (!bomPersisted) {
        if (
          pendingForProject &&
          !queue.some((entry) => entry.id === created.id && entry.patch.materials !== undefined)
        ) {
          queue.push({
            id: created.id,
            revision: created.revision,
            previousTitle: created.fields.title,
            seq: created.seq,
            locale: v.locale,
            requestKey: v.requestKey + '-bom',
            patch: { materials },
          })
          await storage.set(queueKey, queue)
          if (sync.kind === 'offline') {
            sync = {
              kind: 'offline',
              pendingCount: queue.filter((entry) => projects.some((p) => p.id === entry.id)).length,
            }
          }
          notify()
        }
        return { ok: false, error: 'unavailable' }
      }
      const lineageWire: CommunitySourceLineage = {
        slug: authoritativeSlug,
        revision: authoritativeRevision,
        revision_label: (sol.revision_label || authoritativeRevision).trim(),
        reused_at: new Date(now()).toISOString(),
      }
      let persistedInCloud = false
      if (
        created.workbench &&
        typeof created.workbench === 'object' &&
        'workbench_revision' in created.workbench &&
        created.capabilities?.save
      ) {
        const wb = created.workbench
        const savedWb = await saveWorkbench({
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
        }).catch(() => null)
        const confirmed =
          savedWb &&
          'workbench' in savedWb &&
          savedWb.workbench &&
          typeof savedWb.workbench === 'object' &&
          'extensions' in savedWb.workbench &&
          savedWb.workbench.extensions &&
          typeof savedWb.workbench.extensions === 'object'
            ? parseCommunityLineage(
                (savedWb.workbench.extensions as Record<string, unknown>).community_source,
              )
            : undefined
        if (savedWb && 'workbench' in savedWb) {
          created = {
            ...created,
            workbench: savedWb.workbench,
          }
        }
        if (confirmed && confirmed.slug === authoritativeSlug && confirmed.revision === authoritativeRevision) {
          persistedInCloud = true
        }
      }
      if (persistedInCloud) {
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
    } catch (error) {
      if (error instanceof Failure && error.message === 'missing_project_write_scope') {
        return { ok: false, error: 'missing_project_write_scope' }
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
