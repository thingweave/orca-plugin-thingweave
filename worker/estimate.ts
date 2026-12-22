import { parseBomTable } from '../shared/localizer-runtime.ts'
import type { Detail, Task } from '../shared/protocol.ts'
import { translate } from '../shared/i18n.ts'
import type { Check, Fields, Locale } from '../shared/protocol.ts'
type Line = {
  line_id: string
  name: string
  quantity: number
  mpn?: string
  supplier_part?: string
  supplier_reference?: { usd: number }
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
  region_coverage?: { tier: string }
  totals?: {
    estimated_landed_cost_usd?: number
    known_landed_subtotal_usd?: number
    known_parts_subtotal_usd?: number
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
            .filter((f) => f.severity === 'block' || f.severity === 'degrade' || f.code === 'no_capable_usb_host')
            .map((f) => (locale === 'zh' ? f.message_zh : f.message_en)),
        }
      : undefined
  return {
    landed,
    subtotal: !landed || r.totals?.estimated_landed_cost_usd == null,
    usd:
      landed && r.savings_proof?.modeled_line_count === 0
        ? null
        : ((landed
            ? (r.totals?.estimated_landed_cost_usd ?? r.totals?.known_landed_subtotal_usd)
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
    lines: guest
      ? []
      : (r.lines ?? []).map((line) => ({
          name: line.name,
          quantity: line.quantity,
          sku: line.changes?.mpn || line.changes?.vendor_sku || line.mpn || line.supplier_part || '',
          price: line.supplier_reference?.usd ?? (line.pricing_status === 'estimated' ? 'estimated' : null),
          advice: advice.get(line.line_id) ?? wiring(line, locale),
          match:
            checked &&
            line.match_status === 'matched' &&
            !!line.part_id &&
            !/case|cable/.test(line.part_id) &&
            !line.blocking_reasons?.length &&
            !advice.has(line.line_id),
        })),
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
}

function parts(raw: string): Part[] {
  if (!raw.trim()) return []
  if (/^\s*\[\s*\{/.test(raw)) return JSON.parse(raw)
  return parseBomTable(raw).lines
}

export function bomCsv(source: string | Part[]) {
  const items = typeof source === 'string' ? parts(source) : source
  const quote = (s = '') => (/[",\r\n]|\\$/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s)
  const rows = items.map((p) =>
    [
      quote(p.name),
      p.quantity ?? 1,
      quote(p.mpn),
      quote(p.supplier_part),
      quote(p.supplier),
      quote(p.designator),
      p.locked ? 'true' : '',
      quote(p.notes),
    ].join(','),
  )
  return ['name,quantity,mpn,supplier_part,supplier,designator,locked,notes', ...rows, ''].join('\n')
}

export function taskBrief(d: Detail, task: Task, terminal = false) {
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
  const end = tr(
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
