import type {
  BomLineChange,
  BotBridgeMode,
  BotRunState,
  BotTaskEnvelope,
  ItemSopProgress,
  ProposalStatus,
  StagedBomProposal,
} from './bot-loop-contract.ts'
import type { SystemWorkbenchPayload } from './workbench-model.ts'

export const STUDIO_VERSION = '0.13.1'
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
export type Provenance = 'user_confirmed' | 'agent_verified' | 'local_heuristic'
export type Evidence = { id: string; text: string; source?: string; url?: string; provenance?: Provenance }
export type PartBinding = { material_id: string; part_fingerprint: string }
type CloudCheck = PartBinding & {
  check_id: string
  status: 'pending' | 'checking' | 'confirmed' | 'failed'
  provenance: Exclude<Provenance, 'local_heuristic'>
  evidence?: Evidence[]
  title?: string
  question?: string
}
export type CloudRelation = {
  relation_id: string
  relation_fingerprint?: string
  from_material_id: string
  from_part_fingerprint: string
  from_port: string
  to_material_id: string
  to_part_fingerprint: string
  to_port: string
  relation_kind: string
  status: 'candidate' | 'adopted'
  provenance?: Provenance
  evidence?: Evidence[]
}
type ImportedModel = { file_name: string; raw_text: string }
type CloudGroup = { group_id: string; name: string }
export type CloudWorkbench = {
  schemaVersion: 1
  base_snapshot_seq: number | null
  base_project_version: number
  workbench_revision: number
  materials: (PartBinding & {
    line_id: string
    name: string
    quantity: number
    mpn: string | null
    part_id: string | null
    category_id?: string
  })[]
  groups: CloudGroup[]
  group_order: string[]
  material_group_overrides: (PartBinding & { group_id: string })[]
  checks: CloudCheck[]
  relations: CloudRelation[]
  imported_model?: ImportedModel
  extensions?: Record<string, unknown>
}
export type WorkbenchChange =
  | ({ op: 'set_check' } & CloudCheck)
  | ({ op: 'move_material'; group_id: string | null } & PartBinding)
  | ({ op: 'set_relation' } & CloudRelation)
  | ({ op: 'upsert_group' } & CloudGroup)
  | { op: 'delete_group'; group_id: string }
  | { op: 'order_groups'; group_order: string[] }
  | ({ op: 'import_model' } & ImportedModel)
export type WorkbenchBase = {
  projectId: string
  snapshotSeq: number | null
  revision: number
  workbenchRevision: number
}
export type SaveWorkbench = WorkbenchBase & {
  requestKey: string
  changes: WorkbenchChange[]
  extensions?: Record<string, unknown>
}
type Echo = { project_id: string; snapshot_seq: number | null; revision: number; workbench_revision: number }
export type AnalysisRequest = WorkbenchBase & {
  requestId: string
  selectedMaterialIds: string[]
  question: string
  locale: Locale
  shippingCountry: string | null
  relations: CloudRelation[]
  adoptedRelationIds: string[]
  timeoutMs: number
}
export type AnalysisResponse = Echo & {
  schema_version: 1
  request_id: string
  part_fingerprints: Record<string, string>
  question: string
  locale: Locale
  shipping_country: string | null
  provenance: Provenance
  summary: string
  advisory_note: string
  unknown_direct_relation: boolean
  confirmed_relations: CloudRelation[]
  candidate_relations: CloudRelation[]
  highlighted_relation_ids: string[]
  evidence: Evidence[]
}
export type Quote = {
  status: string
  amount: number | null
  currency: string | null
  shippingCountry: string | null
  packSize?: number
  asOf?: string
  source?: string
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
    lineId?: string
    quote?: Quote
    referenceUnitUsd?: number | null
    referencePackSize?: number | null
    referenceCurrency?: string | null
    selfProvided?: boolean
    advice: string
    match: boolean
  }[]
}
export type CommunitySourceLineagePersistence = 'cloud' | 'local_unpersisted'
export type CommunitySourceLineage = {
  slug: string
  revision: string
  revision_label?: string
  reused_at?: string
  persistence?: CommunitySourceLineagePersistence
}
export type Detail = {
  enclosure?: string
  id: string
  revision: number
  seq: number | null
  incompleteDetail?: boolean
  pendingReuseDraft?: Partial<Fields>
  pendingReuseBomCount?: number
  pendingReuseCleared?: boolean
  rejectedReuseDraft?: Partial<Fields>
  fields: Fields
  check?: Check
  impact: string[]
  history: { snapshot_seq: number; created_at: string }[]
  sourceLineage?: CommunitySourceLineage
  workbench?:
    | SystemWorkbenchPayload
    | CloudWorkbench
    | { schemaVersion: number; read_only: true; raw_text: string }
  capabilities?: {
    save: boolean
    analyze: boolean
    conditionalBom: boolean
    communityPublish?: boolean
    communityCatalog?: boolean
  }
}
export type CommunityPublicLicensePolicy = 'cc_by_4_0' | 'mit' | 'cern_ohl_p_2'
export type CommunityPublishState =
  | 'private_candidate'
  | 'pending_public_review'
  | 'published'
  | 'withdrawn'
