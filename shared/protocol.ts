import type {
  BomLineChange,
  BotBridgeMode,
  BotRunState,
  BotTaskEnvelope,
  ItemSopProgress,
  ProposalStatus,
  StagedBomProposal,
} from './bot-loop-contract.ts'

export const STUDIO_VERSION = '0.11.6'
export const UPDATE_COMMAND = 'orca plugin update thingweave.thingweave'
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const ma = SEMVER_RE.exec(a)
  const mb = SEMVER_RE.exec(b)
  if (!ma || !mb) return null
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i])
    const nb = Number(mb[i])
    if (!Number.isSafeInteger(na) || !Number.isSafeInteger(nb)) return null
    if (na < nb) return -1
    if (na > nb) return 1
  }
  return 0
}
export type Locale = 'zh' | 'en'
export const agents = ['codex', 'claude', 'antigravity', 'gemini', 'cursor', 'grok'] as const
export type AgentKind = (typeof agents)[number]
export type TaskIntent = 'firmware_pins' | 'wiring_safety' | 'enclosure_fit' | 'custom'
export type Task = { projectId: string; intent: TaskIntent; customNote?: string; locale: Locale }
export type Dispatch = Task & {
  mode: 'orca_bot' | 'launch' | 'terminal' | 'copy'
  agent?: AgentKind
  terminalId?: string
  targetSessionId?: string
  selectedLineKeys?: string[]
  recoverTaskRunId?: string
}
export type GitRepo = { id: string; name: string; hostId: string | null }
export type WorkspaceInfo = GitRepo & { branch: string | null; path: string }
type Terminal = { id: string; title?: string }
export type Binding = { projectId: string; title: string; snapshotSeq: number | null }
export type LaunchEvent = { workspaceId: string | null; env: Record<string, string> }
export type Workspace = {
  id: string
  name: string
  branch: string | null
  isFocused: boolean
  isLocal: boolean
}
export type Budget = { amount: number; currency: string }
export type Fields = {
  title: string
  purpose: string
  country: string
  budget: Budget | null
  qty: number | null
  solderless: boolean
  materials: string
}
export const blank: Fields = {
  title: '',
  purpose: '',
  country: '',
  budget: null,
  qty: null,
  solderless: false,
  materials: '',
}
export type Project = {
  id: string
  title: string
  deleted_at: string | null
  purge_after?: string | null
  days_remaining?: number | null
  archived_at: string | null
  updated_at: string
  record_revision: number
  shipping_country: string | null
  budget: Budget | null
  quantity: number | null
  solderless_hint: boolean
  latest_snapshot_seq: number | null
  keywords?: string
  workspace?: string
  pending?: boolean
}
export type Check = {
  electrical: string[]
  checked: boolean
  systemCompat?: { status: string; issues: string[] }
  solderless: number
  solderlessChecked: boolean
  missing: string[]
  covered: number
  total: number
  unpriced: number
  landed: boolean
  subtotal: boolean
  usd: number | null
  savings: number | null
  sample: boolean
  selfProvidedCount?: number
  lines: {
    name: string
    quantity: number
    sku: string
    price: number | 'estimated' | null
    referenceUnitUsd?: number | null
    referencePackSize?: number | null
    referenceCurrency?: string | null
    selfProvided?: boolean
    advice: string
    match: boolean
  }[]
}
export type Detail = {
  enclosure?: string
  id: string
  revision: number
  seq: number | null
  fields: Fields
  check?: Check
  impact: string[]
  history: { snapshot_seq: number; created_at: string }[]
}
export type Mutation = {
  id: string
  revision: number
  seq: number | null
  previousTitle: string
  patch: Partial<Fields>
  requestKey: string
  locale: Locale
}
// Titles, requirements and saved estimates have independent concurrency checks.
export function afterWrite(m: Mutation) {
  const bom = m.patch.materials !== undefined
  const requirements = !bom && Object.keys(m.patch).some((k) => k !== 'title')
  return {
    revision: m.revision + Number(requirements),
    seq: bom ? (m.seq ?? 0) + 1 : m.seq,
    previousTitle: m.patch.title?.trim() ?? m.previousTitle,
  }
}
export type Draft = { fields: Fields; locale: Locale; requestKey: string; result?: Check }
export type Sync =
  | { kind: 'idle' | 'syncing' | 'error' | 'revoked' }
  | { kind: 'offline'; pendingCount: number }
  | { kind: 'conflict'; id: string }
