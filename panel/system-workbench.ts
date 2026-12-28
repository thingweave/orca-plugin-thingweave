import { translate } from '../shared/i18n.ts'
import type { Locale } from '../shared/protocol.ts'
import {
  countConfirmedChecks,
  formatItemCount,
  getActiveCheck,
  getSelectedMaterial,
  isImportPreviewStale,
  type SystemWorkbenchData,
  type SystemWorkbenchState,
  type WorkbenchCheckStatus,
  type WorkbenchEvidenceSource,
  type WorkbenchImportSourceKind,
  type WorkbenchMaterial,
  type WorkbenchMaterialCheck,
  type WorkbenchRelation,
  type WorkbenchStepId,
} from '../shared/workbench-model.ts'

export type SystemWorkbenchCallbacks = {
  onBack: () => void
  onSample?: () => void
  onEditBom?: () => void
  onQuestion?: (value: string) => void
  onSelectStep: (step: WorkbenchStepId) => void
  onToggleSource: () => void
  onSelectMaterial: (materialId: string) => void
  onSelectCheck: (materialId: string, checkId: string) => void
  onSetCheckStatus?: (materialId: string, checkId: string, status: WorkbenchCheckStatus) => void
  onSkipCheck?: () => void
  onAddGroup?: () => void
  onMoveGroup?: (groupId: string, direction: 'up' | 'down') => void
  onReorderGroup?: (sourceGroupId: string, targetGroupId: string) => void
  onAssignMaterialGroup?: (materialId: string, targetGroupId: string) => void
  onUndoNewGroup?: () => void
  onEditRelations?: (relationId?: string) => void
  onEnterMultiSelect?: () => void
  onExitMultiSelect?: () => void
  onToggleMultiSelectMaterial?: (materialId: string) => void
  onRemoveMultiSelectMaterial?: (materialId: string) => void
  onClearMultiSelect?: () => void
  onAskAgentRelations?: () => void
  onAgentStatusClick?: () => void
  onPreviewSource?: (kind: WorkbenchImportSourceKind) => void
  onImportFile?: (kind: WorkbenchImportSourceKind, file: File) => void
  onToggleRawSource?: () => void
  onConfirmImport?: () => void
  onAdvanceCheckStage?: () => void
  onToggleDraftRelation?: (relationId: string) => void
  onCommitImportRelations?: () => void
  onSkipImportChecks?: () => void
}

export type RelationDialogCallbacks = {
  onToggleModalRelation: (relationId: string) => void
  onSaveModal: () => void
  onCloseModal: () => void
}

export type GroupDialogCallbacks = {
  onInputName: (name: string) => void
  onCycleSuggestion: () => void
  onSubmit: () => void
  onClose: () => void
}

type WorkbenchDragPayload = { kind: 'group'; id: string } | { kind: 'material'; id: string }

const DRAG_MIME = 'application/x-thingweave-drag'
let activeDrag: WorkbenchDragPayload | null = null

function writeDragPayload(e: DragEvent, payload: WorkbenchDragPayload) {
  activeDrag = payload
  if (!e.dataTransfer) return
  e.dataTransfer.effectAllowed = 'move'
  try {
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload))
    e.dataTransfer.setData('text/plain', `${payload.kind}:${payload.id}`)
  } catch {
    // Some synthetic DragEvents expose read-only DataTransfer.
  }
}

function readDragPayload(e: DragEvent): WorkbenchDragPayload | null {
  const dt = e.dataTransfer
  if (dt) {
    try {
      const rawJson = dt.getData(DRAG_MIME)
      if (rawJson) {
        const parsed: unknown = JSON.parse(rawJson)
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          'kind' in parsed &&
          'id' in parsed &&
          (parsed.kind === 'group' || parsed.kind === 'material') &&
          typeof parsed.id === 'string' &&
          parsed.id.length > 0
        ) {
          return { kind: parsed.kind, id: parsed.id }
        }
      }
      const rawText = dt.getData('text/plain')
      if (rawText.startsWith('group:') && rawText.length > 6) {
        return { kind: 'group', id: rawText.slice(6) }
      }
      if (rawText.startsWith('material:') && rawText.length > 9) {
        return { kind: 'material', id: rawText.slice(9) }
      }
    } catch {
      // Ignore malformed DataTransfer payloads and fall back to activeDrag.
    }
  }
  return activeDrag
}

