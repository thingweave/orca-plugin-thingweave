import {
  buildLineKey,
  computeBomSnapshotHash,
  type BotRunState,
  type ItemSopProgress,
} from './bot-loop-contract.ts'
import { parseBomTable } from './localizer-runtime.ts'
import { groupPresets, translate } from './i18n.ts'
import type {
  Detail,
  Locale,
  Snapshot,
  CloudWorkbench,
  CloudRelation,
  Evidence,
  Quote,
  PartBinding,
  AnalysisResponse,
} from './protocol.ts'

export type WorkbenchStepId = 'import' | 'understand' | 'inspect'
export type WorkbenchCheckStatus = 'pending' | 'checking' | 'confirmed' | 'failed'
export type WorkbenchRelationStatus = 'candidate' | 'confirmed'
export type WorkbenchRelationKind = 'data' | 'power'
export type WorkbenchImportSourceKind = 'csv' | 'json'
export type WorkbenchImportCheckStage = 'idle' | 'names' | 'fields' | 'relations' | 'done'

export type WorkbenchSystemModelJson = {
  modules: Record<string, string>
  interfaces: string[]
  connections: [string, string][]
}

export type WorkbenchCsvPreview = {
  kind: 'csv'
  fileName: string
  items: { code: string; name: string; quantity: number; modelSpec: string | null }[]
  rawText: string
}

export type WorkbenchJsonPreview = {
  kind: 'json'
  fileName: string
  model: WorkbenchSystemModelJson
  rawText?: string
  formattedJson: string
  modules: { code: string; name: string; roleLabel: string; quantity: number }[]
  interfaces: string[]
  connections: { fromPort: string; toPort: string; fromId: string; toId: string; kindLabel: string }[]
}

export type WorkbenchMaterialCheck = {
  id: string
  title: string
  question: string
  status: WorkbenchCheckStatus
  statusLabel: string
  pairLabel: string
  evidence?: Evidence[]
  evidenceNote: string
  nextActionTitle: string
  nextActionDescription: string
}

export type WorkbenchMaterial = {
  id: string
  code: string
  name: string
  groupId: string
  roleLabel: string
  quantity: number
  sourceName: string
  modelSpec: string | null
  summaryNote: string
  specStatusLabel: string
  priceStatusLabel: string
  checks: WorkbenchMaterialCheck[]
  notApplicableNote?: string
  binding?: PartBinding
  quote?: Quote
  identityKey?: string
}

export type WorkbenchGroup = {
  id: string
  indexLabel: string
  name: string
  sortable: boolean
}

export type WorkbenchRelation = {
  id: string
  fromId: string
  toId: string
  kindLabel: string
  statusLabel: string
  status: WorkbenchRelationStatus
  displayPair?: string
  cloud?: CloudRelation
  relationKind?: WorkbenchRelationKind
  fromPort?: string
  toPort?: string
}

export type WorkbenchAgentConnection = {
  connected: boolean
  available: boolean
  label: string
}

export type WorkbenchEvidenceSource = 'local_inference' | 'user_confirmed' | 'agent_verified'

export type WorkbenchAgentAnalysis = {
  materialIds: string[]
  materialKeys: string[]
  relationSignatures: string[]
  highlightedRelationIds: string[]
  unknownDirectRelation: boolean
  summary: string
  advisoryNote: string
  source: 'local_structural' | 'remote_agent'
  remote?: AnalysisResponse
  evidenceSource: WorkbenchEvidenceSource
}

export type WorkbenchRelationAnalysisAdapter = (input: {
  projectId: string
  data: SystemWorkbenchData
  selectedMaterialIds: string[]
  question: string
  locale: Locale
}) => Promise<WorkbenchAgentAnalysis>

type WorkbenchBomBaseline = {
  projectId: string
  bomSnapshotSeq?: number | null
  recordRevision?: number
  workbenchRevision?: number
  conditionalBom?: boolean
  cloudMaterialsHash?: string
  bomContentFingerprint?: string
}

export type SystemWorkbenchData = WorkbenchBomBaseline & {
  locale?: Locale
  sample?: boolean
  canAnalyze?: boolean
  cloud?: CloudWorkbench
  readOnlyRaw?: string
  projectTitle: string
  projectSubtitle: string
  sourceName: string
  committedSourceKind: WorkbenchImportSourceKind
  relationSourceLabel: string
  groups: WorkbenchGroup[]
  materials: WorkbenchMaterial[]
  relations: WorkbenchRelation[]
  priceSourceNote: string
  agentConnection: WorkbenchAgentConnection
  csvImport: WorkbenchCsvPreview
  jsonImport: WorkbenchJsonPreview
  enclosureName?: string
}

export type SystemWorkbenchPayload = Omit<SystemWorkbenchData, 'agentConnection'>

export type SystemWorkbenchState = {
  activeStep: WorkbenchStepId
  selectedMaterialId: string
  activeCheckByMaterial: Record<string, string>
  sourceExpanded: boolean
  committedSourceKind: WorkbenchImportSourceKind
  previewSourceKind: WorkbenchImportSourceKind
  previewPendingConfirm: boolean
  rawSourceExpanded: boolean
  importCheckStage: WorkbenchImportCheckStage
  importChecksCompleted: boolean
  draftRelationIds: string[]
  committedRelationIds: string[]
  committedRelationSignatures?: Record<string, string>
  lastCloudBaseline: WorkbenchBomBaseline
  relationModalOpen: boolean
  relationModalDraftIds: string[]
  customCsvOverride?: WorkbenchCsvPreview
  customJsonOverride?: WorkbenchJsonPreview
  previewCsvOverride?: WorkbenchCsvPreview & { baseline: WorkbenchBomBaseline }
  previewJsonOverride?: WorkbenchJsonPreview & { baseline: WorkbenchBomBaseline }
  importError?: string
  groupOrder: string[]
  customGroups: WorkbenchGroup[]
  materialGroupOverrides: Record<string, string>
  undoableGroupId?: string
  groupModalOpen: boolean
  groupModalName: string
  groupModalError?: string
  checkStatusOverrides: Record<string, Record<string, WorkbenchCheckStatus>>
  checkStatusBindings?: Record<string, Record<string, string>>
  multiSelectActive: boolean
  multiSelectIds: string[]
  multiSelectKeys?: Record<string, string>
  agentAnalysisResult?: WorkbenchAgentAnalysis
  cloudVersion?: string
  question?: string
  agentAnalysisBusy: boolean
  agentAnalysisError?: string
}

type RoleBucket = 'control' | 'sensing' | 'power' | 'ungrouped'

type ParsedLine = {
  quote?: Quote
  name: string
  quantity: number
  sku: string
  price: number | 'estimated' | null
  advice: string
  match: boolean
  selfProvided?: boolean
}

const mechanical =
  /外壳|壳体|机壳|螺[丝钉栓母帽杆柱]|脚垫|铜柱|隔离柱|支架|垫[圈片]|紧固件|结构件|安装板|扎带|胶垫|\b(?:enclosures?|cases?|housings?|screws?|bolts?|nuts?|washers?|spacers?|standoffs?|brackets?|fasteners?|rubber feet|(?:silicone|foot|rubber) pads?)\b/i
const CONTROL_RE =
  /控制|主控|单片机|\b(?:controller|mcu|esp32|stm32|rp2040|rp2350|nrf52\d*|xiao|arduino|pico|teensy|core)\b/i
const SENSING_RE =
  /传感|感知|探头|温湿度|光照|照度|雷达|imu|气压|气体|tvoc|eco2|\b(?:sensor|sht\d+|bme\d+|bmp\d+|tsl\d+|vl53|ld\d+|c4001|radar|mpu\d+|bmi\d+)\b/i
const POWER_RE =
  /供电|电源|电池|锂电|稳压|充电|降压|升压|\b(?:power|battery|lipo|li-?ion|18650|buck|boost|regulator|ldo|tp4056|pmic|usb[- ]?c\s*pd)\b/i
const POWER_OUT_PORT_RE = /\.(?:VOUT|OUT|PWR|BAT|5V|3V3)$/i
const POWER_IN_PORT_RE = /\.(?:VIN|VCC|VDD)$/i
const POWER_PORT_RE = /\.(?:VIN|VCC|VDD|VOUT|OUT|PWR|BAT|5V|3V3)$/i

function classifyRole(name: string, _locale: Locale): RoleBucket {
  if (mechanical.test(name)) return 'ungrouped'
  if (CONTROL_RE.test(name)) return 'control'
  if (SENSING_RE.test(name)) return 'sensing'
  if (POWER_RE.test(name)) return 'power'
  return 'ungrouped'
}

function roleDisplayLabel(role: RoleBucket, locale: Locale): string {
  return translate(locale, `wb.group.${role}`)
}

function shortRoleLabel(role: RoleBucket, locale: Locale): string {
  return role === 'sensing' ? translate(locale, 'wb.sensor') : roleDisplayLabel(role, locale)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function portModuleCode(port: string): string {
  const dotIdx = port.indexOf('.')
  return dotIdx > 0 ? port.slice(0, dotIdx).trim() : port.trim()
}

function formatSystemModelJson(model: WorkbenchSystemModelJson): string {
  const moduleEntries = Object.entries(model.modules)
  const modulesStr =
    moduleEntries.length <= 4
      ? `{ ${moduleEntries.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`
      : JSON.stringify(model.modules, null, 2).replace(/\n/g, '\n  ')
  const interfacesStr =
    model.interfaces.length <= 6
      ? `[${model.interfaces.map((s) => JSON.stringify(s)).join(', ')}]`
      : JSON.stringify(model.interfaces, null, 2).replace(/\n/g, '\n  ')
  const connectionsStr =
    model.connections.length <= 4
      ? `[${model.connections.map(([a, b]) => `[${JSON.stringify(a)}, ${JSON.stringify(b)}]`).join(', ')}]`
      : JSON.stringify(model.connections, null, 2).replace(/\n/g, '\n  ')
  return `{\n  "modules": ${modulesStr},\n  "interfaces": ${interfacesStr},\n  "connections": ${connectionsStr}\n}`
}

function jsonPreviewFromModel(
  model: WorkbenchSystemModelJson,
  fileName: string,
  locale: Locale,
): WorkbenchJsonPreview {
  const modules = Object.entries(model.modules).map(([code, name]) => ({
    code,
    name,
    roleLabel: shortRoleLabel(classifyRole(name, locale), locale),
    quantity: 1,
  }))
  const connections = model.connections.map(([fromPort, toPort]) => {
    const fromId = portModuleCode(fromPort)
    const toId = portModuleCode(toPort)
    const fromName = model.modules[fromId] ?? ''
    const toName = model.modules[toId] ?? ''
    const isPower =
      POWER_PORT_RE.test(fromPort) ||
      POWER_PORT_RE.test(toPort) ||
      classifyRole(fromName, locale) === 'power' ||
      classifyRole(toName, locale) === 'power'
    return {
      fromPort,
      toPort,
      fromId,
      toId,
      kindLabel: isPower ? translate(locale, 'wb.power') : translate(locale, 'wb.data'),
    }
  })
  return {
    kind: 'json',
    fileName,
    model,
    formattedJson: formatSystemModelJson(model),
    modules,
    interfaces: [...model.interfaces],
    connections,
  }
}

export function parseCsvImport(raw: string, fileName?: string, locale: Locale = 'zh'): WorkbenchCsvPreview {
  if (!raw.trim()) {
    throw new Error(translate(locale, 'wb.csvFileIsEmpty'))
  }
  const parsed = parseBomTable(raw, locale, true) as {
    normalized: string
    lines: { name: string; quantity?: number; mpn?: string; supplier_part?: string }[]
  }
  if (!parsed.lines.length) {
    throw new Error(translate(locale, 'wb.noValidPartLinesFoundIn'))
  }
  const items = parsed.lines.map((line, idx) => ({
    code: 'M-' + String(idx + 1).padStart(2, '0'),
    name: line.name.trim(),
    quantity: line.quantity ?? 1,
    modelSpec: (line.mpn || line.supplier_part || '').trim() || null,
  }))
  return {
    kind: 'csv',
    fileName: fileName?.trim() || translate(locale, 'wb.bomCsv'),
    items,
    rawText: parsed.normalized,
  }
}

export function parseSystemModelJson(
  raw: string,
  fileName?: string,
  locale: Locale = 'zh',
): WorkbenchJsonPreview {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(translate(locale, 'wb.invalidJSONSyntax', { detail }))
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(translate(locale, 'wb.systemModelJSONMustBeAn'))
  }
  if (!isPlainRecord(parsed.modules)) {
    throw new Error(translate(locale, 'wb.systemModelJSONMustDefineA'))
  }
  const modules: Record<string, string> = {}
  for (const [code, name] of Object.entries(parsed.modules)) {
    if (!code.trim() || typeof name !== 'string' || !name.trim()) {
      throw new Error(translate(locale, 'wb.invalidModuleEntryInModulesExpected', { code }))
    }
    modules[code.trim()] = name.trim()
  }
  if (!Array.isArray(parsed.interfaces)) {
    throw new Error(translate(locale, 'wb.systemModelJSONMustDefineAn'))
  }
  const interfaces: string[] = []
  for (const entry of parsed.interfaces) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(translate(locale, 'wb.eachEntryInInterfacesMustBe'))
    }
    interfaces.push(entry.trim())
  }
  if (!Array.isArray(parsed.connections)) {
    throw new Error(translate(locale, 'wb.missingConnections'))
  }
  const connections: [string, string][] = []
  for (const pair of parsed.connections) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== 'string' ||
      typeof pair[1] !== 'string' ||
      !pair[0].trim() ||
      !pair[1].trim()
    ) {
      throw new Error(translate(locale, 'wb.eachConnectionMustBeAFromPort'))
    }
    const fromPort = pair[0].trim()
    const toPort = pair[1].trim()
    const fromCode = portModuleCode(fromPort)
    const toCode = portModuleCode(toPort)
    if (!Object.hasOwn(modules, fromCode) || !Object.hasOwn(modules, toCode)) {
      throw new Error(translate(locale, 'wb.connectionReferencesAnUnknownModule', { fromPort, toPort }))
    }
    connections.push([fromPort, toPort])
  }
  const resolvedName = fileName?.trim() || translate(locale, 'wb.systemModelJson')
  return { ...jsonPreviewFromModel({ modules, interfaces, connections }, resolvedName, locale), rawText: raw }
}

export function checkStatusLabel(status: WorkbenchCheckStatus, locale: Locale): string {
  switch (status) {
    case 'confirmed':
      return translate(locale, 'wb.confirmedStatus')
    case 'checking':
      return translate(locale, 'wb.checking')
    case 'failed':
      return translate(locale, 'wb.attention')
    case 'pending':
      return translate(locale, 'wb.pending')
  }
}

