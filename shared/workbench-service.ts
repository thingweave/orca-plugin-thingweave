import type {
  AnalysisRequest,
  AnalysisResponse,
  CloudRelation,
  CloudWorkbench,
  Detail,
  SaveWorkbench,
  WorkbenchChange,
} from './protocol.ts'
import type {
  SystemWorkbenchData,
  SystemWorkbenchState,
  WorkbenchAgentAnalysis,
  WorkbenchRelation,
} from './workbench-model.ts'

export function versionOf(detail: Detail) {
  const cloud = detail.workbench
  return {
    projectId: detail.id,
    snapshotSeq: detail.seq,
    revision: detail.revision,
    workbenchRevision: cloud && 'workbench_revision' in cloud ? cloud.workbench_revision : 0,
  }
}

export function relationInput(rel: WorkbenchRelation): CloudRelation[] {
  if (!rel.cloud) return []
  const {
    relation_id,
    relation_kind,
    relation_fingerprint,
    from_material_id,
    from_part_fingerprint,
    from_port,
    to_material_id,
    to_part_fingerprint,
    to_port,
  } = rel.cloud
  const adopted = rel.status === 'confirmed'
  return [
    {
      relation_id,
      relation_kind,
      relation_fingerprint,
      from_material_id,
      from_part_fingerprint,
      from_port,
      to_material_id,
      to_part_fingerprint,
      to_port,
      status: adopted ? 'adopted' : 'candidate',
      provenance: adopted ? 'user_confirmed' : rel.cloud.provenance,
    },
  ]
}

export function changesFor(
  base: SystemWorkbenchData,
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
) {
  const changes: WorkbenchChange[] = []
  if (!base.cloud) return changes
  for (const group of state.customGroups) {
    changes.push({ op: 'upsert_group', group_id: group.id, name: group.name })
  }
  if (state.groupOrder.some((id, idx) => id !== base.groups[idx]?.id)) {
    changes.push({ op: 'order_groups', group_order: state.groupOrder })
  }
  for (const part of data.materials) {
    if (!part.binding) continue
    const original = base.materials.find((m) => m.identityKey === part.identityKey)
    if (!original) continue
    if (part.groupId !== original.groupId)
      changes.push({ op: 'move_material', ...part.binding, group_id: part.groupId })
    for (const check of part.checks) {
      if (original.checks.find((c) => c.id === check.id)?.status !== check.status)
        changes.push({
          op: 'set_check',
          ...part.binding,
          check_id: check.id,
          status: check.status,
          provenance: 'user_confirmed',
        })
    }
  }
  for (const rel of data.relations) {
    if (base.relations.find((r) => r.id === rel.id)?.status === rel.status) continue
    for (const edge of relationInput(rel)) changes.push({ op: 'set_relation', ...edge })
  }
  const model = state.customJsonOverride
  if (model)
    changes.push({
      op: 'import_model',
      raw_text: model.rawText ?? model.formattedJson,
      file_name: model.fileName,
    })
  return changes
}

export function changeSummary(data: SystemWorkbenchData, change: WorkbenchChange): string {
  const groupName = (id: string) => data.groups.find((g) => g.id === id)?.name
  switch (change.op) {
    case 'set_check': {
      const part = data.materials.find(
        (m) =>
          m.binding?.material_id === change.material_id &&
          m.binding.part_fingerprint === change.part_fingerprint,
      )
      const check = part?.checks.find((c) => c.id === change.check_id)
      return check ? [part?.name, check.title, check.statusLabel].join(' · ') : '—'
    }
    case 'move_material': {
      const part = data.materials.find(
        (m) =>
          m.binding?.material_id === change.material_id &&
          m.binding.part_fingerprint === change.part_fingerprint,
      )
      return part ? part.name + ' → ' + part.roleLabel : '—'
    }
    case 'set_relation': {
      const relation = data.relations.find((r) => r.cloud && sameRelationBinding(r.cloud, change))
      return relation ? [relation.displayPair, relation.kindLabel, relation.statusLabel].join(' · ') : '—'
    }
    case 'import_model':
      return data.jsonImport.fileName
    case 'order_groups':
      return data.groups.map((g) => g.name).join(' → ')
    case 'delete_group':
    case 'upsert_group':
      return groupName(change.group_id) ?? '—'
  }
}

export type WorkbenchConflictOverlap = {
  change: WorkbenchChange
  reason:
    | 'group_changed'
    | 'group_order_changed'
    | 'material_moved'
    | 'material_changed'
    | 'check_changed'
    | 'relation_changed'
    | 'model_changed'
    | 'base_missing'
}

export type ReconcileResult =
  | {
      kind: 'clean'
      changes: WorkbenchChange[]
      dropped: WorkbenchChange[]
    }
  | {
      kind: 'overlap'
      overlaps: WorkbenchConflictOverlap[]
      cleanChanges: WorkbenchChange[]
    }