function clearDragVisuals() {
  for (const el of document.querySelectorAll('.isDragging, .isDropTarget, .isMaterialDropTarget')) {
    el.classList.remove('isDragging', 'isDropTarget', 'isMaterialDropTarget')
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const REF_W = 662
const REF_H = 412
const NODE_W = 200
const NODE_H = 84

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function makeSvg(width: number, height: number, viewBox: string, className = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.classList.add(className)
  return svg
}

function makePath(d: string, attrs: Record<string, string | number>): SVGPathElement {
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', d)
  for (const [key, value] of Object.entries(attrs)) {
    path.setAttribute(key, String(value))
  }
  return path
}

function topologyIcon(): SVGSVGElement {
  const svg = makeSvg(20, 20, '0 0 20 20', 'swTopologyIcon')
  svg.append(
    makePath('M2.91667 10H7.5M12.5 10H17.0833M10 2.91667V7.5M10 12.5V17.0833M7.5 7.5H12.5V12.5H7.5V7.5Z', {
      stroke: '#60cda1',
      'stroke-width': 1.29,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  )
  return svg
}

function stepChevronIcon(): SVGSVGElement {
  const svg = makeSvg(12, 12, '0 0 12 12', 'swStepChevron')
  svg.append(
    makePath('M4.5 3L7.5 6L4.5 9', {
      stroke: '#89968d',
      'stroke-width': 0.9,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  )
  return svg
}

function sourceChevronIcon(expanded: boolean): SVGSVGElement {
  const svg = makeSvg(14, 14, '0 0 14 14', expanded ? 'swSourceChevron' : 'swSourceChevron isCollapsed')
  svg.append(
    makePath('M4.08333 5.83333L7 8.75L9.91667 5.83333', {
      stroke: '#a5a5a5',
      'stroke-width': 1,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  )
  return svg
}

function materialCubeIcon(selected: boolean): SVGSVGElement {
  const svg = makeSvg(16, 16, '0 0 16 16', 'swCubeIcon')
  svg.append(
    makePath(
      'M2.66667 5.33333V10.6667L8 13.6667L13.3333 10.6667V5.33333L8 2.33333L2.66667 5.33333ZM13.3333 5.33333L8 8.33333M8 13.6667V8.33333M2.66667 5.33333L8 8.33333',
      {
        stroke: selected ? '#60cda1' : '#89968d',
        'stroke-width': 1.05,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      },
    ),
  )
  return svg
}

function checkboxCheckIcon(): SVGSVGElement {
  const svg = makeSvg(12, 12, '0 0 12 12', 'swCheckmarkIcon')
  svg.append(
    makePath('M2.5 6.2L4.8 8.5L9.5 3.5', {
      stroke: '#0c2419',
      'stroke-width': 1.6,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  )
  return svg
}

function legendDashIcon(): SVGSVGElement {
  const svg = makeSvg(20, 2, '0 0 20 2', 'swLegendDash')
  svg.append(
    makePath('M0.65 1H19.35', {
      stroke: '#e3bd80',
      'stroke-width': 1.3,
      'stroke-linecap': 'round',
      'stroke-dasharray': '3.33 3.33',
    }),
  )
  return svg
}

function legendSolidIcon(): SVGSVGElement {
  const svg = makeSvg(20, 2, '0 0 20 2', 'swLegendSolid')
  svg.append(
    makePath('M0.75 1H19.25', {
      stroke: '#60cda1',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
    }),
  )
  return svg
}

function documentIcon(): SVGSVGElement {
  const svg = makeSvg(16, 16, '0 0 16 16', 'swDocIcon')
  svg.append(
    makePath('M12 5L9.33333 2.33333H4V13.6667H12V5ZM9.33333 2.33333V5H12M6 8H10M6 10.6667H10', {
      stroke: '#60CDA1',
      'stroke-width': 1.03333,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  )
  return svg
}

function formatRelationPair(rel: WorkbenchRelation, data: SystemWorkbenchData): string {
  if (rel.displayPair) return rel.displayPair
  const fromMat = data.materials.find((m) => m.id === rel.fromId || m.code === rel.fromId)
  const toMat = data.materials.find((m) => m.id === rel.toId || m.code === rel.toId)
  const fromLabel = fromMat ? `${fromMat.code} ${fromMat.name}` : rel.fromId
  const toLabel = toMat ? `${toMat.code} ${toMat.name}` : rel.toId
  return `${toLabel}  →  ${fromLabel}`
}

function relationKindTitle(rel: WorkbenchRelation, locale: Locale): string {
  return translate(locale, 'wb.relation', { relKindLabel: rel.kindLabel })
}

function relationStateLabel(selected: boolean, locale: Locale): string {
  return translate(locale, selected ? 'wb.selected' : 'wb.select')
}

function renderRelationChoiceRow(
  rel: WorkbenchRelation,
  data: SystemWorkbenchData,
  selected: boolean,
  locale: Locale,
  onClick: () => void,
): HTMLButtonElement {
  const row = h('button', selected ? 'swRelationChoice isSelected' : 'swRelationChoice')
  row.type = 'button'
  row.dataset.relationId = rel.id
  row.setAttribute('aria-pressed', String(selected))
  const copy = h('span', 'swRelationChoiceCopy')
  copy.append(
    h('span', 'swRelationChoiceTitle', relationKindTitle(rel, locale)),
    h('span', 'swRelationChoicePair', formatRelationPair(rel, data)),
  )
  for (const item of rel.cloud?.evidence ?? []) copy.append(h('span', 'swRelationChoicePair', item.text))
  row.append(copy, h('span', 'swRelationChoiceState', relationStateLabel(selected, locale)))
  row.onclick = onClick
  return row
}

function attachDropAndFileInput(
  card: HTMLElement,
  kind: WorkbenchImportSourceKind,
  accept: string,
  ariaLabel: string,
  callbacks: Pick<SystemWorkbenchCallbacks, 'onImportFile'>,
): HTMLInputElement {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = accept
  input.className = 'swHiddenFileInput'
  input.tabIndex = -1
  input.dataset.importKind = kind
  input.setAttribute('aria-label', ariaLabel)
  input.onchange = () => {
    const file = input.files?.[0]
    input.value = ''
    if (file) callbacks.onImportFile?.(kind, file)
  }
  card.append(input)

  let dragDepth = 0
  card.addEventListener('dragenter', (e) => {
    e.preventDefault()
    dragDepth += 1
    card.classList.add('isDragOver')
  })
  card.addEventListener('dragover', (e) => {
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  })
  card.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) card.classList.remove('isDragOver')
  })
  card.addEventListener('drop', (e) => {
    e.preventDefault()
    dragDepth = 0
    card.classList.remove('isDragOver')
    const file = e.dataTransfer?.files?.[0]
    if (file) callbacks.onImportFile?.(kind, file)
  })
  return input
}

function renderImportStep(
  data: SystemWorkbenchData,
  wbState: SystemWorkbenchState,
  locale: Locale,
  callbacks: SystemWorkbenchCallbacks,
): HTMLElement {
  const grid = h('div', 'swImportGrid')

  const csvPreview = wbState.previewCsvOverride ?? wbState.customCsvOverride ?? data.csvImport
  const jsonPreview = wbState.previewJsonOverride ?? wbState.customJsonOverride ?? data.jsonImport
  const committedJson = wbState.customJsonOverride ?? data.jsonImport

  // Left column: 导入文件与预览
  const leftPanel = h('section', 'swPanel swImportMain')
  leftPanel.setAttribute('aria-label', translate(locale, 'wb.importFilesAndPreview'))

  const csvCard = h('div', 'swImportCard')
  csvCard.dataset.importCard = 'csv'
  const csvHead = h('div', 'swImportCardHead')
  csvHead.append(documentIcon(), h('h2', 'swImportCardTitle', translate(locale, 'wb.importPartsList')))
  const csvSub = h(
    'p',
    'swImportCardSub',
    translate(locale, 'wb.readsPartNamesAndQuantitiesModels', { csvPreviewFileName: csvPreview.fileName }),
  )
  if (wbState.previewCsvOverride || wbState.customCsvOverride)
    csvSub.prepend(translate(locale, 'wb.uploaded'))
  const csvActions = h('div', 'swImportCardActions')
  const csvBtn = h('button', 'swSecondaryBtn', translate(locale, 'wb.previewPartsList'))
  csvBtn.type = 'button'
  csvBtn.dataset.action = 'preview-csv'
  csvBtn.onclick = () => callbacks.onPreviewSource?.('csv')
  const csvUploadBtn = h('button', 'swSecondaryBtn', translate(locale, 'wb.chooseCSVFile'))
  csvUploadBtn.type = 'button'
  csvUploadBtn.dataset.action = 'upload-csv'
  csvActions.append(csvBtn, csvUploadBtn, h('span', 'swSession', translate(locale, 'wb.orDropACSVFile')))
  csvCard.append(csvHead, csvSub, csvActions)
  const csvInput = attachDropAndFileInput(
    csvCard,
    'csv',
    '.csv,text/csv',
    translate(locale, 'wb.uploadCSVPartsListFile'),
    callbacks,
  )
  csvUploadBtn.onclick = () => csvInput.click()

  const jsonCard = h('div', 'swImportCard')
  jsonCard.dataset.importCard = 'json'
  const jsonHead = h('div', 'swImportCardHead')
  jsonHead.append(documentIcon(), h('h2', 'swImportCardTitle', translate(locale, 'wb.importSystemModel')))
  const jsonSub = h(
    'p',
    'swImportCardSub',
    translate(locale, 'wb.readsModulesInterfacesAndConnections', {
      jsonPreviewFileName: jsonPreview.fileName,
    }),
  )
  if (wbState.previewJsonOverride || wbState.customJsonOverride)
    jsonSub.prepend(translate(locale, 'wb.uploaded'))
  const jsonActions = h('div', 'swImportCardActions')
  const jsonBtn = h('button', 'swSecondaryBtn', translate(locale, 'wb.previewJSONModel'))
  jsonBtn.type = 'button'
  jsonBtn.dataset.action = 'preview-json'
  jsonBtn.onclick = () => callbacks.onPreviewSource?.('json')
  const jsonUploadBtn = h('button', 'swSecondaryBtn', translate(locale, 'wb.chooseJSONFile'))
  jsonUploadBtn.type = 'button'
  jsonUploadBtn.dataset.action = 'upload-json'
  jsonActions.append(jsonBtn, jsonUploadBtn, h('span', 'swSession', translate(locale, 'wb.orDropAJSONFile')))
  jsonCard.append(jsonHead, jsonSub, jsonActions)
  const jsonInput = attachDropAndFileInput(
    jsonCard,
    'json',
    '.json,application/json',
    translate(locale, 'wb.uploadJSONSystemModelFile'),
    callbacks,
  )
  jsonUploadBtn.onclick = () => jsonInput.click()

  if (data.readOnlyRaw !== undefined) {
    csvCard.inert = true
    jsonCard.inert = true
  }
  leftPanel.append(csvCard, jsonCard)
  if (callbacks.onSample) {
    const sample = h('button', 'swLinkAction', translate(locale, 'wb.sample'))
    sample.dataset.action = 'try-sample'
    sample.onclick = callbacks.onSample
    leftPanel.append(sample)
  }

  if (wbState.importError) {
    const errBox = h('div', 'swImportError', wbState.importError)
    errBox.setAttribute('role', 'alert')
    leftPanel.append(errBox)
  }

  const summaryBlock = h('div', 'swImportSummary')
  if (wbState.previewSourceKind === 'json') {
    const modCount = jsonPreview.modules.length
    const ifaceCount = jsonPreview.interfaces.length
    const connCount = jsonPreview.connections.length
    const modWord = modCount === 1 ? 'module' : 'modules'
    const ifaceWord = ifaceCount === 1 ? 'interface' : 'interfaces'
    const connWord = connCount === 1 ? 'connection' : 'connections'
    const line1 = translate(locale, 'wb.modelSummary', {
      jsonPreviewFileName: jsonPreview.fileName,
      modCount,
      ifaceCount,
      connCount,
      modWord,
      ifaceWord,
      connWord,
    })
    const modulesList = jsonPreview.modules.length
      ? jsonPreview.modules.map((m) => `${m.code} ${m.roleLabel} ×${m.quantity}`).join('     ')
      : translate(locale, 'wb.none')
    const line2 = translate(locale, 'wb.modules', { modulesList })
    const names = new Map(jsonPreview.modules.map((m) => [m.code, m.name]))
    const connsList = jsonPreview.connections.length
      ? jsonPreview.connections
          .map((c) => `${names.get(c.fromId) ?? c.fromId} → ${names.get(c.toId) ?? c.toId}`)
          .join('        ')
      : translate(locale, 'wb.none')
    const connectionSummary = translate(locale, 'wb.connections', { connsList })
    summaryBlock.append(
      h('p', 'swImportSummaryLine', line1),
      h('p', 'swImportSummaryLine', line2),
      h('p', 'swImportSummaryLine', connectionSummary),
    )
  } else {
    const count = csvPreview.items.length
    summaryBlock.append(
      h(
        'p',
        'swImportSummaryLine',
        csvPreview.fileName + translate(locale, 'wb.rowCount', { count, unit: count === 1 ? 'row' : 'rows' }),
      ),
    )
    const rows = h('div', count > 6 ? 'swPreviewRows isLong' : 'swPreviewRows')
    for (const item of csvPreview.items) {
      rows.append(
        h(
          'p',
          'swImportSummaryLine',
          [item.name, '×' + item.quantity, item.modelSpec !== item.name && item.modelSpec]
            .filter(Boolean)
            .join(' '),
        ),
      )
    }
    summaryBlock.append(rows)
  }
  leftPanel.append(summaryBlock)

  if (wbState.previewPendingConfirm && data.readOnlyRaw === undefined) {
    const stale = isImportPreviewStale(wbState, data)
    if (stale) {
      const notice = h('p', 'swImportError', translate(locale, 'wb.thePartsListChangedThisPreview'))
      notice.setAttribute('role', 'alert')
      const compare = h('details')
      const draft = wbState.previewSourceKind === 'csv' ? csvPreview.rawText : jsonPreview.formattedJson
      compare.append(
        h('summary', 'swImportRawToggle', translate(locale, 'wb.compareDraftAndLatestList')),
        h('p', 'swImportSummaryLine', translate(locale, 'wb.fileDraft')),
        h('pre', 'swImportRawJson', draft),
        h('p', 'swImportSummaryLine', translate(locale, 'wb.latestPartsList')),
        h('pre', 'swImportRawJson', data.csvImport.rawText),
      )
      leftPanel.append(notice, compare)
    }
    const confirmBtn = h('button', 'swPrimaryBtn', translate(locale, 'wb.confirmImportStartChecks'))
    confirmBtn.type = 'button'
    confirmBtn.disabled = stale
    confirmBtn.dataset.action = 'confirm-import'
    confirmBtn.onclick = () => callbacks.onConfirmImport?.()
    leftPanel.append(confirmBtn)
  }

  if (wbState.previewSourceKind === 'json') {
    const rawToggle = h(
      'button',
      'swImportRawToggle',
      wbState.rawSourceExpanded
        ? translate(locale, 'wb.hideJSONSource')
        : translate(locale, 'wb.viewJSONSource'),
    )
    rawToggle.type = 'button'
    rawToggle.dataset.action = 'toggle-raw-json'
    rawToggle.setAttribute('aria-expanded', String(wbState.rawSourceExpanded))
    rawToggle.onclick = () => callbacks.onToggleRawSource?.()
    leftPanel.append(rawToggle)

    if (wbState.rawSourceExpanded) {
      const pre = h('pre', 'swImportRawJson', jsonPreview.formattedJson)
      leftPanel.append(pre)
    }
  }

  // Right column: 导入后检查
  const rightPanel = h('aside', 'swPanel swImportChecks')
  rightPanel.setAttribute('aria-label', translate(locale, 'wb.postImportChecks'))

  rightPanel.append(h('h2', 'swCheckPanelTitle', translate(locale, 'wb.postImportChecks')))

  const outline = h('div', 'swCheckOutline')
  outline.append(
    h('p', 'swCheckOutlineItem', translate(locale, 'wb.01CheckNamesQuantities')),
    h('p', 'swCheckOutlineItem', translate(locale, 'wb.02CheckFieldsGroups')),
    h('p', 'swCheckOutlineItem', translate(locale, 'wb.03SelectCandidateRelations')),
  )
  const helper = h('div', 'swCheckHelper')
  helper.append(
    h('p', 'swCheckHelperLine', translate(locale, 'wb.confirmImportToSwitchTheWorkbench')),
    h('p', 'swCheckHelperLine', translate(locale, 'wb.skipChecksToAdjustRelationsIn')),
  )
  rightPanel.append(outline, helper)

  const stage = wbState.importCheckStage
  if (stage === 'names') {
    rightPanel.append(h('p', 'swCheckProgress', translate(locale, 'wb.03ReviewPartNamesAnd')))
    const actions = h('div', 'swCheckActions')
    const primary = h('button', 'swPrimaryBtn', translate(locale, 'wb.confirmNamesQty'))
    primary.type = 'button'
    primary.dataset.action = 'advance-check'
    primary.onclick = () => callbacks.onAdvanceCheckStage?.()
    const secondary = h('button', 'swSecondaryBtn', translate(locale, 'wb.skipChecks'))
    secondary.type = 'button'
    secondary.dataset.action = 'skip-checks'
    secondary.onclick = () => callbacks.onSkipImportChecks?.()
    actions.append(primary, secondary)
    rightPanel.append(actions)
  } else if (stage === 'fields') {
    rightPanel.append(h('p', 'swCheckProgress', translate(locale, 'wb.13ReviewPartFieldsAnd')))
    const groupById = new Map(data.groups.map((g) => [g.id, g.name]))
    const pairs = data.materials.map((m) => `${m.name} → ${groupById.get(m.groupId) ?? m.roleLabel}`)
    const rows: string[] = []
    for (let i = 0; i < pairs.length; i += 2) {
      rows.push(pairs.slice(i, i + 2).join('      '))
    }
    if (rows.length) {
      rightPanel.append(h('p', 'swCheckMapping', rows.join('\n')))
    }
    const actions = h('div', 'swCheckActions')
    const primary = h('button', 'swPrimaryBtn', translate(locale, 'wb.confirmFieldsGroups'))
    primary.type = 'button'
    primary.dataset.action = 'advance-check'
    primary.onclick = () => callbacks.onAdvanceCheckStage?.()
    const secondary = h('button', 'swSecondaryBtn', translate(locale, 'wb.skipChecks'))
    secondary.type = 'button'
    secondary.dataset.action = 'skip-checks'
    secondary.onclick = () => callbacks.onSkipImportChecks?.()
    actions.append(primary, secondary)
    rightPanel.append(actions)
  } else if (stage === 'relations') {
    rightPanel.append(h('p', 'swCheckProgress', translate(locale, 'wb.23ReviewCandidateRelations')))
    const caption =
      wbState.committedSourceKind === 'json'
        ? translate(locale, 'wb.fromMatchedByInterface', { committedJsonFileName: committedJson.fileName })
        : data.relationSourceLabel
    rightPanel.append(h('p', 'swCheckCaption', caption))

    if (data.relations.length === 0) {
      rightPanel.append(
        h('p', 'swCheckEmptyNote', translate(locale, 'wb.noCandidateRelationsMatchedFromThis')),
      )
      const actions = h('div', 'swCheckActions')
      const primary = h('button', 'swPrimaryBtn', translate(locale, 'wb.finishChecks'))
      primary.type = 'button'
      primary.dataset.action = 'commit-relations'
      primary.onclick = () => callbacks.onCommitImportRelations?.()
      const secondary = h('button', 'swSecondaryBtn', translate(locale, 'wb.skipChecks'))
      secondary.type = 'button'
      secondary.dataset.action = 'skip-checks'
      secondary.onclick = () => callbacks.onSkipImportChecks?.()
      actions.append(primary, secondary)
      rightPanel.append(actions)
    } else {
      const draftSet = new Set(wbState.draftRelationIds)
      const list = h('div', 'swRelationList')
      for (const rel of data.relations) {
        list.append(
          renderRelationChoiceRow(rel, data, draftSet.has(rel.id), locale, () =>
            callbacks.onToggleDraftRelation?.(rel.id),
          ),
        )
      }
      const selectedCount = data.relations.filter((r) => draftSet.has(r.id)).length
      const hintText =
        selectedCount > 0
          ? translate(locale, 'wb.youCanAdjustAdoptedRelationsIn')
          : translate(locale, 'wb.noRelationsSelectedAllWillStay')
      const primaryLabel =
        selectedCount > 0
          ? translate(locale, 'wb.adopt', {
              selectedCount,
              unit: selectedCount === 1 ? 'relation' : 'relations',
            })
          : translate(locale, 'wb.keepAllPending')

      const actions = h('div', 'swCheckActions')
      const primary = h('button', 'swPrimaryBtn', primaryLabel)
      primary.type = 'button'
      primary.dataset.action = 'commit-relations'
      primary.onclick = () => callbacks.onCommitImportRelations?.()
      const secondary = h('button', 'swSecondaryBtn', translate(locale, 'wb.skipChecks'))
      secondary.type = 'button'
      secondary.dataset.action = 'skip-checks'
      secondary.onclick = () => callbacks.onSkipImportChecks?.()
      actions.append(primary, secondary)
      rightPanel.append(list, h('p', 'swCheckHint', hintText), actions)
    }
  } else if (stage === 'done') {
    const confirmedCount = data.relations.filter((r) => r.status === 'confirmed').length
    const candidateCount = data.relations.length - confirmedCount
    rightPanel.append(
      h('p', 'swCheckProgress', translate(locale, 'wb.33ChecksComplete')),
      h('p', 'swCheckSummary', translate(locale, 'wb.adoptedPending', { confirmedCount, candidateCount })),
    )
    const actions = h('div', 'swCheckActions')
    const primary = h('button', 'swPrimaryBtn', translate(locale, 'wb.viewRelations'))
    primary.type = 'button'
    primary.dataset.action = 'view-relations'
    primary.onclick = () => callbacks.onSelectStep('understand')
    const secondary = h('button', 'swSecondaryBtn', translate(locale, 'wb.editSelection'))
    secondary.type = 'button'
    secondary.dataset.action = 'edit-relations'
    secondary.onclick = () => callbacks.onEditRelations?.()
    actions.append(primary, secondary)
    rightPanel.append(actions)
  }

  grid.append(leftPanel, rightPanel)
  return grid
}

export function createRelationDialogElement(locale: Locale): HTMLDialogElement {
  const dialog = document.createElement('dialog')
  dialog.className = 'swRelationDialog'
  dialog.setAttribute('aria-label', translate(locale, 'wb.editCandidateRelations'))
  return dialog
}

export function syncRelationDialogContent(
  dialog: HTMLDialogElement,
  data: SystemWorkbenchData,
  wbState: SystemWorkbenchState,
  locale: Locale,
  callbacks: RelationDialogCallbacks,
): void {
  dialog.setAttribute('aria-label', translate(locale, 'wb.editCandidateRelations'))
  const activeJson = wbState.customJsonOverride ?? data.jsonImport
  const subtitleText =
    wbState.committedSourceKind === 'json'
      ? translate(locale, 'wb.activeModelSource', { activeJsonFileName: activeJson.fileName })
      : data.relationSourceLabel

  const draftSet = new Set(wbState.relationModalDraftIds)
  const selectedCount = data.relations.filter((r) => draftSet.has(r.id)).length
  const saveLabel =
    selectedCount > 0
      ? translate(locale, 'wb.save', { selectedCount, unit: selectedCount === 1 ? 'relation' : 'relations' })
      : translate(locale, 'wb.keepAllPending')

  const existingIds = [
    ...dialog.querySelectorAll<HTMLButtonElement>('.swRelationList .swRelationChoice'),
  ].map((btn) => btn.dataset.relationId ?? '')
  const targetIds = data.relations.map((r) => r.id)
  const canPatchInPlace =
    dialog.dataset.relationEmpty === String(data.relations.length === 0) &&
    existingIds.length === targetIds.length &&
    existingIds.every((id, idx) => id === targetIds[idx]) &&
    Boolean(dialog.querySelector('.swRelationDialogTitle'))

  if (canPatchInPlace) {
    const titleEl = dialog.querySelector<HTMLElement>('.swRelationDialogTitle')
    if (titleEl) titleEl.textContent = translate(locale, 'wb.editCandidateRelations')
    const subEl = dialog.querySelector<HTMLElement>('.swRelationDialogSub')
    if (subEl) subEl.textContent = subtitleText

    if (data.relations.length === 0) {
      const emptyEl = dialog.querySelector<HTMLElement>('.swRelationDialogEmpty')
      if (emptyEl) {
        emptyEl.textContent = translate(locale, 'wb.noCandidateRelationsAvailableToEdit')
      }
      const closeBtn = dialog.querySelector<HTMLButtonElement>('[data-action="modal-close"]')
      if (closeBtn) {
        closeBtn.textContent = translate(locale, 'wb.close')
        closeBtn.onclick = () => callbacks.onCloseModal()
      }
      return
    }

    const rowEls = dialog.querySelectorAll<HTMLButtonElement>('.swRelationList .swRelationChoice')
    data.relations.forEach((rel, idx) => {
      const row = rowEls[idx]
      if (!row) return
      const isSelected = draftSet.has(rel.id)
      row.classList.toggle('isSelected', isSelected)
      row.setAttribute('aria-pressed', String(isSelected))
      const titleSpan = row.querySelector<HTMLElement>('.swRelationChoiceTitle')
      if (titleSpan) titleSpan.textContent = relationKindTitle(rel, locale)
      const pairSpan = row.querySelector<HTMLElement>('.swRelationChoicePair')
      if (pairSpan) pairSpan.textContent = formatRelationPair(rel, data)
      const stateSpan = row.querySelector<HTMLElement>('.swRelationChoiceState')
      if (stateSpan) stateSpan.textContent = relationStateLabel(isSelected, locale)
      row.onclick = () => callbacks.onToggleModalRelation(rel.id)
    })

    const hintEl = dialog.querySelector<HTMLElement>('.swRelationDialogHint')
    if (hintEl) {
      hintEl.textContent = translate(locale, 'wb.theRelationsGraphUpdatesAfterSaving')
    }
    const cancelBtn = dialog.querySelector<HTMLButtonElement>('[data-action="modal-cancel"]')
    if (cancelBtn) {
      cancelBtn.textContent = translate(locale, 'wb.cancel')
      cancelBtn.onclick = () => callbacks.onCloseModal()
    }
    const saveBtn = dialog.querySelector<HTMLButtonElement>('[data-action="modal-save"]')
    if (saveBtn) {
      saveBtn.textContent = saveLabel
      saveBtn.onclick = () => callbacks.onSaveModal()
    }
    return
  }

  dialog.dataset.relationEmpty = String(data.relations.length === 0)
  const children: HTMLElement[] = [
    h('h2', 'swRelationDialogTitle', translate(locale, 'wb.editCandidateRelations')),
    h('p', 'swRelationDialogSub', subtitleText),
  ]

  if (data.relations.length === 0) {
    children.push(
      h('p', 'swRelationDialogEmpty', translate(locale, 'wb.noCandidateRelationsAvailableToEdit')),
    )
    const footer = h('div', 'swRelationDialogFooter')
    const closeBtn = h('button', 'swSecondaryBtn', translate(locale, 'wb.close'))
    closeBtn.type = 'button'
    closeBtn.dataset.action = 'modal-close'
    closeBtn.onclick = () => callbacks.onCloseModal()
    footer.append(closeBtn)
    children.push(footer)
  } else {
    const list = h('div', 'swRelationList')
    for (const rel of data.relations) {
      list.append(
        renderRelationChoiceRow(rel, data, draftSet.has(rel.id), locale, () =>
          callbacks.onToggleModalRelation(rel.id),
        ),
      )
    }
    const hint = h('p', 'swRelationDialogHint', translate(locale, 'wb.theRelationsGraphUpdatesAfterSaving'))
    const footer = h('div', 'swRelationDialogFooter')
    const cancelBtn = h('button', 'swSecondaryBtn', translate(locale, 'wb.cancel'))
    cancelBtn.type = 'button'
    cancelBtn.dataset.action = 'modal-cancel'
    cancelBtn.onclick = () => callbacks.onCloseModal()
    const saveBtn = h('button', 'swPrimaryBtn', saveLabel)
    saveBtn.type = 'button'
    saveBtn.dataset.action = 'modal-save'
    saveBtn.onclick = () => callbacks.onSaveModal()
    footer.append(cancelBtn, saveBtn)
    children.push(list, hint, footer)
  }

  dialog.replaceChildren(...children)
}

export function createGroupDialogElement(locale: Locale): HTMLDialogElement {
  const dialog = document.createElement('dialog')
  dialog.className = 'swGroupDialog'
  dialog.setAttribute('aria-label', translate(locale, 'wb.addGroup'))
  return dialog
}

export function syncGroupDialogContent(
  dialog: HTMLDialogElement,
  wbState: SystemWorkbenchState,
  locale: Locale,
  callbacks: GroupDialogCallbacks,
  options?: { syncInput?: boolean },
): void {
  dialog.setAttribute('aria-label', translate(locale, 'wb.addGroup'))

  if (!dialog.querySelector('.swGroupDialogTitle')) {
    const title = h('h2', 'swGroupDialogTitle', translate(locale, 'wb.addGroup'))
    const field = h('div', 'swGroupField')
    const label = h('label', 'swGroupLabel', translate(locale, 'wb.groupName'))
    const inputId = 'sw-group-name-input'
    label.htmlFor = inputId

    const inputWrap = h('div', 'swGroupInputWrap')
    const input = document.createElement('input')
    input.type = 'text'
    input.id = inputId
    input.className = 'swGroupInput'
    input.maxLength = 24
    input.autocomplete = 'off'

    const suggestBtn = h('button', 'swGroupSuggestBtn', translate(locale, 'wb.suggestName'))
    suggestBtn.type = 'button'
    suggestBtn.dataset.action = 'suggest-group-name'

    inputWrap.append(input, suggestBtn)

    const errorEl = h('p', 'swGroupDialogError')
    errorEl.setAttribute('role', 'alert')
    errorEl.hidden = true

    field.append(label, inputWrap, errorEl)

    const footer = h('div', 'swGroupDialogFooter')
    const cancelBtn = h('button', 'swGroupCancelBtn', translate(locale, 'wb.cancel'))
    cancelBtn.type = 'button'
    cancelBtn.dataset.action = 'group-cancel'
    const submitBtn = h('button', 'swGroupSubmitBtn', translate(locale, 'wb.add'))
    submitBtn.type = 'button'
    submitBtn.dataset.action = 'group-submit'
    footer.append(cancelBtn, submitBtn)

    dialog.replaceChildren(title, field, footer)
  }

  const titleEl = dialog.querySelector<HTMLElement>('.swGroupDialogTitle')
  if (titleEl) titleEl.textContent = translate(locale, 'wb.addGroup')
  const labelEl = dialog.querySelector<HTMLLabelElement>('.swGroupLabel')
  if (labelEl) labelEl.textContent = translate(locale, 'wb.groupName')
  const inputEl = dialog.querySelector<HTMLInputElement>('.swGroupInput')
  const suggestBtn = dialog.querySelector<HTMLButtonElement>('.swGroupSuggestBtn')
  const errorEl = dialog.querySelector<HTMLElement>('.swGroupDialogError')
  const cancelBtn = dialog.querySelector<HTMLButtonElement>('.swGroupCancelBtn')
  const submitBtn = dialog.querySelector<HTMLButtonElement>('.swGroupSubmitBtn')

  if (suggestBtn) {
    suggestBtn.textContent = translate(locale, 'wb.suggestName')
    suggestBtn.onclick = () => callbacks.onCycleSuggestion()
  }
  if (cancelBtn) {
    cancelBtn.textContent = translate(locale, 'wb.cancel')
    cancelBtn.onclick = () => callbacks.onClose()
  }
  if (submitBtn) {
    submitBtn.textContent = translate(locale, 'wb.add')
    submitBtn.onclick = () => callbacks.onSubmit()
  }
  if (inputEl) {
    if (options?.syncInput) {
      inputEl.value = wbState.groupModalName
    }
    inputEl.oninput = () => {
      if (errorEl) {
        errorEl.textContent = ''
        errorEl.hidden = true
      }
      callbacks.onInputName(inputEl.value)
    }
    inputEl.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault()
        callbacks.onSubmit()
      }
    }
  }
  if (errorEl) {
    const errText = wbState.groupModalError ?? ''
    errorEl.textContent = errText
    errorEl.hidden = !errText
  }
}

type NodeRect = { x: number; y: number; w: number; h: number }
type BadgeRect = { x: number; y: number; w: number; h: number }

function rectsOverlap(a: BadgeRect, b: BadgeRect, margin = 2): boolean {
  return (
    a.x < b.x + b.w + margin &&
    a.x + a.w + margin > b.x &&
    a.y < b.y + b.h + margin &&
    a.y + a.h + margin > b.y
  )
}

function computeNodeLayout(data: SystemWorkbenchData): { layout: Map<string, NodeRect>; graphH: number } {
  const layout = new Map<string, NodeRect>()
  const list = data.materials
  if (list.length === 0) return { layout, graphH: REF_H }
  if (window.innerWidth < 1280) {
    list.forEach((part, index) => layout.set(part.id, { x: 95, y: 20 + index * 150, w: 520, h: 90 }))
    return { layout, graphH: Math.max(REF_H, list.length * 150) }
  }
  if (list.length === 1) {
    layout.set(list[0].id, { x: (REF_W - NODE_W) / 2, y: (REF_H - NODE_H) / 2, w: NODE_W, h: NODE_H })
    return { layout, graphH: REF_H }
  }
  if (list.length === 2) {
    layout.set(list[0].id, { x: (REF_W - NODE_W) / 2, y: 72, w: NODE_W, h: NODE_H })
    layout.set(list[1].id, { x: (REF_W - NODE_W) / 2, y: 278, w: NODE_W, h: NODE_H })
    return { layout, graphH: REF_H }
  }
  if (list.length === 3) {
    // Matches the Figma 662×412 graph frame coordinates verbatim.
    layout.set(list[0].id, { x: 231, y: 72, w: NODE_W, h: NODE_H })
    layout.set(list[1].id, { x: 55, y: 278, w: NODE_W, h: NODE_H })
    layout.set(list[2].id, { x: 407, y: 278, w: NODE_W, h: NODE_H })
    return { layout, graphH: REF_H }
  }
  // General multi-row layout for real projects with 4+ BOM items.
  const rootY = 32
  layout.set(list[0].id, { x: (REF_W - NODE_W) / 2, y: rootY, w: NODE_W, h: NODE_H })
  const rest = list.slice(1)
  const cols = Math.min(3, Math.max(2, Math.ceil(Math.sqrt(rest.length))))
  const rows = Math.ceil(rest.length / cols)
  const colGap = 16
  const nodeW = Math.min(NODE_W, Math.floor((REF_W - 40 - (cols - 1) * colGap) / cols))
  const nodeH = 86
  const corridor = 56
  const topStart = rootY + nodeH + corridor
  const rowStep = nodeH + corridor
  const graphH = Math.max(REF_H, topStart + (rows - 1) * rowStep + nodeH + 38)
  rest.forEach((item, idx) => {
    const r = Math.floor(idx / cols)
    const c = idx % cols
    const itemsInRow = Math.min(cols, rest.length - r * cols)
    const rowWidth = itemsInRow * nodeW + (itemsInRow - 1) * colGap
    const startX = Math.floor((REF_W - rowWidth) / 2)
    layout.set(item.id, {
      x: startX + c * (nodeW + colGap),
      y: topStart + r * rowStep,
      w: nodeW,
      h: nodeH,
    })
  })
  return { layout, graphH }
}

function checkStatusClass(status: WorkbenchCheckStatus): string {
  if (status === 'confirmed') return 'isConfirmed'
  if (status === 'checking') return 'isChecking'
  if (status === 'failed') return 'isFailed'
  return 'isPending'
}

function checkBadgeClass(status: WorkbenchCheckStatus): string {
  return `swCheckBadge ${checkStatusClass(status)}`
}

function evidenceSectionTitle(status: WorkbenchCheckStatus, locale: Locale): string {
  if (status === 'confirmed') return translate(locale, 'wb.evidenceConfirmed')
  if (status === 'checking') return translate(locale, 'wb.evidenceChecking')
  if (status === 'failed') return translate(locale, 'wb.evidenceAttention')
  return translate(locale, 'wb.evidencePending')
}

function renderChecksListSection(
  selected: WorkbenchMaterial,
  activeCheck: WorkbenchMaterialCheck | undefined,
  locale: Locale,
  callbacks: SystemWorkbenchCallbacks,
  sectionClass: string,
): HTMLElement {
  const { confirmed, total } = countConfirmedChecks(selected)
  const checksSection = h('section', sectionClass)
  const checksHead = h('div', 'swChecksHead')
  checksHead.append(
    h('h4', 'swChecksTitle', translate(locale, 'wb.applicableChecks')),
    h('span', 'swChecksProgress', translate(locale, 'wb.confirmedCount', { confirmed, total })),
  )
  checksSection.append(checksHead)

  for (const check of selected.checks) {
    const isActiveCheck = activeCheck?.id === check.id
    const checkBtn = h('button', isActiveCheck ? 'swCheckRow isActive' : 'swCheckRow')
    checkBtn.type = 'button'
    checkBtn.dataset.checkId = check.id
    checkBtn.setAttribute('aria-pressed', String(isActiveCheck))
    const copyBox = h('span', 'swCheckCopy')
    copyBox.append(h('span', 'swCheckTitle', check.title), h('span', 'swCheckQuestion', check.question))
    checkBtn.append(copyBox, h('span', checkBadgeClass(check.status), check.statusLabel))
    checkBtn.onclick = () => callbacks.onSelectCheck(selected.id, check.id)
    checksSection.append(checkBtn)
  }

  if (selected.notApplicableNote) {
    checksSection.append(h('p', 'swNotApplicable', selected.notApplicableNote))
  }

  return checksSection
}

function renderInspectCenter(
  selected: WorkbenchMaterial | undefined,
  activeCheck: WorkbenchMaterialCheck | undefined,
  locale: Locale,
  callbacks: SystemWorkbenchCallbacks,
): HTMLElement {
  const panel = h('section', 'swPanel swInspectPanel')
  panel.setAttribute('aria-label', translate(locale, 'wb.itemizedChecks'))

  const header = h('div', 'swInspectHeader')
  header.append(
    h('h2', 'swInspectTitle', translate(locale, 'wb.checkTitle')),
    h('p', 'swInspectSubtitle', translate(locale, 'wb.selectAPartToReviewRequired')),
  )
  panel.append(header)

  if (!selected || selected.checks.length === 0) {
    const emptyWrap = h('div', 'swInspectChecksSection')
    emptyWrap.append(h('p', 'swInspectEmpty', translate(locale, 'wb.noApplicableChecksForThisMaterial')))
    panel.append(emptyWrap)
    return panel
  }

  panel.append(
    renderChecksListSection(
      selected,
      activeCheck,
      locale,
      callbacks,
      'swChecksSection swInspectChecksSection',
    ),
  )

  if (selected && activeCheck) {
    const statusSection = h('section', 'swCheckStatusSection')
    statusSection.append(h('h3', 'swCheckStatusTitle', translate(locale, 'wb.checkStatus')))
    const statusRow = h('div', 'swCheckStatusRow')
    const options: { status: WorkbenchCheckStatus; label: string }[] = [
      { status: 'pending', label: translate(locale, 'wb.pending') },

      { status: 'confirmed', label: translate(locale, 'wb.confirmedStatus') },
      { status: 'failed', label: translate(locale, 'wb.attention') },
    ]
    if (activeCheck.status === 'checking') {
      statusRow.append(h('span', 'swCheckStatusBtn', activeCheck.statusLabel))
    } else
      options.forEach((opt) => {
        const isCurrent = activeCheck.status === opt.status
        const statusCls = checkStatusClass(opt.status)
        const btn = h(
          'button',
          isCurrent ? `swCheckStatusBtn isActive ${statusCls}` : `swCheckStatusBtn ${statusCls}`,
          opt.label,
        )
        btn.type = 'button'
        btn.dataset.status = opt.status
        btn.setAttribute('aria-pressed', String(isCurrent))
        btn.onclick = () => callbacks.onSetCheckStatus?.(selected.id, activeCheck.id, opt.status)
        statusRow.append(btn)
      })
    statusSection.append(statusRow)
    panel.append(statusSection)
  }

  return panel
}

function resolveEvidenceSource(
  analysis: NonNullable<SystemWorkbenchState['agentAnalysisResult']>,
): WorkbenchEvidenceSource {
  return analysis.evidenceSource ?? 'local_inference'
}

function evidencePillLabel(source: WorkbenchEvidenceSource, locale: Locale): string {
  return translate(
    locale,
    source === 'agent_verified' ? 'wb.verified' : source === 'user_confirmed' ? 'wb.confirmed' : 'wb.local',
  )
}

function evidenceSourceBadgeLabel(source: WorkbenchEvidenceSource, locale: Locale): string {
  return translate(locale, 'wb.source', { source: evidencePillLabel(source, locale) })
}

function renderMultiSelectPanel(
  data: SystemWorkbenchData,
  wbState: SystemWorkbenchState,
  locale: Locale,
  callbacks: SystemWorkbenchCallbacks,
): HTMLElement {
  const panel = h('aside', 'swPanel swInspector swMultiPanel')
  panel.setAttribute('aria-label', translate(locale, 'wb.selectedParts'))

  const matById = new Map(data.materials.map((m) => [m.id, m]))
  const selectedMaterials = wbState.multiSelectIds
    .map((id) => matById.get(id))
    .filter((m): m is WorkbenchMaterial => Boolean(m))

  const head = h('div', 'swMultiPanelHead')
  const titleRow = h('div', 'swMultiPanelTitleRow')
  titleRow.append(h('h2', 'swMultiPanelTitle', translate(locale, 'wb.selectedParts')))
  if (selectedMaterials.length > 0) {
    const clearBtn = h('button', 'swClearMultiBtn', translate(locale, 'wb.clear'))
    clearBtn.type = 'button'
    clearBtn.dataset.action = 'clear-multiselect'
    clearBtn.onclick = () => callbacks.onClearMultiSelect?.()
    titleRow.append(clearBtn)
  }
  head.append(titleRow, h('p', 'swMultiPanelSub', translate(locale, 'wb.clickToRemoveAPartFrom')))

  const list = h('div', 'swMultiSelectedList')
  if (selectedMaterials.length === 0) {
    list.append(h('div', 'swMultiEmpty', translate(locale, 'wb.noPartsSelected')))
  } else {
    for (const mat of selectedMaterials) {
      const chip = h('div', 'swMultiChip')
      chip.dataset.materialId = mat.id
      const removeBtn = h('button', 'swMultiChipRemove', '×')
      removeBtn.type = 'button'
      removeBtn.dataset.action = 'remove-multiselect'
      removeBtn.dataset.materialId = mat.id
      removeBtn.setAttribute('aria-label', translate(locale, 'wb.remove', { matName: mat.name }))
      removeBtn.onclick = () => callbacks.onRemoveMultiSelectMaterial?.(mat.id)
      chip.append(h('span', 'swMultiChipCode', mat.code), h('span', 'swMultiChipName', mat.name), removeBtn)
      list.append(chip)
    }
  }

  const askSection = h('div', 'swAskSection')
  const divider = h('div', 'swDivider')
  const tooFew = selectedMaterials.length < 2
  const offline = !data.agentConnection.connected
  const remote = !offline && data.cloud && data.canAnalyze && selectedMaterials.every((m) => m.binding)
  askSection.append(divider)
  if (!remote)
    askSection.append(
      h(
        'p',
        offline ? 'swAskHint isUnavailable' : 'swAskHint swLocal',
        offline ? translate(locale, 'wb.offlineLocalEstimateOnly') : translate(locale, 'wb.local'),
      ),
    )
  if (tooFew) askSection.append(h('p', 'swAskHint', translate(locale, 'wb.selectAtLeastTwoPartsTo')))
  const question = h('input', 'swQuestion')
  question.setAttribute('aria-label', translate(locale, 'wb.questionLabel'))
  question.value = wbState.question ?? translate(locale, 'wb.question')
  const askBtn = h('button', 'swAskSubmitBtn')
  askBtn.type = 'button'
  askBtn.dataset.action = 'ask-agent-relations'
  askBtn.disabled = tooFew || !question.value.trim() || wbState.agentAnalysisBusy
  askBtn.append(
    h(
      'span',
      'swAskSubmitLabel',
      wbState.agentAnalysisBusy
        ? translate(locale, 'wb.analyzing')
        : translate(locale, 'wb.analyzeConnections'),
    ),
    h('span', 'swAskSubmitArrow', '→'),
  )
  question.oninput = () => {
    askBtn.disabled = tooFew || !question.value.trim()
    callbacks.onQuestion?.(question.value)
  }
  question.onkeydown = (event) => {
    if (!event.isComposing && event.key === 'Enter') askBtn.click()
  }
  askBtn.onclick = () => callbacks.onAskAgentRelations?.()
  askSection.append(question, askBtn)
  panel.append(head, list, askSection)

  if (wbState.agentAnalysisError) {
    const replyCard = h('section', 'swAgentReplyCard isError')
    replyCard.append(
      h('h3', 'swAgentReplyTitle', translate(locale, 'wb.analysisIncomplete')),
      h('p', 'swAgentReplyBody', wbState.agentAnalysisError),
    )
    panel.append(replyCard)
  } else if (wbState.agentAnalysisResult) {
    const analysis = wbState.agentAnalysisResult
    const evSource = resolveEvidenceSource(analysis)
    const replyCard = h('section', 'swAgentReplyCard')
    replyCard.dataset.evidenceSource = evSource
    const replyHead = h('div', 'swAgentReplyHead')
    const sourceBadge = h(
      'span',
      `swAgentReplySource is-${evSource}`,
      evidenceSourceBadgeLabel(evSource, locale),
    )
    sourceBadge.dataset.evidenceSource = evSource
    replyHead.append(h('h3', 'swAgentReplyTitle', translate(locale, 'wb.analysisTitle')), sourceBadge)
    replyCard.append(replyHead, h('p', 'swAgentReplyBody', analysis.summary))
    if (analysis.remote) {
      const remote = analysis.remote
      for (const [kind, rows, title] of [
        ['confirmed', remote.confirmed_relations, translate(locale, 'wb.adopted')],
        ['candidate', remote.candidate_relations, translate(locale, 'wb.candidates')],
      ] as const) {
        const column = h('section', 'swAnswerGroup')
        column.dataset.kind = kind
        column.append(h('h4', '', title + ' · ' + rows.length))
        for (const edge of rows) {
          const from = matById.get(edge.from_material_id)?.name
          const to = matById.get(edge.to_material_id)?.name
          const source = edge.provenance ?? 'local_heuristic'
          column.append(
            h('p', '', [from, edge.from_port, '→', to, edge.to_port].join(' ')),
            h(
              'small',
              '',
              evidencePillLabel(source === 'local_heuristic' ? 'local_inference' : source, locale),
            ),
          )
          for (const item of edge.evidence ?? []) column.append(h('p', '', item.text))
        }
        replyCard.append(column)
      }
      if (remote.advisory_note) replyCard.append(h('p', 'swAgentReplyNote', remote.advisory_note))
      for (const item of remote.evidence) replyCard.append(h('p', 'swEvidenceNote', item.text))
    }
    panel.append(replyCard)
  }

  return panel
}

function pctX(value: number): string {
  return `${((value / REF_W) * 100).toFixed(4)}%`
}

function pctY(value: number, graphH = REF_H): string {
  return `${((value / graphH) * 100).toFixed(4)}%`
}

export function renderSystemWorkbench(
  data: SystemWorkbenchData,
  wbState: SystemWorkbenchState,
  locale: Locale,
  callbacks: SystemWorkbenchCallbacks,
): HTMLElement {
  const root = h('div', 'swRoot')
  const isMulti = wbState.multiSelectActive && wbState.activeStep === 'understand'
  const multiSet = isMulti ? new Set(wbState.multiSelectIds) : null
  const selected = getSelectedMaterial(data, wbState)
  const activeCheck = getActiveCheck(selected, wbState)

  // 1. Product bar
  const topBar = h('header', 'swTopBar')
  const brandGroup = h('div', 'swBrandGroup')
  const brandMark = h('div', 'swBrandMark')
  brandMark.append(topologyIcon())
  brandGroup.append(
    brandMark,
    h('span', 'swBrandName', 'ThingWeave'),
    h('span', 'swBrandSep', '/'),
    h('span', 'swBrandSub', translate(locale, 'wb.studioWorkbench')),
  )
  const agentBtn = h(
    'button',
    data.agentConnection.connected && data.agentConnection.available
      ? 'swAgentStatus isConnected'
      : 'swAgentStatus isDisconnected',
    data.agentConnection.label,
  )
  agentBtn.type = 'button'
  agentBtn.onclick = () => callbacks.onAgentStatusClick?.()
  topBar.append(brandGroup, agentBtn)
  if (callbacks.onEditBom) {
    const edit = h('button', 'swLinkAction', translate(locale, 'wb.editPartsList'))
    edit.dataset.action = 'edit-bom'
    edit.onclick = callbacks.onEditBom
    topBar.append(edit)
  }
  if (data.readOnlyRaw !== undefined) {
    const raw = h('details', 'swCompare')
    raw.append(
      h('summary', '', translate(locale, 'wb.viewNewerWorkbenchDataReadOnly')),
      h('pre', 'swImportRawJson', data.readOnlyRaw),
    )
    topBar.append(raw)
  }

  // 2. Project overview & step navigation
  const overview = h('section', 'swOverview')
  const titleBlock = h('div', 'swProjectHeader')
  const backBtn = h(
    'button',
    'swBackBtn',
    translate(locale, data.projectId === 'sample-env-sampler' ? 'wb.returnToProject' : 'wb.backToProjects'),
  )
  backBtn.type = 'button'
  backBtn.onclick = () => callbacks.onBack()
  const title = h('h1', 'swProjectTitle', data.projectTitle)
  if (data.projectId === 'sample-env-sampler')
    title.append(h('span', 'swSampleBadge', translate(locale, 'wb.sampleBadge')))
  titleBlock.append(
    backBtn,
    title,
    h('p', 'swProjectSubtitle', data.projectSubtitle),
  )

  const stepsNav = h('nav', 'swSteps')
  stepsNav.setAttribute('aria-label', translate(locale, 'wb.workflowSteps'))
  const steps: { id: WorkbenchStepId; num: string; label: string }[] = [
    { id: 'import', num: '01', label: translate(locale, 'wb.import') },
    { id: 'understand', num: '02', label: translate(locale, 'wb.relations') },
    { id: 'inspect', num: '03', label: translate(locale, 'wb.inspect') },
  ]
  steps.forEach((step, idx) => {
    if (idx > 0) stepsNav.append(stepChevronIcon())
    const active = wbState.activeStep === step.id
    const btn = h('button', active ? 'swStep isActive' : 'swStep')
    btn.type = 'button'
    btn.dataset.stepId = step.id
    if (active) btn.setAttribute('aria-current', 'step')
    btn.append(h('span', 'swStepNum', step.num), h('span', 'swStepLabel', step.label))
    btn.onclick = () => callbacks.onSelectStep(step.id)
    stepsNav.append(btn)
  })
  overview.append(titleBlock, stepsNav)

  if (wbState.activeStep === 'import') {
    root.append(topBar, overview, renderImportStep(data, wbState, locale, callbacks))
    return root
  }

  // 3. Three-column workspace
  const grid = h('div', 'swGrid')

  // Left column: material hierarchy & single selection
  const leftPanel = h('aside', 'swPanel swHierarchy')
  leftPanel.setAttribute('aria-label', translate(locale, 'wb.partsHierarchy'))
  const leftHead = h('div', 'swHierarchyHead')
  leftHead.append(
    h('h2', 'swHierarchyTitle', translate(locale, 'wb.parts')),
    h('span', 'swHierarchyCount', formatItemCount(data.materials.length, locale)),
  )
  {
    const addGroupBtn = h('button', 'swAddGroupBtn', translate(locale, 'wb.addGroupButton'))
    addGroupBtn.type = 'button'
    addGroupBtn.dataset.action = 'add-group'
    addGroupBtn.onclick = () => callbacks.onAddGroup?.()
    leftHead.append(addGroupBtn)
  }

  const leftDivider = h('div', 'swDivider')
  const sourceBtn = h('button', 'swSourceRow')
  sourceBtn.type = 'button'
  sourceBtn.setAttribute('aria-expanded', String(wbState.sourceExpanded))
  sourceBtn.append(sourceChevronIcon(wbState.sourceExpanded), h('span', 'swSourceName', data.sourceName))
  sourceBtn.onclick = () => callbacks.onToggleSource()

  leftPanel.append(leftHead, leftDivider, sourceBtn)

  if (wbState.sourceExpanded) {
    const groupsWrap = h('div', 'swGroups')
    const populatedEntries = data.groups
      .map((grp) => ({ grp, items: data.materials.filter((m) => m.groupId === grp.id) }))
      .filter((entry) => entry.items.length > 0)
    const emptyCustomEntries = data.groups
      .map((grp) => ({ grp, items: data.materials.filter((m) => m.groupId === grp.id) }))
      .filter((entry) => entry.items.length === 0)
    const populatedSortable = populatedEntries.filter((entry) => entry.grp.sortable)

    for (const { grp, items } of populatedEntries) {
      const groupEl = h('div', 'swGroup')
      groupEl.dataset.groupId = grp.id
      groupEl.dataset.sortable = String(grp.sortable)

      const header = h('div', 'swGroupHeader')
      const prefix = grp.sortable ? '⠿  ' : ''
      header.append(h('span', 'swGroupTitle', `${prefix}${grp.indexLabel} / ${grp.name}`))

      if (grp.sortable) {
        header.draggable = true
        header.dataset.dragKind = 'group'
        header.addEventListener('dragstart', (e) => {
          writeDragPayload(e, { kind: 'group', id: grp.id })
          groupEl.classList.add('isDragging')
        })
        header.addEventListener('dragend', () => {
          activeDrag = null
          clearDragVisuals()
        })

        if (populatedSortable.length > 1) {
          const sortableIdx = populatedSortable.findIndex((entry) => entry.grp.id === grp.id)
          const orderActions = h('span', 'swGroupOrderActions')
          if (sortableIdx > 0) {
            const upBtn = h('button', 'swGroupOrderBtn', translate(locale, 'wb.up'))
            upBtn.type = 'button'
            upBtn.dataset.action = 'move-group-up'
            upBtn.dataset.groupId = grp.id
            upBtn.onclick = () => callbacks.onMoveGroup?.(grp.id, 'up')
            orderActions.append(upBtn)
          }
          if (sortableIdx < populatedSortable.length - 1) {
            const downBtn = h('button', 'swGroupOrderBtn', translate(locale, 'wb.down'))
            downBtn.type = 'button'
            downBtn.dataset.action = 'move-group-down'
            downBtn.dataset.groupId = grp.id
            downBtn.onclick = () => callbacks.onMoveGroup?.(grp.id, 'down')
            orderActions.append(downBtn)
          }
          if (orderActions.childElementCount > 0) {
            header.append(orderActions)
          }
        }
      }

      groupEl.append(header)

      groupEl.addEventListener('dragenter', (e) => {
        const payload = readDragPayload(e)
        if (payload?.kind === 'group' && grp.sortable && payload.id !== grp.id) {
          e.preventDefault()
          groupEl.classList.add('isDropTarget')
          groupEl.classList.remove('isMaterialDropTarget')
        } else if (payload?.kind === 'material') {
          e.preventDefault()
          groupEl.classList.add('isMaterialDropTarget')
          groupEl.classList.remove('isDropTarget')
        }
      })
      groupEl.addEventListener('dragover', (e) => {
        const payload = readDragPayload(e)
        if (payload?.kind === 'group' && grp.sortable && payload.id !== grp.id) {
          e.preventDefault()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          groupEl.classList.add('isDropTarget')
          groupEl.classList.remove('isMaterialDropTarget')
        } else if (payload?.kind === 'material') {
          e.preventDefault()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          groupEl.classList.add('isMaterialDropTarget')
          groupEl.classList.remove('isDropTarget')
        }
      })
      groupEl.addEventListener('dragleave', (e) => {
        const related = e.relatedTarget
        if (!(related instanceof Node) || !groupEl.contains(related)) {
          groupEl.classList.remove('isDropTarget', 'isMaterialDropTarget')
        }
      })
      groupEl.addEventListener('drop', (e) => {
        e.preventDefault()
        const payload = readDragPayload(e)
        activeDrag = null
        clearDragVisuals()
        if (payload?.kind === 'group' && grp.sortable && payload.id !== grp.id) {
          callbacks.onReorderGroup?.(payload.id, grp.id)
        } else if (payload?.kind === 'material') {
          callbacks.onAssignMaterialGroup?.(payload.id, grp.id)
        }
      })

      for (const material of items) {
        const isSelected = multiSet ? multiSet.has(material.id) : selected?.id === material.id
        const rowCls = isMulti
          ? isSelected
            ? 'swMaterialRow isMulti isSelected'
            : 'swMaterialRow isMulti'
          : isSelected
            ? 'swMaterialRow isSelected'
            : 'swMaterialRow'
        const row = h('button', rowCls)
        row.type = 'button'
        row.dataset.materialId = material.id
        row.dataset.dragKind = 'material'
        row.draggable = true
        row.setAttribute('aria-pressed', String(isSelected))
        if (isMulti) {
          const checkbox = h('span', isSelected ? 'swMaterialCheckbox isChecked' : 'swMaterialCheckbox')
          if (isSelected) checkbox.append(checkboxCheckIcon())
          const meta = h('span', 'swMaterialMeta')
          meta.append(
            h('span', 'swMaterialName', material.name),
            h('span', isSelected ? 'swMaterialCode isSelected' : 'swMaterialCode', material.code),
          )
          row.append(checkbox, meta, h('span', 'swMaterialQty', `×${material.quantity}`))
          row.onclick = () => callbacks.onToggleMultiSelectMaterial?.(material.id)
        } else {
          const iconBox = h('span', isSelected ? 'swMaterialIcon isSelected' : 'swMaterialIcon')
          iconBox.append(materialCubeIcon(isSelected))
          const meta = h('span', 'swMaterialMeta')
          meta.append(
            h('span', 'swMaterialName', material.name),
            h('span', isSelected ? 'swMaterialCode isSelected' : 'swMaterialCode', material.code),
          )
          row.append(iconBox, meta, h('span', 'swMaterialQty', `×${material.quantity}`))
          row.onclick = () => callbacks.onSelectMaterial(material.id)
        }
        row.addEventListener('dragstart', (e) => {
          e.stopPropagation()
          writeDragPayload(e, { kind: 'material', id: material.id })
          row.classList.add('isDragging')
        })
        row.addEventListener('dragend', () => {
          activeDrag = null
          clearDragVisuals()
        })
        groupEl.append(row)
      }
      groupsWrap.append(groupEl)
    }

    for (const { grp } of emptyCustomEntries) {
      const emptyRow = h('div', 'swEmptyGroupRow')
      emptyRow.dataset.groupId = grp.id
      const info = h('div', 'swEmptyGroupInfo')
      info.append(
        h('span', 'swEmptyGroupName', grp.name),
        h('span', 'swEmptyGroupHint', translate(locale, 'wb.noParts')),
      )
      emptyRow.append(info)
      if (grp.id === wbState.undoableGroupId) {
        const undoBtn = h('button', 'swUndoGroupBtn', translate(locale, 'wb.undo'))
        undoBtn.type = 'button'
        undoBtn.dataset.action = 'undo-new-group'
        undoBtn.onclick = () => callbacks.onUndoNewGroup?.()
        emptyRow.append(undoBtn)
      }
      emptyRow.addEventListener('dragenter', (e) => {
        const payload = readDragPayload(e)
        if (payload?.kind === 'material') {
          e.preventDefault()
          emptyRow.classList.add('isMaterialDropTarget')
        }
      })
      emptyRow.addEventListener('dragover', (e) => {
        const payload = readDragPayload(e)
        if (payload?.kind === 'material') {
          e.preventDefault()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          emptyRow.classList.add('isMaterialDropTarget')
        }
      })
      emptyRow.addEventListener('dragleave', (e) => {
        const related = e.relatedTarget
        if (!(related instanceof Node) || !emptyRow.contains(related)) {
          emptyRow.classList.remove('isMaterialDropTarget')
        }
      })
      emptyRow.addEventListener('drop', (e) => {
        e.preventDefault()
        const payload = readDragPayload(e)
        activeDrag = null
        clearDragVisuals()
        if (payload?.kind === 'material') {
          callbacks.onAssignMaterialGroup?.(payload.id, grp.id)
        }
      })
      groupsWrap.append(emptyRow)
    }

    leftPanel.append(groupsWrap)
  }

  // Center column: system relationship graph (02) or itemized checks (03)
  let centerPanel: HTMLElement
  if (wbState.activeStep === 'inspect') {
    centerPanel = renderInspectCenter(selected, activeCheck, locale, callbacks)
  } else {
    centerPanel = h('section', 'swPanel swGraphPanel')
    centerPanel.setAttribute('aria-label', translate(locale, 'wb.systemRelationshipOverview'))
    const graphHeader = h('div', 'swGraphHeader')
    graphHeader.append(h('h2', 'swGraphTitle', translate(locale, 'wb.systemRelations')))
    if (isMulti) {
      const rightCluster = h('div', 'swGraphHeaderRight')
      rightCluster.append(
        h('span', 'swGraphSource', data.relationSourceLabel),
        h('span', 'swMultiModeBadge', translate(locale, 'wb.multiSelect')),
      )
      graphHeader.append(rightCluster)
    } else {
      graphHeader.append(h('span', 'swGraphSource', data.relationSourceLabel))
    }

    const canvas = h('div', isMulti ? 'swGraphCanvas isMultiSelect' : 'swGraphCanvas')
    const { layout: nodeLayout, graphH } = computeNodeLayout(data)
    if (graphH > REF_H) {
      canvas.style.height = `${graphH + 2}px`
    }
    const edgesSvg = makeSvg(REF_W, graphH, `0 0 ${REF_W} ${graphH}`, 'swGraphEdges')
    edgesSvg.setAttribute('preserveAspectRatio', 'none')
    edgesSvg.removeAttribute('width')
    edgesSvg.removeAttribute('height')

    const analysis = isMulti ? wbState.agentAnalysisResult : undefined
    const highlightedSet = new Set(analysis?.highlightedRelationIds ?? [])

    const badgeLayer = h('div', 'swEdgeBadgeLayer')
    const nodeRects = [...nodeLayout.values()]
    const placedBadges: BadgeRect[] = []
    const BADGE_W = 92
    const BADGE_H = 26
    const vertical = window.innerWidth < 1280
    const isCompactTopology = !vertical && data.materials.length <= 3

    for (const rel of data.relations) {
      const fromRect = nodeLayout.get(rel.fromId)
      const toRect = nodeLayout.get(rel.toId)
      if (!fromRect || !toRect) continue
      const fromX = fromRect.x + fromRect.w / 2
      const toX = toRect.x + toRect.w / 2
      let fromY: number
      let toY: number
      let midY: number
      let direction: 'down' | 'up' | 'row'
      if (fromRect.y + fromRect.h <= toRect.y) {
        direction = 'down'
        fromY = fromRect.y + fromRect.h
        toY = toRect.y
        midY = isCompactTopology ? Math.round(fromY + (toY - fromY) * 0.336) : toY - 27
      } else if (toRect.y + toRect.h <= fromRect.y) {
        direction = 'up'
        fromY = fromRect.y
        toY = toRect.y + toRect.h
        midY = isCompactTopology ? Math.round(fromY + (toY - fromY) * 0.336) : toY + 27
      } else {
        direction = 'row'
        fromY = fromRect.y + fromRect.h
        toY = toRect.y + toRect.h
        midY = Math.min(graphH - 18, Math.max(fromY, toY) + 27)
      }
      const d = vertical
        ? `M ${fromRect.x} ${fromRect.y + 45} H 46 V ${midY} H ${toX} V ${toY}`
        : `M ${fromX} ${fromY} V ${midY} H ${toX} V ${toY}`
      const isConfirmed = rel.status === 'confirmed'
      const isHighlighted = isMulti && Boolean(analysis) && highlightedSet.has(rel.id)
      const isDimmed = isMulti && (!analysis || !highlightedSet.has(rel.id))
      const strokeWidth = isHighlighted ? 2.1 : isConfirmed ? 1.5 : 1.3
      const pathEl = makePath(
        d,
        isConfirmed
          ? {
              stroke: '#60cda1',
              'stroke-width': strokeWidth,
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
            }
          : {
              stroke: '#e3bd80',
              'stroke-width': strokeWidth,
              'stroke-dasharray': '5 5',
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
            },
      )
      pathEl.classList.add('swEdgePath')
      if (isHighlighted) pathEl.classList.add('isHighlighted')
      if (isDimmed) pathEl.classList.add('isDimmed')
      edgesSvg.append(pathEl)

      const badgeCls = [
        'swEdgeBadge',
        isConfirmed ? 'isConfirmed' : 'isCandidate',
        isHighlighted ? 'isHighlighted' : '',
        isDimmed ? 'isDimmed' : '',
      ]
        .filter(Boolean)
        .join(' ')
      const badge = h('button', badgeCls, `${rel.kindLabel} · ${rel.statusLabel}`)
      badge.type = 'button'
      badge.dataset.relationId = rel.id

      let badgeX: number
      let badgeY: number
      if (isCompactTopology) {
        if (direction === 'row') {
          badgeX = Math.round((fromX + toX) / 2 - 44)
        } else if (data.materials.length === 3 && fromRect.y < toRect.y && fromX !== toX) {
          badgeX = toX < fromX ? 161 : 421
        } else if (toX === fromX) {
          badgeX = toX - 44
        } else {
          badgeX = toX < fromX ? toX + 6 : toX - 86
        }
        badgeX = Math.max(8, Math.min(REF_W - 108, badgeX))
        badgeY = Math.max(4, Math.min(graphH - 32, midY - 14))
        placedBadges.push({ x: badgeX, y: badgeY, w: BADGE_W, h: BADGE_H })
      } else {
        const idealX = direction === 'row' ? Math.round((fromX + toX) / 2 - 44) : Math.round(toX - 44)
        const idealY = direction === 'down' ? toY - 40 : direction === 'up' ? toY + 14 : midY - 13
        const clampedX = Math.max(8, Math.min(REF_W - BADGE_W - 8, idealX))
        const clampedY = Math.max(4, Math.min(graphH - BADGE_H - 4, idealY))
        const candidates: [number, number][] = [
          [clampedX, clampedY],
          [Math.max(8, Math.min(REF_W - BADGE_W - 8, clampedX - 52)), clampedY],
          [Math.max(8, Math.min(REF_W - BADGE_W - 8, clampedX + 52)), clampedY],
          [clampedX, Math.max(4, clampedY - 26)],
          [Math.max(8, Math.min(REF_W - BADGE_W - 8, clampedX - 98)), clampedY],
          [Math.max(8, Math.min(REF_W - BADGE_W - 8, clampedX + 98)), clampedY],
        ]
        let chosen: BadgeRect = { x: clampedX, y: clampedY, w: BADGE_W, h: BADGE_H }
        for (const [cx, cy] of candidates) {
          const probe: BadgeRect = { x: cx, y: cy, w: BADGE_W, h: BADGE_H }
          const hitsNode = nodeRects.some((nr) => rectsOverlap(probe, nr, 2))
          const hitsBadge = placedBadges.some((pb) => rectsOverlap(probe, pb, 2))
          if (!hitsNode && !hitsBadge) {
            chosen = probe
            break
          }
        }
        badgeX = chosen.x
        badgeY = chosen.y
        placedBadges.push(chosen)
      }
      if (vertical) badgeX = 120
      if (
        placedBadges.slice(0, -1).some((b) => Math.abs(b.y - badgeY) < 28 && Math.abs(b.x - badgeX) < 110)
      ) {
        badgeY += 30
      }
      placedBadges[placedBadges.length - 1] = { x: badgeX, y: badgeY, w: BADGE_W, h: BADGE_H }
      badge.style.left = pctX(badgeX)
      badge.style.top = pctY(badgeY, graphH)
      badge.onclick = () => callbacks.onEditRelations?.(rel.id)
      badgeLayer.append(badge)
    }
    canvas.append(edgesSvg, badgeLayer)

    if (isMulti && analysis) {
      const evSource = resolveEvidenceSource(analysis)
      const pill = h('div', 'swGraphAgentPill', evidencePillLabel(evSource, locale))
      pill.dataset.evidenceSource = evSource
      graphHeader.querySelector('.swGraphSource')?.remove()
      graphHeader.append(pill)
      if (analysis.unknownDirectRelation)
        graphHeader.append(h('span', 'swGraphUnknownPill', translate(locale, 'wb.directRelationUnknown')))
    }

    for (const material of data.materials) {
      const rect = nodeLayout.get(material.id)
      if (!rect) continue
      const isSelected = multiSet ? multiSet.has(material.id) : selected?.id === material.id
      const nodeCls = isMulti
        ? isSelected
          ? 'swGraphNode isMultiSelected'
          : 'swGraphNode'
        : isSelected
          ? 'swGraphNode isSelected'
          : 'swGraphNode'
      const node = h('button', nodeCls)
      node.type = 'button'
      node.dataset.nodeMaterialId = material.id
      node.setAttribute('aria-pressed', String(isSelected))
      node.style.left = pctX(rect.x)
      node.style.top = pctY(rect.y, graphH)
      node.style.width = pctX(rect.w)
      node.style.minHeight = pctY(rect.h, graphH)
      const headRow = h('span', 'swNodeHead')
      headRow.append(h('span', 'swNodeCode', material.code), h('span', 'swNodeTag', material.roleLabel))
      node.append(
        headRow,
        h('span', 'swNodeTitle', material.name),
        h('span', 'swNodeSub', material.summaryNote),
      )
      node.onclick = () =>
        isMulti
          ? callbacks.onToggleMultiSelectMaterial?.(material.id)
          : callbacks.onSelectMaterial(material.id)
      canvas.append(node)
    }

    const legend = h('div', 'swGraphLegend')
    const hasCandidate = data.relations.some((r) => r.status === 'candidate')
    const hasConfirmed = data.relations.some((r) => r.status === 'confirmed')
    if (hasCandidate) {
      const dashedItem = h('span', 'swLegendItem')
      dashedItem.append(legendDashIcon(), h('span', '', translate(locale, 'wb.candidateRelation')))
      legend.append(dashedItem)
    }
    if (hasConfirmed) {
      const solidItem = h('span', 'swLegendItem')
      solidItem.append(legendSolidIcon(), h('span', '', translate(locale, 'wb.adoptedRelation')))
      legend.append(solidItem)
    }
    const selectedItem = h('span', 'swLegendItem')
    selectedItem.append(h('span', 'swLegendSwatch'), h('span', '', translate(locale, 'wb.selectedPart')))
    const adjustBtn = h('button', 'swLinkAction', translate(locale, 'wb.editRelations'))
    adjustBtn.type = 'button'
    adjustBtn.onclick = () => callbacks.onEditRelations?.()
    legend.append(selectedItem, adjustBtn)

    const askCard = h('div', isMulti ? 'swAskCard isMultiSelect' : 'swAskCard')
    const askCopy = h('div', 'swAskCopy')
    if (isMulti) {
      askCopy.append(
        h('h3', 'swAskTitle isMultiSelect', translate(locale, 'wb.multiSelecting')),
        h('p', 'swAskDesc', translate(locale, 'wb.selectPartsToAnalyzeTogether')),
      )
      const exitBtn = h('button', 'swExitMultiBtn', translate(locale, 'wb.exitMultiSelect'))
      exitBtn.type = 'button'
      exitBtn.dataset.action = 'exit-multiselect'
      exitBtn.onclick = () => callbacks.onExitMultiSelect?.()
      askCard.append(askCopy, exitBtn)
    } else {
      askCopy.append(
        h('h3', 'swAskTitle', translate(locale, 'wb.askAboutRelations')),
        h('p', 'swAskDesc', translate(locale, 'wb.selectPartsHint')),
      )
      const multiBtn = h('button', 'swMultiSelectBtn', translate(locale, 'wb.multiSelectButton'))
      multiBtn.type = 'button'
      multiBtn.onclick = () => callbacks.onEnterMultiSelect?.()
      askCard.append(askCopy, multiBtn)
    }

    const viewport = h('div', 'swGraphViewport')
    viewport.tabIndex = 0
    viewport.append(canvas)
    centerPanel.append(graphHeader, viewport, legend, askCard)
  }

  // Right column: multi-select query panel (W5) or material inspector (W1/W4)
  let rightPanel: HTMLElement
  if (isMulti) {
    rightPanel = renderMultiSelectPanel(data, wbState, locale, callbacks)
  } else {
    rightPanel = h('aside', 'swPanel swInspector')
    rightPanel.setAttribute('aria-label', translate(locale, 'wb.partDetails'))
    if (selected) {
      const inspectorHead = h('div', 'swInspectorHead')
      const headRow = h('div', 'swInspectorTitleRow')
      headRow.append(h('span', 'swInspectorCode', selected.code))
      const modelLabel = selected.modelSpec ?? translate(locale, 'wb.missingModel')
      const metaText = translate(locale, 'wb.qty', {
        selectedSourceName: selected.sourceName,
        selectedQuantity: selected.quantity,
        modelLabel,
      })
      inspectorHead.append(
        headRow,
        h('h3', 'swInspectorName', selected.name),
        h('p', 'swInspectorMeta', metaText),
      )

      const statusWrap = h('div', 'swInspectorStatusWrap')
      const pills = h('div', 'swStatusPills')
      pills.append(
        h('span', 'swStatusPill', selected.specStatusLabel),
        h('span', 'swStatusPill', selected.priceStatusLabel),
      )
      statusWrap.append(pills)
      const move = h('select', 'swMovePart')
      move.setAttribute('aria-label', translate(locale, 'wb.moveToGroup'))
      for (const group of data.groups) {
        const option = h('option', '', group.name)
        option.value = group.id
        option.selected = selected.groupId === group.id
        move.append(option)
      }
      move.onchange = () => callbacks.onAssignMaterialGroup?.(selected.id, move.value)
      statusWrap.append(move)

      const rightDivider = h('div', 'swDivider')

      rightPanel.append(inspectorHead, statusWrap, rightDivider)

      if (wbState.activeStep !== 'inspect') {
        rightPanel.append(
          renderChecksListSection(selected, activeCheck, locale, callbacks, 'swChecksSection'),
        )
      }

      if (activeCheck) {
        const evidenceCard = h('section', 'swEvidenceCard')
        const evHead = h('div', 'swEvidenceHead')
        evHead.append(
          h('h4', 'swEvidenceTitle', evidenceSectionTitle(activeCheck.status, locale)),
          h('span', 'swEvidenceTag', activeCheck.title),
        )
        evidenceCard.append(
          evHead,
          h('p', 'swEvidencePair', activeCheck.pairLabel),
          h('p', 'swEvidenceNote', activeCheck.evidenceNote),
        )

        for (const item of activeCheck.evidence ?? [])
          evidenceCard.append(h('p', 'swEvidenceNote', item.text))
        const nextCard = h('section', 'swNextCard')
        nextCard.append(
          h('p', 'swNextKicker', translate(locale, 'wb.nextStep', { activeCheckTitle: activeCheck.title })),
          h('h4', 'swNextTitle', activeCheck.nextActionTitle),
          h('p', 'swNextDesc', activeCheck.nextActionDescription),
        )

        rightPanel.append(evidenceCard, nextCard)

        if (wbState.activeStep === 'inspect' && activeCheck.status !== 'checking') {
          const inspectActions = h('div', 'swInspectActions')
          const isConfirmed = activeCheck.status === 'confirmed'
          const confirmBtn = h(
            'button',
            isConfirmed ? 'swInspectResetBtn swInspectSkipBtn' : 'swInspectConfirmBtn',
            isConfirmed ? translate(locale, 'wb.resetPending') : translate(locale, 'wb.confirm'),
          )
          confirmBtn.type = 'button'
          confirmBtn.dataset.action = 'confirm-check'
          confirmBtn.onclick = () =>
            callbacks.onSetCheckStatus?.(selected.id, activeCheck.id, isConfirmed ? 'pending' : 'confirmed')

          const skipBtn = h(
            'button',
            isConfirmed ? 'swInspectConfirmBtn' : 'swInspectSkipBtn',
            isConfirmed ? translate(locale, 'wb.nextCheck') : translate(locale, 'wb.skip'),
          )
          skipBtn.hidden = isConfirmed && !data.materials.some(part =>
            part.checks.some(check => check.status === 'pending' || check.status === 'failed'))
          skipBtn.type = 'button'
          skipBtn.dataset.action = 'skip-check'
          skipBtn.onclick = () => callbacks.onSkipCheck?.()

          const isFailed = activeCheck.status === 'failed'
          const flagBtn = h(
            'button',
            'swInspectFlagBtn',
            isFailed ? translate(locale, 'wb.clearFlag') : translate(locale, 'wb.flag'),
          )
          flagBtn.type = 'button'
          flagBtn.dataset.action = 'flag-check'
          flagBtn.onclick = () =>
            callbacks.onSetCheckStatus?.(selected.id, activeCheck.id, isFailed ? 'pending' : 'failed')

          inspectActions.append(confirmBtn, skipBtn, flagBtn)
          rightPanel.append(inspectActions)
        }
      }
    } else {
      rightPanel.append(h('p', 'swInspectorEmpty', translate(locale, 'wb.noPartsAvailableToInspect')))
    }
  }

  grid.append(leftPanel, centerPanel, rightPanel)
  root.append(topBar, overview, grid)
  return root
}