function buildDefaultChecksForMaterial(
  code: string,
  name: string,
  role: RoleBucket,
  partner: { code: string; name: string } | undefined,
  powerPartner: { code: string; name: string } | undefined,
  locale: Locale,
  options?: {
    interfaceStatus?: WorkbenchCheckStatus
    powerStatus?: WorkbenchCheckStatus
    advice?: string
    enclosure?: { name: string; status: WorkbenchCheckStatus }
  },
): WorkbenchMaterialCheck[] {
  if (mechanical.test(name)) {
    const status = options?.enclosure?.status ?? 'pending'
    return [
      {
        id: 'enclosure',
        title: translate(locale, 'wb.mountingFit'),
        status,
        question: translate(locale, 'wb.doTheDimensionsMountingHolesAnd'),
        pairLabel: name,
        statusLabel: checkStatusLabel(status, locale),
        evidenceNote: translate(locale, 'wb.compareDimensionsAndFastenersWithThe'),
        nextActionTitle: translate(locale, 'wb.checkMountingDimensions'),
        nextActionDescription: '',
      },
    ]
  }
  const interfaceStatus = options?.interfaceStatus ?? 'pending'
  const powerStatus = options?.powerStatus ?? 'pending'

  const pairLabel =
    partner && !mechanical.test(partner.name)
      ? `${name} ${code}  ↔  ${partner.name} ${partner.code}`
      : `${name} ${code}`
  const powerPairLabel =
    powerPartner && powerPartner.code !== code && !mechanical.test(powerPartner.name)
      ? role === 'power'
        ? [name, code, '→', powerPartner.name, powerPartner.code].join(' ')
        : [powerPartner.name, powerPartner.code, '→', name, code].join(' ')
      : `${name} ${code}`

  const ifaceQuestion =
    role === 'power'
      ? translate(locale, 'wb.doPowerAndControllerConnectorsAnd')
      : role === 'sensing'
        ? translate(locale, 'wb.areSensorAndControllerInterfacesAnd')
        : translate(locale, 'wb.areControllerAndSensorInterfacesAnd')

  const powerQuestion =
    role === 'sensing'
      ? translate(locale, 'wb.whatSupplyVoltageAndCurrentDoes')
      : translate(locale, 'wb.canPowerOutputMeetTheController')

  const defaultEvidence =
    role === 'power'
      ? translate(locale, 'wb.provideConnectorSpecPinoutAndPolarity')
      : translate(locale, 'wb.checkThePinoutAndCommunicationProtocol')

  const checks: WorkbenchMaterialCheck[] = [
    {
      id: 'interface',
      title: translate(locale, 'wb.interfaceMatch'),
      question: ifaceQuestion,
      status: interfaceStatus,
      statusLabel: checkStatusLabel(interfaceStatus, locale),
      pairLabel,
      evidenceNote: options?.advice || defaultEvidence,
      nextActionTitle:
        role === 'power'
          ? translate(locale, 'wb.completeConnectorAndPolaritySpecs')
          : translate(locale, 'wb.completeInterfaceSpecsFor', { name }),
      nextActionDescription: translate(locale, 'wb.checkPartModelsAndElectricalCompatibility'),
    },
    {
      id: 'power',
      title: translate(locale, 'wb.powerBudget'),
      question: powerQuestion,
      status: powerStatus,
      statusLabel: checkStatusLabel(powerStatus, locale),
      pairLabel: powerPairLabel,
      evidenceNote: translate(locale, 'wb.provideSupplyVoltageRangeOutputCurrent'),
      nextActionTitle: translate(locale, 'wb.completeSupplyVoltageAndCurrentSpecs'),
      nextActionDescription: translate(locale, 'wb.checkSupplyHeadroomAndProtectionRequirements'),
    },
  ]

  const enclosureName = options?.enclosure?.name.trim()
  if (enclosureName && options?.enclosure) {
    const enclosureStatus = options.enclosure.status
    checks.push({
      id: 'enclosure',
      title: translate(locale, 'wb.enclosureFit'),
      question: translate(locale, 'wb.doModuleDimensionsAndMountingHoles'),
      status: enclosureStatus,
      statusLabel: checkStatusLabel(enclosureStatus, locale),
      pairLabel: `${name} ${code}  ↔  ${enclosureName}`,
      evidenceNote: translate(locale, 'wb.currentEnclosureVerifyDimensionsCutoutsAnd', { enclosureName }),
      nextActionTitle: translate(locale, 'wb.verifyEnclosureFitFor', { name }),
      nextActionDescription: translate(locale, 'wb.checkMountingCompatibilityAgainstEnclosureSpecs'),
    })
  }

  return checks
}

function buildGroupsFromBuckets(
  roleBuckets: Record<RoleBucket, WorkbenchMaterial[]>,
  locale: Locale,
): WorkbenchGroup[] {
  const groupOrder: RoleBucket[] = ['control', 'sensing', 'power', 'ungrouped']
  return groupOrder
    .filter((role) => roleBuckets[role].length > 0)
    .map((role, idx) => ({
      id: `g-${role}`,
      indexLabel: String(idx + 1).padStart(2, '0'),
      name: roleDisplayLabel(role, locale),
      sortable: role !== 'ungrouped',
    }))
}

function bucketFromGroupId(groupId: string | undefined, fallbackRole: RoleBucket): RoleBucket {
  if (groupId === 'g-control') return 'control'
  if (groupId === 'g-sensing') return 'sensing'
  if (groupId === 'g-power') return 'power'
  if (groupId === 'g-ungrouped') return 'ungrouped'
  return fallbackRole
}

function formatRelationDisplayPair(
  fromCode: string,
  fromName: string,
  toCode: string,
  toName: string,
): string {
  return `${fromCode} ${fromName}  →  ${toCode} ${toName}`
}

