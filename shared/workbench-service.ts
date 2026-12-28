import type {
  AnalysisRequest,
  AnalysisResponse,
  CloudRelation,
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
      const relation = data.relations.find(
        (r) => r.cloud?.relation_fingerprint === change.relation_fingerprint && r.id === change.relation_id,
      )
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

export type WorkbenchDraft = {
  view: SystemWorkbenchData
  input: SaveWorkbench
  saving?: boolean
  error?: 'limit' | 'conflict' | 'missing_project_write_scope' | 'unavailable'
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