export type WorkbenchDraft = {
  base?: CloudWorkbench
  view: SystemWorkbenchData
  input: SaveWorkbench
  saving?: boolean
  retained?: boolean
  error?: 'limit' | 'conflict' | 'missing_project_write_scope' | 'unavailable'
  overlaps?: WorkbenchConflictOverlap[]
}

function sameRelationBinding(a: CloudRelation, b: CloudRelation): boolean {
  return (
    a.relation_id === b.relation_id &&
    (a.relation_fingerprint ?? null) === (b.relation_fingerprint ?? null) &&
    a.relation_kind === b.relation_kind &&
    a.from_material_id === b.from_material_id &&
    a.from_part_fingerprint === b.from_part_fingerprint &&
    a.from_port === b.from_port &&
    a.to_material_id === b.to_material_id &&
    a.to_part_fingerprint === b.to_part_fingerprint &&
    a.to_port === b.to_port
  )
}

export function cloudWorkbenchOf(detail: Detail): CloudWorkbench | undefined {
  const wb = detail.workbench
  return wb && 'workbench_revision' in wb ? wb : undefined
}

function sameRelativeOrder(baseOrder: string[], candidateOrder: string[]): boolean {
  const baseSet = new Set(baseOrder)
  const filtered = candidateOrder.filter((id) => baseSet.has(id))
  return filtered.length === baseOrder.length && filtered.every((id, idx) => id === baseOrder[idx])
}

export function reconcileDraftWithCloud(
  draft: WorkbenchDraft,
  latest: CloudWorkbench | undefined,
): ReconcileResult {
  const base = draft.base
  if (!base || !latest) {
    return {
      kind: 'overlap',
      overlaps: draft.input.changes.map((change) => ({ change, reason: 'base_missing' })),
      cleanChanges: [],
    }
  }
  const overlaps: WorkbenchConflictOverlap[] = []
  const cleanChanges: WorkbenchChange[] = []
  const dropped: WorkbenchChange[] = []

  const baseGroups = new Map(base.groups.map((g) => [g.group_id, g.name]))
  const cloudGroups = new Map(latest.groups.map((g) => [g.group_id, g.name]))

  for (const change of draft.input.changes) {
    switch (change.op) {
      case 'upsert_group': {
        const baseName = baseGroups.get(change.group_id) ?? null
        const cloudName = cloudGroups.get(change.group_id) ?? null
        if (cloudName === change.name) {
          dropped.push(change)
        } else if (cloudName !== baseName) {
          overlaps.push({ change, reason: 'group_changed' })
        } else {
          cleanChanges.push(change)
        }
        break
      }
      case 'delete_group': {
        const baseName = baseGroups.get(change.group_id) ?? null
        const cloudName = cloudGroups.get(change.group_id) ?? null
        if (cloudName === null) {
          dropped.push(change)
        } else {
          const cloudMovedIntoGroup = latest.material_group_overrides.some(
            (o) =>
              o.group_id === change.group_id &&
              !base.material_group_overrides.some(
                (bo) => bo.material_id === o.material_id && bo.group_id === change.group_id,
              ),
          )
          if (cloudName !== baseName || cloudMovedIntoGroup) {
            overlaps.push({ change, reason: 'group_changed' })
          } else {
            cleanChanges.push(change)
          }
        }
        break
      }
      case 'order_groups': {
        const baseOrder = base.group_order
        const cloudOrder = latest.group_order
        const localOrder = change.group_order
        if (JSON.stringify(cloudOrder) === JSON.stringify(localOrder)) {
          dropped.push(change)
        } else if (JSON.stringify(cloudOrder) === JSON.stringify(baseOrder)) {
          cleanChanges.push(change)
        } else {
          let effectiveBase = baseOrder
          if (effectiveBase.length === 0) {
            const cloudAddedGroups = new Set(
              latest.groups.filter((g) => !baseGroups.has(g.group_id)).map((g) => g.group_id),
            )
            const localAddedGroups = new Set(
              draft.input.changes
                .filter((c): c is Extract<WorkbenchChange, { op: 'upsert_group' }> => c.op === 'upsert_group')
                .filter((c) => !baseGroups.has(c.group_id))
                .map((c) => c.group_id),
            )
            const localOrderSet = new Set(localOrder)
            const sharedExistingInCloud = cloudOrder.filter(
              (id) => localOrderSet.has(id) && !cloudAddedGroups.has(id) && !localAddedGroups.has(id),
            )
            if (sharedExistingInCloud.length > 0 && sameRelativeOrder(sharedExistingInCloud, localOrder)) {
              effectiveBase = sharedExistingInCloud
            }
          }
          const baseSet = new Set(effectiveBase)
          const cloudNew = new Set(cloudOrder.filter((id) => !baseSet.has(id)))
          const localNew = localOrder.filter((id) => !baseSet.has(id))
          const hasIdCollision = localNew.some((id) => cloudNew.has(id))
          if (
            !hasIdCollision &&
            sameRelativeOrder(effectiveBase, cloudOrder) &&
            sameRelativeOrder(effectiveBase, localOrder)
          ) {
            cleanChanges.push({
              op: 'order_groups',
              group_order: [...cloudOrder, ...localNew.filter((id) => !cloudOrder.includes(id))],
            })
          } else {
            overlaps.push({ change, reason: 'group_order_changed' })
          }
        }
        break
      }
      case 'move_material': {
        const matExists = latest.materials.some(
          (m) => m.material_id === change.material_id && m.part_fingerprint === change.part_fingerprint,
        )
        if (!matExists) {
          overlaps.push({ change, reason: 'material_changed' })
          break
        }
        const targetWasDeleted =
          change.group_id !== null &&
          baseGroups.has(change.group_id) &&
          !cloudGroups.has(change.group_id)
        if (targetWasDeleted) {
          overlaps.push({ change, reason: 'group_changed' })
          break
        }
        const baseOvr =
          base.material_group_overrides.find((o) => o.material_id === change.material_id)?.group_id ?? null
        const cloudOvr =
          latest.material_group_overrides.find((o) => o.material_id === change.material_id)?.group_id ?? null
        if (cloudOvr === change.group_id) {
          dropped.push(change)
        } else if (cloudOvr !== baseOvr) {
          overlaps.push({ change, reason: 'material_moved' })
        } else {
          cleanChanges.push(change)
        }
        break
      }
      case 'set_check': {
        const matExists = latest.materials.some(
          (m) => m.material_id === change.material_id && m.part_fingerprint === change.part_fingerprint,
        )
        if (!matExists) {
          overlaps.push({ change, reason: 'material_changed' })
          break
        }
        const baseChk = base.checks.find(
          (c) => c.material_id === change.material_id && c.check_id === change.check_id,
        )
        const cloudChk = latest.checks.find(
          (c) => c.material_id === change.material_id && c.check_id === change.check_id,
        )
        if (cloudChk?.status === change.status) {
          dropped.push(change)
        } else if (cloudChk?.status !== baseChk?.status) {
          overlaps.push({ change, reason: 'check_changed' })
        } else {
          cleanChanges.push(change)
        }
        break
      }
      case 'set_relation': {
        const fromExists = latest.materials.some(
          (m) =>
            m.material_id === change.from_material_id && m.part_fingerprint === change.from_part_fingerprint,
        )
        const toExists = latest.materials.some(
          (m) => m.material_id === change.to_material_id && m.part_fingerprint === change.to_part_fingerprint,
        )
        if (!fromExists || !toExists) {
          overlaps.push({ change, reason: 'material_changed' })
          break
        }
        const baseRel = base.relations.find((r) => r.relation_id === change.relation_id)
        const cloudRel = latest.relations.find((r) => r.relation_id === change.relation_id)
        if (
          (cloudRel && !sameRelationBinding(cloudRel, change)) ||
          (baseRel && !sameRelationBinding(baseRel, change))
        ) {
          overlaps.push({ change, reason: 'relation_changed' })
        } else if (cloudRel?.status === change.status) {
          dropped.push(change)
        } else if (cloudRel?.status !== baseRel?.status) {
          overlaps.push({ change, reason: 'relation_changed' })
        } else {
          cleanChanges.push(change)
        }
        break
      }
      case 'import_model': {
        const baseRaw = base.imported_model?.raw_text ?? null
        const cloudRaw = latest.imported_model?.raw_text ?? null
        if (cloudRaw === change.raw_text) {
          dropped.push(change)
        } else if (cloudRaw !== baseRaw) {
          overlaps.push({ change, reason: 'model_changed' })
        } else {
          cleanChanges.push(change)
        }
        break
      }
    }
  }

  if (overlaps.length > 0) {
    return { kind: 'overlap', overlaps, cleanChanges }
  }
  return { kind: 'clean', changes: cleanChanges, dropped }
}