export function normalizeIdentityToken(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

export function buildMaterialIdentityKey(
  name: string,
  modelSpec: string | null | undefined,
  occurrenceIndex = 0,
): string {
  return `${normalizeIdentityToken(name)}::${normalizeIdentityToken(modelSpec)}::${occurrenceIndex}`
}

export function getMaterialIdentityKey(material: WorkbenchMaterial): string {
  return material.identityKey ?? buildMaterialIdentityKey(material.name, material.modelSpec, 0)
}

function createIdentityKeyAssigner() {
  const counts = new Map<string, number>()
  return (name: string, modelSpec: string | null | undefined): string => {
    const base = `${normalizeIdentityToken(name)}::${normalizeIdentityToken(modelSpec)}`
    const occ = counts.get(base) ?? 0
    counts.set(base, occ + 1)
    return `${base}::${occ}`
  }
}

export function resolveRelationKind(
  rel: Pick<WorkbenchRelation, 'relationKind' | 'kindLabel'>,
): WorkbenchRelationKind {
  if (rel.relationKind === 'power' || rel.relationKind === 'data') return rel.relationKind
  const norm = rel.kindLabel.trim().toLowerCase()
  return norm === '供电' || norm === 'power' ? 'power' : 'data'
}

export function computeRelationSignature(
  rel: WorkbenchRelation,
  materials: readonly WorkbenchMaterial[],
): string {
  const matById = new Map<string, WorkbenchMaterial>()
  for (const m of materials) {
    matById.set(m.id, m)
    matById.set(m.code, m)
  }
  if (rel.cloud)
    return JSON.stringify([
      rel.cloud.from_material_id,
      rel.cloud.to_material_id,
      rel.cloud.relation_fingerprint,
      rel.cloud.from_part_fingerprint,
      rel.cloud.to_part_fingerprint,
    ])
  const kind = resolveRelationKind(rel)
  const fromMat = matById.get(rel.fromId)
  const toMat = matById.get(rel.toId)
  const fromKey = fromMat ? getMaterialIdentityKey(fromMat) : rel.fromId
  const toKey = toMat ? getMaterialIdentityKey(toMat) : rel.toId
  const ports =
    rel.fromPort && rel.toPort
      ? `${rel.fromPort.trim().toUpperCase()}->${rel.toPort.trim().toUpperCase()}`
      : ''
  if (kind === 'power') {
    return ['power', fromKey, toKey, ports].join('|')
  }
  const [a, b] = [fromKey, toKey].sort()
  return ['data', a, b, ports].join('|')
}

function computeRelationSignaturesMap(
  relations: readonly WorkbenchRelation[],
  materials: readonly WorkbenchMaterial[],
  ids: readonly string[],
): Record<string, string> {
  const idSet = new Set(ids)
  const map: Record<string, string> = {}
  for (const rel of relations) {
    if (idSet.has(rel.id)) {
      map[rel.id] = computeRelationSignature(rel, materials)
    }
  }
  return map
}

function deriveRelationsFromJson(jsonPreview: WorkbenchJsonPreview, locale: Locale): WorkbenchRelation[] {
  const moduleRoles = new Map<string, RoleBucket>()
  const moduleNames = new Map<string, string>()
  for (const mod of jsonPreview.modules) {
    moduleRoles.set(mod.code, classifyRole(mod.name, locale))
    moduleNames.set(mod.code, mod.name)
  }
  const rootId =
    jsonPreview.modules.find((m) => moduleRoles.get(m.code) === 'control')?.code ??
    jsonPreview.modules[0]?.code

  const seenIds = new Set<string>()
  return jsonPreview.connections.map((conn, idx) => {
    const rawFromName = moduleNames.get(conn.fromId) ?? conn.fromId
    const rawToName = moduleNames.get(conn.toId) ?? conn.toId
    const displayPair = formatRelationDisplayPair(conn.fromId, rawFromName, conn.toId, rawToName)
    const anchorToRoot = Boolean(rootId && conn.toId === rootId && conn.fromId !== rootId)
    const graphFromId = anchorToRoot ? conn.toId : conn.fromId
    const graphToId = anchorToRoot ? conn.fromId : conn.toId
    const relationKind: WorkbenchRelationKind = resolveRelationKind({ kindLabel: conn.kindLabel })
    const baseId = `rel-${graphFromId.toLowerCase()}-${graphToId.toLowerCase()}-${relationKind}`
    const id = seenIds.has(baseId) ? `${baseId}-${idx + 1}` : baseId
    seenIds.add(id)
    return {
      id,
      fromId: graphFromId,
      toId: graphToId,
      kindLabel: conn.kindLabel,
      relationKind,
      fromPort: conn.fromPort,
      toPort: conn.toPort,
      statusLabel: translate(locale, 'wb.pending'),
      status: 'candidate',
      displayPair,
    }
  })
}

function checksReferencePeers(
  checks: readonly WorkbenchMaterialCheck[],
  partner: { code: string; name: string } | undefined,
  powerPartner: { code: string; name: string } | undefined,
): boolean {
  if (!checks.length) return false
  const iface = checks.find((c) => c.id === 'interface') ?? checks[0]
  if (partner && iface && !iface.pairLabel.includes(partner.name)) return false
  const power = checks.find((c) => c.id === 'power') ?? checks[1]
  if (powerPartner && power && !power.pairLabel.includes(powerPartner.name)) return false
  return true
}

export function buildMaterialPayloadFromJson(
  jsonPreview: WorkbenchJsonPreview,
  baseMaterials: WorkbenchMaterial[],
  locale: Locale,
  enclosureName?: string,
): {
  groups: WorkbenchGroup[]
  materials: WorkbenchMaterial[]
  relations: WorkbenchRelation[]
} {
  const effectiveEnclosure = enclosureName?.trim() || ''
  const hasEnclosure = Boolean(effectiveEnclosure)
  const roleBuckets: Record<RoleBucket, WorkbenchMaterial[]> = {
    control: [],
    sensing: [],
    power: [],
    ungrouped: [],
  }
  const usedBase = new Set<number>()
  const modEntries = jsonPreview.modules.map((mod) => {
    const role = classifyRole(mod.name, locale)
    const normModName = normalizeIdentityToken(mod.name)
    const candidates: number[] = []
    for (let i = 0; i < baseMaterials.length; i += 1) {
      if (usedBase.has(i)) continue
      if (normalizeIdentityToken(baseMaterials[i].name) === normModName) {
        candidates.push(i)
      }
    }
    let matchedIndex: number | undefined
    if (candidates.length === 1) {
      matchedIndex = candidates[0]
    } else if (candidates.length > 1) {
      const codeMatch = candidates.find((i) => baseMaterials[i].code === mod.code)
      if (codeMatch !== undefined) {
        matchedIndex = codeMatch
      } else {
        const distinctSkus = new Set(
          candidates.map((i) => normalizeIdentityToken(baseMaterials[i].modelSpec)),
        )
        if (distinctSkus.size === 1) matchedIndex = candidates[0]
      }
    }
    if (matchedIndex !== undefined) usedBase.add(matchedIndex)
    const matched = matchedIndex !== undefined ? baseMaterials[matchedIndex] : undefined
    const bucket = matched ? bucketFromGroupId(matched.groupId, role) : role
    return { mod, role, bucket, matched }
  })

  const rootEntry = modEntries.find((e) => e.role === 'control') ?? modEntries[0]
  const peerEntry =
    modEntries.find((e) => e !== rootEntry && e.role === 'sensing') ?? modEntries.find((e) => e !== rootEntry)
  const powerEntry =
    modEntries.find((e) => e !== rootEntry && e.role === 'power') ??
    modEntries.find((e) => e !== rootEntry && e !== peerEntry)

  const relations = deriveRelationsFromJson(jsonPreview, locale)
  const nextIdentityKey = createIdentityKeyAssigner()

  const materials: WorkbenchMaterial[] = modEntries.map((entry) => {
    const { mod, role, bucket, matched } = entry
    const connectedPeerIds = relations
      .filter((r) => r.fromId === mod.code || r.toId === mod.code)
      .map((r) => (r.fromId === mod.code ? r.toId : r.fromId))
    const connectedPeers = connectedPeerIds
      .map((id) => modEntries.find((e) => e.mod.code === id))
      .filter((e): e is NonNullable<typeof e> => Boolean(e))

    const partnerEntry =
      connectedPeers.find((e) => e.role !== 'power') ??
      connectedPeers[0] ??
      (entry === rootEntry ? peerEntry : role === 'power' ? rootEntry : (rootEntry ?? peerEntry))
    const powerPartnerEntry =
      connectedPeers.find((e) => e.role === 'power') ??
      (role === 'power' ? (rootEntry ?? peerEntry) : (powerEntry ?? rootEntry))

    const partnerRef = partnerEntry ? { code: partnerEntry.mod.code, name: partnerEntry.mod.name } : undefined
    const powerPartnerRef = powerPartnerEntry
      ? { code: powerPartnerEntry.mod.code, name: powerPartnerEntry.mod.name }
      : undefined

    const modelSpec = matched?.modelSpec ?? null
    const summaryNote =
      matched?.summaryNote ??
      (role === 'sensing'
        ? translate(locale, 'wb.interfaceSpecMissing')
        : role === 'power'
          ? translate(locale, 'wb.outputSpecMissing')
          : translate(locale, 'wb.modelUnspecified'))

    let checks: WorkbenchMaterialCheck[]
    if (
      matched &&
      !mechanical.test(mod.name) &&
      checksReferencePeers(matched.checks, partnerRef, powerPartnerRef)
    ) {
      checks = hasEnclosure
        ? matched.checks.map((c) => ({ ...c }))
        : matched.checks.filter((c) => c.id !== 'enclosure').map((c) => ({ ...c }))
      if (hasEnclosure && !checks.some((c) => c.id === 'enclosure')) {
        const encCheck = buildDefaultChecksForMaterial(
          mod.code,
          mod.name,
          role,
          partnerRef,
          powerPartnerRef,
          locale,
          { enclosure: { name: effectiveEnclosure, status: 'pending' } },
        ).find((c) => c.id === 'enclosure')
        if (encCheck) checks.push(encCheck)
      }
    } else {
      checks = buildDefaultChecksForMaterial(
        mod.code,
        mod.name,
        role,
        partnerRef,
        powerPartnerRef,
        locale,
        hasEnclosure ? { enclosure: { name: effectiveEnclosure, status: 'pending' } } : undefined,
      )
    }

    const material: WorkbenchMaterial = {
      id: mod.code,
      code: mod.code,
      name: mod.name,
      groupId: `g-${bucket}`,
      roleLabel: roleDisplayLabel(role, locale),
      quantity: matched?.quantity ?? mod.quantity ?? 1,
      sourceName: jsonPreview.fileName,
      modelSpec,
      summaryNote,
      specStatusLabel: matched?.specStatusLabel ?? translate(locale, 'wb.specCheckPending'),
      priceStatusLabel: matched?.priceStatusLabel ?? translate(locale, 'wb.refPricePending'),
      checks,
      identityKey: nextIdentityKey(mod.name, modelSpec),
      ...(hasEnclosure || mechanical.test(mod.name)
        ? {}
        : {
            notApplicableNote:
              matched?.notApplicableNote ?? translate(locale, 'wb.enclosureFitIsNotApplicableAnd'),
          }),
    }
    roleBuckets[bucket].push(material)
    return material
  })

  return {
    groups: buildGroupsFromBuckets(roleBuckets, locale),
    materials,
    relations,
  }
}

function buildMaterialPayloadFromCsv(
  csvPreview: WorkbenchCsvPreview,
  baseMaterials: WorkbenchMaterial[],
  locale: Locale,
  enclosureName?: string,
): {
  groups: WorkbenchGroup[]
  materials: WorkbenchMaterial[]
  relations: WorkbenchRelation[]
} {
  const effectiveEnclosure = enclosureName?.trim() || ''
  const hasEnclosure = Boolean(effectiveEnclosure)
  const roleBuckets: Record<RoleBucket, WorkbenchMaterial[]> = {
    control: [],
    sensing: [],
    power: [],
    ungrouped: [],
  }
  const usedBase = new Set<number>()
  const entries = csvPreview.items.map((item) => {
    const role = classifyRole(item.name, locale)
    const normItemName = normalizeIdentityToken(item.name)
    const normItemSku = normalizeIdentityToken(item.modelSpec)
    const candidates: number[] = []
    for (let i = 0; i < baseMaterials.length; i += 1) {
      if (usedBase.has(i)) continue
      const m = baseMaterials[i]
      if (
        normalizeIdentityToken(m.name) === normItemName &&
        normalizeIdentityToken(m.modelSpec) === normItemSku
      ) {
        candidates.push(i)
      }
    }
    const matchedIndex = candidates.find((i) => baseMaterials[i].code === item.code) ?? candidates[0]
    if (matchedIndex !== undefined) usedBase.add(matchedIndex)
    const matched = matchedIndex !== undefined ? baseMaterials[matchedIndex] : undefined
    const bucket = matched ? bucketFromGroupId(matched.groupId, role) : role
    return { item, role, bucket, matched }
  })
  const rootEntry =
    entries.find((e) => e.role === 'control' && !mechanical.test(e.item.name)) ??
    entries.find((e) => !mechanical.test(e.item.name))
  const peerEntry =
    entries.find((e) => e !== rootEntry && e.role === 'sensing') ?? entries.find((e) => e !== rootEntry)
  const powerEntry =
    entries.find((e) => e !== rootEntry && e.role === 'power') ??
    entries.find((e) => e !== rootEntry && e !== peerEntry)

  const nextIdentityKey = createIdentityKeyAssigner()
  const materials: WorkbenchMaterial[] = entries.map((entry) => {
    const { item, role, bucket, matched } = entry
    const partnerEntry =
      entry === rootEntry ? peerEntry : role === 'power' ? rootEntry : (rootEntry ?? peerEntry)
    const powerPartnerEntry = role === 'power' ? (rootEntry ?? peerEntry) : (powerEntry ?? rootEntry)
    const partnerRef = partnerEntry
      ? { code: partnerEntry.item.code, name: partnerEntry.item.name }
      : undefined
    const powerPartnerRef = powerPartnerEntry
      ? { code: powerPartnerEntry.item.code, name: powerPartnerEntry.item.name }
      : undefined
    const modelSpec = item.modelSpec ?? matched?.modelSpec ?? null
    const summaryNote =
      modelSpec ??
      matched?.summaryNote ??
      (role === 'sensing'
        ? translate(locale, 'wb.interfaceSpecMissing')
        : role === 'power'
          ? translate(locale, 'wb.outputSpecMissing')
          : translate(locale, 'wb.modelUnspecified'))
    const canReuseChecks = Boolean(
      matched && checksReferencePeers(matched.checks, partnerRef, powerPartnerRef),
    )
    const matchedIface = matched?.checks.find((c) => c.id === 'interface') ?? matched?.checks[0]
    const matchedPower = matched?.checks.find((c) => c.id === 'power') ?? matched?.checks[1]
    const matchedEnclosure = matched?.checks.find((c) => c.id === 'enclosure')
    const baseChecks = buildDefaultChecksForMaterial(
      item.code,
      item.name,
      role,
      partnerRef,
      powerPartnerRef,
      locale,
      {
        ...(canReuseChecks && matchedIface
          ? {
              interfaceStatus: matchedIface.status,
              powerStatus: matchedPower?.status ?? 'pending',
              advice: matchedIface.evidenceNote,
            }
          : {}),
        ...(hasEnclosure
          ? {
              enclosure: {
                name: effectiveEnclosure,
                status:
                  matchedEnclosure && matchedEnclosure.pairLabel.includes(effectiveEnclosure)
                    ? matchedEnclosure.status
                    : 'pending',
              },
            }
          : {}),
      },
    )
    const extraChecks = (matched?.checks ?? [])
      .filter((c) => c.id !== 'interface' && c.id !== 'power' && c.id !== 'enclosure')
      .map((c) => ({ ...c }))
    const checks = [...baseChecks, ...extraChecks]
    const material: WorkbenchMaterial = {
      id: item.code,
      code: item.code,
      name: item.name,
      groupId: `g-${bucket}`,
      roleLabel: roleDisplayLabel(role, locale),
      quantity: item.quantity,
      sourceName: csvPreview.fileName,
      modelSpec,
      summaryNote,
      specStatusLabel: matched?.specStatusLabel ?? translate(locale, 'wb.specCheckPending'),
      priceStatusLabel: matched?.priceStatusLabel ?? translate(locale, 'wb.refPricePending'),
      checks,
      identityKey: nextIdentityKey(item.name, modelSpec),
      ...(hasEnclosure || mechanical.test(item.name)
        ? {}
        : {
            notApplicableNote:
              matched?.notApplicableNote ?? translate(locale, 'wb.enclosureFitIsNotApplicableAnd'),
          }),
    }
    roleBuckets[bucket].push(material)
    return material
  })

  const relations: WorkbenchRelation[] = []
  if (rootEntry) {
    for (const entry of entries) {
      if (entry === rootEntry || mechanical.test(entry.item.name) || mechanical.test(rootEntry.item.name))
        continue
      const isPower = entry.role === 'power'
      const relationKind: WorkbenchRelationKind = isPower ? 'power' : 'data'
      relations.push({
        id: `rel-${rootEntry.item.code.toLowerCase()}-${entry.item.code.toLowerCase()}-${relationKind}`,
        fromId: rootEntry.item.code,
        toId: entry.item.code,
        kindLabel: isPower ? translate(locale, 'wb.power') : translate(locale, 'wb.data'),
        relationKind,
        statusLabel: translate(locale, 'wb.pending'),
        status: 'candidate',
        displayPair: formatRelationDisplayPair(
          entry.item.code,
          entry.item.name,
          rootEntry.item.code,
          rootEntry.item.name,
        ),
      })
    }
  }

  return {
    groups: buildGroupsFromBuckets(roleBuckets, locale),
    materials,
    relations,
  }
}

export function buildSystemModelFromMaterials(
  materials: WorkbenchMaterial[],
  relations: WorkbenchRelation[],
  fileName: string,
  locale?: Locale,
): WorkbenchJsonPreview
export function buildSystemModelFromMaterials(
  materials: WorkbenchMaterial[],
  fileName: string,
  locale?: Locale,
): WorkbenchJsonPreview
export function buildSystemModelFromMaterials(
  materials: WorkbenchMaterial[],
  relationsOrFileName: WorkbenchRelation[] | string,
  fileNameOrLocale?: string | Locale,
  maybeLocale?: Locale,
): WorkbenchJsonPreview {
  const hasRelationsArg = Array.isArray(relationsOrFileName)
  const locale: Locale = hasRelationsArg
    ? ((maybeLocale ?? 'zh') as Locale)
    : ((fileNameOrLocale as Locale | undefined) ?? 'zh')
  const fileName = hasRelationsArg
    ? typeof fileNameOrLocale === 'string' && fileNameOrLocale.trim()
      ? fileNameOrLocale.trim()
      : translate(locale, 'wb.systemModelJson')
    : relationsOrFileName.trim() || translate(locale, 'wb.systemModelJson')

  const effectiveRelations: WorkbenchRelation[] = hasRelationsArg
    ? relationsOrFileName
    : (() => {
        const root = materials.find((m) => classifyRole(m.name, locale) === 'control') ?? materials[0]
        if (!root) return []
        return materials
          .filter((m) => m !== root && !mechanical.test(m.name) && !mechanical.test(root.name))
          .map((m) => {
            const isPower = classifyRole(m.name, locale) === 'power'
            const relationKind: WorkbenchRelationKind = isPower ? 'power' : 'data'
            return {
              id: `rel-${root.code.toLowerCase()}-${m.code.toLowerCase()}-${relationKind}`,
              fromId: root.code,
              toId: m.code,
              kindLabel: isPower ? translate(locale, 'wb.power') : translate(locale, 'wb.data'),
              relationKind,
              statusLabel: translate(locale, 'wb.pending'),
              status: 'candidate' as const,
            }
          })
      })()

  const modules: Record<string, string> = {}
  const matById = new Map<string, WorkbenchMaterial>()
  for (const m of materials) {
    modules[m.code] = m.name
    matById.set(m.id, m)
    matById.set(m.code, m)
  }

  const ifaceSetByModule = new Map<string, Set<string>>()
  for (const m of materials) {
    ifaceSetByModule.set(m.code, new Set())
  }
  const connections: [string, string][] = []

  for (const rel of effectiveRelations) {
    const fromMat = matById.get(rel.fromId)
    const toMat = matById.get(rel.toId)
    if (!fromMat || !toMat) continue
    if (rel.cloud) {
      const from = fromMat.code + '.' + rel.cloud.from_port
      const to = toMat.code + '.' + rel.cloud.to_port
      ifaceSetByModule.get(fromMat.code)?.add(from)
      ifaceSetByModule.get(toMat.code)?.add(to)
      connections.push([from, to])
      continue
    }
    const fromRole = classifyRole(fromMat.name, locale)
    const toRole = classifyRole(toMat.name, locale)
    const isPower =
      rel.kindLabel === '供电' ||
      rel.kindLabel.toLowerCase() === 'power' ||
      fromRole === 'power' ||
      toRole === 'power'
    if (isPower) {
      const sourceCode = toRole === 'power' ? toMat.code : fromMat.code
      const sinkCode = toRole === 'power' ? fromMat.code : toMat.code
      const outPort = `${sourceCode}.OUT`
      const inPort = `${sinkCode}.VIN`
      ifaceSetByModule.get(sourceCode)?.add(outPort)
      ifaceSetByModule.get(sinkCode)?.add(inPort)
      connections.push([outPort, inPort])
    } else {
      const initiatorCode = fromRole === 'control' && toRole !== 'control' ? toMat.code : fromMat.code
      const targetCode = initiatorCode === toMat.code ? fromMat.code : toMat.code
      const portA = `${initiatorCode}.DATA`
      const portB = `${targetCode}.DATA`
      ifaceSetByModule.get(initiatorCode)?.add(portA)
      ifaceSetByModule.get(targetCode)?.add(portB)
      connections.push([portA, portB])
    }
  }

  if (connections.length === 0) {
    for (const m of materials) {
      const role = classifyRole(m.name, locale)
      ifaceSetByModule.get(m.code)?.add(role === 'power' ? `${m.code}.OUT` : `${m.code}.DATA`)
    }
  }

  const interfaces: string[] = []
  for (const m of materials) {
    const ports = ifaceSetByModule.get(m.code)
    if (ports) {
      for (const port of ports) interfaces.push(port)
    }
  }

  return jsonPreviewFromModel({ modules, interfaces, connections }, fileName, locale)
}

const HEX_HASH_16_RE = /^[0-9a-f]{16}$/i

export function isBotRunCompatibleWithDetail(botRun: BotRunState | null, detail: Detail): boolean {
  if (!botRun?.items.length) return false
  if (botRun.projectId && botRun.projectId !== detail.id) return false
  if (botRun.bomSnapshotSeq != null && detail.seq != null && botRun.bomSnapshotSeq !== detail.seq) {
    return false
  }
  if (
    botRun.bomSnapshotHash &&
    HEX_HASH_16_RE.test(botRun.bomSnapshotHash) &&
    detail.fields.materials.trim() &&
    botRun.bomSnapshotHash !== computeBomSnapshotHash(detail.fields.materials)
  ) {
    return false
  }
  return true
}

function findBotItem(
  botRun: BotRunState | null,
  detail: Detail,
  name: string,
  sku: string,
  index: number,
): ItemSopProgress | undefined {
  if (!isBotRunCompatibleWithDetail(botRun, detail) || !botRun) return undefined
  const expectedKey = buildLineKey(name, index, sku)
  const normName = normalizeIdentityToken(name)
  const normSku = normalizeIdentityToken(sku)

  const exact = botRun.items.find((item) => {
    if (item.lineKey !== expectedKey) return false
    const itemSku = normalizeIdentityToken(item.sku)
    return normSku ? itemSku === normSku : !itemSku
  })
  if (exact) return exact

  if (normSku) {
    const sameSku = botRun.items.filter((item) => normalizeIdentityToken(item.sku) === normSku)
    return sameSku.find((item) => normalizeIdentityToken(item.partName) === normName) ?? sameSku[0]
  }

  return botRun.items.find((item) => {
    if (normalizeIdentityToken(item.sku)) return false
    if (normalizeIdentityToken(item.partName) !== normName) return false
    const prefix = /^(\d+):/.exec(item.lineKey)?.[1]
    if (prefix && Number.parseInt(prefix, 10) !== index + 1) return false
    return true
  })
}

function parseRawLines(detail: Detail): ParsedLine[] {
  if (detail.check?.lines.length) {
    return detail.check.lines.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      sku: line.sku,
      quote: line.quote,
      price: line.price,
      advice: line.advice,
      match: line.match,
      selfProvided: line.selfProvided,
    }))
  }
  const raw = detail.fields.materials.trim()
  if (!raw) return []
  try {
    const parsed = parseBomTable(raw) as {
      lines: { name: string; quantity?: number; mpn?: string; supplier_part?: string; notes?: string }[]
    }
    return parsed.lines.map((line) => ({
      name: line.name,
      quantity: line.quantity ?? 1,
      sku: line.mpn || line.supplier_part || '',
      price: null,
      advice: line.notes ?? '',
      match: false,
    }))
  } catch {
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => ({
        name: line,
        quantity: 1,
        sku: '',
        price: null,
        advice: '',
        match: false,
      }))
  }
}