export type CommunityBomItem = {
  line_ref: string
  part_id: string | null
  mpn: string | null
  qty: number
  role: string
  required: boolean
  name_en: string
  name_zh: string
  manufacturer: string | null
  notes: string | null
}
export type CommunityEvidenceStatus = {
  verification_status: string
  physical_test_performed: boolean
  regional_supply_status: string
  engineering_verified: boolean
  procurement_verified: boolean
}
export type CommunityPublicSolution = {
  slug: string
  canonical_slug: string
  title_en: string
  title_zh: string
  summary_en: string
  summary_zh: string
  default_country: string
  allowed_countries: string[]
  is_solderless: boolean
  author_display_name: string
  published_at: number | null
  published_at_iso: string | null
  revision: string
  revision_label: string
  license_policy: string | null
  license_spdx: string | null
  license_status: string | null
  source_kind: string
  sanitized: boolean
  publish_receipt_id: string | null
  evidence_status: CommunityEvidenceStatus
  bom_items: CommunityBomItem[]
  detail_path_en: string
  detail_path_zh: string
}
export type CommunityCandidateProjectionPreview = {
  projection_sha256?: string
  title_en?: string
  title_zh?: string
  summary_en?: string
  summary_zh?: string
  default_country?: string
  bom_items?: CommunityBomItem[]
}
export type CommunityCandidateSummary = {
  solution_id: string
  revision: string
  slug: string
  visibility: string
  lifecycle_status: string
  community_publish_state: CommunityPublishState
  license_policy: string | null
  license_status: string
  commercial_use_allowed: boolean
  verification_status: string
  public_projection_eligible: boolean
  author_display_name: string | null
  published_at: number | null
  publish_receipt_id: string | null
  withdraw_receipt_id: string | null
  regional_supply_status: string
  projection_sha256: string
  source_manifest_sha256: string
  redactions_applied: string[]
  sanitized_projection?: CommunityCandidateProjectionPreview | null
  public_projection?: CommunityCandidateProjectionPreview | null
  projection?: CommunityCandidateProjectionPreview | null
}
export type CommunityPublishReceipt = {
  receipt_id: string
  solution_id: string
  target_revision: string
  previous_revision: string | null
  action: string
  from_state: string
  to_state: string
  created_at: number
}
export type CommunitySearchResult =
  | { ok: true; query: string; total: number; solutions: CommunityPublicSolution[] }
  | { ok: false; error: 'unavailable' | 'rate_limited' | 'invalid_query' | 'not_found' }
export type CommunityReuseResult =
  | {
      ok: true
      detail: Detail
      sourceSlug: string
      sourceRevision: string
      lineagePersisted?: boolean
      bomPendingSync?: boolean
    }
  | { ok: false; error: 'revision_changed'; requestedRevision: string; currentRevision: string }
  | {
      ok: false
      error: 'sign_in_required' | 'missing_project_write_scope' | 'empty_bom' | 'not_found' | 'unavailable'
    }
export type CommunityPublishStatusResult =
  | {
      ok: true
      candidates: CommunityCandidateSummary[]
      receipts: CommunityPublishReceipt[]
    }
  | {
      ok: false
      error: 'sign_in_required' | 'web_auth_required' | 'unavailable'
    }
export type CommunityPublishRequestInput = {
  projectId: string
  solutionId: string
  revision: string
  reviewedProjectionSha256: string
  licensePolicy: CommunityPublicLicensePolicy
  authorDisplayName?: string
  anonymous?: boolean
  explicitPublicConsent: boolean
  licenseAcknowledged: boolean
  unverifiedNoticeAcknowledged: boolean
  reason?: string
}
export type CommunityPublishRequestResult =
  | {
      ok: true
      solutionId: string
      revision: string
      slug: string
      communityPublishState: 'pending_public_review'
      requestId: string
      authorDisplayName: string
      licenseSpdx: string
    }
  | {
      ok: false
      error:
        | 'consent_required'
        | 'license_not_eligible'
        | 'invalid_author_name'
        | 'projection_changed'
        | 'already_published'
        | 'archived'
        | 'not_found'
        | 'web_auth_required'
        | 'sign_in_required'
        | 'unavailable'
    }
export type CommunityUnpublishInput = {
  projectId: string
  solutionId: string
  revision?: string
  reason?: string
}
export type CommunityUnpublishResult =
  | {
      ok: true
      solutionId: string
      revision: string
      communityPublishState: 'withdrawn'
      receiptId: string | null
    }
  | {
      ok: false
      error:
        | 'already_withdrawn'
        | 'not_authorized'
        | 'not_found'
        | 'web_auth_required'
        | 'sign_in_required'
        | 'unavailable'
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
    communityCatalog?: boolean
    communityPublish?: boolean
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
  'workbench.save': [
    SaveWorkbench,
    (
      | (Echo & { workbench: CloudWorkbench })
      | {
          error: 'conflict' | 'limit' | 'missing_project_write_scope' | 'unavailable'
        }
    ),
  ]
  'workbench.analyzeRelations': [
    AnalysisRequest,
    AnalysisResponse | { error: 'cancelled' | 'timeout' | 'unavailable' },
  ]
  'workbench.cancel': [{ requestId: string }, { cancelled: boolean }]
  'project.history': [{ id: string }, Detail['history']]
  'project.patch': [Mutation, Snapshot]
  'project.estimateBom': [Mutation, Snapshot]
  'project.setArchived': [{ id: string; archived: boolean }, Snapshot]
  'project.resolveConflict': [{ id: string; keep: boolean }, Snapshot]
  'project.discardRejectedDraft': [{ id: string; fields?: (keyof Fields)[] }, Snapshot]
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
  'community.search': [{ query?: string; slug?: string }, CommunitySearchResult]
  'community.reuse': [
    {
      slug: string
      revision: string
      title: string
      summary?: string
      defaultCountry?: string
      bomItems: CommunityBomItem[]
      locale: Locale
      requestKey: string
    },
    CommunityReuseResult,
  ]
  'community.publishStatus': [{ projectId: string; solutionId?: string }, CommunityPublishStatusResult]
  'community.publishRequest': [CommunityPublishRequestInput, CommunityPublishRequestResult]
  'community.unpublish': [CommunityUnpublishInput, CommunityUnpublishResult]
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
