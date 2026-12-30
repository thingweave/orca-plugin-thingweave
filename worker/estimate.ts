import { parseBomTable } from '../shared/localizer-runtime.ts'
import {
  buildBotRequestKey,
  buildLineKey,
  computeBomSnapshotHash,
  deriveItemSopProgress,
  normalizeHealthSummary,
  normalizeStlVerificationState,
  type BotTaskEnvelope,
  type ItemSopProgress,
  type SopStep,
  type StlVerificationState,
} from '../shared/bot-loop-contract.ts'
import type { Detail, Task } from '../shared/protocol.ts'
import { translate } from '../shared/i18n.ts'
import type { Check, Fields, Locale, Quote } from '../shared/protocol.ts'
type Line = {
  line_id: string
  name: string
  quantity: number
  mpn?: string
  supplier_part?: string
  supplier_reference?: {
    usd: number
    supplier?: string
    pack_size?: number
    observed_on?: string
    url?: string
    source?: string
    as_of?: string
    source_url?: string
  }
  quote?: {
    status: string
    amount: number | null
    currency: string | null
    pack_size?: number
    as_of?: string
    source?: string
    shipping_country?: string
  }
  reference_unit_usd?: number | null
  reference_quote?: {
    unit_price?: number
    pack_size?: number
    currency?: string
    source_url?: string
    observed_on?: string
    source?: string
    as_of?: string
  }
  sourcing_category?: string
  excluded_from_electronic_total?: boolean
  blocking_reasons?: string[]
  part_id?: string
  match_status?: string
  pricing_status?: string
  changes?: {
    wires?: string[]
    jumpers?: string[]
    driver_changes?: string[]
    mpn?: string
    vendor_sku?: string
  }
}
export type Result = {
  saved_project?: { project_id: string | null; auto_saved: boolean; replayed?: boolean }
  region?: { country_code?: string }
  region_coverage?: { tier: string }
  totals?: {
    estimated_landed_cost_usd?: number | null
    known_landed_subtotal_usd?: number | null
    known_parts_subtotal_usd?: number | null
    orderable_electronic_bom?: {
      landed_total_usd?: number | null
    }
    self_provided_items?: {
      count?: number
    }
  }
  reference_cost?: { subtotal_usd?: number }
  savings_proof?: { total_savings_usd?: number; modeled_line_count?: number }
  unlocked_sample_lever?: unknown
  device_completeness?: {
    covered_count: number
    total_slots: number
    slots: { present: boolean; label_en: string; label_zh: string }[]
  }
  solderless_assessment?: { enabled: boolean; violations: unknown[]; status: string }
  system_compatibility?: {
    status: string
    findings?: { code?: string; severity: string; message_zh: string; message_en: string }[]
  }
  electrical?: Record<string, { status: string }>
  unresolved_line_count?: number
  lines?: Line[]
}
export function input(fields: Fields, locale: Locale) {
  return {
    pasted_bom: fields.materials,
    shipping_country: fields.country || undefined,
    locale,
    quantity_multiplier: fields.qty ?? 1,
    solderless_only: fields.solderless,
    require_complete_device: fields.solderless,
    ...(fields.budget
      ? { budget_currency: fields.budget.currency, budget_amount: fields.budget.amount }
      : {}),
  }
}
function wiring(line: Line, locale: Locale) {
  const changes = line.changes
  if (!changes?.wires?.length) return ''
  if (locale === 'zh')
    return changes.jumpers?.length
      ? '上电前切换接口，核对数据线、时钟线和驱动设置。'
      : '使用转接线连接 3.3V、地线、数据线和时钟线，核对驱动与地址。'
  return [...changes.wires, ...(changes.jumpers ?? []), ...(changes.driver_changes ?? [])].join(' ')
}
export type ImpactPart = {
  line_id: string
  summary_zh: string
  summary_en: string
  recommended_action?: { upgrade_sku?: string; upgrade_part_id?: string; companion_parts?: unknown[] }
}
export function partAdvice(part: ImpactPart, locale: Locale) {
  const action = part.recommended_action
  if (
    action?.upgrade_part_id === 'esp32s3-presoldered' &&
    action.upgrade_sku &&
    !action.companion_parts?.length
  )
    return translate(locale, 'detail.preSoldered', { sku: action.upgrade_sku })
  return part[locale === 'zh' ? 'summary_zh' : 'summary_en']
}
function lineQuote(line: Line, selfProvided: boolean, country: string | null): Quote {
  const quote = line.quote
  if (quote)
    return {
      status: selfProvided ? 'self_provided' : quote.status,
      amount: quote.amount,
      currency: quote.currency,
      shippingCountry: quote.shipping_country ?? country,
      source: quote.source,
      asOf: quote.as_of,
      packSize: quote.pack_size,
    }
  const supplier = line.supplier_reference
  const ref = line.reference_quote
  const amount = supplier?.usd ?? ref?.unit_price ?? line.reference_unit_usd ?? null
  return {
    status: selfProvided
      ? 'self_provided'
      : (line.pricing_status ?? (amount === null ? 'unknown' : 'reference')),
    amount,
    shippingCountry: country,
    currency: supplier ? 'USD' : (ref?.currency ?? (line.reference_unit_usd != null ? 'USD' : null)),
    packSize: supplier?.pack_size ?? ref?.pack_size,
    source:
      supplier?.supplier ??
      supplier?.source ??
      supplier?.source_url ??
      supplier?.url ??
      ref?.source ??
      ref?.source_url,
    asOf: supplier?.observed_on ?? supplier?.as_of ?? ref?.observed_on ?? ref?.as_of,
  }
}
export function summarize(
  r: Result,
  locale: Locale,
  guest: boolean,
  advice = new Map<string, string>(),
): Check {
  const kit = r.device_completeness,
    solder = r.solderless_assessment
  const landed = r.region_coverage?.tier === 'verified_landed'
  const electrical = Object.entries(r.electrical ?? {})
  const checked = electrical.length > 0 && electrical.every(([, v]) => v.status === 'pass')
  const sys = r.system_compatibility
  const systemCompat =
    sys && sys.status !== 'not_applicable'
      ? {
          status: sys.status,
          issues: (sys.findings ?? [])
            .filter(
              (f) => f.severity === 'block' || f.severity === 'degrade' || f.code === 'no_capable_usb_host',
            )
            .map((f) => (locale === 'zh' ? f.message_zh : f.message_en)),
        }
      : undefined
  const isSelfProvided = (line: Line) =>
    line.excluded_from_electronic_total === true ||
    line.sourcing_category === 'self_provided_consumable' ||
    line.sourcing_category === 'self_provided_hardware'
  const landedUsd =
    r.totals?.estimated_landed_cost_usd ?? r.totals?.orderable_electronic_bom?.landed_total_usd
  const selfProvidedCount =
    r.totals?.self_provided_items?.count ?? (r.lines ?? []).filter(isSelfProvided).length
  return {
    landed,
    subtotal: !landed || landedUsd == null,
    usd:
      landed && r.savings_proof?.modeled_line_count === 0
        ? null
        : ((landed
            ? (landedUsd ?? r.totals?.known_landed_subtotal_usd)
            : (r.reference_cost?.subtotal_usd ?? r.totals?.known_parts_subtotal_usd)) ?? null),
    savings: landed ? (r.savings_proof?.total_savings_usd ?? null) : null,
    sample: !!r.unlocked_sample_lever,
    checked,
    ...(systemCompat ? { systemCompat } : {}),
    electrical: electrical.filter(([, v]) => v.status !== 'pass').map(([k]) => k),
    solderless: solder?.violations.length ?? 0,
    solderlessChecked: !!solder?.enabled && solder.status === 'pass',
    covered: kit?.covered_count ?? 0,
    total: kit?.total_slots ?? 0,
    missing:
      kit?.slots.filter((s) => !s.present).map((s) => s[locale === 'zh' ? 'label_zh' : 'label_en']) ?? [],
    unpriced: r.unresolved_line_count ?? 0,
    selfProvidedCount,
    lines: guest
      ? []
      : (r.lines ?? []).map((line) => {
          const selfProvided = isSelfProvided(line)
          const refUnitUsd =
            line.pricing_status === 'unknown' &&
            !line.supplier_reference &&
            (line.reference_unit_usd != null || line.reference_quote?.unit_price != null)
              ? (line.reference_unit_usd ?? line.reference_quote?.unit_price ?? null)
              : null
          return {
            lineId: line.line_id,
            quote: lineQuote(line, selfProvided, r.region?.country_code ?? null),
            name: line.name,
            quantity: line.quantity,
            sku: line.changes?.mpn || line.changes?.vendor_sku || line.mpn || line.supplier_part || '',
            price: line.supplier_reference?.usd ?? (line.pricing_status === 'estimated' ? 'estimated' : null),
            ...(refUnitUsd != null
              ? {
                  referenceUnitUsd: refUnitUsd,
                  referencePackSize: line.reference_quote?.pack_size ?? 1,
                  referenceCurrency: line.reference_quote?.currency ?? 'USD',
                }
              : {}),
            ...(selfProvided ? { selfProvided: true } : {}),
            advice: advice.get(line.line_id) ?? wiring(line, locale),
            match:
              checked &&
              line.match_status === 'matched' &&
              !!line.part_id &&
              !/case|cable/.test(line.part_id) &&
              !line.blocking_reasons?.length &&
              !advice.has(line.line_id),
          }
        }),
  }
}