export function deriveAgentConnection(snapshot: Snapshot, locale: Locale): WorkbenchAgentConnection {
  const connected =
    snapshot.sync.kind !== 'offline' && snapshot.sync.kind !== 'error' && snapshot.sync.kind !== 'revoked'
  const available = connected && Boolean(snapshot.auth.session)
  return { connected: available, available, label: translate(locale, available ? 'wb.online' : 'wb.offline') }
}

function quoteLabel(line: ParsedLine, locale: Locale) {
  const q = line.quote
  if (line.selfProvided || q?.status === 'self_provided') return translate(locale, 'wb.selfProvided')
  const amount = q ? q.amount : typeof line.price === 'number' ? line.price : null
  const status = q?.status ?? line.price
  const label =
    status === 'estimated'
      ? translate(locale, 'wb.estimate')
      : amount == null
        ? translate(locale, 'wb.priceUnknown')
        : status === 'live_verified' || status === 'live'
          ? translate(locale, 'wb.livePrice')
          : translate(locale, 'wb.referencePrice')
  return [
    label,
    amount,
    q?.currency,
    q?.packSize && translate(locale, 'wb.packOf') + q.packSize,
    q?.shippingCountry,
    q?.source,
    q?.asOf,
  ]
    .filter((v) => v != null && v !== '')
    .join(' ')
}

function specLabel(checks: WorkbenchMaterialCheck[], locale: Locale) {
  const count = checks.filter((c) => c.status === 'confirmed').length
  if (!checks.length) return translate(locale, 'wb.noChecks')
  if (checks.some((c) => c.status === 'failed')) return translate(locale, 'wb.specCheckAttention')
  if (checks.some((c) => c.status === 'checking')) return translate(locale, 'wb.specCheckChecking')
  if (count === checks.length) return translate(locale, 'wb.specCheckConfirmed')
  if (count) return translate(locale, 'wb.specCheckPartial')
  return translate(locale, 'wb.specCheckPending')
}

export function buildWorkbenchFromDetail(
  detail: Detail,
  snapshot: Snapshot | null,
  botRun: BotRunState | null,
  locale: Locale,
): SystemWorkbenchData {
  const lines = parseRawLines(detail)
  const sourceName = translate(locale, 'wb.list')
  const roleBuckets: Record<RoleBucket, WorkbenchMaterial[]> = {
    control: [],
    sensing: [],
    power: [],
    ungrouped: [],
  }

  const drafts = lines.map((line, index) => {
    const code = 'M-' + String(index + 1).padStart(2, '0')
    const role = classifyRole(line.name, locale)
    const botItem = findBotItem(botRun, detail, line.name, line.sku, index)
    const modelSpec = line.sku.trim() ? line.sku.trim() : null
    const summaryNote =
      modelSpec ??
      (role === 'sensing'
        ? translate(locale, 'wb.interfaceSpecMissing')
        : role === 'power'
          ? translate(locale, 'wb.outputSpecMissing')
          : translate(locale, 'wb.modelUnspecified'))
    return { code, role, line, botItem, modelSpec, summaryNote }
  })

  const rootDraft =
    drafts.find((d) => d.role === 'control' && !mechanical.test(d.line.name)) ??
    drafts.find((d) => !mechanical.test(d.line.name))
  const peerDraft =
    drafts.find((d) => d !== rootDraft && d.role === 'sensing') ??
    drafts.find((d) => d !== rootDraft && !mechanical.test(d.line.name))
  const powerDraft =
    drafts.find((d) => d !== rootDraft && d.role === 'power') ??
    drafts.find((d) => d !== rootDraft && d !== peerDraft && !mechanical.test(d.line.name))

  const electricalPending = new Set(detail.check?.electrical ?? [])
  const enclosureName = detail.enclosure?.trim() ?? ''
  const hasEnclosure = Boolean(enclosureName)

  const nextIdentityKey = createIdentityKeyAssigner()
  const materials: WorkbenchMaterial[] = drafts.map((draft) => {
    const partner =
      draft === rootDraft ? peerDraft : draft.role === 'power' ? rootDraft : (rootDraft ?? peerDraft)
    const powerPartner = draft.role === 'power' ? (rootDraft ?? peerDraft) : (powerDraft ?? rootDraft)

    const interfaceStatus: WorkbenchCheckStatus =
      draft.botItem?.status === 'completed'
        ? 'confirmed'
        : draft.botItem?.status === 'running'
          ? 'checking'
          : draft.botItem?.status === 'failed'
            ? 'failed'
            : draft.line.match && !electricalPending.has('bus_and_pins')
              ? 'confirmed'
              : 'pending'
    const powerStatus: WorkbenchCheckStatus =
      draft.line.match && !electricalPending.has('logic_level') && !electricalPending.has('power_budget')
        ? 'confirmed'
        : 'pending'
    const enclosureStatus: WorkbenchCheckStatus =
      draft.botItem?.stlVerificationState === 'verified'
        ? 'confirmed'
        : draft.botItem?.status === 'running'
          ? 'checking'
          : draft.botItem?.status === 'failed'
            ? 'failed'
            : 'pending'

    const checks = buildDefaultChecksForMaterial(
      draft.code,
      draft.line.name,
      draft.role,
      partner ? { code: partner.code, name: partner.line.name } : undefined,
      powerPartner ? { code: powerPartner.code, name: powerPartner.line.name } : undefined,
      locale,
      {
        interfaceStatus,
        powerStatus,
        advice: draft.line.advice,
        ...(hasEnclosure ? { enclosure: { name: enclosureName, status: enclosureStatus } } : {}),
      },
    )

    const material: WorkbenchMaterial = {
      id: draft.code,
      code: draft.code,
      name: draft.line.name,
      groupId: `g-${draft.role}`,
      roleLabel: roleDisplayLabel(draft.role, locale),
      quantity: draft.line.quantity,
      sourceName,
      modelSpec: draft.modelSpec,
      summaryNote: draft.summaryNote,
      specStatusLabel: specLabel(checks, locale),
      priceStatusLabel: quoteLabel(draft.line, locale),
      quote: draft.line.quote,
      checks,
      identityKey: nextIdentityKey(draft.line.name, draft.modelSpec),
      ...(hasEnclosure || mechanical.test(draft.line.name)
        ? {}
        : {
            notApplicableNote: translate(locale, 'wb.enclosureFitIsNotApplicableAnd'),
          }),
    }
    roleBuckets[draft.role].push(material)
    return material
  })

  const groups = buildGroupsFromBuckets(roleBuckets, locale)

  const relations: WorkbenchRelation[] = []
  if (rootDraft) {
    for (const draft of drafts) {
      if (draft === rootDraft || mechanical.test(draft.line.name) || mechanical.test(rootDraft.line.name))
        continue
      const isPower = draft.role === 'power'
      const relationKind: WorkbenchRelationKind = isPower ? 'power' : 'data'
      relations.push({
        id: `rel-${rootDraft.code.toLowerCase()}-${draft.code.toLowerCase()}-${relationKind}`,
        fromId: rootDraft.code,
        toId: draft.code,
        kindLabel: isPower ? translate(locale, 'wb.power') : translate(locale, 'wb.data'),
        relationKind,
        statusLabel: translate(locale, 'wb.pending'),
        status: 'candidate',
        displayPair: formatRelationDisplayPair(
          draft.code,
          draft.line.name,
          rootDraft.code,
          rootDraft.line.name,
        ),
      })
    }
  }

  const csvImport: WorkbenchCsvPreview = {
    kind: 'csv',
    fileName: sourceName,
    items: drafts.map((d) => ({
      code: d.code,
      name: d.line.name,
      quantity: d.line.quantity,
      modelSpec: d.modelSpec,
    })),
    rawText:
      detail.fields.materials.trim() ||
      drafts
        .map((d) => `${d.line.name}, ${d.line.quantity}${d.modelSpec ? `, ${d.modelSpec}` : ''}`)
        .join('\n'),
  }
  const jsonImport = buildSystemModelFromMaterials(
    materials,
    relations,
    translate(locale, 'wb.derived'),
    locale,
  )

  return {
    projectId: detail.id,
    locale,
    projectTitle: detail.fields.title || translate(locale, 'wb.untitledProject'),
    projectSubtitle: detail.fields.purpose.trim() || translate(locale, 'wb.importAPartsListOrSystem'),
    sourceName,
    committedSourceKind: 'csv',
    relationSourceLabel: translate(locale, 'wb.local'),
    groups,
    materials,
    relations,
    priceSourceNote: '',
    agentConnection: snapshot
      ? deriveAgentConnection(snapshot, locale)
      : { connected: false, available: false, label: translate(locale, 'wb.offline') },
    csvImport,
    jsonImport,
    bomSnapshotSeq: detail.seq,
    recordRevision: detail.revision,
    ...(detail.capabilities?.conditionalBom ? { conditionalBom: true } : {}),
    cloudMaterialsHash: computeBomSnapshotHash(detail.fields.materials),
    bomContentFingerprint: computeBomSnapshotHash(
      JSON.stringify([
        detail.fields.materials,
        lines.map((l) => [l.name, l.sku, l.quantity]),
        detail.enclosure?.trim() ?? '',
      ]),
    ),
    ...(enclosureName ? { enclosureName } : {}),
  }
}

function fromCloud(
  cloud: CloudWorkbench,
  fallback: SystemWorkbenchData,
  detail: Detail,
  locale: Locale,
): SystemWorkbenchData {
  const groups = new Map(cloud.groups.map((g) => [g.group_id, g.name]))
  const ordered = [...new Set([...cloud.group_order, ...groups.keys()])].filter((id) => groups.has(id))
  const materials = cloud.materials.map((part, index): WorkbenchMaterial => {
    const { material_id: id, part_fingerprint, name, quantity, line_id: code } = part
    const binding = { material_id: id, part_fingerprint }
    const matches = (item: PartBinding) =>
      item.material_id === id && item.part_fingerprint === part_fingerprint
    const unique = cloud.materials.filter((p) => p.material_id === id).length === 1
    const line = detail.check?.lines.find((l) => l.lineId === code && l.name === name)
    const modelSpec = part.mpn || line?.sku || part.part_id || null
    const groupId =
      (unique ? cloud.material_group_overrides.find(matches)?.group_id : null) ??
      part.category_id ??
      'g-ungrouped'
    if (!groups.has(groupId)) {
      groups.set(groupId, groupId === 'g-ungrouped' ? roleDisplayLabel('ungrouped', locale) : groupId)
      ordered.push(groupId)
    }
    const checks = unique
      ? cloud.checks.filter(matches).map(
          (check): WorkbenchMaterialCheck => ({
            id: check.check_id,
            title: check.title || check.check_id,
            question: check.question || check.title || check.check_id,
            pairLabel: name,
            status: check.status,
            statusLabel: checkStatusLabel(check.status, locale),
            evidence: check.evidence,
            evidenceNote: check.evidence?.length ? '' : translate(locale, 'wb.noRecordsYet'),
            nextActionTitle:
              check.status === 'confirmed'
                ? translate(locale, 'wb.reviewTheNextCheck')
                : translate(locale, 'wb.checkAgainstTheDatasheet'),
            nextActionDescription: check.question ?? '',
          }),
        )
      : []
    return {
      id: unique ? id : 'ambiguous:' + index,
      code,
      name,
      quantity,
      groupId,
      roleLabel: groups.get(groupId)!,
      binding: unique ? binding : undefined,
      identityKey: JSON.stringify([id, part_fingerprint]),
      modelSpec,
      summaryNote: modelSpec ?? translate(locale, 'wb.modelUnspecified'),
      sourceName: fallback.sourceName,
      quote: line?.quote,
      checks,
      specStatusLabel: specLabel(checks, locale),
      priceStatusLabel: line ? quoteLabel(line, locale) : translate(locale, 'wb.priceUnknown'),
    }
  })
  const relations: WorkbenchRelation[] = []
  for (const edge of cloud.relations) {
    const from = materials.find(
      (m) => m.id === edge.from_material_id && m.binding?.part_fingerprint === edge.from_part_fingerprint,
    )
    const to = materials.find(
      (m) => m.id === edge.to_material_id && m.binding?.part_fingerprint === edge.to_part_fingerprint,
    )
    if (!from || !to) continue
    const confirmed = edge.status === 'adopted' && edge.provenance !== 'local_heuristic'
    const kind = edge.relation_kind
    relations.push({
      id: edge.relation_id,
      cloud: edge,
      fromId: from.id,
      toId: to.id,
      fromPort: edge.from_port,
      toPort: edge.to_port,
      kindLabel:
        kind === 'power'
          ? translate(locale, 'wb.power')
          : kind === 'data'
            ? translate(locale, 'wb.data')
            : kind,
      relationKind: kind === 'power' ? 'power' : 'data',
      status: confirmed ? 'confirmed' : 'candidate',
      statusLabel: confirmed ? translate(locale, 'wb.adopted') : translate(locale, 'wb.pending'),
      displayPair: from.name + ' → ' + to.name,
    })
  }
  let jsonImport = buildSystemModelFromMaterials(materials, relations, fallback.jsonImport.fileName, locale)
  if (cloud.imported_model) {
    const { raw_text, file_name } = cloud.imported_model
    try {
      jsonImport = parseSystemModelJson(raw_text, file_name, locale)
    } catch {
      jsonImport = { ...jsonImport, formattedJson: raw_text, fileName: file_name }
    }
  }
  return {
    ...fallback,
    cloud,
    workbenchRevision: cloud.workbench_revision,
    materials,
    relations,
    jsonImport,
    canAnalyze: detail.capabilities?.analyze,
    csvImport: {
      ...fallback.csvImport,
      items: materials.map(({ code, name, modelSpec, quantity }) => ({ code, name, modelSpec, quantity })),
    },
    groups: ordered.map((id, index) => ({
      id,
      name: groups.get(id)!,
      indexLabel: String(index + 1).padStart(2, '0'),
      sortable: id !== 'g-ungrouped',
    })),
    relationSourceLabel: translate(locale, 'wb.projectConnections'),
    bomContentFingerprint: computeBomSnapshotHash(
      JSON.stringify(materials.map((m) => [m.identityKey, m.quantity])),
    ),
  }
}

