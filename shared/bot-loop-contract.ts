import type { Budget, Check, TaskIntent } from './protocol.ts'

export type StlVerificationState = 'verified' | 'unverified' | 'not_applicable'

export type HealthCheckStatus = 'pass' | 'warn' | 'fail' | 'unknown' | 'not_applicable'

export type SopStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'unknown'

export type ProposalStatus = 'pending_confirm' | 'applying' | 'applied' | 'conflict' | 'failed' | 'dismissed'

export type BotBridgeMode = 'terminal_workspace_bridge'

export type BotScope = {
  workspaceId: string
  projectId: string
  targetSessionId: string
}

export type BotHealthSummary = {
  electrical: HealthCheckStatus
  solderless: HealthCheckStatus
  systemCompat: HealthCheckStatus
  kitCompleteness: HealthCheckStatus
  pricingCoverage: HealthCheckStatus
  regionalSupply: HealthCheckStatus
  stlFit: HealthCheckStatus
  issues: string[]
}

export type BotQuoteSummary = {
  currency: string
  totalUsd: number | null
  landed: boolean
  subtotalOnly: boolean
  unpricedCount: number
  savingsUsd: number | null
}

export type BotTaskConditions = {
  shippingCountry: string | null
  budget: Budget | null
  quantity: number | null
  solderless: boolean
  enclosure?: string
  deliveryNotes?: string
}

export type BotTaskEnvelope = {
  schemaVersion: 1
  taskRunId: string
  requestKey: string
  projectId: string
  projectTitle: string
  recordRevision: number
  bomSnapshotSeq: number | null
  bomSnapshotHash: string
  targetSessionId: string
  workspaceId: string
  intent: TaskIntent
  customNote?: string
  selectedLineKeys: string[]
  conditions: BotTaskConditions
  healthSummary: BotHealthSummary
  quoteSummary: BotQuoteSummary
  stlVerificationState: StlVerificationState
  writebackPolicy: 'confirm_required'
  bridgeMode: BotBridgeMode
  createdAt: string
}

export type SopStep = {
  id: string
  label: string
  status: SopStepStatus
  detail?: string
  updatedAt?: string
}

export type ItemSopProgress = {
  lineKey: string
  partName: string
  sku?: string
  status: SopStepStatus
  currentAction?: string
  completedSteps: number
  totalSteps: number
  percent: number
  steps: SopStep[]
  stlVerificationState: StlVerificationState
  errorReason?: string
  retryable?: boolean
  updatedAt: string
}

export type BomLineSnapshot = {
  name: string
  quantity: number
  sku?: string
}

export type BomLineChange = {
  lineKey: string
  changeType: 'add' | 'update' | 'remove'
  before?: BomLineSnapshot
  after?: BomLineSnapshot
  reason?: string
}

export type StagedBomProposal = {
  proposalId: string
  sourceProposalId?: string
  proposedMaterialsHash?: string
  taskRunId: string
  projectId: string
  workspaceId: string
  targetSessionId: string
  baseRecordRevision: number
  baseSnapshotSeq: number | null
  proposedMaterials: string
  summary?: string
  changes: BomLineChange[]
  status: ProposalStatus
  conflictReason?: string
  remoteRevision?: number
  remoteSnapshotSeq?: number | null
  errorDetail?: string
  createdAt: string
  updatedAt: string
}

export type BotRunState = {
  taskRunId: string
  requestKey: string
  projectId: string
  workspaceId: string
  targetSessionId: string
  recordRevision: number
  bomSnapshotSeq: number | null
  bomSnapshotHash: string
  bridgeMode: BotBridgeMode
  bridgeStatus: 'sent_to_terminal' | 'inbox_only_fallback'
  terminalId?: string
  inboxPath?: string
  status: 'pending' | 'running' | 'pending_confirm' | 'completed' | 'failed'
  items: ItemSopProgress[]
  proposal?: StagedBomProposal
  createdAt: string
  updatedAt: string
}

export type BotRunFileUpdate = {
  taskRunId: string
  projectId: string
  workspaceId: string
  targetSessionId: string
  status?: BotRunState['status']
  items?: Array<{
    lineKey: string
    partName: string
    sku?: string
    steps: SopStep[]
    stlVerificationState?: StlVerificationState
    currentAction?: string
    errorReason?: string
    retryable?: boolean
    updatedAt?: string
  }>
  proposal?: {
    proposalId?: string
    baseRecordRevision: number
    baseSnapshotSeq: number | null
    proposedMaterials: string
    summary?: string
    changes: BomLineChange[]
  }
  updatedAt?: string
}

export function scopeKey(scope: BotScope): string {
  return [scope.workspaceId, scope.projectId, scope.targetSessionId].join('::')
}

export function sameScope(a: BotScope, b: BotScope): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.projectId === b.projectId &&
    a.targetSessionId === b.targetSessionId
  )
}