export type Part = {
  name: string
  quantity?: number
  mpn?: string
  supplier_part?: string
  supplier?: string
  designator?: string
  locked?: boolean
  notes?: string
  purchase?: string
  required?: boolean
}

function parts(raw: string): Part[] {
  if (!raw.trim()) return []
  if (/^\s*\[\s*\{/.test(raw)) return JSON.parse(raw)
  return parseBomTable(raw).lines
}

export function bomCsv(source: string | Part[]) {
  const items = typeof source === 'string' ? parts(source) : source
  const quote = (s = '') => (/[",\r\n]|\\$/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s)
  const purchaseOf = (p: Part) => p.purchase?.trim() || (p.required === false ? 'optional' : '')
  const includePurchase = items.some((p) => Boolean(purchaseOf(p)))
  const rows = items.map((p) => {
    const cols = [
      quote(p.name),
      p.quantity ?? 1,
      quote(p.mpn),
      quote(p.supplier_part),
      quote(p.supplier),
      quote(p.designator),
      p.locked ? 'true' : '',
      quote(p.notes),
    ]
    if (includePurchase) cols.push(quote(purchaseOf(p)))
    return cols.join(',')
  })
  const header = includePurchase
    ? 'name,quantity,mpn,supplier_part,supplier,designator,locked,notes,purchase'
    : 'name,quantity,mpn,supplier_part,supplier,designator,locked,notes'
  return [header, ...rows, ''].join('\n')
}

export function taskBrief(d: Detail, task: Task, terminal = false, confirmOnly = false) {
  const { fields: f, check } = d
  const zh = task.locale === 'zh'
  const tr = (cn: string, en: string) => (zh ? cn : en)
  const objective = {
    firmware_pins: tr('编写固件驱动与引脚定义', 'Write firmware drivers and pin definitions'),
    wiring_safety: tr('核对接线与电平安全', 'Verify wiring and voltage safety'),
    enclosure_fit: tr('修改外壳开孔与装配尺寸', 'Update enclosure cutouts and fit'),
    custom: '',
  }[task.intent]
  const items = parts(f.materials)
  const lines = items.slice(0, 20).map((p, i) => {
    const mpn = p.mpn || check?.lines[i]?.sku || p.supplier_part
    return (
      (p.quantity ?? 1) +
      ' × ' +
      p.name +
      (mpn ? ' [' + mpn + ']' : '') +
      (p.locked ? tr('（已锁定）', ' (locked)') : '')
    )
  })
  if (items.length > 20)
    lines.push(
      tr('其余见 hardware/bom.csv 或 project_get', 'See hardware/bom.csv or project_get for remaining parts'),
    )
  const constraints = [
    check?.electrical.includes('logic_level') &&
      tr(
        '核对 3.3V/5V 电平，禁止直接混接',
        'Check 3.3V/5V logic levels. Do not connect incompatible levels directly.',
      ),
    check?.electrical.includes('bus_and_pins') && tr('解决总线或引脚冲突', 'Resolve bus or pin conflicts'),
    f.solderless && tr('必须免焊', 'Solderless assembly required'),
    f.country && tr('收货地 ', 'Ship to ') + f.country,
    f.budget && tr('预算 ', 'Budget ') + f.budget.amount + ' ' + f.budget.currency,
    d.enclosure,
  ]
    .filter(Boolean)
    .join(zh ? '，' : ', ')
  const intro = [f.title, 'project_id=' + d.id, 'hardware/bom.csv'].join(' · ')
  const goal = [objective, task.customNote?.trim(), f.purpose].filter(Boolean).join(' · ')
  const end = confirmOnly
    ? tr(
        '仅分析并输出候选物料清单变更供用户审查；未经用户明确确认，严禁修改 hardware/bom.csv 或调用 localize_hardware_bom 自动回写云端。',
        'Analyze and output candidate BOM changes for user review only; do NOT modify hardware/bom.csv or call localize_hardware_bom to auto-write back without explicit user confirmation.',
      )
    : tr(
        '先调用 project_bind({ project_id }) 绑定云端项目；若修改了 hardware/bom.csv，完成后调用 localize_hardware_bom 回推云端复核。',
        'Bind first with project_bind({ project_id }); if you modify hardware/bom.csv, run localize_hardware_bom to re-verify in ThingWeave.',
      )
  if (!terminal) return [intro, goal, lines.join('\n'), constraints, end].filter(Boolean).join('\n\n')
  const brief = [
    intro,
    '.thingweave/project.json',
    goal.slice(0, 300),
    lines.join(', ').slice(0, 320),
    constraints.slice(0, 200),
  ]
    .filter(Boolean)
    .join(' · ')
  return (brief.slice(0, 1197 - end.length) + ' · ' + end)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[;&|$`<>!(){}'"\\]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
}

export function buildBotEnvelope(args: {
  detail: Detail
  task: Task
  workspaceId: string
  targetSessionId: string
  taskRunId?: string
  selectedLineKeys?: string[]
  stlVerificationState?: StlVerificationState
}): BotTaskEnvelope {
  const { detail, task, workspaceId, targetSessionId } = args
  const bomSnapshotHash = computeBomSnapshotHash(detail.fields.materials)
  const selectedLineKeys = args.selectedLineKeys?.length
    ? args.selectedLineKeys
    : (detail.check?.lines ?? []).map((line, i) => buildLineKey(line.name, i, line.sku))
  const requestKey = buildBotRequestKey({
    projectId: detail.id,
    recordRevision: detail.revision,
    bomSnapshotHash,
    intent: task.intent,
    selectedLineKeys,
    customNote: task.customNote,
  })
  const stlVerificationState = normalizeStlVerificationState(
    args.stlVerificationState,
    Boolean(detail.enclosure || task.intent === 'enclosure_fit'),
  )
  const healthSummary = normalizeHealthSummary(detail.check, undefined, stlVerificationState)
  const currency = detail.fields.budget?.currency ?? 'USD'
  return {
    schemaVersion: 1,
    taskRunId: args.taskRunId || crypto.randomUUID(),
    requestKey,
    projectId: detail.id,
    projectTitle: detail.fields.title,
    recordRevision: detail.revision,
    bomSnapshotSeq: detail.seq,
    bomSnapshotHash,
    targetSessionId,
    workspaceId,
    intent: task.intent,
    ...(task.customNote?.trim() ? { customNote: task.customNote.trim() } : {}),
    selectedLineKeys,
    conditions: {
      shippingCountry: detail.fields.country || null,
      budget: detail.fields.budget,
      quantity: detail.fields.qty,
      solderless: detail.fields.solderless,
      ...(detail.enclosure ? { enclosure: detail.enclosure } : {}),
    },
    healthSummary,
    quoteSummary: {
      currency,
      totalUsd: detail.check?.usd ?? null,
      landed: detail.check?.landed ?? false,
      subtotalOnly: detail.check?.subtotal ?? true,
      unpricedCount: detail.check?.unpriced ?? 0,
      savingsUsd: detail.check?.savings ?? null,
    },
    stlVerificationState,
    writebackPolicy: 'confirm_required',
    bridgeMode: 'terminal_workspace_bridge',
    createdAt: new Date().toISOString(),
  }
}

export function buildInitialItemSopProgress(
  detail: Detail,
  locale: Locale,
  stlVerificationState: StlVerificationState,
): ItemSopProgress[] {
  const zh = locale === 'zh'
  const lines = detail.check?.lines ?? []
  const now = new Date().toISOString()
  return lines.map((line, idx) => {
    const steps: SopStep[] = [
      {
        id: 'context',
        label: zh ? '读取项目版本与约束' : 'Read project revision & constraints',
        status: 'pending' as const,
        updatedAt: now,
      },
      {
        id: 'spec',
        label: zh ? '核对型号规格与电气兼容' : 'Verify part spec & electrical compatibility',
        status: 'pending' as const,
        updatedAt: now,
      },
      {
        id: 'supply',
        label: zh ? '核对区域供货与价格' : 'Check regional supply & pricing',
        status: 'pending' as const,
        updatedAt: now,
      },
      {
        id: 'stage',
        label: zh ? '生成待确认变更提案' : 'Stage proposal for confirmation',
        status: 'pending' as const,
        updatedAt: now,
      },
    ]
    if (stlVerificationState !== 'not_applicable') {
      steps.splice(3, 0, {
        id: 'stl',
        label: zh ? '核对结构/STL 装配尺寸' : 'Verify enclosure / STL fit',
        status: 'pending' as const,
        detail:
          stlVerificationState === 'unverified'
            ? zh
              ? 'STL 尚未实测校验'
              : 'STL not yet measured/verified'
            : undefined,
        updatedAt: now,
      })
    }
    return deriveItemSopProgress({
      lineKey: buildLineKey(line.name, idx, line.sku),
      partName: line.name,
      sku: line.sku || undefined,
      steps,
      stlVerificationState,
      updatedAt: now,
    })
  })
}

export function botBridgeBrief(
  envelope: Pick<BotTaskEnvelope, 'projectId' | 'recordRevision' | 'taskRunId' | 'targetSessionId'>,
  inboxPath: string,
  locale: Locale,
  terminal = true,
): string {
  const zh = locale === 'zh'
  const head = `[ThingWeave Orca Bot Bridge] project=${envelope.projectId} rev=${envelope.recordRevision} run=${envelope.taskRunId} session=${envelope.targetSessionId}`
  const body = zh
    ? `完整任务信封已写入 ${inboxPath}。请按逐项 SOP 处理并将进度与候选变更写入 .thingweave/bot-runs/${envelope.taskRunId}.json；未经用户确认严禁自动修改 hardware/bom.csv 或调用 auto 落库。`
    : `Full task envelope written to ${inboxPath}. Process per-item SOP and write progress/proposals to .thingweave/bot-runs/${envelope.taskRunId}.json; do NOT auto-edit hardware/bom.csv or auto-save until user confirms.`
  const combined = `${head} · ${body}`
  if (!terminal) return combined
  return combined
    .slice(0, 1180)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[;&|$`<>!(){}'"\\]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
}