export function normalizeWorkbenchPayload(
  payload: NonNullable<Detail['workbench']>,
  detail: Detail,
  snapshot: Snapshot,
  botRun: BotRunState | null,
  locale: Locale,
): SystemWorkbenchData {
  const fallback = buildWorkbenchFromDetail(detail, snapshot, botRun, locale)
  if ('schemaVersion' in payload) {
    if (payload.schemaVersion !== 1 || 'read_only' in payload)
      return { ...fallback, readOnlyRaw: 'raw_text' in payload ? payload.raw_text : JSON.stringify(payload) }
    return fromCloud(payload, fallback, detail, locale)
  }
  const partial = payload as Partial<SystemWorkbenchPayload>
  const nextIdentityKey = createIdentityKeyAssigner()
  const materials = (partial.materials ?? fallback.materials).map((m) => ({
    ...m,
    identityKey: m.identityKey ?? nextIdentityKey(m.name, m.modelSpec),
  }))
  const groups = partial.groups ?? fallback.groups
  const rawRelations = partial.relations ?? fallback.relations
  const matById = new Map<string, WorkbenchMaterial>()
  for (const m of materials) {
    matById.set(m.id, m)
    matById.set(m.code, m)
  }
  const relations: WorkbenchRelation[] = rawRelations.map((rel) => {
    const relationKind = resolveRelationKind(rel)
    if (rel.displayPair) return { ...rel, relationKind }
    const fromMat = matById.get(rel.fromId)
    const toMat = matById.get(rel.toId)
    if (!fromMat || !toMat) return { ...rel, relationKind }
    return {
      ...rel,
      relationKind,
      displayPair: formatRelationDisplayPair(toMat.code, toMat.name, fromMat.code, fromMat.name),
    }
  })
  const committedSourceKind: WorkbenchImportSourceKind =
    partial.committedSourceKind ?? (partial.sourceName?.toLowerCase().endsWith('.json') ? 'json' : 'csv')
  const csvImport: WorkbenchCsvPreview = partial.csvImport ?? {
    kind: 'csv',
    fileName:
      committedSourceKind === 'csv' && partial.sourceName ? partial.sourceName : fallback.csvImport.fileName,
    items: materials.map((m) => ({
      code: m.code,
      name: m.name,
      quantity: m.quantity,
      modelSpec: m.modelSpec,
    })),
    rawText:
      detail.fields.materials.trim() ||
      materials.map((m) => `${m.name}, ${m.quantity}${m.modelSpec ? `, ${m.modelSpec}` : ''}`).join('\n'),
  }
  const jsonImport: WorkbenchJsonPreview =
    partial.jsonImport ??
    buildSystemModelFromMaterials(
      materials,
      relations,
      committedSourceKind === 'json' && partial.sourceName
        ? partial.sourceName
        : fallback.jsonImport.fileName,
      locale,
    )

  return {
    ...fallback,
    ...partial,
    locale,
    committedSourceKind,
    groups,
    materials,
    relations,
    csvImport,
    jsonImport,
    ...bomBaseline(fallback),
    ...(fallback.enclosureName ? { enclosureName: fallback.enclosureName } : {}),
    agentConnection: deriveAgentConnection(snapshot, locale),
  }
}

function resolveCommittedSourceBundle(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  locale: Locale,
): {
  sourceName: string
  relationSourceLabel: string
  groups: WorkbenchGroup[]
  materials: WorkbenchMaterial[]
  relations: WorkbenchRelation[]
} {
  if (data.cloud || data.readOnlyRaw !== undefined) return data
  if (state.committedSourceKind === 'json') {
    const jsonPreview = state.customJsonOverride ?? data.jsonImport
    const converted = buildMaterialPayloadFromJson(jsonPreview, data.materials, locale, data.enclosureName)
    return {
      sourceName: jsonPreview.fileName,
      relationSourceLabel: translate(locale, 'wb.fromJSONModelConnections'),
      groups: converted.groups,
      materials: converted.materials,
      relations: converted.relations,
    }
  }
  if (state.customCsvOverride) {
    const converted = buildMaterialPayloadFromCsv(
      state.customCsvOverride,
      data.materials,
      locale,
      data.enclosureName,
    )
    return {
      sourceName: state.customCsvOverride.fileName,
      relationSourceLabel: translate(locale, 'wb.local'),
      groups: converted.groups,
      materials: converted.materials,
      relations: converted.relations,
    }
  }
  if (data.committedSourceKind === 'json') {
    const converted = buildMaterialPayloadFromCsv(data.csvImport, data.materials, locale, data.enclosureName)
    return {
      sourceName: data.csvImport.fileName,
      relationSourceLabel: translate(locale, 'wb.local'),
      groups: converted.groups,
      materials: converted.materials,
      relations: converted.relations,
    }
  }
  return {
    sourceName: data.sourceName,
    relationSourceLabel: data.relationSourceLabel,
    groups: data.groups,
    materials: data.materials,
    relations: data.relations,
  }
}

function bomBaseline(data: WorkbenchBomBaseline): WorkbenchBomBaseline {
  const { projectId, bomSnapshotSeq, recordRevision, cloudMaterialsHash, bomContentFingerprint } = data
  return {
    projectId,
    bomSnapshotSeq,
    recordRevision,
    cloudMaterialsHash,
    bomContentFingerprint,
    ...(data.conditionalBom ? { conditionalBom: true } : {}),
    ...(data.workbenchRevision !== undefined ? { workbenchRevision: data.workbenchRevision } : {}),
  }
}

function sameBom(a: WorkbenchBomBaseline, b: WorkbenchBomBaseline): boolean {
  // Project metadata can advance recordRevision without changing the BOM.
  return (
    a.projectId === b.projectId &&
    a.bomSnapshotSeq === b.bomSnapshotSeq &&
    a.cloudMaterialsHash === b.cloudMaterialsHash &&
    a.bomContentFingerprint === b.bomContentFingerprint
  )
}

export function isImportPreviewStale(state: SystemWorkbenchState, data: SystemWorkbenchData): boolean {
  const draft = state.previewSourceKind === 'csv' ? state.previewCsvOverride : state.previewJsonOverride
  if (!draft) return false
  const base = draft.baseline
  if (!sameBom(base, data)) return true
  if (draft.kind === 'csv') return Boolean(base.conditionalBom && base.recordRevision !== data.recordRevision)
  return (
    base.workbenchRevision !== data.workbenchRevision ||
    (base.workbenchRevision !== undefined && base.recordRevision !== data.recordRevision)
  )
}

export function invalidateStaleCloudOverrides(
  state: SystemWorkbenchState | undefined,
  baseData: SystemWorkbenchData,
): SystemWorkbenchState | undefined {
  if (!state || sameBom(state.lastCloudBaseline, baseData)) return state
  const next = { ...state, lastCloudBaseline: bomBaseline(baseData) }
  const csvEcho =
    state.customCsvOverride &&
    state.lastCloudBaseline.projectId === baseData.projectId &&
    state.lastCloudBaseline.cloudMaterialsHash !== baseData.cloudMaterialsHash &&
    computeBomSnapshotHash(state.customCsvOverride.rawText) === baseData.cloudMaterialsHash

  if (!csvEcho) delete next.customCsvOverride
  delete next.customJsonOverride
  const lostSource =
    state.committedSourceKind === 'csv' ? state.customCsvOverride && !csvEcho : state.customJsonOverride
  if (lostSource) {
    next.committedSourceKind = baseData.committedSourceKind
    next.importChecksCompleted = false
    next.importCheckStage = 'idle'
    next.committedRelationIds = []
    next.draftRelationIds = []
    next.committedRelationSignatures = {}
  }
  return next
}

export function computeCheckBinding(
  data: Pick<SystemWorkbenchData, 'enclosureName' | 'bomContentFingerprint'>,
  mat: WorkbenchMaterial,
  check: Pick<WorkbenchMaterialCheck, 'id' | 'pairLabel'>,
): string {
  if (mat.binding) return JSON.stringify([mat.binding.material_id, mat.binding.part_fingerprint, check.id])
  return [
    getMaterialIdentityKey(mat),
    String(mat.quantity),
    check.id,
    check.pairLabel,
    data.enclosureName ?? '',
    data.bomContentFingerprint ?? '',
  ].join('|')
}

function resolveOverrideStatus(
  data: Pick<SystemWorkbenchData, 'enclosureName' | 'bomContentFingerprint'>,
  state: Pick<SystemWorkbenchState, 'checkStatusOverrides' | 'checkStatusBindings'>,
  mat: WorkbenchMaterial,
  check: Pick<WorkbenchMaterialCheck, 'id' | 'pairLabel'>,
): WorkbenchCheckStatus | undefined {
  const matKey = getMaterialIdentityKey(mat)
  const status = state.checkStatusOverrides[matKey]?.[check.id]
  if (!status) return undefined
  const expectedBinding = state.checkStatusBindings?.[matKey]?.[check.id]
  if (expectedBinding !== undefined && expectedBinding !== computeCheckBinding(data, mat, check)) {
    return undefined
  }
  return status
}

export function applyCommittedWorkbenchData(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState | undefined,
  locale: Locale,
): SystemWorkbenchData {
  if (!state) return data
  const resolved = resolveCommittedSourceBundle(data, state, locale)
  const committedSet = new Set(state.committedRelationIds)
  const committedSigs = state.committedRelationSignatures
  const relations: WorkbenchRelation[] = resolved.relations.map((rel) => {
    const sig = computeRelationSignature(rel, resolved.materials)
    const sigMatch = !committedSigs || committedSigs[rel.id] === undefined || committedSigs[rel.id] === sig
    const confirmed = committedSet.has(rel.id) && sigMatch
    return {
      ...rel,
      status: confirmed ? 'confirmed' : 'candidate',
      statusLabel: confirmed ? translate(locale, 'wb.adopted') : translate(locale, 'wb.pending'),
    }
  })

  const allGroupsById = new Map<string, WorkbenchGroup>()
  for (const g of resolved.groups) allGroupsById.set(g.id, g)
  for (const g of state.customGroups) {
    if (!allGroupsById.has(g.id)) allGroupsById.set(g.id, g)
  }

  const baseMaterials: WorkbenchMaterial[] = resolved.materials.map((m) => {
    const overrideGroupId = state.materialGroupOverrides[getMaterialIdentityKey(m)]
    if (overrideGroupId && allGroupsById.has(overrideGroupId)) {
      return { ...m, groupId: overrideGroupId, roleLabel: allGroupsById.get(overrideGroupId)!.name }
    }
    return m
  })

  const materials: WorkbenchMaterial[] = baseMaterials.map((m) => {
    const matchedOverrides: Record<string, WorkbenchCheckStatus> = {}
    for (const c of m.checks) {
      const ov = resolveOverrideStatus(data, state, m, c)
      if (ov) matchedOverrides[c.id] = ov
    }
    if (Object.keys(matchedOverrides).length === 0) {
      return { ...m, specStatusLabel: specLabel(m.checks, locale) }
    }
    const overriddenStatuses = m.checks.map((c) => matchedOverrides[c.id] ?? c.status)
    const remainingCount = overriddenStatuses.filter((s) => s !== 'confirmed').length
    const checks: WorkbenchMaterialCheck[] = m.checks.map((c) => {
      const overrideStatus = matchedOverrides[c.id]
      if (!overrideStatus) return c
      const status = overrideStatus
      const statusLabel = checkStatusLabel(status, locale)
      if (data.cloud || overrideStatus === c.status) {
        return { ...c, status, statusLabel }
      }
      if (status === 'confirmed') {
        return {
          ...c,
          status,
          statusLabel,
          evidenceNote: translate(locale, 'wb.confirmedSpecsAndConnectionRequirementsAre'),
          nextActionTitle:
            remainingCount > 0
              ? translate(locale, 'wb.remaining', {
                  remainingCount,
                  unit: remainingCount === 1 ? 'check' : 'checks',
                })
              : translate(locale, 'wb.allChecksConfirmedForThisMaterial'),
          nextActionDescription:
            remainingCount > 0
              ? translate(locale, 'wb.reviewRemainingUnconfirmedChecksForThis')
              : translate(locale, 'wb.allApplicableChecksForThisPart'),
        }
      }
      if (status === 'checking') {
        return {
          ...c,
          status,
          statusLabel,
          evidenceNote: translate(locale, 'wb.verifyingDatasheetsPinoutAndElectricalCompatibility'),
          nextActionTitle: translate(locale, 'wb.awaitVerificationOrAttachDatasheet'),
          nextActionDescription: translate(locale, 'wb.checkingPartModelsPinoutAndOperating'),
        }
      }
      if (status === 'failed') {
        return {
          ...c,
          status,
          statusLabel,
          evidenceNote: translate(locale, 'wb.flaggedForAttentionVerifySpecParameters'),
          nextActionTitle: translate(locale, 'wb.resolveFlaggedSpecIssueAndRe'),
          nextActionDescription: translate(locale, 'wb.verifyElectricalSpecsPinWiringOr'),
        }
      }
      return {
        ...c,
        status,
        statusLabel,
      }
    })

    const specStatusLabel = specLabel(checks, locale)
    return {
      ...m,
      checks,
      specStatusLabel,
    }
  })

  const counts = new Map<string, number>()
  for (const m of materials) {
    counts.set(m.groupId, (counts.get(m.groupId) ?? 0) + 1)
  }

  const customIdSet = new Set(state.customGroups.map((g) => g.id))
  const populatedSortableById = new Map<string, WorkbenchGroup>()
  const populatedUnsortable: WorkbenchGroup[] = []
  const emptyCustomGroups: WorkbenchGroup[] = []

  for (const grp of allGroupsById.values()) {
    const count = counts.get(grp.id) ?? 0
    if (count > 0) {
      if (grp.sortable) populatedSortableById.set(grp.id, grp)
      else populatedUnsortable.push(grp)
    } else if (customIdSet.has(grp.id) || data.cloud) {
      emptyCustomGroups.push(grp)
    }
  }

  const orderedSortable: WorkbenchGroup[] = []
  for (const id of state.groupOrder) {
    const grp = populatedSortableById.get(id)
    if (grp) {
      orderedSortable.push(grp)
      populatedSortableById.delete(id)
    }
  }
  for (const grp of populatedSortableById.values()) {
    orderedSortable.push(grp)
  }

  const populatedOrdered = [...orderedSortable, ...populatedUnsortable].map((grp, idx) => ({
    ...grp,
    indexLabel: String(idx + 1).padStart(2, '0'),
  }))
  const trailingEmpty = emptyCustomGroups.map((grp) => ({
    ...grp,
    indexLabel: '',
  }))

  return {
    ...data,
    committedSourceKind: state.committedSourceKind,
    sourceName: resolved.sourceName,
    relationSourceLabel: resolved.relationSourceLabel,
    groups: [...populatedOrdered, ...trailingEmpty],
    materials,
    relations,
    csvImport: state.customCsvOverride ?? data.csvImport,
    jsonImport: state.customJsonOverride ?? data.jsonImport,
  }
}