export function checkedAnalysis(
  request: AnalysisRequest,
  reply: AnalysisResponse,
  data: SystemWorkbenchData,
  context: WorkbenchAgentAnalysis,
): WorkbenchAgentAnalysis | undefined {
  const ids = request.selectedMaterialIds
  const fingerprints = reply.part_fingerprints
  if (
    reply.schema_version !== 1 ||
    reply.request_id !== request.requestId ||
    reply.project_id !== request.projectId ||
    reply.snapshot_seq !== request.snapshotSeq ||
    reply.revision !== request.revision ||
    reply.workbench_revision !== request.workbenchRevision ||
    reply.locale !== request.locale ||
    reply.question !== request.question ||
    !fingerprints ||
    Object.keys(fingerprints).length !== ids.length ||
    !ids.every(
      (id) =>
        fingerprints[id] &&
        fingerprints[id] === data.materials.find((m) => m.id === id)?.binding?.part_fingerprint,
    )
  )
    return
  return {
    ...context,
    source: 'remote_agent',
    remote: reply,
    summary: reply.summary,
    advisoryNote: reply.advisory_note,
    unknownDirectRelation: reply.unknown_direct_relation,
    evidenceSource: reply.provenance === 'local_heuristic' ? 'local_inference' : reply.provenance,
    highlightedRelationIds: reply.highlighted_relation_ids,
  }
}
