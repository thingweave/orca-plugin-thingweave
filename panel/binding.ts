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
export function edit(detail: Detail) {
  return {
    base: detail,
    fields: { ...detail.fields },
    dirtyFields: new Set<keyof Fields>(),
    manualOverrides: new Set<keyof Fields>(),
    editing: false,
    conflict: false,
    saving: false,
    historyOpen: false,
    historyLoaded: detail.history.length > 0,
    historyLoading: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }
}
export type Editor = ReturnType<typeof edit>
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
  for (const key of Object.keys(cloud.fields) as (keyof Fields)[])
    if (!d.dirtyFields.has(key)) Object.assign(d.fields, { [key]: cloud.fields[key] })
  if (!d.conflict) {
    if (cloud.seq === d.base.seq && d.historyLoaded && !cloud.history.length) {
      d.base = { ...cloud, history: d.base.history }
    } else {
      if (cloud.seq !== d.base.seq) d.historyLoaded = cloud.history.length > 0
      d.base = cloud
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
