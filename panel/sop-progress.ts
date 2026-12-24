import {
  buildLineKey,
  type BomLineChange,
  type ItemSopProgress,
  type SopStepStatus,
  type StagedBomProposal,
} from '../shared/bot-loop-contract.ts'
import { translate, type Key } from '../shared/i18n.ts'
import { parseBomTable } from '../shared/localizer-runtime.ts'
import type { Locale } from '../shared/protocol.ts'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}

function sopSvg(status: SopStepStatus): SVGSVGElement | HTMLSpanElement {
  if (status === 'pending') {
    const dot = el('span', 'sopDot sop-pending')
    dot.setAttribute('aria-hidden', 'true')
    return dot
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('sopIcon', `sop-${status}`)
  if (status === 'running') {
    svg.classList.add('sopSpinner')
    const circle = document.createElementNS(svg.namespaceURI, 'path')
    circle.setAttribute('d', 'M12 3a9 9 0 1 0 9 9')
    svg.append(circle)
  } else if (status === 'completed') {
    svg.classList.add('sopCheck')
    const check = document.createElementNS(svg.namespaceURI, 'path')
    check.setAttribute('d', 'M5 12.5l4.5 4.5L19 7.5')
    svg.append(check)
  } else if (status === 'failed') {
    svg.classList.add('sopAlert')
    const p1 = document.createElementNS(svg.namespaceURI, 'path')
    p1.setAttribute('d', 'M12 8v5M12 16.5h.01M10.3 3.6L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.6a2 2 0 0 0-3.4 0z')
    svg.append(p1)
  } else {
    svg.classList.add('sopUnknown')
    const p1 = document.createElementNS(svg.namespaceURI, 'path')
    p1.setAttribute('d', 'M12 17h.01M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2-3 4M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z')
    svg.append(p1)
  }
  return svg
}

function statusKey(status: SopStepStatus): Key {
  switch (status) {
    case 'pending':
      return 'sop.pending'
    case 'running':
      return 'sop.running'
    case 'completed':
      return 'sop.completed'
    case 'failed':
      return 'sop.failed'
    default:
      return 'sop.unknown'
  }
}

function stlKey(state: ItemSopProgress['stlVerificationState']): Key {
  if (state === 'verified') return 'sop.stlVerified'
  if (state === 'unverified') return 'sop.stlUnverified'
  return 'sop.stlNotApplicable'
}

export function matchItemProgress(
  items: readonly ItemSopProgress[] | undefined,
  lineName: string,
  lineSku: string,
  index: number,
): ItemSopProgress | undefined {
  if (!items?.length) return undefined
  const expectedKey = buildLineKey(lineName, index, lineSku)
  return (
    items.find((item) => item.lineKey === expectedKey) ??
    (lineSku ? items.find((item) => item.sku && item.sku.toLowerCase() === lineSku.toLowerCase()) : undefined) ??
    items.find((item) => item.partName.toLowerCase() === lineName.toLowerCase())
  )
}

export function renderItemSopProgress(
  item: ItemSopProgress,
  locale: Locale,
  onRetry?: (item: ItemSopProgress) => void,
): HTMLDivElement {
  const t = (key: Key, args?: Record<string, string | number>) => translate(locale, key, args)
  const wrap = el('div', `partSop sopState-${item.status}`)
  wrap.dataset.sopStatus = item.status
  wrap.dataset.lineKey = item.lineKey

  const trigger = el('div', 'sopTrigger')
  trigger.tabIndex = 0
  trigger.setAttribute('role', 'group')
  const progressText = t('sop.progress', {
    done: item.completedSteps,
    total: item.totalSteps,
    pct: item.percent,
  })
  trigger.setAttribute('aria-label', `${t(statusKey(item.status))} · ${progressText}`)

  const summaryRow = el('div', 'sopSummary')
  summaryRow.append(sopSvg(item.status))
  summaryRow.append(el('span', `sopStatusLabel sop-${item.status}`, t(statusKey(item.status))))

  if (item.status === 'running' && item.currentAction) {
    summaryRow.append(el('span', 'sopAction', item.currentAction))
  } else if (item.status === 'failed' && item.errorReason) {
    summaryRow.append(el('span', 'sopError', item.errorReason))
  }

  const count = el('span', 'sopCount', `${item.completedSteps}/${item.totalSteps} (${item.percent}%)`)
  count.dataset.completedSteps = String(item.completedSteps)
  count.dataset.totalSteps = String(item.totalSteps)
  summaryRow.append(count)

  if (item.status === 'failed' && item.retryable !== false && onRetry) {
    const retryBtn = el('button', 'outline sopRetryBtn', t('sop.retryItem'))
    retryBtn.type = 'button'
    retryBtn.onclick = (e) => {
      e.stopPropagation()
      onRetry(item)
    }
    summaryRow.append(retryBtn)
  }

  const popover = el('div', 'sopPopover')
  popover.setAttribute('role', 'tooltip')
  const popHead = el('div', 'sopPopoverHead')
  popHead.append(el('strong', '', item.partName), el('span', 'sopCount', progressText))
  popover.append(popHead)

  const stepList = el('ul', 'sopStepList')
  for (const step of item.steps) {
    const li = el('li', `sopStep sopStep-${step.status}`)
    li.dataset.stepStatus = step.status
    li.append(sopSvg(step.status))
    const textWrap = el('div', 'sopStepText')
    textWrap.append(el('span', 'sopStepLabel', step.label))
    if (step.detail) textWrap.append(el('span', 'sopStepDetail', step.detail))
    li.append(textWrap)
    stepList.append(li)
  }
  popover.append(stepList)

  const footer = el('div', 'sopPopoverFoot')
  const stlBadge = el(
    'span',
    `sopStlBadge sopStl-${item.stlVerificationState}`,
    t(stlKey(item.stlVerificationState)),
  )
  stlBadge.dataset.stlState = item.stlVerificationState
  footer.append(stlBadge)
  if (item.updatedAt) {
    const formatted = Number.isFinite(Date.parse(item.updatedAt))
      ? new Date(item.updatedAt).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : item.updatedAt
    footer.append(el('span', 'muted', t('sop.updatedAt', { time: formatted })))
  }
  popover.append(footer)

  trigger.append(summaryRow, popover)
  wrap.append(trigger)
  return wrap
}

export type ParsedBomRow = {
  name: string
  quantity: number
  mpn?: string
  supplier_part?: string
  supplier?: string
  designator?: string
  locked?: boolean
  notes?: string
}

export type ComputedBomDiffRow = {
  changeType: 'add' | 'update' | 'remove'
  before?: ParsedBomRow
  after?: ParsedBomRow
  reason?: string
}

export type ComputedProposalDiff = {
  rows: ComputedBomDiffRow[]
  mismatchWithReported: boolean
}

function normalizeText(value?: string): string {
  return (value ?? '').replace(/\r\n/g, '\n').trim()
}

function parseMaterialRows(raw: string): ParsedBomRow[] | null {
  const trimmed = normalizeText(raw)
  if (!trimmed) return []
  try {
    const parsed: Array<Record<string, unknown>> = /^\s*\[\s*\{/.test(trimmed)
      ? JSON.parse(trimmed)
      : (parseBomTable(trimmed).lines as Array<Record<string, unknown>>)
    if (!Array.isArray(parsed)) return null
    return parsed
      .map((item) => {
        const name = String(item.name ?? '').trim()
        if (!name) return null
        const qtyRaw = Number(item.quantity)
        const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1
        const mpn = item.mpn ? String(item.mpn).trim() : ''
        const supplierPart = item.supplier_part ? String(item.supplier_part).trim() : ''
        const supplier = item.supplier ? String(item.supplier).trim() : ''
        const designator = item.designator ? String(item.designator).trim() : ''
        const notes = item.notes ? String(item.notes).trim() : ''
        const locked = Boolean(item.locked)
        const row: ParsedBomRow = { name, quantity }
        if (mpn) row.mpn = mpn
        if (supplierPart) row.supplier_part = supplierPart
        if (supplier) row.supplier = supplier
        if (designator) row.designator = designator
        if (locked) row.locked = true
        if (notes) row.notes = notes
        return row
      })
      .filter((row): row is ParsedBomRow => row !== null)
  } catch {
    return null
  }
}

function rowSku(row?: ParsedBomRow): string {
  return row?.mpn || row?.supplier_part || ''
}

function rowsEqual(a: ParsedBomRow, b: ParsedBomRow): boolean {
  return (
    a.name === b.name &&
    a.quantity === b.quantity &&
    (a.mpn ?? '') === (b.mpn ?? '') &&
    (a.supplier_part ?? '') === (b.supplier_part ?? '') &&
    (a.supplier ?? '') === (b.supplier ?? '') &&
    (a.designator ?? '') === (b.designator ?? '') &&
    Boolean(a.locked) === Boolean(b.locked) &&
    (a.notes ?? '') === (b.notes ?? '')
  )
}

function rowSignature(row: ParsedBomRow): string {
  return [
    row.designator?.toLowerCase() ?? '',
    row.name.toLowerCase(),
    rowSku(row).toLowerCase(),
  ].join('|')
}

function findReasonForRow(
  reported: readonly BomLineChange[],
  before?: ParsedBomRow,
  after?: ParsedBomRow,
): string | undefined {
  const names = new Set(
    [before?.name, after?.name].filter((s): s is string => Boolean(s)).map((s) => s.toLowerCase()),
  )
  const skus = new Set(
    [rowSku(before), rowSku(after)].filter(Boolean).map((s) => s.toLowerCase()),
  )
  return reported.find((c) => {
    if (!c.reason) return false
    const cNames = [c.before?.name, c.after?.name].filter((s): s is string => Boolean(s)).map((s) => s.toLowerCase())
    const cSkus = [c.before?.sku, c.after?.sku].filter((s): s is string => Boolean(s)).map((s) => s.toLowerCase())
    return cNames.some((n) => names.has(n)) || cSkus.some((s) => skus.has(s))
  })?.reason
}

function reportedMatchesActual(
  actual: readonly ComputedBomDiffRow[],
  reported: readonly BomLineChange[],
): boolean {
  if (actual.length !== reported.length) return false
  const used = new Set<number>()
  for (const row of actual) {
    const idx = reported.findIndex((rep, i) => {
      if (used.has(i) || rep.changeType !== row.changeType) return false
      const beforeMatch =
        (!row.before && !rep.before) ||
        (Boolean(row.before && rep.before) &&
          row.before!.name.toLowerCase() === rep.before!.name.toLowerCase() &&
          row.before!.quantity === rep.before!.quantity &&
          rowSku(row.before).toLowerCase() === (rep.before!.sku ?? '').toLowerCase())
      const afterMatch =
        (!row.after && !rep.after) ||
        (Boolean(row.after && rep.after) &&
          row.after!.name.toLowerCase() === rep.after!.name.toLowerCase() &&
          row.after!.quantity === rep.after!.quantity &&
          rowSku(row.after).toLowerCase() === (rep.after!.sku ?? '').toLowerCase())
      return beforeMatch && afterMatch
    })
    if (idx < 0) return false
    used.add(idx)
  }
  return true
}

export function computeActualBomDiff(
  baselineMaterials: string | undefined,
  proposedMaterials: string,
  reportedChanges: readonly BomLineChange[],
): ComputedProposalDiff | null {
  if (baselineMaterials === undefined) return null
  const baseRows = parseMaterialRows(baselineMaterials)
  const propRows = parseMaterialRows(proposedMaterials)
  if (!baseRows || !propRows) {
    const baseLines = normalizeText(baselineMaterials)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    const propLines = normalizeText(proposedMaterials)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    const propSet = new Set(propLines)
    const baseSet = new Set(baseLines)
    const rows: ComputedBomDiffRow[] = []
    for (const line of baseLines) {
      if (!propSet.has(line)) rows.push({ changeType: 'remove', before: { name: line, quantity: 1 } })
    }
    for (const line of propLines) {
      if (!baseSet.has(line)) rows.push({ changeType: 'add', after: { name: line, quantity: 1 } })
    }
    return {
      rows,
      mismatchWithReported: rows.length > 0 && !reportedMatchesActual(rows, reportedChanges),
    }
  }

  const matchedBase = new Set<number>()
  const matchedProp = new Set<number>()
  const rows: ComputedBomDiffRow[] = []

  // Pass 1: exact signature match (designator + name + sku)
  for (let bi = 0; bi < baseRows.length; bi++) {
    const sig = rowSignature(baseRows[bi])
    const pi = propRows.findIndex((p, idx) => !matchedProp.has(idx) && rowSignature(p) === sig)
    if (pi >= 0) {
      matchedBase.add(bi)
      matchedProp.add(pi)
      if (!rowsEqual(baseRows[bi], propRows[pi])) {
        rows.push({
          changeType: 'update',
          before: baseRows[bi],
          after: propRows[pi],
          reason: findReasonForRow(reportedChanges, baseRows[bi], propRows[pi]),
        })
      }
    }
  }

  // Pass 2: same normalized name (or same designator) for field/SKU/qty/locked/notes updates
  for (let bi = 0; bi < baseRows.length; bi++) {
    if (matchedBase.has(bi)) continue
    const b = baseRows[bi]
    const pi = propRows.findIndex(
      (p, idx) =>
        !matchedProp.has(idx) &&
        ((b.designator && p.designator && b.designator.toLowerCase() === p.designator.toLowerCase()) ||
          b.name.toLowerCase() === p.name.toLowerCase()),
    )
    if (pi >= 0) {
      matchedBase.add(bi)
      matchedProp.add(pi)
      if (!rowsEqual(b, propRows[pi])) {
        rows.push({
          changeType: 'update',
          before: b,
          after: propRows[pi],
          reason: findReasonForRow(reportedChanges, b, propRows[pi]),
        })
      }
    }
  }

  // Pass 3: same index swap among remaining unmatched rows (e.g. part replacement SHT40 -> SHT45)
  for (let bi = 0; bi < baseRows.length; bi++) {
    if (matchedBase.has(bi)) continue
    if (bi < propRows.length && !matchedProp.has(bi)) {
      matchedBase.add(bi)
      matchedProp.add(bi)
      rows.push({
        changeType: 'update',
        before: baseRows[bi],
        after: propRows[bi],
        reason: findReasonForRow(reportedChanges, baseRows[bi], propRows[bi]),
      })
    }
  }

  // Remaining unmatched baseline rows were removed in proposedMaterials
  for (let bi = 0; bi < baseRows.length; bi++) {
    if (matchedBase.has(bi)) continue
    rows.push({
      changeType: 'remove',
      before: baseRows[bi],
      reason: findReasonForRow(reportedChanges, baseRows[bi], undefined),
    })
  }

  // Remaining unmatched proposed rows were added in proposedMaterials
  for (let pi = 0; pi < propRows.length; pi++) {
    if (matchedProp.has(pi)) continue
    rows.push({
      changeType: 'add',
      after: propRows[pi],
      reason: findReasonForRow(reportedChanges, undefined, propRows[pi]),
    })
  }

  // Check if any field-only edits (locked/notes/designator/supplier) exist that BomLineChange cannot express
  const hasMetadataOnlyEdit = rows.some(
    (r) =>
      r.changeType === 'update' &&
      r.before &&
      r.after &&
      r.before.name === r.after.name &&
      r.before.quantity === r.after.quantity &&
      rowSku(r.before) === rowSku(r.after),
  )

  return {
    rows,
    mismatchWithReported:
      hasMetadataOnlyEdit || !reportedMatchesActual(rows, reportedChanges),
  }
}

function formatBomRow(row: ParsedBomRow, locale: Locale): string {
  const t = (key: Key, vars?: Record<string, string | number>) => translate(locale, key, vars)
  const sku = rowSku(row)
  const parts = [`${row.name}${sku ? ` [${sku}]` : ''} ×${row.quantity}`]
  if (row.designator) parts.push(row.designator)
  if (row.supplier) parts.push(row.supplier)
  if (row.locked) parts.push(t('proposal.fieldLocked'))
  if (row.notes) parts.push(t('proposal.fieldNotes', { text: row.notes }))
  return parts.join(' · ')
}

export function renderProposalBar(args: {
  proposal: StagedBomProposal
  locale: Locale
  busy: boolean
  baselineMaterials?: string
  onViewDiff: () => void
  onConfirm: (rebaseToLatest: boolean) => void
  onDismiss: () => void
}): HTMLDivElement {
  const { proposal, locale, busy, baselineMaterials, onViewDiff, onConfirm, onDismiss } = args
  const t = (key: Key, vars?: Record<string, string | number>) => translate(locale, key, vars)
  const bar = el('div', `proposalBar is-${proposal.status}`)
  bar.dataset.proposalStatus = proposal.status
  bar.dataset.taskRunId = proposal.taskRunId
  bar.dataset.proposalId = proposal.proposalId

  const actualDiff = computeActualBomDiff(baselineMaterials, proposal.proposedMaterials, proposal.changes)
  const changeCount = actualDiff ? actualDiff.rows.length || proposal.changes.length || 1 : proposal.changes.length || 1

  const titleText =
    proposal.status === 'conflict'
      ? t('proposal.conflictTitle')
      : proposal.status === 'failed'
        ? t('proposal.failedTitle')
        : t('proposal.pendingTitle', { n: changeCount })

  const descText =
    proposal.status === 'conflict'
      ? proposal.conflictReason || t('proposal.pendingDesc')
      : proposal.status === 'failed'
        ? proposal.errorDetail || t('proposal.pendingDesc')
        : proposal.summary || t('proposal.pendingDesc')

  const info = el('div', 'proposalInfo')
  info.append(el('strong', '', titleText), el('span', 'muted', descText))

  const actions = el('div', 'proposalActions')
  const diffBtn = el('button', 'outline', t('proposal.viewDiff'))
  diffBtn.type = 'button'
  diffBtn.onclick = (e) => {
    e.stopPropagation()
    onViewDiff()
  }

  const confirmLabel =
    proposal.status === 'conflict'
      ? t('proposal.retryLatestBtn')
      : proposal.status === 'failed'
        ? t('proposal.retryBtn')
        : t('proposal.confirmBtn')
  const confirmBtn = el('button', 'filled proposalConfirmBtn', confirmLabel)
  confirmBtn.type = 'button'
  confirmBtn.disabled = busy || proposal.status === 'applying'
  confirmBtn.onclick = (e) => {
    e.stopPropagation()
    onConfirm(proposal.status === 'conflict')
  }

  const dismissBtn = el('button', 'outline proposalDismissBtn', t('proposal.dismissBtn'))
  dismissBtn.type = 'button'
  dismissBtn.disabled = busy || proposal.status === 'applying'
  dismissBtn.onclick = (e) => {
    e.stopPropagation()
    onDismiss()
  }

  actions.append(diffBtn, confirmBtn, dismissBtn)
  bar.append(info, actions)
  return bar
}

export function renderProposalDiffBody(
  proposal: StagedBomProposal,
  locale: Locale,
  baselineMaterials?: string,
): HTMLDivElement {
  const t = (key: Key, vars?: Record<string, string | number>) => translate(locale, key, vars)
  const container = el('div', 'diffList')
  if (proposal.status === 'conflict' && proposal.conflictReason) {
    container.append(el('p', 'warn', proposal.conflictReason))
  }
  if (proposal.status === 'failed' && proposal.errorDetail) {
    container.append(el('p', 'warn', proposal.errorDetail))
  }

  const actualDiff = computeActualBomDiff(baselineMaterials, proposal.proposedMaterials, proposal.changes)
  if (actualDiff) {
    if (actualDiff.mismatchWithReported) {
      const mismatchNote = el('p', 'warn diffMismatchWarn', t('proposal.diffMismatchWarn'))
      mismatchNote.dataset.diffMismatch = 'true'
      container.append(mismatchNote)
    }
    container.append(el('strong', 'diffSectionTitle', t('proposal.diffActualHeading')))
    if (actualDiff.rows.length === 0) {
      container.append(el('p', 'muted', t('proposal.diffNoChanges')))
    } else {
      for (const change of actualDiff.rows) {
        const row = el('div', `diffRow diff-${change.changeType}`)
        row.dataset.changeType = change.changeType
        const badgeKey: Key =
          change.changeType === 'add'
            ? 'proposal.changeAdd'
            : change.changeType === 'remove'
              ? 'proposal.changeRemove'
              : 'proposal.changeUpdate'
        row.append(el('span', `diffTag diffTag-${change.changeType}`, t(badgeKey)))
        const detail = el('div', 'diffDetail')
        if (change.before) {
          detail.append(el('span', 'diffBefore', `- ${formatBomRow(change.before, locale)}`))
        }
        if (change.after) {
          detail.append(el('span', 'diffAfter', `+ ${formatBomRow(change.after, locale)}`))
        }
        if (change.reason) detail.append(el('span', 'muted', change.reason))
        row.append(detail)
        container.append(row)
      }
    }
  } else {
    for (const change of proposal.changes) {
      const row = el('div', `diffRow diff-${change.changeType}`)
      row.dataset.changeType = change.changeType
      const badgeKey: Key =
        change.changeType === 'add'
          ? 'proposal.changeAdd'
          : change.changeType === 'remove'
            ? 'proposal.changeRemove'
            : 'proposal.changeUpdate'
      row.append(el('span', `diffTag diffTag-${change.changeType}`, t(badgeKey)))
      const detail = el('div', 'diffDetail')
      if (change.before) {
        detail.append(
          el(
            'span',
            'diffBefore',
            `- ${change.before.name}${change.before.sku ? ` [${change.before.sku}]` : ''} ×${change.before.quantity}`,
          ),
        )
      }
      if (change.after) {
        detail.append(
          el(
            'span',
            'diffAfter',
            `+ ${change.after.name}${change.after.sku ? ` [${change.after.sku}]` : ''} ×${change.after.quantity}`,
          ),
        )
      }
      if (change.reason) detail.append(el('span', 'muted', change.reason))
      row.append(detail)
      container.append(row)
    }
  }

  const rawSection = el('div', 'diffPayloadSection')
  rawSection.append(
    el('strong', 'diffSectionTitle', t('proposal.diffFullPayloadHeading')),
    el('pre', 'diffRawPayload', proposal.proposedMaterials),
  )
  container.append(rawSection)
  return container
}