export function computeBomSnapshotHash(materials: string): string {
  const normalized = materials.replace(/\r\n/g, '\n').trim()
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= code + ((i + 1) & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

export function buildBotRequestKey(args: {
  projectId: string
  recordRevision: number
  bomSnapshotHash: string
  intent: TaskIntent
  selectedLineKeys?: readonly string[]
  customNote?: string
}): string {
  const sortedKeys = [...new Set((args.selectedLineKeys ?? []).map((k) => k.trim()).filter(Boolean))].sort()
  const normalizedNote = args.customNote?.trim().replace(/\s+/g, ' ') ?? ''
  const parts = [
    args.projectId,
    String(args.recordRevision),
    args.bomSnapshotHash,
    args.intent,
    sortedKeys.join(',') || '*',
  ]
  if (normalizedNote) {
    parts.push(`note:${computeBomSnapshotHash(normalizedNote)}`)
  }
  return parts.join('|')
}

export function normalizeStlVerificationState(
  raw: unknown,
  hasEnclosure: boolean,
): StlVerificationState {
  // Never mark unmeasured STL as verified; only explicit 'verified' from actual measurement passes.
  if (raw === 'verified') return 'verified'
  if (raw === 'unverified') return 'unverified'
  if (raw === 'not_applicable') return 'not_applicable'
  return hasEnclosure ? 'unverified' : 'not_applicable'
}

export function normalizeHealthSummary(
  check?: Check,
  extra?: Partial<Record<keyof Omit<BotHealthSummary, 'issues'>, HealthCheckStatus>>,
  stlVerificationState: StlVerificationState = 'not_applicable',
): BotHealthSummary {
  const issues: string[] = []
  let electrical: HealthCheckStatus = extra?.electrical ?? 'unknown'
  let solderless: HealthCheckStatus = extra?.solderless ?? 'unknown'
  let systemCompat: HealthCheckStatus = extra?.systemCompat ?? 'unknown'
  let kitCompleteness: HealthCheckStatus = extra?.kitCompleteness ?? 'unknown'
  let pricingCoverage: HealthCheckStatus = extra?.pricingCoverage ?? 'unknown'
  const regionalSupply: HealthCheckStatus = extra?.regionalSupply ?? (check ? (check.landed ? 'pass' : 'warn') : 'unknown')
  const stlFit: HealthCheckStatus =
    extra?.stlFit ??
    (stlVerificationState === 'verified'
      ? 'pass'
      : stlVerificationState === 'unverified'
        ? 'unknown'
        : 'not_applicable')

  if (check) {
    if (electrical === 'unknown') {
      if (check.electrical.length > 0) {
        electrical = 'fail'
        issues.push(...check.electrical)
      } else if (check.checked) {
        electrical = 'pass'
      }
    }
    if (solderless === 'unknown') {
      if (check.solderless > 0) {
        solderless = 'fail'
        issues.push(`solderless:${check.solderless}`)
      } else if (check.solderlessChecked) {
        solderless = 'pass'
      }
    }
    if (systemCompat === 'unknown' && check.systemCompat) {
      if (check.systemCompat.issues.length > 0) {
        systemCompat = 'fail'
        issues.push(...check.systemCompat.issues)
      } else if (check.systemCompat.status === 'pass') {
        systemCompat = 'pass'
      }
    }
    if (kitCompleteness === 'unknown' && check.total > 0) {
      kitCompleteness = check.covered >= check.total ? 'pass' : 'warn'
      if (check.missing.length) issues.push(...check.missing)
    }
    if (pricingCoverage === 'unknown' && check.lines.length > 0) {
      pricingCoverage = check.unpriced > 0 ? 'warn' : 'pass'
    }
  }

  return {
    electrical,
    solderless,
    systemCompat,
    kitCompleteness,
    pricingCoverage,
    regionalSupply,
    stlFit,
    issues,
  }
}

export function deriveItemSopProgress(input: {
  lineKey: string
  partName: string
  sku?: string
  steps: SopStep[]
  stlVerificationState?: StlVerificationState
  currentAction?: string
  errorReason?: string
  retryable?: boolean
  updatedAt?: string
}): ItemSopProgress {
  const steps = input.steps.map((step) => ({ ...step }))
  const totalSteps = steps.length
  const completedSteps = steps.filter((step) => step.status === 'completed').length
  const percent = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 0

  const failedStep = steps.find((step) => step.status === 'failed')
  const runningStep = steps.find((step) => step.status === 'running')
  const unknownStep = steps.find((step) => step.status === 'unknown')
  const pendingStep = steps.find((step) => step.status === 'pending')

  // Strict honesty invariant: failed and unknown must NEVER be mapped to completed.
  let status: SopStepStatus
  if (failedStep) {
    status = 'failed'
  } else if (runningStep) {
    status = 'running'
  } else if (totalSteps === 0 || unknownStep) {
    status = 'unknown'
  } else if (completedSteps === totalSteps) {
    status = 'completed'
  } else if (pendingStep) {
    status = 'pending'
  } else {
    status = 'unknown'
  }

  const currentAction =
    status === 'running' ? input.currentAction || runningStep?.detail || runningStep?.label : undefined
  const errorReason =
    status === 'failed' ? input.errorReason || failedStep?.detail || failedStep?.label : undefined

  return {
    lineKey: input.lineKey,
    partName: input.partName,
    ...(input.sku ? { sku: input.sku } : {}),
    status,
    ...(currentAction ? { currentAction } : {}),
    completedSteps,
    totalSteps,
    percent,
    steps,
    stlVerificationState: input.stlVerificationState ?? 'not_applicable',
    ...(errorReason ? { errorReason } : {}),
    ...(status === 'failed' ? { retryable: input.retryable ?? true } : {}),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  }
}

export function buildLineKey(name: string, index: number, sku?: string): string {
  const base = (sku || name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  return `${index + 1}:${base || 'line'}`
}

const safeProposalIdRe = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
export function isSafeProposalId(value: string): boolean {
  return safeProposalIdRe.test(value) && !value.includes('..')
}
