import { profile } from '../shared/profile.ts'
import {
  afterWrite,
  type Mutation,
  type Requests,
  type Snapshot,
  type Fields,
  type Detail,
} from '../shared/protocol.ts'
import { extractProjectRequirementsFromText } from '../shared/localizer-runtime.ts'
type Frame = {
  locale: string
  plugin: {
    request<K extends keyof Requests>(name: K, input: Requests[K][0]): Promise<Requests[K][1]>
    on(name: 'studio.updated', fn: (event: { runId: string; seq: number; resync: boolean }) => void): unknown
  }
  host: { has(name: string): boolean }
  files?: {
    saveAs(options: {
      suggestedName: string
      mimeType: string
      data: string
    }): Promise<{ status: 'saved' | 'cancelled' }>
  }
  shell?: { openExternal(url: string): Promise<{ opened: boolean }> }
  on(name: 'theme', fn: (theme: { colorScheme: string }) => void): unknown
}
export const frame = (globalThis as unknown as Window & { orca?: Frame }).orca!
export async function external(url: string) {
  if (new URL(url).origin !== profile.origin || !frame.host.has('shell.openExternal')) return false
  return (await frame.shell?.openExternal(url).catch(() => null))?.opened ?? false
}
export function subscribe(
  current: () => Snapshot | undefined,
  pull: (force: boolean) => void,
  onResumeSigningIn?: () => void,
) {
  frame.on('theme', (theme) => {
    document.documentElement.className = theme.colorScheme
  })
  frame.plugin.on('studio.updated', (event) => {
    const state = current()
    if (event.resync || state?.runId !== event.runId || event.seq > state.seq) pull(false)
  })
  let last = Date.now()
  const resume = () => {
    if (document.hidden) return
    if (current()?.auth.status === 'signing_in') {
      onResumeSigningIn?.()
      return
    }
    if (Date.now() - last > 5000) {
      last = Date.now()
      pull(true)
    }
  }
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('focus', resume)
  window.addEventListener('online', () => pull(true))
}
export function infer(fields: Fields, manual: Set<keyof Fields>) {
  const parsed = extractProjectRequirementsFromText(fields.purpose)
  const budget = parsed.budget?.value
  if (budget && !manual.has('budget')) fields.budget = { amount: budget.amount, currency: budget.currency }
  if (parsed.shipping_country && !manual.has('country')) fields.country = parsed.shipping_country.value
  if (parsed.quantity && !manual.has('qty')) fields.qty = parsed.quantity.value
  if (parsed.assembly_mode && !manual.has('solderless')) fields.solderless = true
}
export function effectiveFieldValue<K extends keyof Fields>(detail: Detail, k: K): Fields[K] {
  if (detail.pendingReuseDraft && detail.pendingReuseDraft[k] !== undefined) {
    return detail.pendingReuseDraft[k] as Fields[K]
  }
  return detail.fields[k]
}
const hasPendingReuseBom = (detail: Detail) =>
  detail.pendingReuseBomCount !== undefined
    ? detail.pendingReuseBomCount > 0
    : detail.pendingReuseDraft?.materials !== undefined