function getEffectiveBundleForSource(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  sourceKind: WorkbenchImportSourceKind,
): { materials: WorkbenchMaterial[]; relations: WorkbenchRelation[] } {
  if (data.cloud) return data
  if (sourceKind === 'json') {
    const converted = buildMaterialPayloadFromJson(
      state.customJsonOverride ?? data.jsonImport,
      data.materials,
      data.locale ?? 'zh',
      data.enclosureName,
    )
    return { materials: converted.materials, relations: converted.relations }
  }
  if (state.customCsvOverride) {
    const converted = buildMaterialPayloadFromCsv(
      state.customCsvOverride,
      data.materials,
      data.locale ?? 'zh',
      data.enclosureName,
    )
    return { materials: converted.materials, relations: converted.relations }
  }
  if (data.committedSourceKind === 'csv') {
    return { materials: data.materials, relations: data.relations }
  }
  const converted = buildMaterialPayloadFromCsv(
    data.csvImport,
    data.materials,
    data.locale ?? 'zh',
    data.enclosureName,
  )
  return { materials: converted.materials, relations: converted.relations }
}

function getEffectiveRelationsForSource(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  sourceKind: WorkbenchImportSourceKind,
): WorkbenchRelation[] {
  return getEffectiveBundleForSource(data, state, sourceKind).relations
}

function getTargetSignature(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  sourceKind: WorkbenchImportSourceKind,
): string {
  if (sourceKind === 'json') {
    const preview = state.previewJsonOverride ?? state.customJsonOverride ?? data.jsonImport
    return JSON.stringify(preview.model)
  }
  const csv = state.previewCsvOverride ?? state.customCsvOverride ?? data.csvImport
  return JSON.stringify(csv.items)
}

function getCurrentDataSignature(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  sourceKind: WorkbenchImportSourceKind,
): string {
  if (sourceKind === 'json') {
    const committed = state.customJsonOverride ?? data.jsonImport
    return JSON.stringify(committed.model)
  }
  const committed = state.customCsvOverride ?? data.csvImport
  return JSON.stringify(committed.items)
}

