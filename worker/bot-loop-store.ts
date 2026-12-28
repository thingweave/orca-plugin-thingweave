import {
  computeBomSnapshotHash,
  deriveItemSopProgress,
  isSafeProposalId,
  sameScope,
  scopeKey,
  type BomLineChange,
  type BotRunFileUpdate,
  type BotRunState,
  type BotScope,
  type ItemSopProgress,
  type ProposalStatus,
  type SopStep,
  type StagedBomProposal,
  type StlVerificationState,
} from '../shared/bot-loop-contract.ts'
import type { Host } from '../shared/protocol.ts'

import { storageKey } from '../shared/profile.ts'

const storeKey = storageKey('studio.botLoop.v1')

type PersistedBotLoop = {
  version: 1
  runs: Record<string, BotRunState[]>
}

export function createBotLoopStore(storage: Host['storage']) {
  const byScope = new Map<string, BotRunState[]>()

  async function persist() {
    const runs: Record<string, BotRunState[]> = {}
    for (const [k, list] of byScope.entries()) {
      if (list.length) runs[k] = list
    }
    await storage.set(storeKey, { version: 1, runs } satisfies PersistedBotLoop)
  }

  async function init() {
    byScope.clear()
    const raw = (await storage.get(storeKey)) as PersistedBotLoop | null
    if (!raw || raw.version !== 1 || !raw.runs || typeof raw.runs !== 'object') return
    for (const [k, list] of Object.entries(raw.runs)) {
      if (Array.isArray(list)) byScope.set(k, list.map((item) => structuredClone(item)))
    }
  }

  function listScope(scope: BotScope): BotRunState[] {
    return byScope.get(scopeKey(scope)) ?? []
  }

  function findActiveByRequestKey(scope: BotScope, requestKey: string): BotRunState | undefined {
    return listScope(scope).find(
      (run) =>
        run.requestKey === requestKey &&
        (run.status === 'pending' ||
          run.status === 'running' ||
          run.status === 'pending_confirm' ||
          run.proposal?.status === 'pending_confirm' ||
          run.proposal?.status === 'applying'),
    )
  }

  function findRunById(taskRunId: string): { key: string; run: BotRunState } | undefined {
    for (const [key, list] of byScope.entries()) {
      const found = list.find((item) => item.taskRunId === taskRunId)
      if (found) return { key, run: found }
    }
    return undefined
  }

  function findProposalById(proposalId: string): { key: string; run: BotRunState; proposal: StagedBomProposal } | undefined {
    for (const [key, list] of byScope.entries()) {
      for (const run of list) {
        if (run.proposal?.proposalId === proposalId) return { key, run, proposal: run.proposal }
      }
    }
    return undefined
  }

  function findProposal(args: {
    proposalId: string
    taskRunId?: string
    scope?: BotScope
  }):
    | { key: string; run: BotRunState; proposal: StagedBomProposal; ambiguous?: false }
    | { ambiguous: true }
    | undefined {
    if (args.taskRunId) {
      const found = findRunById(args.taskRunId)
      if (!found || found.run.proposal?.proposalId !== args.proposalId) return undefined
      return { key: found.key, run: found.run, proposal: found.run.proposal }
    }
    const allMatches: Array<{ key: string; run: BotRunState; proposal: StagedBomProposal }> = []
    for (const [key, list] of byScope.entries()) {
      for (const run of list) {
        if (run.proposal?.proposalId === args.proposalId) {
          allMatches.push({ key, run, proposal: run.proposal })
        }
      }
    }
    if (!allMatches.length) return undefined
    if (args.scope) {
      const inScope = allMatches.filter((m) =>
        sameScope(
          {
            workspaceId: m.proposal.workspaceId,
            projectId: m.proposal.projectId,
            targetSessionId: m.proposal.targetSessionId,
          },
          args.scope!,
        ),
      )
      if (inScope.length === 1) return inScope[0]
      if (inScope.length > 1) return { ambiguous: true }
      // No match in expected scope: return single cross-scope match so caller rejects with 403.
      if (allMatches.length === 1) return allMatches[0]
      return { ambiguous: true }
    }
    if (allMatches.length > 1) return { ambiguous: true }
    return allMatches[0]
  }

  function isProposalIdUsedElsewhere(candidate: string, excludeTaskRunId: string): boolean {
    for (const list of byScope.values()) {
      for (const run of list) {
        if (run.taskRunId === excludeTaskRunId) continue
        if (run.proposal?.proposalId === candidate) return true
      }
    }
    return false
  }

  function allocateProposalId(run: BotRunState, rawId?: string): { proposalId: string; sourceProposalId?: string } {
    const trimmed = rawId?.trim() || undefined
    if (
      trimmed &&
      isSafeProposalId(trimmed) &&
      run.proposal?.proposalId !== trimmed &&
      !isProposalIdUsedElsewhere(trimmed, run.taskRunId)
    ) {
      return { proposalId: trimmed, sourceProposalId: trimmed }
    }
    return {
      proposalId: crypto.randomUUID(),
      ...(trimmed ? { sourceProposalId: trimmed } : {}),
    }
  }

  function isActiveOrPendingRun(run: BotRunState): boolean {
    return (
      run.status === 'pending' ||
      run.status === 'running' ||
      run.status === 'pending_confirm' ||
      isActionableProposalStatus(run.proposal?.status)
    )
  }

  function pruneScopeRuns(list: BotRunState[], maxRuns = 10): BotRunState[] {
    if (list.length <= maxRuns) return list
    const activeCount = list.filter(isActiveOrPendingRun).length
    let remainingHistorySlots = Math.max(0, maxRuns - activeCount)
    const kept: BotRunState[] = []
    for (const item of list) {
      if (isActiveOrPendingRun(item)) {
        kept.push(item)
      } else if (remainingHistorySlots > 0) {
        kept.push(item)
        remainingHistorySlots--
      }
    }
    return kept
  }

  async function upsertRun(run: BotRunState): Promise<BotRunState> {
    const key = scopeKey({
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      targetSessionId: run.targetSessionId,
    })
    const list = byScope.get(key) ?? []
    const idx = list.findIndex((item) => item.taskRunId === run.taskRunId)
    const copy = structuredClone(run)
    if (idx >= 0) list[idx] = copy
    else list.unshift(copy)
    // Bound finished history per scope while never evicting active or pending-confirmation runs.
    byScope.set(key, pruneScopeRuns(list))
    await persist()
    return structuredClone(copy)
  }

  function getRunsForProject(projectId: string, workspaceId?: string | null, targetSessionId?: string): BotRunState[] {
    const out: BotRunState[] = []
    for (const list of byScope.values()) {
      for (const run of list) {
        if (run.projectId !== projectId) continue
        if (workspaceId !== undefined && workspaceId !== null && run.workspaceId !== workspaceId) continue
        if (targetSessionId && run.targetSessionId !== targetSessionId) continue
        out.push(structuredClone(run))
      }
    }
    return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  async function stageProposal(args: {
    taskRunId: string
    scope: BotScope
    baseRecordRevision: number
    baseSnapshotSeq: number | null
    proposedMaterials: string
    summary?: string
    changes: BomLineChange[]
    items?: ItemSopProgress[]
    proposalId?: string
  }): Promise<StagedBomProposal | null> {
    const found = findRunById(args.taskRunId)
    if (!found) return null
    const runScope: BotScope = {
      workspaceId: found.run.workspaceId,
      projectId: found.run.projectId,
      targetSessionId: found.run.targetSessionId,
    }
    if (!sameScope(runScope, args.scope)) return null
    if (found.run.proposal?.status === 'applying') return null
    const now = new Date().toISOString()
    const { proposalId, sourceProposalId } = allocateProposalId(found.run, args.proposalId)
    const proposal: StagedBomProposal = {
      proposalId,
      ...(sourceProposalId ? { sourceProposalId } : {}),
      proposedMaterialsHash: computeBomSnapshotHash(args.proposedMaterials),
      taskRunId: found.run.taskRunId,
      projectId: found.run.projectId,
      workspaceId: found.run.workspaceId,
      targetSessionId: found.run.targetSessionId,
      baseRecordRevision: args.baseRecordRevision,
      baseSnapshotSeq: args.baseSnapshotSeq,
      proposedMaterials: args.proposedMaterials,
      ...(args.summary ? { summary: args.summary } : {}),
      changes: structuredClone(args.changes),
      status: 'pending_confirm',
      createdAt: now,
      updatedAt: now,
    }
    found.run.proposal = proposal
    found.run.status = 'pending_confirm'
    if (args.items) {
      const existingByKey = new Map(found.run.items.map((item) => [item.lineKey, item]))
      const runHasUnverifiedStl = found.run.items.some((it) => it.stlVerificationState === 'unverified')
      found.run.items = args.items.map((item) => {
        const prev = existingByKey.get(item.lineKey)
        return deriveItemSopProgress({
          lineKey: item.lineKey,
          partName: item.partName,
          sku: item.sku ?? prev?.sku,
          steps: item.steps,
          stlVerificationState: resolveStlState(
            item.stlVerificationState,
            prev,
            item.steps,
            runHasUnverifiedStl,
          ),
          currentAction: item.currentAction,
          errorReason: item.errorReason,
          retryable: item.retryable,
          updatedAt: item.updatedAt ?? prev?.updatedAt,
        })
      })
    }
    found.run.updatedAt = now
    await persist()
    return structuredClone(proposal)
  }

  async function updateProposal(
    proposalId: string,
    expectedScope: BotScope,
    patch: {
      taskRunId?: string
      status: ProposalStatus
      conflictReason?: string
      remoteRevision?: number
      remoteSnapshotSeq?: number | null
      errorDetail?: string
      runStatus?: BotRunState['status']
    },
  ): Promise<StagedBomProposal | null> {
    const found = findProposal({ proposalId, taskRunId: patch.taskRunId, scope: expectedScope })
    if (!found || found.ambiguous) return null
    const actualScope: BotScope = {
      workspaceId: found.proposal.workspaceId,
      projectId: found.proposal.projectId,
      targetSessionId: found.proposal.targetSessionId,
    }
    if (!sameScope(actualScope, expectedScope)) return null
    const now = new Date().toISOString()
    found.proposal.status = patch.status
    found.proposal.updatedAt = now
    if (patch.conflictReason !== undefined) found.proposal.conflictReason = patch.conflictReason
    else if (patch.status !== 'conflict') delete found.proposal.conflictReason
    if (patch.remoteRevision !== undefined) found.proposal.remoteRevision = patch.remoteRevision
    if (patch.remoteSnapshotSeq !== undefined) found.proposal.remoteSnapshotSeq = patch.remoteSnapshotSeq
    if (patch.errorDetail !== undefined) found.proposal.errorDetail = patch.errorDetail
    else if (patch.status !== 'failed') delete found.proposal.errorDetail
    if (patch.runStatus) found.run.status = patch.runStatus
    found.run.updatedAt = now
    const scopeList = byScope.get(found.key)
    if (scopeList) byScope.set(found.key, pruneScopeRuns(scopeList))
    await persist()
    return structuredClone(found.proposal)
  }

  function isSameFileProposal(
    existing: StagedBomProposal | undefined,
    incoming: NonNullable<BotRunFileUpdate['proposal']>,
  ): boolean {
    if (!existing) return false
    const incomingId = incoming.proposalId?.trim()
    if (incomingId && (existing.sourceProposalId ?? existing.proposalId) !== incomingId) return false
    return (
      existing.baseRecordRevision === incoming.baseRecordRevision &&
      existing.baseSnapshotSeq === incoming.baseSnapshotSeq &&
      existing.proposedMaterials === incoming.proposedMaterials &&
      (existing.summary ?? '') === (incoming.summary ?? '') &&
      JSON.stringify(existing.changes) === JSON.stringify(incoming.changes)
    )
  }

  function resolveStlState(
    incoming: StlVerificationState | undefined,
    prev: ItemSopProgress | undefined,
    steps: SopStep[],
    runHasUnverifiedStl: boolean,
  ): StlVerificationState {
    if (incoming) return incoming
    if (prev?.stlVerificationState) return prev.stlVerificationState
    const hasUncompletedStlStep = steps.some(
      (s) => (s.id === 'stl' || /stl|enclosure|外壳|结构/i.test(s.label)) && s.status !== 'completed',
    )
    if (hasUncompletedStlStep || runHasUnverifiedStl) return 'unverified'
    return 'not_applicable'
  }

  function isActionableProposalStatus(status?: ProposalStatus): boolean {
    return (
      status === 'pending_confirm' ||
      status === 'applying' ||
      status === 'conflict' ||
      status === 'failed'
    )
  }

  async function applyRunFileUpdate(
    expectedWorkspaceId: string,
    update: BotRunFileUpdate,
  ): Promise<{ run: BotRunState; changed: boolean } | null> {
    if (!update || update.workspaceId !== expectedWorkspaceId) return null
    const found = findRunById(update.taskRunId)
    if (!found) return null
    const runScope: BotScope = {
      workspaceId: found.run.workspaceId,
      projectId: found.run.projectId,
      targetSessionId: found.run.targetSessionId,
    }
    const updateScope: BotScope = {
      workspaceId: update.workspaceId,
      projectId: update.projectId,
      targetSessionId: update.targetSessionId,
    }
    if (!sameScope(runScope, updateScope)) return null
    let changed = false
    const now = update.updatedAt || new Date().toISOString()
    if (Array.isArray(update.items)) {
      const existingByKey = new Map(found.run.items.map((item) => [item.lineKey, item]))
      const runHasUnverifiedStl = found.run.items.some((it) => it.stlVerificationState === 'unverified')
      const nextItems = update.items.map((item) => {
        const prev = existingByKey.get(item.lineKey)
        return deriveItemSopProgress({
          lineKey: item.lineKey,
          partName: item.partName,
          sku: item.sku ?? prev?.sku,
          steps: item.steps,
          stlVerificationState: resolveStlState(
            item.stlVerificationState,
            prev,
            item.steps,
            runHasUnverifiedStl,
          ),
          currentAction: item.currentAction,
          errorReason: item.errorReason,
          retryable: item.retryable,
          updatedAt: item.updatedAt ?? update.updatedAt ?? prev?.updatedAt ?? found.run.updatedAt,
        })
      })
      if (JSON.stringify(nextItems) !== JSON.stringify(found.run.items)) {
        found.run.items = nextItems
        changed = true
      }
    }
    if (update.proposal) {
      const existing = found.run.proposal
      if (existing?.status !== 'applying' && !isSameFileProposal(existing, update.proposal)) {
        const { proposalId, sourceProposalId } = allocateProposalId(found.run, update.proposal.proposalId)
        found.run.proposal = {
          proposalId,
          ...(sourceProposalId ? { sourceProposalId } : {}),
          proposedMaterialsHash: computeBomSnapshotHash(update.proposal.proposedMaterials),
          taskRunId: found.run.taskRunId,
          projectId: found.run.projectId,
          workspaceId: found.run.workspaceId,
          targetSessionId: found.run.targetSessionId,
          baseRecordRevision: update.proposal.baseRecordRevision,
          baseSnapshotSeq: update.proposal.baseSnapshotSeq,
          proposedMaterials: update.proposal.proposedMaterials,
          ...(update.proposal.summary ? { summary: update.proposal.summary } : {}),
          changes: structuredClone(update.proposal.changes),
          status: 'pending_confirm',
          createdAt: now,
          updatedAt: now,
        }
        found.run.status = 'pending_confirm'
        changed = true
      }
    } else if (
      update.status &&
      !isActionableProposalStatus(found.run.proposal?.status) &&
      found.run.status !== update.status
    ) {
      found.run.status = update.status
      changed = true
    } else if (
      found.run.status === 'pending' &&
      !isActionableProposalStatus(found.run.proposal?.status) &&
      found.run.items.some(
        (item) =>
          item.status === 'running' ||
          item.status === 'completed' ||
          item.status === 'failed' ||
          item.completedSteps > 0,
      )
    ) {
      found.run.status = 'running'
      changed = true
    }
    if (!changed) {
      return { run: structuredClone(found.run), changed: false }
    }
    found.run.updatedAt = now
    const scopeList = byScope.get(found.key)
    if (scopeList) byScope.set(found.key, pruneScopeRuns(scopeList))
    await persist()
    return { run: structuredClone(found.run), changed: true }
  }

  function summary() {
    const activeProjectIds = new Set<string>()
    const pendingConfirmProjectIds = new Set<string>()
    for (const list of byScope.values()) {
      for (const run of list) {
        if (run.status === 'pending' || run.status === 'running') activeProjectIds.add(run.projectId)
        if (run.proposal?.status === 'pending_confirm') pendingConfirmProjectIds.add(run.projectId)
      }
    }
    return {
      activeProjectIds: [...activeProjectIds],
      pendingConfirmProjectIds: [...pendingConfirmProjectIds],
      hasActiveWork: activeProjectIds.size > 0 || pendingConfirmProjectIds.size > 0,
    }
  }

  async function clearAll() {
    byScope.clear()
    await storage.delete(storeKey)
  }

  return {
    init,
    findActiveByRequestKey,
    findRunById,
    findProposalById,
    findProposal,
    upsertRun,
    getRunsForProject,
    stageProposal,
    updateProposal,
    applyRunFileUpdate,
    summary,
    clearAll,
  }
}