export function edit(detail: Detail, pendingReuseSync = false, incompleteDetail = false) {
  const effectivePending = pendingReuseSync || hasPendingReuseBom(detail)
  const displayDetail =
    detail.pendingReuseDraft && detail.seq === null
      ? {
          ...detail,
          fields: {
            ...detail.fields,
            ...detail.pendingReuseDraft,
          },
        }
      : detail
  const fields =
    detail.pendingReuseDraft && detail.seq !== null
      ? { ...displayDetail.fields, ...detail.pendingReuseDraft }
      : { ...displayDetail.fields }
  const dirtyFields = new Set<keyof Fields>()
  const discardedRejectedKeys = new Set<keyof Fields>()
  const uncorrectedRejectedKeys = new Set<keyof Fields>()
  if (detail.rejectedReuseDraft) {
    for (const key of Object.keys(detail.rejectedReuseDraft) as (keyof Fields)[]) {
      const value = detail.rejectedReuseDraft[key]
      if (value !== undefined) {
        if (key === 'materials') {
          Object.assign(fields, { [key]: value })
          dirtyFields.add(key)
        } else if (JSON.stringify(value) !== JSON.stringify(effectiveFieldValue(displayDetail, key))) {
          Object.assign(fields, { [key]: value })
          uncorrectedRejectedKeys.add(key)
        }
      }
    }
  }
  return {
    base: displayDetail,
    fields,
    dirtyFields,
    discardedRejectedKeys,
    uncorrectedRejectedKeys,
    manualOverrides: new Set<keyof Fields>(),
    editing: detail.rejectedReuseDraft?.materials !== undefined,
    conflict: false,
    saving: false,
    pendingReuseSync: effectivePending,
    incompleteDetail: incompleteDetail || Boolean(detail.incompleteDetail) || Boolean(detail.pendingReuseDraft),
    historyOpen: false,
    historyLoaded: detail.history.length > 0,
    historyLoading: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }
}
export type Editor = ReturnType<typeof edit>
export function reconcileCommittedQueuedBom(
  d: Editor,
  cloud: Detail,
  rowPending: boolean,
  submitted: Mutation,
): Mutation {
  if (rowPending || submitted.patch.materials !== undefined || d.discardedRejectedKeys.has('materials')) {
    return submitted
  }
  const queuedBom = d.base.rejectedReuseDraft?.materials ?? d.base.pendingReuseDraft?.materials
  if (queuedBom === undefined) return submitted
  const expectedNextSeq = d.base.seq === null ? 1 : d.base.seq + 1
  if (
    cloud.seq !== expectedNextSeq ||
    cloud.fields.materials !== queuedBom ||
    cloud.rejectedReuseDraft?.materials !== undefined ||
    cloud.pendingReuseDraft?.materials !== undefined
  ) {
    return submitted
  }
  if (JSON.stringify(d.fields.materials) === JSON.stringify(cloud.fields.materials)) {
    d.dirtyFields.delete('materials')
  }
  return { ...submitted, seq: cloud.seq }
}
export function reconcilePendingReuse(
  d: Editor,
  cloud: Detail,
  rowPending: boolean,
  submitted?: Mutation,
): Mutation | undefined {
  const hasQueuedBaseReqs =
    d.base.pendingReuseDraft !== undefined &&
    Object.keys(d.base.pendingReuseDraft).some((k) => k !== 'materials')
  if (!d.pendingReuseSync && !hasQueuedBaseReqs) return submitted
  const baseReqExpected =
    (d.base.revision === 1
      ? cloud.revision >= 2
      : hasQueuedBaseReqs && cloud.revision > d.base.revision) &&
    cloud.fields.title === effectiveFieldValue(d.base, 'title') &&
    cloud.fields.purpose === effectiveFieldValue(d.base, 'purpose') &&
    cloud.fields.country === effectiveFieldValue(d.base, 'country') &&
    cloud.fields.qty === effectiveFieldValue(d.base, 'qty') &&
    cloud.fields.solderless === effectiveFieldValue(d.base, 'solderless') &&
    JSON.stringify(cloud.fields.budget) === JSON.stringify(effectiveFieldValue(d.base, 'budget'))
  if (cloud.seq === null) {
    if (!submitted) {
      const pendingMaterials = effectiveFieldValue(d.base, 'materials')
      const staleCloudBeforeSnapshot =
        d.pendingReuseSync &&
        !rowPending &&
        !cloud.pendingReuseCleared &&
        !cloud.rejectedReuseDraft &&
        cloud.pendingReuseDraft?.materials === undefined &&
        Boolean(pendingMaterials) &&
        !cloud.fields.materials
      if (staleCloudBeforeSnapshot) {
        cloud.pendingReuseDraft = {
          ...(cloud.pendingReuseDraft ?? {}),
          materials: pendingMaterials,
        }
      } else if (!rowPending && !cloud.pendingReuseDraft) {
        d.pendingReuseSync = false
        d.incompleteDetail = Boolean(cloud.incompleteDetail)
      }
      if (cloud.revision > d.base.revision && baseReqExpected) {
        d.base = { ...d.base, revision: cloud.revision }
      }
      return undefined
    }
    const hasBom = submitted.patch.materials !== undefined
    if (!hasBom && d.base.revision === 1) {
      const reqRevExpected = 2 + Number(Object.keys(submitted.patch).some((k) => k !== 'title'))
      const reqFieldsMatch =
        ('title' in submitted.patch || cloud.fields.title === d.base.fields.title) &&
        ('purpose' in submitted.patch || cloud.fields.purpose === d.base.fields.purpose) &&
        ('country' in submitted.patch || cloud.fields.country === d.base.fields.country) &&
        ('qty' in submitted.patch || cloud.fields.qty === d.base.fields.qty) &&
        ('solderless' in submitted.patch || cloud.fields.solderless === d.base.fields.solderless) &&
        ('budget' in submitted.patch || JSON.stringify(cloud.fields.budget) === JSON.stringify(d.base.fields.budget))
      const submittedFieldsMatch = Object.keys(submitted.patch).every(
        (k) =>
          JSON.stringify(cloud.fields[k as keyof Fields]) ===
          JSON.stringify(submitted.patch[k as keyof Fields]),
      )
      if (cloud.revision >= reqRevExpected && reqFieldsMatch && submittedFieldsMatch) {
        const revAdvance = Number(Object.keys(submitted.patch).some((k) => k !== 'title'))
        return {
          ...submitted,
          ...(submitted.revision === 1 ? { revision: cloud.revision - revAdvance } : {}),
        }
      }
    }
    return submitted
  }
  if (rowPending) return submitted
  const queuedBomSteps =
    d.base.pendingReuseBomCount ??
    (d.base.seq === null || d.base.pendingReuseDraft?.materials !== undefined ? 1 : 0)
  const expectedNoNewBomSeq = (d.base.seq ?? 0) + queuedBomSteps
  if (!submitted) {
    if (!cloud.pendingReuseDraft) d.pendingReuseSync = false
    if (
      cloud.fields.materials !== effectiveFieldValue(d.base, 'materials') ||
      cloud.seq !== expectedNoNewBomSeq
    ) {
      return undefined
    }
    if (cloud.seq !== d.base.seq) d.historyLoaded = cloud.history.length > 0
    d.base = {
      ...d.base,
      seq: cloud.seq,
      ...(cloud.seq !== d.base.seq ? { history: cloud.history } : {}),
      ...(baseReqExpected && cloud.revision > d.base.revision ? { revision: cloud.revision } : {}),
    }
    return undefined
  }
  const hasBom = submitted.patch.materials !== undefined
  const seqMatches = hasBom
    ? cloud.seq === expectedNoNewBomSeq + 1 ||
      (d.base.seq === null && cloud.seq === expectedNoNewBomSeq)
    : cloud.seq === expectedNoNewBomSeq
  const materialsMatch = hasBom
    ? cloud.fields.materials === submitted.patch.materials
    : cloud.fields.materials === effectiveFieldValue(d.base, 'materials')
  if (!materialsMatch || !seqMatches) {
    return submitted
  }
  const unchangedFieldsMatch =
    ('title' in submitted.patch || cloud.fields.title === effectiveFieldValue(d.base, 'title')) &&
    ('purpose' in submitted.patch || cloud.fields.purpose === effectiveFieldValue(d.base, 'purpose')) &&
    ('country' in submitted.patch || cloud.fields.country === effectiveFieldValue(d.base, 'country')) &&
    ('qty' in submitted.patch || cloud.fields.qty === effectiveFieldValue(d.base, 'qty')) &&
    ('solderless' in submitted.patch ||
      cloud.fields.solderless === effectiveFieldValue(d.base, 'solderless')) &&
    ('budget' in submitted.patch ||
      JSON.stringify(cloud.fields.budget) === JSON.stringify(effectiveFieldValue(d.base, 'budget')))
  const submittedFieldsMatch = Object.keys(submitted.patch).every(
    (k) =>
      JSON.stringify(cloud.fields[k as keyof Fields]) ===
      JSON.stringify(submitted.patch[k as keyof Fields]),
  )
  if (!unchangedFieldsMatch || !submittedFieldsMatch) return submitted
  d.pendingReuseSync = false
  const reqPatchAdvances = Number(!hasBom && Object.keys(submitted.patch).some((k) => k !== 'title'))
  const baseReqChanged =
    d.base.revision === 1
      ? cloud.revision >= 2 + reqPatchAdvances
      : hasQueuedBaseReqs &&
        (hasBom
          ? baseReqExpected && cloud.revision > d.base.revision
          : cloud.revision > d.base.revision + reqPatchAdvances)
  return {
    ...submitted,
    seq: hasBom ? (cloud.seq && cloud.seq > 1 ? cloud.seq - 1 : null) : cloud.seq,
    ...(baseReqChanged
      ? {
          revision:
            hasBom
              ? cloud.revision
              : reqPatchAdvances
                ? cloud.revision - 1
                : cloud.revision,
        }
      : {}),
  }
}
export function merge(d: Editor, cloud: Detail, submitted?: Mutation) {
  const expected = submitted
    ? afterWrite(submitted)
    : { revision: d.base.revision, seq: d.base.seq, previousTitle: d.base.fields.title }
  if (
    d.dirtyFields.size &&
    (expected.revision !== cloud.revision ||
      expected.seq !== cloud.seq ||
      expected.previousTitle !== cloud.fields.title)
  )
    d.conflict = true
  if (hasPendingReuseBom(cloud)) d.pendingReuseSync = true
  for (const key of [...d.discardedRejectedKeys]) {
    if (!cloud.rejectedReuseDraft || cloud.rejectedReuseDraft[key] === undefined) {
      d.discardedRejectedKeys.delete(key)
    }
  }
  for (const key of [...d.uncorrectedRejectedKeys]) {
    if (
      !cloud.rejectedReuseDraft ||
      cloud.rejectedReuseDraft[key] === undefined ||
      JSON.stringify(cloud.rejectedReuseDraft[key]) === JSON.stringify(cloud.fields[key])
    ) {
      d.uncorrectedRejectedKeys.delete(key)
    }
  }
  if (cloud.rejectedReuseDraft) {
    const rejected = cloud.rejectedReuseDraft
    const rejectedReqKeys = (Object.keys(rejected) as (keyof Fields)[]).filter(
      (k) => k !== 'materials' && rejected[k] !== undefined,
    )
    const hasChangedRejectedReq = rejectedReqKeys.some(
      (k) => d.dirtyFields.has(k) && JSON.stringify(d.fields[k]) !== JSON.stringify(rejected[k]),
    )
    for (const key of Object.keys(rejected) as (keyof Fields)[]) {
      if (d.discardedRejectedKeys.has(key) || rejected[key] === undefined) continue
      const baseVal = effectiveFieldValue(cloud, key)
      if (!d.dirtyFields.has(key)) {
        if (key === 'materials') {
          Object.assign(d.fields, { [key]: rejected[key] })
          d.dirtyFields.add(key)
          d.editing = true
        } else if (JSON.stringify(rejected[key]) !== JSON.stringify(baseVal)) {
          Object.assign(d.fields, { [key]: rejected[key] })
          if (hasChangedRejectedReq) d.dirtyFields.add(key)
          else d.uncorrectedRejectedKeys.add(key)
        }
      } else if (
        key !== 'materials' &&
        !hasChangedRejectedReq &&
        JSON.stringify(d.fields[key]) === JSON.stringify(rejected[key]) &&
        JSON.stringify(rejected[key]) !== JSON.stringify(baseVal)
      ) {
        d.dirtyFields.delete(key)
        d.uncorrectedRejectedKeys.add(key)
      }
    }
  }
  const displayCloud =
    cloud.pendingReuseDraft && cloud.seq === null
      ? {
          ...cloud,
          fields: {
            ...cloud.fields,
            ...cloud.pendingReuseDraft,
          },
        }
      : cloud
  for (const key of Object.keys(displayCloud.fields) as (keyof Fields)[]) {
    if (!d.dirtyFields.has(key) && !d.uncorrectedRejectedKeys.has(key)) {
      const nextVal =
        cloud.pendingReuseDraft && cloud.seq !== null && cloud.pendingReuseDraft[key] !== undefined
          ? cloud.pendingReuseDraft[key]
          : displayCloud.fields[key]
      Object.assign(d.fields, { [key]: nextVal })
    }
  }
  if (!d.conflict) {
    if (displayCloud.seq === d.base.seq && d.historyLoaded && !displayCloud.history.length) {
      d.base = { ...displayCloud, history: d.base.history }
    } else {
      if (displayCloud.seq !== d.base.seq) d.historyLoaded = displayCloud.history.length > 0
      d.base = displayCloud
    }
  }
}
export function debounce(d: Editor, action: () => void) {
  clearTimeout(d.timer)
  d.timer = setTimeout(action, 600)
}
export function createAdaptivePoller(options: {
  activeMs: number
  idleMs: number
  isActive: () => boolean
  tick: () => void
}) {
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    clearTimeout(timer)
    const delay = options.isActive() ? options.activeMs : options.idleMs
    timer = setTimeout(() => {
      options.tick()
      schedule()
    }, delay)
  }
  return {
    start: schedule,
    nudge: schedule,
    stop: () => clearTimeout(timer),
  }
}