export function createInitialWorkbenchState(data: SystemWorkbenchData): SystemWorkbenchState {
  const activeCheckByMaterial: Record<string, string> = {}
  for (const material of data.materials) {
    if (material.checks[0]) activeCheckByMaterial[material.id] = material.checks[0].id
  }
  const confirmedIds = data.relations.filter((r) => r.status === 'confirmed').map((r) => r.id)
  const committedRelationSignatures = computeRelationSignaturesMap(
    data.relations,
    data.materials,
    confirmedIds,
  )
  return {
    activeStep: 'understand',
    selectedMaterialId: data.materials[0]?.id ?? '',
    activeCheckByMaterial,
    sourceExpanded: true,
    committedSourceKind: data.committedSourceKind,
    previewSourceKind: data.sample ? 'json' : 'csv',
    previewPendingConfirm: Boolean(data.sample),
    rawSourceExpanded: false,
    importCheckStage: 'idle',
    importChecksCompleted: false,
    draftRelationIds: [...confirmedIds],
    committedRelationIds: [...confirmedIds],
    committedRelationSignatures,
    lastCloudBaseline: bomBaseline(data),
    relationModalOpen: false,
    relationModalDraftIds: [],
    groupOrder: data.groups.filter((g) => g.sortable).map((g) => g.id),
    customGroups: [],
    materialGroupOverrides: {},
    groupModalOpen: false,
    groupModalName: '',
    checkStatusOverrides: {},
    checkStatusBindings: {},
    multiSelectActive: false,
    multiSelectIds: [],
    multiSelectKeys: {},
    agentAnalysisBusy: false,
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

export function reconcileWorkbenchState(
  prev: SystemWorkbenchState | undefined,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  if (!prev) return createInitialWorkbenchState(data)
  const validMaterial = data.materials.some((m) => m.id === prev.selectedMaterialId)
  const nextSelected = validMaterial ? prev.selectedMaterialId : (data.materials[0]?.id ?? '')
  const activeCheckByMaterial: Record<string, string> = {}
  for (const material of data.materials) {
    const existing = prev.activeCheckByMaterial[material.id]
    const validCheck = existing && material.checks.some((c) => c.id === existing)
    if (validCheck) activeCheckByMaterial[material.id] = existing
    else if (material.checks[0]) activeCheckByMaterial[material.id] = material.checks[0].id
  }
  const relById = new Map(data.relations.map((r) => [r.id, r]))
  const prevSigs = prev.committedRelationSignatures
  const committedRelationIds = prev.committedRelationIds.filter((id) => {
    const rel = relById.get(id)
    if (!rel) return false
    if (!prevSigs || prevSigs[id] === undefined) return true
    return prevSigs[id] === computeRelationSignature(rel, data.materials)
  })
  const committedRelationSignatures = computeRelationSignaturesMap(
    data.relations,
    data.materials,
    committedRelationIds,
  )
  const draftRelationIds = prev.draftRelationIds.filter((id) => relById.has(id))
  const relationModalDraftIds = prev.relationModalOpen
    ? prev.relationModalDraftIds.filter((id) => relById.has(id))
    : []

  const customGroups: WorkbenchGroup[] = []
  const seenCustomIds = new Set<string>()
  for (const grp of prev.customGroups) {
    if (!seenCustomIds.has(grp.id)) {
      seenCustomIds.add(grp.id)
      customGroups.push(grp)
    }
  }

  const allGroupsById = new Map<string, WorkbenchGroup>()
  for (const g of data.groups) allGroupsById.set(g.id, g)
  for (const g of customGroups) {
    if (!allGroupsById.has(g.id)) allGroupsById.set(g.id, g)
  }

  const sortableGroupIds = new Set<string>()
  for (const g of allGroupsById.values()) {
    if (g.sortable) sortableGroupIds.add(g.id)
  }

  const groupOrder: string[] = []
  const seenOrderIds = new Set<string>()
  for (const id of prev.groupOrder) {
    if (sortableGroupIds.has(id) && !seenOrderIds.has(id)) {
      seenOrderIds.add(id)
      groupOrder.push(id)
    }
  }
  for (const g of data.groups) {
    if (g.sortable && !seenOrderIds.has(g.id)) {
      seenOrderIds.add(g.id)
      groupOrder.push(g.id)
    }
  }
  for (const g of customGroups) {
    if (g.sortable && !seenOrderIds.has(g.id)) {
      seenOrderIds.add(g.id)
      groupOrder.push(g.id)
    }
  }

  const validMaterialKeys = new Set(data.materials.map((m) => getMaterialIdentityKey(m)))
  const materialGroupOverrides: Record<string, string> = {}
  for (const [matKey, grpId] of Object.entries(prev.materialGroupOverrides)) {
    if (validMaterialKeys.has(matKey) && allGroupsById.has(grpId)) {
      materialGroupOverrides[matKey] = grpId
    }
  }

  const undoableId = prev.undoableGroupId
  const undoableStillEmpty =
    Boolean(undoableId) &&
    allGroupsById.has(undoableId!) &&
    !data.materials.some(
      (m) => (materialGroupOverrides[getMaterialIdentityKey(m)] ?? m.groupId) === undoableId,
    )

  const checkStatusOverrides: Record<string, Record<string, WorkbenchCheckStatus>> = {}
  const checkStatusBindings: Record<string, Record<string, string>> = {}
  for (const mat of data.materials) {
    const matKey = getMaterialIdentityKey(mat)
    const prevMatOverrides = prev.checkStatusOverrides?.[matKey]
    if (!prevMatOverrides) continue
    const prevMatBindings = prev.checkStatusBindings?.[matKey]
    const prunedMat: Record<string, WorkbenchCheckStatus> = {}
    const prunedBindings: Record<string, string> = {}
    for (const check of mat.checks) {
      const status = prevMatOverrides[check.id]
      if (!status) continue
      const currentBinding = computeCheckBinding(data, mat, check)
      const prevBinding = prevMatBindings?.[check.id]
      if (prevBinding !== undefined && prevBinding !== currentBinding) continue
      prunedMat[check.id] = status
      prunedBindings[check.id] = prevBinding ?? currentBinding
    }
    if (Object.keys(prunedMat).length > 0) {
      checkStatusOverrides[matKey] = prunedMat
      checkStatusBindings[matKey] = prunedBindings
    }
  }

  const matById = new Map(data.materials.map((m) => [m.id, m]))
  const multiSelectActive = prev.multiSelectActive
  const prevKeys = prev.multiSelectKeys
  const multiSelectIds = multiSelectActive
    ? prev.multiSelectIds.filter((id) => {
        const mat = matById.get(id)
        if (!mat) return false
        if (prevKeys && prevKeys[id] !== undefined) {
          return prevKeys[id] === getMaterialIdentityKey(mat)
        }
        return true
      })
    : []
  const multiSelectKeys: Record<string, string> = {}
  for (const id of multiSelectIds) {
    const mat = matById.get(id)
    if (mat) multiSelectKeys[id] = getMaterialIdentityKey(mat)
  }
  const multiSelectIdsChanged = !sameStringArray(prev.multiSelectIds, multiSelectIds)
  const agentAvailable =
    data.agentConnection.available ||
    (!prev.agentAnalysisBusy && prev.agentAnalysisResult?.source === 'local_structural')
  const agentAnalysisBusy = multiSelectActive && agentAvailable ? prev.agentAnalysisBusy : false

  const multiSelectSet = new Set(multiSelectIds)
  const currentMaterialKeys = multiSelectIds.map((id) => {
    const mat = matById.get(id)
    return mat ? getMaterialIdentityKey(mat) : id
  })
  const currentDirectRelationSignatures = data.relations
    .filter((r) => multiSelectSet.has(r.fromId) && multiSelectSet.has(r.toId))
    .map((r) => `${computeRelationSignature(r, data.materials)}#${r.status}`)
  const prevResult = prev.agentAnalysisResult
  const resultStillValid =
    Boolean(prevResult) &&
    multiSelectActive &&
    agentAvailable &&
    sameStringArray(prevResult!.materialIds, multiSelectIds) &&
    sameStringArray(prevResult!.materialKeys, currentMaterialKeys) &&
    sameStringArray(prevResult!.relationSignatures, currentDirectRelationSignatures) &&
    (prevResult!.remote !== undefined ||
      (prevResult!.highlightedRelationIds.every((id) => relById.has(id)) &&
        !(
          prevResult!.unknownDirectRelation &&
          data.relations.some((r) => multiSelectSet.has(r.fromId) && multiSelectSet.has(r.toId))
        )))

  const keepError =
    Boolean(prev.agentAnalysisError) && multiSelectActive && agentAvailable && !multiSelectIdsChanged

  return {
    question: prev.question,
    activeStep: prev.activeStep,
    selectedMaterialId: nextSelected,
    activeCheckByMaterial,
    sourceExpanded: prev.sourceExpanded,
    committedSourceKind: prev.committedSourceKind,
    previewSourceKind: prev.previewSourceKind,
    previewPendingConfirm: prev.previewPendingConfirm,
    rawSourceExpanded: prev.rawSourceExpanded,
    importCheckStage: prev.importCheckStage,
    importChecksCompleted: prev.importChecksCompleted,
    draftRelationIds,
    committedRelationIds,
    committedRelationSignatures,
    lastCloudBaseline: bomBaseline(data),
    relationModalOpen: prev.relationModalOpen,
    relationModalDraftIds,
    ...(prev.previewCsvOverride ? { previewCsvOverride: prev.previewCsvOverride } : {}),
    ...(prev.previewJsonOverride ? { previewJsonOverride: prev.previewJsonOverride } : {}),
    ...(prev.customCsvOverride ? { customCsvOverride: prev.customCsvOverride } : {}),
    ...(prev.customJsonOverride ? { customJsonOverride: prev.customJsonOverride } : {}),
    ...(prev.importError ? { importError: prev.importError } : {}),
    groupOrder,
    customGroups,
    materialGroupOverrides,
    ...(undoableStillEmpty && undoableId ? { undoableGroupId: undoableId } : {}),
    groupModalOpen: prev.groupModalOpen,
    groupModalName: prev.groupModalName,
    ...(prev.groupModalError ? { groupModalError: prev.groupModalError } : {}),
    checkStatusOverrides,
    checkStatusBindings,
    multiSelectActive,
    multiSelectIds,
    multiSelectKeys,
    ...(resultStillValid && prevResult ? { agentAnalysisResult: prevResult } : {}),
    agentAnalysisBusy,
    ...(keepError && prev.agentAnalysisError ? { agentAnalysisError: prev.agentAnalysisError } : {}),
  }
}

export function previewImportSource(
  state: SystemWorkbenchState,
  data: WorkbenchBomBaseline,
  kind: WorkbenchImportSourceKind,
  customPreview?: WorkbenchCsvPreview | WorkbenchJsonPreview,
): SystemWorkbenchState {
  const next: SystemWorkbenchState = {
    ...state,
    previewSourceKind: kind,
    previewPendingConfirm: true,
    rawSourceExpanded: false,
    importCheckStage: 'idle',
  }
  delete next.importError
  if (kind === 'csv' && customPreview?.kind === 'csv') {
    next.previewCsvOverride = { ...customPreview, baseline: bomBaseline(data) }
  }
  if (kind === 'json' && customPreview?.kind === 'json') {
    next.previewJsonOverride = { ...customPreview, baseline: bomBaseline(data) }
  }
  return next
}

export function setImportError(state: SystemWorkbenchState, message?: string): SystemWorkbenchState {
  const next = { ...state }
  if (message?.trim()) next.importError = message.trim()
  else delete next.importError
  return next
}

export function toggleRawSource(state: SystemWorkbenchState): SystemWorkbenchState {
  if (state.previewSourceKind !== 'json') return state
  return {
    ...state,
    rawSourceExpanded: !state.rawSourceExpanded,
  }
}

function materialListSignature(materials: WorkbenchMaterial[]): string {
  return JSON.stringify(materials.map((m) => [m.id, m.name, m.modelSpec]))
}

export function confirmImportAndStartChecks(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  if (isImportPreviewStale(state, data)) return state
  const targetKind = state.previewSourceKind
  const hasCustomPreview =
    targetKind === 'csv' ? Boolean(state.previewCsvOverride) : Boolean(state.previewJsonOverride)
  const payloadChanged =
    targetKind === state.committedSourceKind &&
    getTargetSignature(data, state, targetKind) !== getCurrentDataSignature(data, state, targetKind)
  const prevMaterials = resolveCommittedSourceBundle(data, state, data.locale ?? 'zh').materials

  const promoted: SystemWorkbenchState = {
    ...state,
    multiSelectActive: false,
    multiSelectIds: [],
    agentAnalysisBusy: false,
  }
  delete promoted.agentAnalysisResult
  delete promoted.agentAnalysisError
  if (targetKind === 'csv' && state.previewCsvOverride) {
    promoted.customCsvOverride = state.previewCsvOverride
  } else if (targetKind === 'json' && state.previewJsonOverride) {
    promoted.customJsonOverride = state.previewJsonOverride
  }
  delete promoted.previewCsvOverride
  delete promoted.previewJsonOverride

  const nextMaterials = resolveCommittedSourceBundle(
    data,
    { ...promoted, committedSourceKind: targetKind },
    data.locale ?? 'zh',
  ).materials
  const materialsChanged = materialListSignature(prevMaterials) !== materialListSignature(nextMaterials)
  const shouldClearCheckOverrides = payloadChanged || hasCustomPreview || materialsChanged
  const checkStatusOverrides = shouldClearCheckOverrides ? {} : state.checkStatusOverrides
  const checkStatusBindings = shouldClearCheckOverrides ? {} : (state.checkStatusBindings ?? {})

  if (data.cloud) {
    return {
      ...promoted,
      committedSourceKind: targetKind,
      previewPendingConfirm: false,
      importCheckStage: 'names',
      draftRelationIds: [...state.committedRelationIds],
    }
  }
  const targetBundle = getEffectiveBundleForSource(data, promoted, targetKind)
  const targetRelations = targetBundle.relations
  const targetIds = targetRelations.map((r) => r.id)
  const targetRelById = new Map(targetRelations.map((r) => [r.id, r]))

  if (targetKind !== state.committedSourceKind) {
    return {
      ...promoted,
      committedSourceKind: targetKind,
      previewPendingConfirm: false,
      importCheckStage: 'names',
      importChecksCompleted: false,
      committedRelationIds: [],
      committedRelationSignatures: {},
      draftRelationIds: targetIds,
      checkStatusOverrides,
      checkStatusBindings,
    }
  }

  const prevSigs = state.committedRelationSignatures
  const preservedCommitted = state.committedRelationIds.filter((id) => {
    const rel = targetRelById.get(id)
    if (!rel) return false
    if (!prevSigs || prevSigs[id] === undefined) return true
    return prevSigs[id] === computeRelationSignature(rel, targetBundle.materials)
  })
  const preservedSignatures = computeRelationSignaturesMap(
    targetRelations,
    targetBundle.materials,
    preservedCommitted,
  )

  if (payloadChanged) {
    return {
      ...promoted,
      previewPendingConfirm: false,
      importCheckStage: 'names',
      importChecksCompleted: false,
      committedRelationIds: preservedCommitted,
      committedRelationSignatures: preservedSignatures,
      draftRelationIds: preservedCommitted.length > 0 ? [...preservedCommitted] : targetIds,
      checkStatusOverrides,
      checkStatusBindings,
    }
  }

  if (state.importChecksCompleted) {
    return {
      ...promoted,
      previewPendingConfirm: false,
      importCheckStage: 'done',
      committedRelationIds: preservedCommitted,
      committedRelationSignatures: preservedSignatures,
      draftRelationIds: [...preservedCommitted],
      checkStatusOverrides,
      checkStatusBindings,
    }
  }

  return {
    ...promoted,
    previewPendingConfirm: false,
    importCheckStage: 'names',
    committedRelationIds: preservedCommitted,
    committedRelationSignatures: preservedSignatures,
    draftRelationIds: preservedCommitted.length > 0 ? [...preservedCommitted] : targetIds,
    checkStatusOverrides,
    checkStatusBindings,
  }
}

export function advanceImportCheckStage(state: SystemWorkbenchState): SystemWorkbenchState {
  if (state.importCheckStage === 'names') {
    return { ...state, importCheckStage: 'fields' }
  }
  if (state.importCheckStage === 'fields') {
    return { ...state, importCheckStage: 'relations' }
  }
  return state
}

export function toggleDraftRelation(state: SystemWorkbenchState, relationId: string): SystemWorkbenchState {
  const exists = state.draftRelationIds.includes(relationId)
  return {
    ...state,
    draftRelationIds: exists
      ? state.draftRelationIds.filter((id) => id !== relationId)
      : [...state.draftRelationIds, relationId],
  }
}

export function commitImportRelations(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  const effective = getEffectiveBundleForSource(data, state, state.committedSourceKind)
  const validIds = new Set(effective.relations.map((r) => r.id))
  const committed = state.draftRelationIds.filter((id) => validIds.has(id))
  const committedRelationSignatures = computeRelationSignaturesMap(
    effective.relations,
    effective.materials,
    committed,
  )
  const next: SystemWorkbenchState = {
    ...state,
    committedRelationIds: committed,
    committedRelationSignatures,
    draftRelationIds: [...committed],
    importChecksCompleted: true,
    importCheckStage: 'done',
    previewPendingConfirm: false,
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function skipImportChecks(
  state: SystemWorkbenchState,
  _data: SystemWorkbenchData,
): SystemWorkbenchState {
  const next: SystemWorkbenchState = {
    ...state,
    activeStep: 'understand',
    previewPendingConfirm: false,
    importCheckStage: state.importChecksCompleted ? 'done' : 'idle',
    draftRelationIds: [...state.committedRelationIds],
  }
  delete next.previewCsvOverride
  delete next.previewJsonOverride
  return next
}

export function openRelationModal(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  const effectiveRelations = getEffectiveRelationsForSource(data, state, state.committedSourceKind)
  const validIds = new Set(effectiveRelations.map((r) => r.id))
  const seeded = state.committedRelationIds.filter((id) => validIds.has(id))
  return {
    ...state,
    relationModalOpen: true,
    relationModalDraftIds: seeded,
  }
}

export function toggleModalRelation(state: SystemWorkbenchState, relationId: string): SystemWorkbenchState {
  const exists = state.relationModalDraftIds.includes(relationId)
  return {
    ...state,
    relationModalDraftIds: exists
      ? state.relationModalDraftIds.filter((id) => id !== relationId)
      : [...state.relationModalDraftIds, relationId],
  }
}

export function saveRelationModal(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  const effective = getEffectiveBundleForSource(data, state, state.committedSourceKind)
  const validIds = new Set(effective.relations.map((r) => r.id))
  const saved = state.relationModalDraftIds.filter((id) => validIds.has(id))
  const committedRelationSignatures = computeRelationSignaturesMap(
    effective.relations,
    effective.materials,
    saved,
  )
  const next: SystemWorkbenchState = {
    ...state,
    committedRelationIds: saved,
    committedRelationSignatures,
    draftRelationIds: [...saved],
    relationModalOpen: false,
    relationModalDraftIds: [],
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function closeRelationModal(state: SystemWorkbenchState): SystemWorkbenchState {
  return {
    ...state,
    relationModalOpen: false,
    relationModalDraftIds: [],
  }
}

function getGroupPresets(locale: Locale): readonly string[] {
  return groupPresets[locale]
}

function getAllKnownGroupNames(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  locale: Locale,
): Set<string> {
  const names = new Set<string>(['待分组', 'unassigned'])
  const resolved = resolveCommittedSourceBundle(data, state, locale)
  for (const g of resolved.groups) names.add(g.name.trim().toLowerCase())
  for (const g of data.groups) names.add(g.name.trim().toLowerCase())
  for (const g of state.customGroups) names.add(g.name.trim().toLowerCase())
  return names
}

function getUnusedGroupPresets(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
  locale: Locale,
): string[] {
  const existing = getAllKnownGroupNames(data, state, locale)
  return getGroupPresets(locale).filter((preset) => !existing.has(preset.toLowerCase()))
}

function getGroupOrderingContext(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
): {
  allGroupsById: Map<string, WorkbenchGroup>
  allSortableIds: string[]
  populatedSortableIds: string[]
  effectiveMaterials: WorkbenchMaterial[]
} {
  const resolved = resolveCommittedSourceBundle(data, state, data.locale ?? 'zh')
  const allGroupsById = new Map<string, WorkbenchGroup>()
  for (const g of resolved.groups) allGroupsById.set(g.id, g)
  for (const g of data.groups) {
    if (!allGroupsById.has(g.id)) allGroupsById.set(g.id, g)
  }
  for (const g of state.customGroups) {
    if (!allGroupsById.has(g.id)) allGroupsById.set(g.id, g)
  }

  const counts = new Map<string, number>()
  const effectiveMaterials = resolved.materials.length ? resolved.materials : data.materials
  for (const m of effectiveMaterials) {
    const overrideGroupId = state.materialGroupOverrides[getMaterialIdentityKey(m)]
    const groupId = overrideGroupId && allGroupsById.has(overrideGroupId) ? overrideGroupId : m.groupId
    counts.set(groupId, (counts.get(groupId) ?? 0) + 1)
  }

  const allSortableIds: string[] = []
  const seen = new Set<string>()
  for (const id of state.groupOrder) {
    const grp = allGroupsById.get(id)
    if (grp?.sortable && !seen.has(id)) {
      seen.add(id)
      allSortableIds.push(id)
    }
  }
  for (const grp of allGroupsById.values()) {
    if (grp.sortable && !seen.has(grp.id)) {
      seen.add(grp.id)
      allSortableIds.push(grp.id)
    }
  }

  const populatedSortableIds = allSortableIds.filter((id) => (counts.get(id) ?? 0) > 0)
  return { allGroupsById, allSortableIds, populatedSortableIds, effectiveMaterials }
}

export function openGroupModal(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  locale: Locale,
): SystemWorkbenchState {
  const unused = getUnusedGroupPresets(data, state, locale)
  const next: SystemWorkbenchState = {
    ...state,
    groupModalOpen: true,
    groupModalName: unused[0] ?? '',
  }
  delete next.groupModalError
  return next
}

export function setGroupModalName(state: SystemWorkbenchState, name: string): SystemWorkbenchState {
  const next: SystemWorkbenchState = {
    ...state,
    groupModalName: name,
  }
  delete next.groupModalError
  return next
}

export function cycleGroupSuggestion(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  locale: Locale,
): SystemWorkbenchState {
  const unused = getUnusedGroupPresets(data, state, locale)
  if (unused.length === 0) return state
  const currentLower = state.groupModalName.trim().toLowerCase()
  const idx = unused.findIndex((preset) => preset.toLowerCase() === currentLower)
  const nextName = unused[(idx + 1) % unused.length]
  const next: SystemWorkbenchState = {
    ...state,
    groupModalName: nextName,
  }
  delete next.groupModalError
  return next
}

export function submitGroupModal(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  locale: Locale,
): SystemWorkbenchState {
  const trimmed = state.groupModalName.trim()
  if (!trimmed) {
    return {
      ...state,
      groupModalError: translate(locale, 'wb.enterAGroupName'),
    }
  }

  const existingNames = getAllKnownGroupNames(data, state, locale)
  if (existingNames.has(trimmed.toLowerCase())) {
    return {
      ...state,
      groupModalError: translate(locale, 'wb.groupAlreadyExists', { trimmed }),
    }
  }

  const usedIds = new Set<string>([
    ...data.groups.map((g) => g.id),
    ...state.customGroups.map((g) => g.id),
    ...state.groupOrder,
  ])
  let seq = 1
  while (usedIds.has(`g-custom-${seq}`)) seq += 1
  const id = `g-custom-${seq}`

  const newGroup: WorkbenchGroup = {
    id,
    indexLabel: '',
    name: trimmed,
    sortable: true,
  }

  const next: SystemWorkbenchState = {
    ...state,
    customGroups: [...state.customGroups, newGroup],
    groupOrder: [...state.groupOrder, id],
    undoableGroupId: id,
    groupModalOpen: false,
    groupModalName: '',
  }
  delete next.groupModalError
  return next
}

export function closeGroupModal(state: SystemWorkbenchState): SystemWorkbenchState {
  const next: SystemWorkbenchState = {
    ...state,
    groupModalOpen: false,
  }
  delete next.groupModalError
  return next
}

export function undoNewGroup(state: SystemWorkbenchState): SystemWorkbenchState {
  const removeId = state.undoableGroupId
  if (!removeId) return state
  const nextOverrides: Record<string, string> = {}
  for (const [matId, grpId] of Object.entries(state.materialGroupOverrides)) {
    if (grpId !== removeId) nextOverrides[matId] = grpId
  }
  const next: SystemWorkbenchState = {
    ...state,
    customGroups: state.customGroups.filter((g) => g.id !== removeId),
    groupOrder: state.groupOrder.filter((id) => id !== removeId),
    materialGroupOverrides: nextOverrides,
  }
  delete next.undoableGroupId
  return next
}

export function moveGroup(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  groupId: string,
  direction: 'up' | 'down',
): SystemWorkbenchState {
  const { allSortableIds, populatedSortableIds } = getGroupOrderingContext(data, state)
  const idx = populatedSortableIds.indexOf(groupId)
  if (idx === -1) return state
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1
  if (targetIdx < 0 || targetIdx >= populatedSortableIds.length) return state

  const sourceId = populatedSortableIds[idx]
  const swapId = populatedSortableIds[targetIdx]
  const nextOrder = [...allSortableIds]
  const posA = nextOrder.indexOf(sourceId)
  const posB = nextOrder.indexOf(swapId)
  if (posA === -1 || posB === -1) return state
  nextOrder[posA] = swapId
  nextOrder[posB] = sourceId

  return {
    ...state,
    groupOrder: nextOrder,
  }
}

export function reorderGroup(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  sourceGroupId: string,
  targetGroupId: string,
): SystemWorkbenchState {
  if (sourceGroupId === targetGroupId) return state
  const { allSortableIds, populatedSortableIds } = getGroupOrderingContext(data, state)
  if (!populatedSortableIds.includes(sourceGroupId) || !populatedSortableIds.includes(targetGroupId)) {
    return state
  }
  const nextOrder = [...allSortableIds]
  const srcPos = nextOrder.indexOf(sourceGroupId)
  const tgtPos = nextOrder.indexOf(targetGroupId)
  if (srcPos === -1 || tgtPos === -1) return state
  nextOrder.splice(srcPos, 1)
  nextOrder.splice(tgtPos, 0, sourceGroupId)
  return {
    ...state,
    groupOrder: nextOrder,
  }
}

export function assignMaterialToGroup(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  materialId: string,
  targetGroupId: string,
): SystemWorkbenchState {
  const { allGroupsById, effectiveMaterials } = getGroupOrderingContext(data, state)
  const targetMaterial =
    effectiveMaterials.find((m) => m.id === materialId) ?? data.materials.find((m) => m.id === materialId)
  const hasGroup = allGroupsById.has(targetGroupId) || data.groups.some((g) => g.id === targetGroupId)
  if (!targetMaterial || !hasGroup) return state

  const materialKey = getMaterialIdentityKey(targetMaterial)
  const next: SystemWorkbenchState = {
    ...state,
    materialGroupOverrides: {
      ...state.materialGroupOverrides,
      [materialKey]: targetGroupId,
    },
  }
  if (state.undoableGroupId === targetGroupId) {
    delete next.undoableGroupId
  }
  return next
}

export function setCheckStatus(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  materialId: string,
  checkId: string,
  status: WorkbenchCheckStatus,
): SystemWorkbenchState {
  const target = data.materials.find((m) => m.id === materialId)
  const check = target?.checks.find((c) => c.id === checkId)
  if (!target || !check) return state
  const matKey = getMaterialIdentityKey(target)
  const binding = computeCheckBinding(data, target, check)
  return {
    ...state,
    selectedMaterialId: materialId,
    activeCheckByMaterial: {
      ...state.activeCheckByMaterial,
      [materialId]: checkId,
    },
    checkStatusOverrides: {
      ...state.checkStatusOverrides,
      [matKey]: {
        ...(state.checkStatusOverrides[matKey] ?? {}),
        [checkId]: status,
      },
    },
    checkStatusBindings: {
      ...(state.checkStatusBindings ?? {}),
      [matKey]: {
        ...(state.checkStatusBindings?.[matKey] ?? {}),
        [checkId]: binding,
      },
    },
  }
}

export function skipActiveCheck(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  const selected = getSelectedMaterial(data, state)
  const activeCheck = getActiveCheck(selected, state)
  if (!selected || !activeCheck) return state

  const ordered: { materialId: string; checkId: string; status: WorkbenchCheckStatus }[] = []
  for (const mat of data.materials) {
    for (const check of mat.checks) {
      const effectiveStatus = resolveOverrideStatus(data, state, mat, check) ?? check.status
      ordered.push({ materialId: mat.id, checkId: check.id, status: effectiveStatus })
    }
  }

  const currentIdx = ordered.findIndex(
    (entry) => entry.materialId === selected.id && entry.checkId === activeCheck.id,
  )
  if (currentIdx === -1) return state

  const candidates = [...ordered.slice(currentIdx + 1), ...ordered.slice(0, currentIdx)]
  if (candidates.length === 0) return state

  const nextTarget = candidates.find((c) => c.status === 'pending' || c.status === 'failed') ?? candidates[0]
  return {
    ...state,
    selectedMaterialId: nextTarget.materialId,
    activeCheckByMaterial: {
      ...state.activeCheckByMaterial,
      [nextTarget.materialId]: nextTarget.checkId,
    },
  }
}

function buildMultiSelectKeysMap(
  materials: readonly WorkbenchMaterial[],
  ids: readonly string[],
): Record<string, string> {
  const matById = new Map(materials.map((m) => [m.id, m]))
  const map: Record<string, string> = {}
  for (const id of ids) {
    const mat = matById.get(id)
    if (mat) map[id] = getMaterialIdentityKey(mat)
  }
  return map
}

export function enterMultiSelect(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
): SystemWorkbenchState {
  const hasSelected = data.materials.some((m) => m.id === state.selectedMaterialId)
  const multiSelectIds = hasSelected ? [state.selectedMaterialId] : []
  const next: SystemWorkbenchState = {
    ...state,
    multiSelectActive: true,
    multiSelectIds,
    multiSelectKeys: buildMultiSelectKeysMap(data.materials, multiSelectIds),
    agentAnalysisBusy: false,
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function exitMultiSelect(state: SystemWorkbenchState): SystemWorkbenchState {
  const next: SystemWorkbenchState = {
    ...state,
    multiSelectActive: false,
    multiSelectIds: [],
    multiSelectKeys: {},
    agentAnalysisBusy: false,
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function toggleMultiSelectMaterial(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  materialId: string,
): SystemWorkbenchState {
  if (!data.materials.some((m) => m.id === materialId)) return state
  if (!state.multiSelectActive) return selectMaterial(state, data, materialId)
  const exists = state.multiSelectIds.includes(materialId)
  const nextIds = exists
    ? state.multiSelectIds.filter((id) => id !== materialId)
    : [...state.multiSelectIds, materialId]
  const next: SystemWorkbenchState = {
    ...state,
    multiSelectIds: nextIds,
    multiSelectKeys: buildMultiSelectKeysMap(data.materials, nextIds),
    agentAnalysisBusy: false,
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function removeMultiSelectMaterial(
  state: SystemWorkbenchState,
  materialId: string,
): SystemWorkbenchState {
  if (!state.multiSelectIds.includes(materialId)) return state
  const nextKeys: Record<string, string> = { ...(state.multiSelectKeys ?? {}) }
  delete nextKeys[materialId]
  const next: SystemWorkbenchState = {
    ...state,
    multiSelectIds: state.multiSelectIds.filter((id) => id !== materialId),
    multiSelectKeys: nextKeys,
    agentAnalysisBusy: false,
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function clearMultiSelect(state: SystemWorkbenchState): SystemWorkbenchState {
  const next: SystemWorkbenchState = {
    ...state,
    multiSelectIds: [],
    multiSelectKeys: {},
    agentAnalysisBusy: false,
  }
  delete next.agentAnalysisResult
  delete next.agentAnalysisError
  return next
}

export function selectWorkbenchStep(
  state: SystemWorkbenchState,
  step: WorkbenchStepId,
): SystemWorkbenchState {
  if (step !== 'understand' && state.multiSelectActive) {
    return {
      ...exitMultiSelect(state),
      activeStep: step,
    }
  }
  return {
    ...state,
    activeStep: step,
  }
}

function resolvePowerProviderFromPorts(
  fromPort: string,
  toPort: string,
  fromId: string,
  toId: string,
  matFrom: WorkbenchMaterial,
  matTo: WorkbenchMaterial,
): WorkbenchMaterial | undefined {
  const idsFrom = new Set([matFrom.id, matFrom.code])
  const idsTo = new Set([matTo.id, matTo.code])
  const fromOut = POWER_OUT_PORT_RE.test(fromPort)
  const toOut = POWER_OUT_PORT_RE.test(toPort)
  const fromIn = POWER_IN_PORT_RE.test(fromPort)
  const toIn = POWER_IN_PORT_RE.test(toPort)

  let providerId: string | undefined
  if ((fromOut && !toOut) || (toIn && !fromIn && !toOut)) {
    providerId = fromId
  } else if ((toOut && !fromOut) || (fromIn && !toIn && !fromOut)) {
    providerId = toId
  }
  if (!providerId) return undefined
  if (idsFrom.has(providerId)) return matFrom
  if (idsTo.has(providerId)) return matTo
  return undefined
}

function resolvePowerProvider(
  data: SystemWorkbenchData,
  rel: WorkbenchRelation,
  matFrom: WorkbenchMaterial,
  matTo: WorkbenchMaterial,
  fromRole: RoleBucket,
  toRole: RoleBucket,
): WorkbenchMaterial {
  if (data.committedSourceKind === 'json') {
    if (rel.fromPort && rel.toPort) {
      const fromPortId = portModuleCode(rel.fromPort)
      const toPortId = portModuleCode(rel.toPort)
      const direct = resolvePowerProviderFromPorts(
        rel.fromPort,
        rel.toPort,
        fromPortId,
        toPortId,
        matFrom,
        matTo,
      )
      if (direct) return direct
    } else {
      const idsFrom = new Set([matFrom.id, matFrom.code])
      const idsTo = new Set([matTo.id, matTo.code])
      const modName = (code: string) => normalizeIdentityToken(data.jsonImport.model.modules[code])
      for (const conn of data.jsonImport.connections) {
        const directMatch =
          idsFrom.has(conn.fromId) &&
          idsTo.has(conn.toId) &&
          modName(conn.fromId) === normalizeIdentityToken(matFrom.name) &&
          modName(conn.toId) === normalizeIdentityToken(matTo.name)
        const reverseMatch =
          idsTo.has(conn.fromId) &&
          idsFrom.has(conn.toId) &&
          modName(conn.fromId) === normalizeIdentityToken(matTo.name) &&
          modName(conn.toId) === normalizeIdentityToken(matFrom.name)
        if (!directMatch && !reverseMatch) continue
        const resolved = resolvePowerProviderFromPorts(
          conn.fromPort,
          conn.toPort,
          conn.fromId,
          conn.toId,
          matFrom,
          matTo,
        )
        if (resolved) return resolved
      }
    }
  }

  if (fromRole === 'power' && toRole !== 'power') return matFrom
  if (toRole === 'power' && fromRole !== 'power') return matTo
  return matFrom
}

export function synthesizeSelectedRelationAnalysis(
  data: SystemWorkbenchData,
  selectedIds: string[],
  locale: Locale,
): WorkbenchAgentAnalysis {
  const zh = locale === 'zh'
  const matById = new Map(data.materials.map((m) => [m.id, m]))
  const selectedMaterials: WorkbenchMaterial[] = []
  const seenIds = new Set<string>()
  for (const id of selectedIds) {
    if (seenIds.has(id)) continue
    const mat = matById.get(id)
    if (mat) {
      seenIds.add(id)
      selectedMaterials.push(mat)
    }
  }

  const materialIds = selectedMaterials.map((m) => m.id)
  const materialKeys = selectedMaterials.map((m) => getMaterialIdentityKey(m))
  const directRelations = data.relations.filter((rel) => seenIds.has(rel.fromId) && seenIds.has(rel.toId))
  const relationSignatures = directRelations.map(
    (rel) => `${computeRelationSignature(rel, data.materials)}#${rel.status}`,
  )
  const evidenceSource: WorkbenchEvidenceSource =
    directRelations.length > 0 && directRelations.every((r) => r.status === 'confirmed')
      ? 'user_confirmed'
      : 'local_inference'
  const advisoryNote = ''

  if (directRelations.length === 0) {
    const summary =
      selectedMaterials.length === 2
        ? translate(locale, 'wb.itIsUnclearWhetherConnectsDirectly', {
            selectedMaterials0Name: selectedMaterials[0].name,
            selectedMaterials1Name: selectedMaterials[1].name,
          })
        : translate(locale, 'wb.noDirectConnectionWasFoundAmong', {
            selectedMaterialsLength: selectedMaterials.length,
          })
    return {
      materialIds,
      materialKeys,
      relationSignatures,
      highlightedRelationIds: [],
      unknownDirectRelation: true,
      summary,
      advisoryNote,
      source: 'local_structural',
      evidenceSource,
    }
  }

  if (directRelations.length === 1) {
    const rel = directRelations[0]
    const isConfirmed = rel.status === 'confirmed'
    const matFrom = matById.get(rel.fromId)
    const matTo = matById.get(rel.toId)
    if (!matFrom || !matTo || matFrom === matTo) {
      const summary = isConfirmed
        ? translate(locale, 'wb.found1AdoptedRelationUserConfirmed', { relKindLabel: rel.kindLabel })
        : translate(locale, 'wb.found1PendingCandidateRelationNot', { relKindLabel: rel.kindLabel })
      return {
        materialIds,
        materialKeys,
        relationSignatures,
        highlightedRelationIds: [rel.id],
        unknownDirectRelation: false,
        summary,
        advisoryNote,
        source: 'local_structural',
        evidenceSource,
      }
    }

    const fromRole = classifyRole(matFrom.name, locale)
    const toRole = classifyRole(matTo.name, locale)
    const isPower = resolveRelationKind(rel) === 'power' || fromRole === 'power' || toRole === 'power'

    let pairSummary: string
    if (isPower) {
      const provider = resolvePowerProvider(data, rel, matFrom, matTo, fromRole, toRole)
      const consumer = provider === matFrom ? matTo : matFrom
      pairSummary = isConfirmed
        ? translate(locale, 'wb.adoptedRelationSuppliesPowerToUser', {
            providerName: provider.name,
            consumerName: consumer.name,
          })
        : translate(locale, 'wb.pendingPowerRelation', {
            providerName: provider.name,
            consumerName: consumer.name,
          })
    } else {
      const initiator =
        fromRole === 'sensing'
          ? matFrom
          : toRole === 'sensing'
            ? matTo
            : fromRole === 'control'
              ? matTo
              : matFrom
      const target = initiator === matFrom ? matTo : matFrom
      pairSummary = isConfirmed
        ? translate(locale, 'wb.adoptedRelationSendsDataToUser', {
            initiatorName: initiator.name,
            targetName: target.name,
          })
        : translate(locale, 'wb.pendingDataRelation', {
            initiatorName: initiator.name,
            targetName: target.name,
          })
    }

    let summary = pairSummary
    if (selectedMaterials.length > 2) {
      const extraCount = selectedMaterials.length - 2
      const extraNote = translate(locale, 'wb.noDirectLinkRecorded', {
        extraCount,
        unit:
          extraCount === 1 ? 'The other selected part has' : `The other ${extraCount} selected parts have`,
      })
      summary = zh ? `${pairSummary}${extraNote}` : `${pairSummary} ${extraNote}`
    }

    return {
      materialIds,
      materialKeys,
      relationSignatures,
      highlightedRelationIds: [rel.id],
      unknownDirectRelation: false,
      summary,
      advisoryNote,
      source: 'local_structural',
      evidenceSource,
    }
  }

  const kinds = [...new Set(directRelations.map((r) => r.kindLabel))]
  const kindText = kinds.join(zh ? '、' : ', ')
  const confirmedCount = directRelations.filter((r) => r.status === 'confirmed').length
  const candidateCount = directRelations.length - confirmedCount
  let summary: string
  if (candidateCount === 0) {
    summary = translate(locale, 'wb.foundAdoptedRelationsUserConfirmedAmong', {
      selectedMaterialsLength: selectedMaterials.length,
      confirmedCount,
      kindText,
    })
  } else if (confirmedCount === 0) {
    summary = translate(locale, 'wb.foundPendingCandidateRelationsNotAdopted', {
      selectedMaterialsLength: selectedMaterials.length,
      candidateCount,
      kindText,
    })
  } else {
    summary = translate(locale, 'wb.foundAdoptedAndPendingCandidateRelations', {
      selectedMaterialsLength: selectedMaterials.length,
      confirmedCount,
      candidateCount,
      kindText,
    })
  }

  return {
    materialIds,
    materialKeys,
    relationSignatures,
    highlightedRelationIds: directRelations.map((r) => r.id),
    unknownDirectRelation: false,
    summary,
    advisoryNote,
    source: 'local_structural',
    evidenceSource,
  }
}

export function selectMaterial(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  materialId: string,
): SystemWorkbenchState {
  const target = data.materials.find((m) => m.id === materialId)
  if (!target) return state
  const existingCheck = state.activeCheckByMaterial[materialId]
  const validCheck = existingCheck && target.checks.some((c) => c.id === existingCheck)
  return {
    ...state,
    selectedMaterialId: materialId,
    activeCheckByMaterial: {
      ...state.activeCheckByMaterial,
      ...(validCheck ? {} : target.checks[0] ? { [materialId]: target.checks[0].id } : {}),
    },
  }
}

export function selectMaterialCheck(
  state: SystemWorkbenchState,
  data: SystemWorkbenchData,
  materialId: string,
  checkId: string,
): SystemWorkbenchState {
  const target = data.materials.find((m) => m.id === materialId)
  if (!target || !target.checks.some((c) => c.id === checkId)) return state
  return {
    ...state,
    selectedMaterialId: materialId,
    activeCheckByMaterial: {
      ...state.activeCheckByMaterial,
      [materialId]: checkId,
    },
  }
}

export function formatItemCount(count: number, locale: Locale): string {
  const padded = String(count).padStart(2, '0')
  return translate(locale, 'wb.itemCount', { padded, unit: count === 1 ? 'item' : 'items' })
}

export function getSelectedMaterial(
  data: SystemWorkbenchData,
  state: SystemWorkbenchState,
): WorkbenchMaterial | undefined {
  return data.materials.find((m) => m.id === state.selectedMaterialId) ?? data.materials[0]
}

export function getActiveCheck(
  material: WorkbenchMaterial | undefined,
  state: SystemWorkbenchState,
): WorkbenchMaterialCheck | undefined {
  if (!material) return undefined
  const activeId = state.activeCheckByMaterial[material.id]
  return material.checks.find((c) => c.id === activeId) ?? material.checks[0]
}

export function countConfirmedChecks(material: WorkbenchMaterial): { confirmed: number; total: number } {
  const total = material.checks.length
  const confirmed = material.checks.filter((c) => c.status === 'confirmed').length
  return { confirmed, total }
}