export type Snapshot = {
  runId: string
  seq: number
  auth: {
    status: 'authenticated' | 'signed_out' | 'expired' | 'signing_in'
    email: string
    canWrite: boolean
    temporary: boolean
    session: string
    reason?: 'keyring_unavailable' | 'keyring_read_failed' | 'session_expired'
    persistPending?: boolean
    flowNotice?: 'cancelled' | 'timed_out'
    pollError?: boolean
  }
  update?: { currentVersion: string; latestVersion: string; command: string }
  projects: Project[]
  workspaces: Workspace[]
  focusedWorkspaceId: string | null
  focusedLinkedProjectId: string | null
  gitProjects: GitRepo[]
  preferredAgent: AgentKind
  capabilities: {
    canCreateWorkspace: boolean
    canLaunchAgent: boolean
    canSendTerminal: boolean
    canOpenEditor: boolean
  }
  sync: Sync
  savedLocale?: Locale
  guest?: Draft
  openId?: string
  botLoop?: {
    activeProjectIds: string[]
    pendingConfirmProjectIds: string[]
    hasActiveWork: boolean
  }
}
export type Requests = {
  'studio.snapshot': [{ refresh?: boolean; locale?: Locale }, Snapshot]
  'locale.set': [{ locale: Locale | null }, Snapshot]
  'projects.refresh': [undefined, Snapshot]
  'auth.begin': [undefined, { authorizeUrl: string; flowId: string }]
  'auth.pollNow': [undefined, boolean]
  'auth.cancelFlow': [undefined, Snapshot]
  'auth.completeManual': [{ flowId: string; callbackUrl: string }, boolean]
  'auth.signOut': [undefined, Snapshot]
  'auth.retry': [Record<string, never> | undefined, Snapshot]
  'update.dismiss': [{ version: string }, Snapshot]
  'project.create': [Draft, Detail]
  'project.get': [{ id: string; locale: Locale; snapshot?: number }, Detail]
  'project.history': [{ id: string }, Detail['history']]
  'project.patch': [Mutation, Snapshot]
  'project.estimateBom': [Mutation, Snapshot]
  'project.setArchived': [{ id: string; archived: boolean }, Snapshot]
  'project.resolveConflict': [{ id: string; keep: boolean }, Snapshot]
  'estimate.runQuick': [Draft, Check]
  'estimate.claimDraft': [undefined, Detail]
  'project.moveToTrash': [{ id: string }, { snapshot: Snapshot; unboundWorkspaceId: string | null }]
  'project.restore': [{ id: string; relinkWorkspaceId?: string | null }, Snapshot]
  'project.purge': [{ id: string; confirm: true }, Snapshot]
  'projects.emptyTrash': [
    { confirm: true },
    { snapshot: Snapshot; purgedCount: number; failedCount: number; remainingCount: number },
  ]
  'project.rename': [{ id: string; title: string; previousTitle: string }, Snapshot]
  'workspace.createAndLink': [
    Task & { gitProjectId: string; hostId?: string | null; name: string; agent: AgentKind },
    (
      | { snapshot: Snapshot; workspaceId: string; terminalId?: string }
      | { fallbackPrompt: string; degradedReason: string }
    ),
  ]
  'workspace.listTerminals': [{ projectId: string }, { terminals: Terminal[] }]
  'agent.dispatch': [
    Dispatch,
    {
      ok: boolean
      mode: Dispatch['mode']
      prompt: string
      terminalId?: string
      degradedReason?: string
      taskRunId?: string
      requestKey?: string
      deduplicated?: boolean
      bridgeMode?: BotBridgeMode
      inboxPath?: string
      envelope?: BotTaskEnvelope
    },
  ]
  'bot.getState': [
    { projectId: string; workspaceId?: string | null; targetSessionId?: string },
    { runs: BotRunState[]; activeRun: BotRunState | null; hasActiveWork: boolean },
  ]
  'bot.stageProposal': [
    {
      taskRunId: string
      projectId: string
      workspaceId: string
      targetSessionId: string
      baseRecordRevision: number
      baseSnapshotSeq: number | null
      proposedMaterials: string
      summary?: string
      changes: BomLineChange[]
      items?: ItemSopProgress[]
      proposalId?: string
    },
    StagedBomProposal,
  ]
  'bot.confirmWriteback': [
    {
      proposalId: string
      taskRunId?: string
      projectId: string
      workspaceId: string
      targetSessionId: string
      expectedMaterialsHash?: string
      expectedBaseRevision?: number
      expectedBaseSnapshotSeq?: number | null
      locale: Locale
      rebaseToLatest?: boolean
    },
    {
      status: ProposalStatus
      proposal: StagedBomProposal
      snapshot?: Snapshot
      detail?: Detail
    },
  ]
  'bot.dismissProposal': [
    {
      proposalId: string
      taskRunId?: string
      projectId: string
      workspaceId: string
      targetSessionId: string
      expectedMaterialsHash?: string
    },
    StagedBomProposal,
  ]
  'bom.syncToRepo': [
    { projectId: string; locale: Locale },
    { mode: 'written' | 'fallback'; path: 'hardware/bom.csv'; opened: boolean; csv: string },
  ]
  'workspace.link': [{ id: string; workspace: string | null }, Snapshot]
  'workspace.openLinked': [string, boolean]
  'sync.flushQueue': [undefined, Snapshot]
}
export type Contract = { [K in keyof Requests]: { input: Requests[K][0]; output: Requests[K][1] } }
declare module 'orca' {
  interface PluginRequests extends Omit<Contract, 'studio.snapshot'> {
    'studio.snapshot': Contract['studio.snapshot']
  }
  interface PluginPanelEvents {
    'studio.updated': { runId: string; seq: number; resync: boolean }
  }
}
export interface Host {
  log?(message: string): void
  hooks?: {
    on(
      name: 'agent.launch.before',
      fn: (event: LaunchEvent, next: (event: LaunchEvent) => unknown) => unknown,
    ): unknown
  }
  storage: {
    onDidChange?(fn: (event: { key: string }) => void): unknown
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<unknown>
    delete(key: string): Promise<unknown>
  }
  secrets: {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<unknown>
    delete(key: string): Promise<unknown>
  }
  host: {
    has(name: string): boolean
    call(name: 'secrets.protection'): Promise<{ status: string }>
    call(name: 'workspace.list'): Promise<{ workspaces: WorkspaceInfo[]; truncated?: boolean }>
    call(name: 'workspace.readContext'): Promise<{ workspaceId?: string; terminals?: Terminal[] } | null>
    call(name: 'project.list'): Promise<{ projects: (GitRepo & { kind: string; hidden?: boolean })[] }>
    call(
      name: 'workspace.create',
      arg: { projectId: string; hostId?: string; name: string; agent: AgentKind; prompt: string; open: true },
    ): Promise<{ workspaceId: string; terminalId?: string }>
    call(
      name: 'agent.launch',
      arg: { workspaceId: string; agent: AgentKind; prompt: string },
    ): Promise<{ terminalId: string }>
    call(name: 'terminal.list', arg: { workspaceId: string }): Promise<{ terminals: Terminal[] }>
    call(name: 'terminal.focus', arg: { terminalId: string }): Promise<{ focused: boolean }>
    call(
      name: 'terminal.sendText',
      arg: { terminalId: string; text: string; enter: boolean },
    ): Promise<{ accepted: boolean }>
    call(name: 'editor.open', arg: { workspaceId: string; path: string }): Promise<{ opened: boolean }>
    call(name: 'workspace.open', arg: { workspaceId: string }): Promise<{ opened: boolean }>
  }
  panels: {
    handle<K extends keyof Requests>(name: K, fn: (input: Requests[K][0]) => Promise<Requests[K][1]>): unknown
    post(name: 'studio.updated', data: { runId: string; seq: number; resync: boolean }): void
  }
  events: {
    on(
      name: 'workspace.created' | 'workspace.removed' | 'workspace.changed',
      fn: (payload?: { workspaceId?: string; context?: { workspaceId?: string } | null }) => Promise<void>,
    ): unknown
  }
}
export function visibleProjects(state: Snapshot, linked: boolean, query: string) {
  return state.projects.filter(
    (p) =>
      (!linked || (p.workspace && state.workspaces.some((w) => w.id === p.workspace))) &&
      [p.title, p.shipping_country, p.keywords].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  )
}
