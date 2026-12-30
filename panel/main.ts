import { profile } from '../shared/profile.ts'
import {
  blank,
  agents,
  type AgentKind,
  type Dispatch,
  type TaskIntent,
  visibleProjects,
  type Fields,
  type Locale,
  type Project,
  type Snapshot,
  type Check,
  type Detail,
  type Draft,
  type Mutation,
  type CommunityBomItem,
  type CommunityCandidateProjectionPreview,
  type CommunityCandidateSummary,
  type CommunityPublicLicensePolicy,
  type CommunityPublicSolution,
  type CommunityPublishState,
  type CommunityPublishStatusResult,
} from '../shared/protocol.ts'
import { currencyLabels, resolveLocale, translate, type Key } from '../shared/i18n.ts'
import {
  computeBomSnapshotHash,
  type BotRunState,
  type ItemSopProgress,
  type StagedBomProposal,
} from '../shared/bot-loop-contract.ts'
import { COUNTRY_OPTIONS, countryCurrency, referenceUsd } from '../shared/localizer-runtime.ts'
import { examples } from '../shared/examples.ts'
import {
  frame,
  external,
  subscribe,
  edit,
  effectiveFieldValue,
  merge,
  reconcileCommittedQueuedBom,
  reconcilePendingReuse,
  debounce,
  infer,
  createAdaptivePoller,
  type Editor,
} from './binding.ts'
import {
  matchItemProgress,
  renderItemSopProgress,
  renderProposalBar,
  renderProposalDiffBody,
} from './sop-progress.ts'
import {
  advanceImportCheckStage,
  applyCommittedWorkbenchData,
  assignMaterialToGroup,
  buildWorkbenchFromDetail,
  clearMultiSelect,
  closeGroupModal,
  closeRelationModal,
  commitImportRelations,
  confirmImportAndStartChecks,
  cycleGroupSuggestion,
  createInitialWorkbenchState,
  enterMultiSelect,
  exitMultiSelect,
  getMaterialIdentityKey,
  invalidateStaleCloudOverrides,
  moveGroup,
  normalizeWorkbenchPayload,
  openGroupModal,
  openRelationModal,
  parseCsvImport,
  parseSystemModelJson,
  previewImportSource,
  reconcileWorkbenchState,
  removeMultiSelectMaterial,
  reorderGroup,
  saveRelationModal,
  selectMaterial,
  selectMaterialCheck,
  selectWorkbenchStep,
  setCheckStatus,
  setGroupModalName,
  setImportError,
  skipActiveCheck,
  skipImportChecks,
  submitGroupModal,
  synthesizeSelectedRelationAnalysis,
  toggleDraftRelation,
  toggleModalRelation,
  toggleMultiSelectMaterial,
  toggleRawSource,
  undoNewGroup,
  type SystemWorkbenchData,
  type SystemWorkbenchState,
  type WorkbenchRelationAnalysisAdapter,
} from '../shared/workbench-model.ts'
import {
  createGroupDialogElement,
  createRelationDialogElement,
  renderSystemWorkbench,
  syncGroupDialogContent,
  syncRelationDialogContent,
  type GroupDialogCallbacks,
  type RelationDialogCallbacks,
} from './system-workbench.ts'
import {
  changeSummary,
  changesFor,
  checkedAnalysis,
  cloudWorkbenchOf,
  reconcileDraftWithCloud,
  relationInput,
  versionOf,
  type WorkbenchDraft,
} from '../shared/workbench-service.ts'
import { createEnvironmentalSamplerPayload } from '../shared/workbench-sample.ts'

function panelLocale(snapshot?: Snapshot) {
  return resolveLocale({
    savedLocale: snapshot?.savedLocale,
    navigatorLanguages: navigator.languages,
    navigatorLanguage: navigator.language,
    frameLocale: frame?.locale,
    projectTitles: snapshot?.projects.map((p) => p.title),
  })
}
function setDocumentLocale(next: Locale) {
  document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en'
  return next
}
let locale = setDocumentLocale(panelLocale())
const t = (key: Key, args?: Record<string, string | number>) => translate(locale, key, args)
const root = document.querySelector<HTMLElement>('#studio')!
const rpc = frame.plugin.request.bind(frame.plugin)
const editors = new Map<string, Editor>()
const workbenchStates = new Map<string, SystemWorkbenchState>()
const drafts = new Map<string, WorkbenchDraft>()
const contexts = new Map<string, string>()
const requests = new Map<string, string>()
let sampling = false
const askSequences = new Map<string, number>()
let nextAskSeq = 0
let importReadSeq = 0
function getAskSeq(projectId: string): number {
  return askSequences.get(projectId) ?? 0
}
function bumpAskSeq(projectId: string): number {
  const requestId = requests.get(projectId)
  if (requestId) {
    requests.delete(projectId)
    void rpc('workbench.cancel', { requestId }).catch(() => {})
  }
  const next = ++nextAskSeq
  askSequences.set(projectId, next)
  return next
}
function leaveWorkbench(projectId: string) {
  if (sampling) {
    sampling = false
    workbenchStates.delete('sample-env-sampler')
    importReadSeq++
  }
  const prev = workbenchStates.get(projectId)
  if (!prev?.multiSelectActive) return
  bumpAskSeq(projectId)
  workbenchStates.set(projectId, exitMultiSelect(prev))
}
function clearAskBusyState(projectId: string) {
  if (!projectId) return
  const prev = workbenchStates.get(projectId)
  if (prev?.agentAnalysisBusy) {
    workbenchStates.set(projectId, { ...prev, agentAnalysisBusy: false })
  }
}
const relationAnalysisAdapter: WorkbenchRelationAnalysisAdapter = async ({
  data,
  selectedMaterialIds,
  locale: queryLocale,
}) => synthesizeSelectedRelationAnalysis(data, selectedMaterialIds, queryLocale)
let relationDialog: HTMLDialogElement | null = null
let relationDialogProjectId = ''
function destroyRelationDialog() {
  if (relationDialog) {
    if (relationDialog.open) relationDialog.close()
    relationDialog.remove()
    relationDialog = null
  }
  relationDialogProjectId = ''
}
let groupDialog: HTMLDialogElement | null = null
let groupDialogProjectId = ''
function destroyGroupDialog() {
  if (groupDialog) {
    if (groupDialog.open) groupDialog.close()
    groupDialog.remove()
    groupDialog = null
  }
  groupDialogProjectId = ''
}
function syncGroupDialog(
  projectId: string,
  wbData: SystemWorkbenchData,
  wbState: SystemWorkbenchState,
) {
  if (!wbState.groupModalOpen) {
    destroyGroupDialog()
    return
  }
  if (groupDialog && groupDialogProjectId !== projectId) {
    destroyGroupDialog()
  }
  const isOpening = !groupDialog || !groupDialog.open
  if (!groupDialog) {
    groupDialog = createGroupDialogElement(locale)
    groupDialogProjectId = projectId
    groupDialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      const latest = workbenchStates.get(projectId)
      if (latest) workbenchStates.set(projectId, closeGroupModal(latest))
      destroyGroupDialog()
      draw()
    })
    groupDialog.addEventListener('click', (e) => {
      if (e.target === groupDialog) {
        const latest = workbenchStates.get(projectId)
        if (latest) workbenchStates.set(projectId, closeGroupModal(latest))
        destroyGroupDialog()
        draw()
      }
    })
    document.body.append(groupDialog)
  }
  const modalCallbacks: GroupDialogCallbacks = {
    onInputName: (name) => {
      const latest = workbenchStates.get(projectId) ?? wbState
      workbenchStates.set(projectId, setGroupModalName(latest, name))
    },
    onCycleSuggestion: () => {
      const latest = workbenchStates.get(projectId) ?? wbState
      const nextState = cycleGroupSuggestion(latest, wbData, locale)
      workbenchStates.set(projectId, nextState)
      if (groupDialog) {
        syncGroupDialogContent(groupDialog, nextState, locale, modalCallbacks, { syncInput: true })
        groupDialog.querySelector<HTMLInputElement>('.swGroupInput')?.focus()
      }
    },
    onSubmit: () => {
      const latest = workbenchStates.get(projectId) ?? wbState
      const nextState = submitGroupModal(latest, wbData, locale)
      workbenchStates.set(projectId, nextState)
      if (nextState.groupModalOpen) {
        if (groupDialog) {
          syncGroupDialogContent(groupDialog, nextState, locale, modalCallbacks)
          groupDialog.querySelector<HTMLInputElement>('.swGroupInput')?.focus()
        }
        return
      }
      destroyGroupDialog()
      draw()
    },
    onClose: () => {
      const latest = workbenchStates.get(projectId) ?? wbState
      workbenchStates.set(projectId, closeGroupModal(latest))
      destroyGroupDialog()
      draw()
    },
  }
  syncGroupDialogContent(groupDialog, wbState, locale, modalCallbacks, { syncInput: isOpening })
  if (!groupDialog.open) {
    groupDialog.showModal()
    const input = groupDialog.querySelector<HTMLInputElement>('.swGroupInput')
    if (input) {
      input.focus()
      input.select()
    }
  }
}
function persistImportedMaterials(materialsText: string) {
  const d = current()
  if (!d || !writable() || d.conflict || state.sync.kind === 'conflict') return
  if (materialsText.trim() === d.fields.materials.trim()) return
  d.fields.materials = materialsText
  d.dirtyFields.add('materials')
  const captured = d.base.capabilities?.conditionalBom ? mutation(d, { materials: materialsText }) : undefined
  run(() => save(d, true, captured))
}
function syncRelationDialog(
  projectId: string,
  wbData: SystemWorkbenchData,
  wbState: SystemWorkbenchState,
) {
  if (!wbState.relationModalOpen) {
    destroyRelationDialog()
    return
  }
  if (relationDialog && relationDialogProjectId !== projectId) {
    destroyRelationDialog()
  }
  if (!relationDialog) {
    relationDialog = createRelationDialogElement(locale)
    relationDialogProjectId = projectId
    relationDialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      const latest = workbenchStates.get(projectId)
      if (latest) workbenchStates.set(projectId, closeRelationModal(latest))
      destroyRelationDialog()
      draw()
    })
    relationDialog.addEventListener('click', (e) => {
      if (e.target === relationDialog) {
        const latest = workbenchStates.get(projectId)
        if (latest) workbenchStates.set(projectId, closeRelationModal(latest))
        destroyRelationDialog()
        draw()
      }
    })
    document.body.append(relationDialog)
  }
  const modalCallbacks: RelationDialogCallbacks = {
    onToggleModalRelation: (relationId) => {
      const latest = workbenchStates.get(projectId) ?? wbState
      const nextState = toggleModalRelation(latest, relationId)
      workbenchStates.set(projectId, nextState)
      if (relationDialog) {
        syncRelationDialogContent(relationDialog, wbData, nextState, locale, modalCallbacks)
      }
    },
    onSaveModal: () => {
      bumpAskSeq(projectId)
      const latest = workbenchStates.get(projectId) ?? wbState
      workbenchStates.set(projectId, saveRelationModal(latest, wbData))
      destroyRelationDialog()
      draw()
    },
    onCloseModal: () => {
      const latest = workbenchStates.get(projectId) ?? wbState
      workbenchStates.set(projectId, closeRelationModal(latest))
      destroyRelationDialog()
      draw()
    },
  }
  syncRelationDialogContent(relationDialog, wbData, wbState, locale, modalCallbacks)
  if (!relationDialog.open) {
    relationDialog.showModal()
  }
}
const SYSTEM_WORKBENCH_MIN_WIDTH = 960
const shouldUseSystemWorkbench = () => window.innerWidth >= SYSTEM_WORKBENCH_MIN_WIDTH
const botRuns = new Map<string, BotRunState | null>()
const botRunLists = new Map<string, BotRunState[]>()
const botRecoveryPrompts = new Map<string, { prompt: string; intent: TaskIntent; degradedReason?: string }>()
let confirmingProposal = false
type SaveReceipt = {
  revision: number
  snapshotSeq: number | null
  workbenchRevision?: number
  savedAt: number
}
const saveReceipts = new Map<string, SaveReceipt>()
const publishStatuses = new Map<string, CommunityPublishStatusResult>()
let communityQuery = ''
let communityLoading = false
let communityLoaded = false
let communityItems: CommunityPublicSolution[] = []
let communityError: 'unavailable' | 'rate_limited' | 'invalid_query' | 'not_found' | null = null
let communitySearchSeq = 0
let communityReusingSlug = ''
let state!: Snapshot,
  tab: 'all' | 'linked' | 'quick' | 'community' = 'quick',
  active = '',
  query = '',
  searching = false,
  creating = false,
  busy = false,
  problem = false
let quick: Fields = { ...blank },
  fresh: Fields = { ...blank },
  result: Check | undefined
let flow: { authorizeUrl: string; flowId: string } | undefined,
  manualOpen = false,
  manualTimer: ReturnType<typeof setTimeout> | undefined,
  pasteDraft = '',
  waiting = false,
  quickRun = 0
const isSigningIn = () => Boolean(flow || waiting || state?.auth.status === 'signing_in')
function resetLoginFlow() {
  if (manualTimer !== undefined) {
    clearTimeout(manualTimer)
    manualTimer = undefined
  }
  flow = undefined
  manualOpen = false
  pasteDraft = ''
}
let manual = new Set<keyof Fields>()
const signed = () => !!state.auth.session
const writable = () => signed() && state.auth.canWrite
const canBrowseCommunity = () => state?.capabilities?.communityCatalog === true
const canPublishCommunity = (detail?: Detail) =>
  signed() &&
  (detail?.capabilities?.communityPublish === true ||
    (detail?.capabilities?.communityPublish === undefined &&
      state?.capabilities?.communityPublish === true))
const current = () => editors.get(active)
const linked = (p: Project) => state.workspaces.find((w) => w.id === p.workspace)
const key = () => crypto.randomUUID()
const draft = (fields: Fields): Draft => ({ fields: { ...fields }, requestKey: key(), locale })
const account = (page = '') => external(profile.origin + '/account?lang=' + locale + page)
const projectWeb = (id: string, seq?: number | null) =>
  account('&project=' + encodeURIComponent(id) + (seq ? '&snapshot_seq=' + seq : ''))
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}
function group(cls: string, ...children: (Node | string)[]) {
  const node = el('div', cls)
  node.append(...children)
  return node
}
const label = (text: string, cls = 'muted') => el('span', cls, text)
function run(action: () => unknown) {
  problem = false
  Promise.resolve()
    .then(action)
    .catch(() => {
      problem = true
      draw()
    })
}
function button(text: string, fn: () => unknown, cls = '', title = text) {
  const b = el('button', cls, text)
  b.type = 'button'
  b.title = title
  b.setAttribute('aria-label', title)
  b.onclick = (e) => {
    e.stopPropagation()
    run(fn)
  }
  return b
}
const paths = {
  folder: 'M3 19V5h7l2 3h9v3M3 19h16l3-8H6z',
  folderPlus: ['M3 19V5h7l2 3h9v11H3z', 'M12 11v6M9 14h6'],
  chevronRight: 'm9 6 6 6-6 6',
  chevronDown: 'm6 9 6 6 6-6',
  web: 'M14 4h6v6M20 4 10 14M10 5H4v15h15v-6',
  refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  back: 'M20 12H4m6-6-6 6 6 6',
  plus: 'M5 12h14M12 5v14',
  close: 'M6 6l12 12M6 18 18 6',
}
function svgIcon(id: keyof typeof paths) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add(id === 'search' ? 'searchIcon' : id)
  const segments = paths[id]
  for (const d of Array.isArray(segments) ? segments : [segments]) {
    const path = document.createElementNS(svg.namespaceURI, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}
function icon(id: keyof typeof paths, title: string, fn: () => unknown, cls = '') {
  const b = button('', fn, 'icon ' + cls, title)
  b.append(svgIcon(id))
  return b
}
function money(value: number, currency: string, usd = false) {
  const rate = referenceUsd(10000, currency) / 10000
  return new Intl.NumberFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    style: 'currency',
    currency,
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: usd ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(usd ? value / rate : value)
}
const countries = COUNTRY_OPTIONS as { code: string; name_zh: string; name_en: string }[]
const countryName = (code: string | null) =>
  countries.find((c) => c.code === code)?.[locale === 'zh' ? 'name_zh' : 'name_en'] ?? code ?? ''
function age(date: string) {
  const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000)
  if (minutes < 1) return t('now')
  const day = Math.floor(minutes / 1440)
  return new Intl.RelativeTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { numeric: 'auto' }).format(
    day ? -day : minutes >= 60 ? -Math.floor(minutes / 60) : -minutes,
    day ? 'day' : minutes >= 60 ? 'hour' : 'minute',
  )
}
function popup(title: string) {
  document.querySelector('dialog')?.remove()
  const modal = el('dialog')
  modal.setAttribute('aria-label', title)
  modal.append(
    group(
      'line',
      el('strong', '', title),
      icon('close', t('close'), () => modal.close()),
    ),
  )
  modal.onclose = () => modal.remove()
  modal.onclick = (e) => {
    if (e.target === modal) modal.close()
  }
  document.body.append(modal)
  modal.showModal()
  return modal
}
function picker(p: Project) {
  const modal = popup(t('ws.pickerTitle')),
    search = el('input', 'wide'),
    options = group('options')
  search.placeholder = t('ws.pickerSearch')
  search.setAttribute('aria-label', search.placeholder)
  const bind = async (workspace: string | null) => {
    apply(await rpc('workspace.link', { id: p.id, workspace }))
    modal.close()
  }
  const filter = () => {
    const items = state.workspaces.filter((w) =>
      (w.name + ' ' + (w.branch ?? '')).toLowerCase().includes(search.value.toLowerCase()),
    )
    options.replaceChildren(
      ...items.map((w) => {
        const b = button(w.name, () => bind(w.id), 'option')
        if (w.id === p.workspace) {
          b.prepend('✓ ')
          b.setAttribute('aria-current', 'true')
        }
        b.append(label(w.branch ?? ''))
        if (w.isFocused) b.append(label(t('ws.currentBadge'), 'success'))
        return b
      }),
    )
    if (!items.length) options.append(label(t('ws.pickerEmpty')))
  }
  search.oninput = filter
  filter()
  const tabs = group('wsModes')
  const content = group('form', search, options)
  if (!p.workspace) {
    const existing = button(t('ws.modeExisting'), () => choose(false))
    const create = button(t('ws.modeCreate'), () => choose(true))
    function choose(next: boolean) {
      existing.setAttribute('aria-pressed', String(!next))
      create.setAttribute('aria-pressed', String(next))
      if (next) content.replaceChildren(createWorkspace(p, modal))
      else content.replaceChildren(search, options)
    }
    tabs.append(existing, create)
    choose(false)
    modal.append(tabs)
  }
  modal.append(content)
  if (p.workspace) modal.append(button(t('ws.unbind'), () => bind(null)))
  search.focus()
}
function folder(p: Project, detail = false) {
  const w = linked(p)
  if (!w) {
    const b = icon(
      'folderPlus',
      t(p.workspace ? 'ws.staleTip' : 'ws.bind'),
      () => picker(p),
      p.workspace ? 'wsBtn stale' : 'wsBtn',
    )
    b.append(label(t(p.workspace ? 'ws.stale' : 'ws.bind'), 'wsLabel truncate'))
    return b
  }
  const open = icon(
    'folder',
    t('ws.openLinkedTip', { name: w.name }),
    async () => {
      if (!(await rpc('workspace.openLinked', p.id))) picker(p)
    },
    detail ? 'wsOpen' : 'wsBtn linked',
  )
  open.append(label(w.name, 'wsLabel truncate'))
  open.oncontextmenu = (e) => {
    e.preventDefault()
    e.stopPropagation()
    picker(p)
  }
  if (!detail) return open
  return group(
    'wsGroup',
    open,
    icon('chevronDown', t('ws.manage'), () => picker(p), 'wsManage'),
  )
}
let toast: HTMLDivElement | undefined
let timeout: ReturnType<typeof setTimeout>
function notice(message: string, undo?: () => unknown) {
  toast?.remove()
  clearTimeout(timeout)
  toast = group('toast', label(message, ''))
  toast.setAttribute('role', 'status')
  if (undo)
    toast.append(
      button(
        t('action.undo'),
        () => {
          toast?.remove()
          return undo()
        },
        'outline',
      ),
    )
  toast.append(icon('close', t('close'), () => toast?.remove()))
  document.body.append(toast)
  timeout = setTimeout(() => toast?.remove(), undo ? 12000 : 5000)
}
async function copyText(text: string, message: Key) {
  try {
    await navigator.clipboard.writeText(text)
    notice(t(message))
  } catch {
    const modal = popup(t('dispatch.manual'))
    const field = el('textarea', 'wide')
    field.readOnly = true
    field.rows = 10
    field.value = text
    modal.append(field)
    field.select()
  }
}
function agentSelect() {
  return select(
    agents.map((a) => [a, a]),
    state.preferredAgent,
    'ws.createAgentLabel',
    () => {},
  )
}
function field(key: Key, input: HTMLElement) {
  const label = el('label', 'field', t(key))
  label.append(input)
  return label
}
function createWorkspace(p: Project, modal: HTMLDialogElement) {
  const repos = state.gitProjects
  const box = group('form')
  const copy = button(
    t('dispatch.submitCopy'),
    async () => {
      const result = await rpc('agent.dispatch', {
        projectId: p.id,
        locale,
        intent: 'firmware_pins',
        mode: 'copy',
      })
      modal.close()
      await copyText(result.prompt, 'dispatch.copiedToast')
    },
    'outline',
  )
  if (!state.capabilities.canCreateWorkspace || !repos.length) {
    box.append(
      label(t(!state.capabilities.canCreateWorkspace ? 'ws.createUnavailable' : 'ws.createRepoEmpty')),
      copy,
    )
    return box
  }
  const repo = select(
    repos.map((r) => [r.id, r.name]),
    repos[0].id,
    'ws.createRepoLabel',
    () => {},
  )
  const branch = el('input')
  branch.maxLength = 64
  branch.placeholder = t('ws.createBranchPlaceholder')
  const slug = p.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 29)
    .replace(/^-|-$/g, '')
  branch.value = 'hw-' + (slug || p.id.slice(0, 8))
  const agent = agentSelect()
  const submit = button(
    t('ws.createSubmit'),
    async () => {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/.test(branch.value) ||
        /\.\.|\/\.|\/\/|\.lock(?:\/|$)|[./]$/.test(branch.value)
      ) {
        branch.setCustomValidity(t('ws.invalidBranch'))
        branch.reportValidity()
        return
      }
      submit.disabled = true
      try {
        const result = await rpc('workspace.createAndLink', {
          projectId: p.id,
          gitProjectId: repo.value,
          name: branch.value,
          agent: agent.value as AgentKind,
          intent: 'firmware_pins',
          locale,
        })
        if ('fallbackPrompt' in result) {
          box.append(label(t('ws.createUnavailable'), 'warn'), copy)
          return
        }
        modal.close()
        apply(result.snapshot)
        notice(t('ws.createdToast', { name: branch.value, agent: agent.value }))
      } catch {
        box.append(label(t('ws.createUnavailable'), 'warn'), copy)
      }
    },
    'filled',
  )
  branch.oninput = () => branch.setCustomValidity('')
  box.append(
    field('ws.createRepoLabel', repo),
    field('ws.createBranchLabel', branch),
    field('ws.createAgentLabel', agent),
    submit,
  )
  return box
}
async function dispatch(p: Project) {
  const modal = popup(t('dispatch.title'))
  const workspace = linked(p)
  const options = group('form')
  const intent = select(
    [
      ['firmware_pins', t('dispatch.intentFirmware')],
      ['wiring_safety', t('dispatch.intentWiring')],
      ['enclosure_fit', t('dispatch.intentEnclosure')],
      ['custom', t('dispatch.intentCustom')],
    ],
    'firmware_pins',
    'dispatch.intentLabel',
    () => {},
  )
  const note = el('textarea', 'wide')
  note.placeholder = t('dispatch.customPlaceholder')
  note.rows = 3
  note.maxLength = 1200
  const modes = select(
    [
      ['orca_bot', t('dispatch.modeOrcaBot')],
      ['launch', t('dispatch.modeLaunch')],
      ['terminal', t('dispatch.modeTerminal')],
      ['copy', t('dispatch.modeCopy')],
    ],
    workspace ? 'orca_bot' : 'copy',
    'dispatch.targetLabel',
    () => run(render),
  )
  modes.options[0].disabled = !workspace
  modes.options[1].disabled = !workspace || !state.capabilities.canLaunchAgent
  modes.options[2].disabled = !workspace || !state.capabilities.canSendTerminal
  const agent = agentSelect()
  const terminals = select([], '', 'dispatch.terminalLabel', () => {})
  modal.append(
    group('form', field('dispatch.intentLabel', intent), note, field('dispatch.targetLabel', modes), options),
  )
  if (!workspace)
    modal.append(
      group(
        'line',
        label(t('dispatch.needWorkspace')),
        button(t('ws.bind'), () => picker(p), 'outline'),
      ),
    )
  async function render() {
    const mode = modes.value as Dispatch['mode']
    const submit = button(
      t(
        mode === 'orca_bot'
          ? 'dispatch.submitOrcaBot'
          : mode === 'launch'
            ? 'dispatch.submitLaunch'
            : mode === 'terminal'
              ? 'dispatch.submitTerminal'
              : 'dispatch.submitCopy',
      ),
      async () => {
        if (intent.value === 'custom' && !note.value.trim()) {
          note.focus()
          return
        }
        submit.disabled = true
        try {
          const result = await rpc('agent.dispatch', {
            projectId: p.id,
            mode,
            agent: agent.value as AgentKind,
            terminalId: terminals.value,
            intent: intent.value as TaskIntent,
            customNote: note.value,
            locale,
          })
          modal.close()
          if (result.mode === 'orca_bot') {
            await refreshBotState(p.id)
            poller.nudge()
            if (result.deduplicated) notice(t('dispatch.orcaBotDedupToast'))
            else if (
              result.ok &&
              (result.degradedReason === 'no_active_terminal' ||
                result.degradedReason === 'target_session_unavailable')
            ) {
              if (result.taskRunId) {
                botRecoveryPrompts.set(result.taskRunId, {
                  prompt: result.prompt,
                  intent: intent.value as TaskIntent,
                  degradedReason: result.degradedReason,
                })
              }
              openOrcaBotRecoveryModal({
                projectId: p.id,
                intent: intent.value as TaskIntent,
                prompt: result.prompt,
                taskRunId: result.taskRunId,
                inboxPath: result.inboxPath,
                degradedReason: result.degradedReason,
              })
            } else if (!result.ok) {
              await copyText(result.prompt, 'dispatch.orcaBotStoppedToast')
            } else {
              notice(t('dispatch.orcaBotSentToast'))
            }
          } else if (result.mode === 'copy')
            await copyText(
              result.prompt,
              result.degradedReason ? 'dispatch.degradedCopiedToast' : 'dispatch.copiedToast',
            )
          else if (result.mode === 'launch') notice(t('dispatch.launchedToast', { agent: agent.value }))
          else notice(t('dispatch.sentToast', { name: terminals.selectedOptions[0]?.text ?? result.terminalId ?? '' }))
        } finally {
          submit.disabled = false
        }
      },
      'filled',
    )
    options.replaceChildren()
    if (mode === 'orca_bot') options.append(label(t('dispatch.orcaBotNote'), 'muted'))
    if (mode === 'launch') options.append(field('ws.createAgentLabel', agent))
    if (mode === 'terminal') {
      const result = await rpc('workspace.listTerminals', { projectId: p.id }).catch(() => null)
      if (modes.value !== mode) return
      terminals.replaceChildren(
        ...(result?.terminals ?? []).map(
          (item, i) => new Option(item.title || t('dispatch.terminalFallback', { n: i + 1 }), item.id),
        ),
      )
      if (!terminals.length) {
        modes.value = 'copy'
        await render()
        options.prepend(label(t('dispatch.noTerminals')))
        return
      }
      options.append(field('dispatch.terminalLabel', terminals))
    }
    options.append(submit)
  }
  await render()
}
async function exportBom(id: string) {
  const result = await rpc('bom.syncToRepo', { projectId: id, locale })
  if (result.mode === 'written') return notice(t('bom.syncWrittenToast'))
  const saved = await frame.files
    ?.saveAs({ suggestedName: 'bom.csv', mimeType: 'text/csv', data: result.csv })
    .catch(() => null)
  if (saved?.status === 'saved') return notice(t('bom.syncSavedAsToast'))
  if (!saved) await copyText(result.csv, 'bom.syncCopiedToast')
}
function status(p: Project) {
  return group(
    'status ' + (p.archived_at ? 'gray' : ''),
    label('', 'statusDot'),
    label(t(p.archived_at ? 'status.archived' : 'status.active'), ''),
  )
}
function actions(p: Project) {
  return button(
    '···',
    () => {
      const modal = popup(p.title)
      modal.append(
        button(
          t('row.openWeb'),
          () => {
            modal.close()
            return projectWeb(p.id)
          },
          'option webBtn',
        ),
      )
      if (!writable()) return
      modal.append(
        button(
          t('action.rename'),
          () => {
            const form = popup(t('action.renameTitle'))
            const title = el('input', 'wide')
            title.value = p.title
            title.maxLength = 100
            title.minLength = 2
            form.append(
              title,
              button(
                t('action.renameSave'),
                async () => {
                  if (title.value.trim().length < 2) return title.focus()
                  apply(
                    await rpc('project.rename', {
                      id: p.id,
                      title: title.value.trim(),
                      previousTitle: p.title,
                    }),
                  )
                  form.close()
                  if (active === p.id) await open(p.id)
                },
                'filled',
              ),
            )
            title.select()
          },
          'option',
        ),
        button(
          t(p.archived_at ? 'action.unarchive' : 'action.archive'),
          async () => {
            apply(await rpc('project.setArchived', { id: p.id, archived: !p.archived_at }))
            modal.close()
            go(tab)
          },
          'option archive',
        ),
        button(
          t('action.moveToTrash'),
          async () => {
            const result = await rpc('project.moveToTrash', { id: p.id })
            modal.close()
            apply(result.snapshot)
            notice(
              t(result.unboundWorkspaceId ? 'trash.movedUnlinkedToast' : 'trash.movedToast', {
                title: p.title,
              }),
              () => restore(p, result.unboundWorkspaceId),
            )
          },
          'option danger moveTrash',
        ),
      )
    },
    'more',
    t('more'),
  )
}
async function restore(p: Project, relinkWorkspaceId?: string | null) {
  try {
    const next = await rpc('project.restore', { id: p.id, relinkWorkspaceId })
    apply(next)
    const relinked =
      relinkWorkspaceId && next.projects.some((v) => v.id === p.id && v.workspace === relinkWorkspaceId)
    notice(t(relinked ? 'trash.restoredRelinkedToast' : 'trash.restoredToast', { title: p.title }))
  } catch (error) {
    if (String(error).includes('pilot_capacity_limit')) notice(t('trash.quotaFullToast'))
    else throw error
  }
}
function confirmRemoval(p?: Project) {
  const n = state.projects.filter((row) => row.deleted_at).length
  const modal = popup(
    p ? t('trash.deleteDialogTitle', { title: p.title }) : t('trash.emptyDialogTitle', { n }),
  )
  modal.setAttribute('role', 'alertdialog')
  const confirm = button(
    t(p ? 'trash.deleteDialogConfirm' : 'trash.emptyDialogConfirm'),
    async () => {
      confirm.disabled = true
      try {
        if (p) {
          apply(await rpc('project.purge', { id: p.id, confirm: true }))
          notice(t('trash.deletedToast', { title: p.title }))
        } else {
          const { snapshot, purgedCount, failedCount } = await rpc('projects.emptyTrash', { confirm: true })
          apply(snapshot)
          notice(
            t(
              !failedCount
                ? 'trash.emptiedToast'
                : purgedCount
                  ? 'trash.partialFailToast'
                  : 'trash.emptyFailToast',
              { n: purgedCount || failedCount, failed: failedCount },
            ),
          )
        }
        modal.close()
      } catch {
        confirm.disabled = false
        modal.append(label(t('error'), 'warn'))
      }
    },
    'danger confirm',
  )
  modal.append(
    el('p', 'muted', t(p ? 'trash.deleteDialogDesc' : 'trash.emptyDialogDesc')),
    group(
      'line',
      button(t('action.cancel'), () => modal.close(), 'outline'),
      confirm,
    ),
  )
}
function trashDrawer(rows: Project[]) {
  const details = el('details', 'trash')
  details.open = !!query || !!document.querySelector('.trash[open]')
  details.append(el('summary', '', t('trash.groupTitle', { n: rows.length })))
  if (writable()) details.append(button(t('trash.emptyBtn'), () => confirmRemoval(), 'danger emptyTrash'))
  for (const p of rows) {
    const days = p.days_remaining ?? 0
    const row = group(
      'trashRow',
      group(
        'trashInfo',
        el('strong', 'truncate', p.title),
        label(days > 0 ? t('trash.daysLeft', { n: days }) : t('trash.expiringSoon')),
      ),
    )
    if (writable()) {
      const undo = button(t('trash.restore'), () => restore(p), 'outline')
      undo.disabled = days <= 0
      row.append(
        undo,
        button(t('trash.deleteForever'), () => confirmRemoval(p), 'danger deleteForever'),
      )
    }
    details.append(row)
  }
  return details
}
async function signIn() {
  if (waiting) return
  waiting = true
  resetLoginFlow()
  draw()
  try {
    flow = await rpc('auth.begin', undefined)
    if (state && state.auth.status !== 'authenticated') {
      state = {
        ...state,
        auth: {
          ...state.auth,
          status: 'signing_in',
          flowNotice: undefined,
          pollError: undefined,
        },
      }
    }
    const id = flow.flowId
    await external(flow.authorizeUrl)
    manualTimer = setTimeout(() => {
      manualTimer = undefined
      if (flow?.flowId === id) {
        manualOpen = true
        draw()
      }
    }, 20000)
  } finally {
    waiting = false
    draw()
  }
}
async function cancelSignIn() {
  resetLoginFlow()
  const next = await rpc('auth.cancelFlow', undefined)
  apply(next)
}
function loginBar() {
  const box = group('loginBar')
  const head = group('loginHead')
  const spinner = el('span', 'loginSpinner')
  spinner.setAttribute('aria-hidden', 'true')
  head.append(spinner, label(t('auth.waitingBrowser'), 'loginText'))
  const actions = group('loginActions')
  if (flow?.authorizeUrl) {
    const url = flow.authorizeUrl
    actions.append(button(t('auth.reopenBrowser'), () => external(url), 'outline loginReopenBtn'))
  }
  actions.append(button(t('auth.cancelSignIn'), () => cancelSignIn(), 'outline loginCancelBtn'))
  box.append(head, actions)
  if (flow) {
    const details = el('details', 'loginManual')
    details.open = manualOpen
    details.append(el('summary', '', t('auth.manualSummary')))
    const body = group('loginManualBody')
    const input = el('input', 'wide')
    input.type = 'password'
    input.autocomplete = 'off'
    input.value = pasteDraft
    input.placeholder = t('auth.fallbackPaste')
    input.setAttribute('aria-label', input.placeholder)
    input.oninput = () => {
      pasteDraft = input.value
    }
    const activeFlowId = flow.flowId
    body.append(
      label(input.placeholder, 'muted'),
      input,
      button(
        t('auth.finish'),
        async () => {
          const callbackUrl = input.value
          input.value = ''
          pasteDraft = ''
          if (!(await rpc('auth.completeManual', { callbackUrl, flowId: activeFlowId })))
            throw new Error()
          await pull(false)
        },
        'filled loginFinishBtn',
      ),
    )
    details.append(body)
    details.ontoggle = () => {
      if (details.open !== manualOpen) manualOpen = details.open
    }
    box.append(details)
  }
  return box
}
function menu() {
  const modal = popup(state.auth.email || t('topbar.signedInFallback'))
  modal.append(
    button(t('topbar.accountMenu.openWeb'), () => account(), 'option'),
    button(
      t('topbar.accountMenu.manageGrants'),
      () => external(profile.origin + '/oauth/grants'),
      'option',
    ),
    button(
      t('topbar.accountMenu.signOut'),
      async () => {
        apply(await rpc('auth.signOut', undefined))
        modal.close()
      },
      'option',
    ),
  )
}
function syncBadge(d?: Editor) {
  const sync = state.sync
  if (!signed()) return ''
  if (!writable()) return button(t('sync.readOnly'), signIn, 'warn badge')
  if (d?.conflict || sync.kind === 'conflict')
    return button(
      t('sync.conflict'),
      () => conflict(sync.kind === 'conflict' ? sync.id : active),
      'warn badge',
    )
  if (sync.kind === 'revoked') return button(t('auth.revoked'), () => account('&tab=connect'), 'warn badge')
  if (sync.kind === 'offline')
    return button(t('sync.offlinePending', { n: sync.pendingCount }), () => refreshNow(), 'warn badge')
  if (sync.kind === 'error') return button(t('sync.error'), () => refreshNow(), 'warn badge')
  if (sync.kind === 'syncing' || d?.saving) return label(t('sync.saving'), 'badge')
  if (!d) return ''
  const hasPendingOrRejected =
    d.dirtyFields.size > 0 ||
    d.uncorrectedRejectedKeys.size > 0 ||
    d.pendingReuseSync ||
    Boolean(d.base.pendingReuseDraft)
  return hasPendingOrRejected
    ? label(t('pending'), 'muted saved')
    : label(t('detail.saved'), 'muted saved done')
}
function languageSwitch() {
  const control = group('langSwitch')
  control.title = t('lang.switch')
  control.setAttribute('role', 'group')
  control.setAttribute('aria-label', control.title)
  for (const next of ['zh', 'en'] as const) {
    const b = button(
      next === 'zh' ? (translate(locale, 'wb.zh')) : 'EN',
      () => switchLocale(next),
      next === locale ? 'langBtn active' : 'langBtn',
      t(next === 'zh' ? 'lang.toZh' : 'lang.toEn'),
    )
    b.dataset.lang = next
    b.setAttribute('aria-pressed', String(next === locale))
    control.append(b)
  }
  return control
}
function backButton(fn: () => void) {
  const back = icon('back', t('detail.back'), fn, 'backBtn')
  back.append(label(t('detail.back'), ''))
  return back
}
function top() {
  const p = state.projects.find((v) => v.id === active)
  const spacer = el('i', 'spacer')
  if (p)
    return group(
      'top detailTop',
      backButton(() => go(tab)),
      status(p),
      syncBadge(current()),
      spacer,
      folder(p, true),
      actions(p),
      languageSwitch(),
    )
  if (!signed()) {
    const signing = isSigningIn()
    const login = button(
      '',
      signIn,
      'outline login',
      t(signing ? 'topbar.signingIn' : 'topbar.signIn'),
    )
    if (signing) login.append(label(t('topbar.signingIn'), 'truncate'))
    else login.append(label(t('topbar.signIn'), 'full'), label(t('topbar.signInShort'), 'short'))
    return group('top', el('strong', 'brand', 'ThingWeave Studio'), spacer, languageSwitch(), login)
  }
  const email = state.auth.email || t('topbar.signedInFallback')
  const user = button('', menu, 'account', email)
  user.append(label(email, 'truncate'), svgIcon('chevronDown'))
  const head = group(
    'top',
    user,
    syncBadge(),
    spacer,
    languageSwitch(),
    icon('refresh', t('topbar.refresh'), () => refreshNow()),
  )
  if (writable() && !creating) {
    const add = icon(
      'plus',
      t('add'),
      () => {
        leaveWorkbench(active)
        active = ''
        creating = true
        manual = new Set()
        draw()
      },
      tab === 'quick' ? '' : 'filled',
    )
    add.append(label(t('topbar.newProject'), 'wideOnly'))
    head.append(add)
  }
  return head
}
function closeWorkbenchRelationModalState(projectId: string) {
  if (!projectId) return
  const prevWb = workbenchStates.get(projectId)
  if (prevWb?.relationModalOpen) {
    workbenchStates.set(projectId, closeRelationModal(prevWb))
  }
}
function closeWorkbenchGroupModalState(projectId: string) {
  if (!projectId) return
  const prevWb = workbenchStates.get(projectId)
  if (prevWb?.groupModalOpen) {
    workbenchStates.set(projectId, closeGroupModal(prevWb))
  }
}
function go(next: typeof tab) {
  if (next === 'community' && !canBrowseCommunity()) next = signed() ? 'all' : 'quick'
  openRun++
  collapseCleanBomEdit(current())
  leaveWorkbench(active)
  closeWorkbenchRelationModalState(active)
  closeWorkbenchGroupModalState(active)
  destroyRelationDialog()
  destroyGroupDialog()
  active = ''
  creating = false
  tab = next
  query = ''
  searching = false
  if (next === 'community' && !communityLoaded && !communityLoading) {
    void loadCommunityCatalog(communityQuery)
  }
  draw()
  root.scrollTop = 0
}
function toolbar() {
  const nav = group('nav')
  const items: (readonly ['all' | 'linked' | 'quick' | 'community', Key])[] = [
    ['all', 'nav.all'],
    ['linked', 'nav.hasWorkspace'],
    ['quick', 'nav.quickEstimate'],
  ]
  if (canBrowseCommunity()) items.push(['community', 'nav.community'])
  for (const [id, k] of items) {
    const b = button(t(k), () => go(id), tab === id ? 'selected' : '')
    if ((id === 'all' || id === 'linked') && signed())
      b.append(
        label(
          String(visibleProjects(state, id === 'linked', '').filter((p) => !p.deleted_at).length),
          'count',
        ),
      )
    b.setAttribute('aria-pressed', String(tab === id))
    nav.append(b)
  }
  const bar = group('toolbar', nav)
  if (signed() && (tab === 'all' || tab === 'linked')) {
    const input = el('input')
    input.placeholder = t('search.placeholder')
    input.id = 'search'
    input.setAttribute('aria-label', t('search'))
    input.value = query
    input.oninput = () => {
      query = input.value
      root.querySelector('.list')?.replaceWith(list())
    }
    input.onblur = () => {
      if (!input.value && searching) {
        searching = false
        draw()
      }
    }
    input.onkeydown = (e) => {
      if (e.key === 'Escape') {
        query = ''
        searching = false
        draw()
      }
    }
    bar.append(
      icon('search', t('search'), focusSearch, 'narrow'),
      group(
        'search ' + (searching ? 'expanded' : ''),
        input,
        icon('close', t('search.clear'), () => {
          query = ''
          searching = false
          draw()
        }),
        label(/Mac/.test(navigator.platform) ? '⌘F' : 'Ctrl+F', 'hint'),
      ),
    )
  }
  return bar
}
function focusSearch() {
  searching = true
  draw()
  const input = document.querySelector<HTMLInputElement>('#search')
  input?.focus()
  input?.select()
}
function projectRow(p: Project) {
  const meta = [
    countryName(p.shipping_country),
    p.budget ? money(p.budget.amount, p.budget.currency) : '',
    p.solderless_hint ? t('kit') : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const enter = () => open(p.id)
  const title = button(p.title, enter, 'rowTitle truncate', t('row.openAria', { title: p.title }))
  const cue = label(t('row.openDetail'), 'openCue')
  const chevron = label('', 'rowChevron')
  chevron.append(svgIcon('chevronRight'))
  for (const hint of [cue, chevron]) hint.setAttribute('aria-hidden', 'true')
  const row = group(
    'row',
    group(
      'projMain',
      group('projTitleLine', title, cue),
      group('meta', status(p), label(meta, 'metaText truncate')),
    ),
    label(age(p.updated_at), 'muted time'),
    group('actions', folder(p), actions(p), chevron),
  )
  if (p.id === state.focusedLinkedProjectId) row.classList.add('focused')
  row.onclick = () => run(enter)
  return row
}
function list() {
  const body = group('list')
  if (!signed())
    return group('empty', label(t('empty.signedOutTitle')), button(t('topbar.signIn'), signIn, 'filled'))
  const rows = visibleProjects(state, tab === 'linked', '').filter((p) =>
    [p.title, p.keywords, p.shipping_country, countryName(p.shipping_country)]
      .join(' ')
      .toLowerCase()
      .includes(query.toLowerCase().trim()),
  )
  const focus = rows.find((p) => p.id === state.focusedLinkedProjectId && !p.deleted_at)
  if (focus && !query) body.append(followBar(focus, false))
  const activeRows = rows.filter((p) => !p.deleted_at && !p.archived_at)
  activeRows.sort((a, b) => Number(b === focus) - Number(a === focus))
  for (const p of activeRows) body.append(projectRow(p))
  const archived = rows.filter((p) => !p.deleted_at && p.archived_at)
  if (archived.length) {
    const details = el('details')
    details.open = !!query || tab === 'linked'
    details.append(
      el('summary', '', t('status.groupArchived', { n: archived.length })),
      ...archived.map(projectRow),
    )
    body.append(details)
  }
  const trash = rows.filter((p) => p.deleted_at)
  if (trash.length) body.append(trashDrawer(trash))
  if (!rows.length) {
    const linked = tab === 'linked'
    body.append(
      group(
        'empty',
        el(
          'strong',
          '',
          query
            ? t('empty.noMatch', { q: query })
            : t(linked ? 'empty.noWorkspaceTitle' : 'empty.noProjectsTitle'),
        ),
        label(query ? '' : t(linked ? 'empty.noWorkspaceDesc' : 'empty.noProjectsDesc')),
      ),
    )
    if (!linked && !query && writable()) body.append(exampleBar(true))
  }
  return body
}
function exampleFields(ex: (typeof examples)[number], lang: Locale): Fields {
  return {
    title: ex.title[lang],
    purpose: ex.purpose[lang],
    country: ex.country,
    budget: ex.budget,
    qty: 1,
    solderless: ex.solderless,
    materials: lang === 'zh' ? ex.materials.replace(/^Name, Qty\n/, '名称, 数量\n') : ex.materials,
  }
}
function translateExample(fields: Fields, next: Locale) {
  const example = examples.find((ex) => {
    const source = exampleFields(ex, locale)
    return (Object.keys(source) as (keyof Fields)[]).every(
      (k) => JSON.stringify(source[k]) === JSON.stringify(fields[k]),
    )
  })
  return example ? exampleFields(example, next) : fields
}
let pendingLocale: Locale | undefined,
  localeRun = 0
async function switchLocale(next: Locale) {
  if (pendingLocale === next || (!pendingLocale && locale === next && state.savedLocale === next)) return
  if (creating) fresh = translateExample(fresh, next)
  const d = current()
  const quickView = !active && !creating && tab === 'quick'
  const shouldRerun = quickView && (busy || !!result)
  if (quickView) quick = translateExample(quick, next)
  if (shouldRerun) {
    if (busy) quickRun++
    busy = true
    result = undefined
  }
  const expectedQuick = quickRun
  const ticket = ++localeRun
  pendingLocale = next
  for (const [id, wb] of workbenchStates) {
    bumpAskSeq(id)
    const updated = exitMultiSelect(wb)
    delete updated.question
    delete updated.importError
    delete updated.groupModalError
    for (const field of ['previewJsonOverride','customJsonOverride'] as const) {
      const preview = updated[field]
      if (preview) Object.assign(preview, parseSystemModelJson(preview.rawText ?? preview.formattedJson, preview.fileName, next))
    }
    workbenchStates.set(id, updated)
  }
  locale = setDocumentLocale(next)
  draw()
  try {
    const snapshot = await rpc('locale.set', { locale: next })
    if (ticket !== localeRun) return
    apply(snapshot)
  } catch (error) {
    if (ticket !== localeRun) return
    throw error
  } finally {
    if (ticket === localeRun) pendingLocale = undefined
    if (shouldRerun && quickRun === expectedQuick) busy = false
  }
  if (d && !d.saving && d === current() && state.sync.kind !== 'offline') {
    const cloud = await rpc('project.get', { id: active, locale })
    if (!d.saving && d === current() && ticket === localeRun) {
      merge(d, cloud)
      draw()
    }
  } else if (shouldRerun && quickRun === expectedQuick && !active && !creating && tab === 'quick')
    await estimate()
}
function exampleBar(create: boolean) {
  const chips = group('chips')
  examples.forEach((ex) =>
    chips.append(
      button(
        ex.title[locale],
        () => {
          const fields = exampleFields(ex, locale)
          if (create) {
            fresh = fields
            manual = new Set()
            creating = true
            draw()
          } else {
            quick = fields
            return estimate()
          }
        },
        'outline',
      ),
    ),
  )
  return group('block', label(t(create ? 'new.examplesHeading' : 'guest.examples')), chips)
}
function select(values: [string, string][], value: string, key: Key, fn: (s: string) => void) {
  const node = el('select')
  node.setAttribute('aria-label', t(key))
  for (const [v, text] of values) node.add(new Option(text, v))
  node.value = value
  node.onchange = () => fn(node.value)
  return node
}
function conditions(f: Fields, d?: Editor) {
  const area = el('fieldset', 'chips')
  area.disabled = !!d && !writable()
  const currency = f.budget?.currency ?? countryCurrency(f.country)
  function changed(k: keyof Fields) {
    if (d) {
      d.manualOverrides.add(k)
      mark(d, k)
    } else if (creating) manual.add(k)
    else invalidate()
  }
  const ship = select(
    [
      ['', t('detail.countryUnset')],
      ...countries.map((c) => [c.code, countryName(c.code)] as [string, string]),
    ],
    f.country,
    'detail.country',
    (v) => {
      f.country = v
      changed('country')
      area.replaceWith(conditions(f, d))
    },
  )
  const amount = el('input')
  amount.type = 'number'
  amount.min = '0'
  amount.placeholder = t('detail.budget')
  amount.value = f.budget ? String(f.budget.amount) : ''
  amount.setAttribute('aria-label', t('detail.budget'))
  const unit = select(
    Object.keys(currencyLabels).map((c) => [c, locale === 'zh' ? currencyLabels[c] : c]),
    currency,
    'currency',
    (v) => {
      if (amount.value) {
        f.budget = { amount: Number(amount.value), currency: v }
        changed('budget')
      }
    },
  )
  amount.oninput = () => {
    f.budget = amount.value ? { amount: Number(amount.value), currency: unit.value } : null
    changed('budget')
  }
  const qty = el('input')
  qty.type = 'number'
  qty.min = '1'
  qty.max = '1000'
  qty.value = String(f.qty ?? '')
  qty.setAttribute('aria-label', t('detail.qty'))
  qty.oninput = () => {
    f.qty = qty.value ? Number(qty.value) : null
    changed('qty')
  }
  const check = el('input')
  check.type = 'checkbox'
  check.checked = f.solderless
  check.onchange = () => {
    f.solderless = check.checked
    changed('solderless')
  }
  const solder = el('label', 'chip')
  solder.append(check, t('detail.solderless'))
  area.append(
    group('chip', label(t('detail.country')), ship),
    group('chip', amount, unit),
    group('chip', label(t('detail.qty')), qty),
    solder,
  )
  if (d) for (const control of [amount, qty]) control.onblur = () => run(() => save(d))
  return area
}
function textField(f: Fields, k: 'title' | 'purpose' | 'materials', d?: Editor) {
  const input = el('textarea', k)
  input.value = f[k]
  input.readOnly = !!d && !writable()
  input.rows = k === 'title' ? 1 : k === 'purpose' ? 3 : 5
  input.placeholder = t(
    k === 'title'
      ? 'new.titlePlaceholder'
      : k === 'purpose'
        ? creating
          ? 'new.descPlaceholder'
          : 'detail.reqPlaceholder'
        : 'guest.paste',
  )
  input.setAttribute('aria-label', k === 'title' ? t('detail.titleAria') : input.placeholder)
  if (k === 'title') {
    input.maxLength = 100
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault()
        input.blur()
      }
    }
  }
  if (k === 'purpose') input.maxLength = 4000
  input.oninput = (e) => {
    f[k] = input.value
    if ((e as InputEvent).isComposing) {
      if (d) {
        clearTimeout(d.timer)
        if (k === 'materials') {
          if (d.fields.materials !== effectiveFieldValue(d.base, 'materials')) {
            d.dirtyFields.add(k)
            d.discardedRejectedKeys.delete(k)
          } else if (!d.saving) d.dirtyFields.delete(k)
          syncBomControls(d)
        } else {
          d.dirtyFields.add(k)
          d.discardedRejectedKeys.delete(k)
          d.uncorrectedRejectedKeys.delete(k)
          syncBomControls(d)
        }
      }
      return
    }
    if (k === 'purpose') {
      infer(f, d?.manualOverrides ?? manual)
      root.querySelector('fieldset')?.replaceWith(conditions(f, d))
    }
    if (d) {
      mark(d, k)
    } else if (!creating) invalidate()
  }
  if (d) {
    input.addEventListener('compositionend', () => {
      f[k] = input.value
      if (k === 'purpose') {
        infer(f, d.manualOverrides ?? manual)
        root.querySelector('fieldset')?.replaceWith(conditions(f, d))
      }
      mark(d, k)
      syncBomControls(d)
    })
  }
  if (d && k !== 'materials') input.onblur = () => run(() => save(d))
  return input
}
function invalidate() {
  quickRun++
  busy = false
  result = undefined
  root.querySelector('.results')?.remove()
  const submit = root.querySelector<HTMLButtonElement>('.estimate')
  if (submit) {
    submit.disabled = false
    submit.textContent = t('guest.runEstimate')
    submit.classList.add('filled')
  }
}
async function estimate() {
  const id = ++quickRun
  busy = true
  result = undefined
  draw()
  try {
    const response = await rpc('estimate.runQuick', draft(quick))
    if (id === quickRun) result = response
  } catch (error) {
    if (id === quickRun) throw error
  } finally {
    if (id === quickRun) {
      busy = false
      draw()
    }
  }
}
function summary(r: Check, f: Fields, botRun?: BotRunState | null) {
  const currency = f.budget?.currency ?? countryCurrency(f.country)
  const box = group('summary')
  const issues = r.electrical.map((code) =>
    t(
      (
        {
          power_supply: 'check.power_supply',
          logic_level: 'check.logic_level',
          bus_and_pins: 'check.bus_and_pins',
          rf_and_special: 'check.rf_and_special',
        } as Record<string, Key>
      )[code] ?? 'check.more',
    ),
  )
  if (r.systemCompat?.issues.length) issues.push(...r.systemCompat.issues)
  if (r.solderless) issues.push(t('detail.checkSolderlessFail', { n: r.solderless }))
  if (r.missing.length)
    issues.push(t('check.missing', { list: r.missing.join(locale === 'zh' ? '、' : ', ') }))
  if (f.budget && r.usd != null && r.usd > referenceUsd(f.budget.amount, f.budget.currency))
    issues.push(
      t('reflow.overBudget', {
        actual: money(r.usd, f.budget.currency, true),
        budget: money(f.budget.amount, f.budget.currency),
      }),
    )
  if (r.unpriced) issues.push(t('check.price', { n: r.unpriced }))
  const ok = group('checks')
  if (r.checked) ok.append(label('✓ ' + t('detail.checkElectricalOk'), 'success'))
  if (r.solderlessChecked) ok.append(label('✓ ' + t('detail.checkSolderlessOk'), 'success'))
  if (r.total) ok.append(label(t('detail.checkKitSlots', { covered: r.covered, total: r.total })))
  box.append(ok)
  if (issues.length) {
    const ul = el('ul')
    for (const issue of issues) ul.append(el('li', '', issue))
    box.append(el('strong', 'warn', t('guest.issues', { n: ul.children.length })), ul)
  }
  if (r.usd == null) {
    box.append(group('price', el('strong', '', t('check.noPrice')), label(t('check.none'))))
  } else {
    const scope =
      (r.subtotal ? t('check.subtotal') + ' · ' : '') +
      t(r.landed ? 'detail.priceVerified' : 'detail.priceReferenceOnly')
    box.append(group('price', el('strong', '', money(r.usd, currency, true)), label(scope)))
    if (r.savings != null && r.savings > 0) {
      box.append(label(t('detail.savingsProof', { amount: money(r.savings, currency, true) }), 'success'))
      if (r.sample)
        box.append(group('sample', el('strong', '', t('guest.samplePreview')), label(t('guest.sample'))))
    }
  }
  if ((r.selfProvidedCount ?? 0) > 0) {
    box.append(label(t('check.selfProvidedSummary', { n: r.selfProvidedCount! }), 'muted selfProvidedNote'))
  }
  const pendingProposal =
    botRun?.proposal && ['pending_confirm', 'conflict', 'failed'].includes(botRun.proposal.status)
      ? botRun.proposal
      : null
  r.lines.forEach((line, index) => {
    const name = group('partName', label(line.name, 'name'))
    if (line.sku && !line.name.includes(line.sku)) name.append(label(line.sku, 'partSku'))
    const sopItem = matchItemProgress(botRun?.items, line.name, line.sku, index)
    const hasPendingChange = Boolean(
      pendingProposal?.changes.some(
        (c) =>
          (sopItem && c.lineKey === sopItem.lineKey) ||
          c.before?.name === line.name ||
          c.after?.name === line.name ||
          (line.sku && (c.before?.sku === line.sku || c.after?.sku === line.sku)),
      ),
    )
    let amount: HTMLElement
    if (typeof line.price === 'number') {
      amount = label(money(line.price, currency, true), 'amount')
    } else if (line.selfProvided) {
      amount = label(t('check.selfProvided'), 'muted amount')
    } else if (line.price === 'estimated') {
      amount = label(t('check.priced'), 'muted amount')
    } else if (line.referenceUnitUsd != null) {
      const refMoney = money(line.referenceUnitUsd, line.referenceCurrency ?? 'USD', true)
      const refText =
        (line.referencePackSize ?? 1) > 1
          ? t('check.pendingWithPackRef', { amount: refMoney, pack: line.referencePackSize! })
          : line.quantity > 1
            ? t('check.pendingWithUnitRef', { amount: refMoney })
            : t('check.pendingWithRef', { amount: refMoney })
      amount = label(refText, 'warn amount')
      amount.title = t('check.refTooltip')
    } else {
      amount = label(t('check.pending'), 'warn amount')
    }
    const part = group(
      hasPendingChange ? 'part partPendingChange' : 'part',
      name,
      label('×' + line.quantity),
      amount,
    )
    if (hasPendingChange) name.append(label(t('proposal.pendingBadge'), 'badge'))
    if (line.advice) name.append(label(line.advice, 'warn'))
    else if (line.match) name.append(label(t('detail.match'), 'success'))
    if (sopItem && botRun) {
      name.append(
        renderItemSopProgress(sopItem, locale, (item) => {
          void retryBotItem(botRun, item)
        }),
      )
    }
    box.append(part)
  })
  return box
}
function calculator() {
  const submit = button(
    t(busy ? 'refresh' : 'guest.runEstimate'),
    estimate,
    'estimate ' + (result ? 'outline' : 'filled'),
  )
  submit.disabled = busy
  const page = group(
    'content',
    exampleBar(false),
    group(
      'block',
      el('strong', '', t('guest.paste')),
      textField(quick, 'materials'),
      conditions(quick),
      submit,
    ),
  )
  if (result) {
    const results = group('block results', summary(result, quick))
    if (!signed())
      results.append(label(t('guest.unlockHint')), button(t('guest.unlockBtn'), signIn, 'filled'))
    else if (writable())
      results.append(
        button(
          t('saveQuick'),
          async () => {
            const detail =
              state.guest && JSON.stringify(state.guest.fields) === JSON.stringify(quick)
                ? await rpc('estimate.claimDraft', undefined)
                : await rpc(
                    'project.create',
                    draft({ ...quick, title: quick.title || quick.materials.split('\n')[0].slice(0, 100) }),
                  )
            await pull(true)
            show(detail)
          },
          'filled',
        ),
      )
    page.append(results)
  }
  return page
}
async function loadCommunityCatalog(q: string) {
  const seq = ++communitySearchSeq
  communityLoading = true
  communityError = null
  draw()
  try {
    const res = await rpc('community.search', { query: q.trim() })
    if (seq !== communitySearchSeq) return
    communityLoaded = true
    if (!res.ok) {
      communityItems = []
      communityError = res.error
    } else {
      communityItems = res.solutions
      communityError = null
    }
  } catch {
    if (seq !== communitySearchSeq) return
    communityLoaded = true
    communityItems = []
    communityError = 'unavailable'
  } finally {
    if (seq === communitySearchSeq) {
      communityLoading = false
      draw()
    }
  }
}
async function reuseCommunitySolution(item: CommunityPublicSolution) {
  if (!signed()) {
    await signIn()
    return
  }
  if (!writable()) {
    notice(t('community.reuseWriteScope'))
    return
  }
  if (communityReusingSlug) return
  communityReusingSlug = item.slug
  draw()
  try {
    const title = (locale === 'zh' ? item.title_zh || item.title_en : item.title_en || item.title_zh).trim()
    const summaryText = (
      locale === 'zh' ? item.summary_zh || item.summary_en : item.summary_en || item.summary_zh
    ).trim()
    const res = await rpc('community.reuse', {
      slug: item.slug,
      revision: item.revision,
      title,
      summary: summaryText,
      defaultCountry: item.default_country,
      bomItems: item.bom_items,
      locale,
      requestKey: key(),
    })
    if (!res.ok) {
      if (res.error === 'revision_changed') {
        notice(
          t('community.reuseRevisionChanged', {
            requested: res.requestedRevision,
            current: res.currentRevision,
          }),
        )
      } else {
        notice(
          t(
            res.error === 'missing_project_write_scope'
              ? 'community.reuseWriteScope'
              : res.error === 'empty_bom'
                ? 'community.reuseEmptyBom'
                : res.error === 'not_found' || res.error === 'unavailable'
                  ? 'community.reuseUnavailable'
                  : 'community.reuseFailed',
          ),
        )
      }
      return
    }
    show(res.detail, Boolean(res.bomPendingSync))
    await pull(!res.bomPendingSync).catch(() => {})
    const refreshedEditor = editors.get(res.detail.id)
    const latestDetail = refreshedEditor?.base ?? res.detail
    const refreshedRow = state.projects.find((p) => p.id === latestDetail.id)
    const stillPendingBom = Boolean(
      res.bomPendingSync && (refreshedEditor?.pendingReuseSync || refreshedRow?.pending),
    )
    if (!stillPendingBom && !latestDetail.rejectedReuseDraft) {
      saveReceipts.set(latestDetail.id, {
        revision: latestDetail.revision,
        snapshotSeq: latestDetail.seq,
        workbenchRevision:
          latestDetail.workbench &&
          typeof latestDetail.workbench === 'object' &&
          'workbench_revision' in latestDetail.workbench &&
          typeof (latestDetail.workbench as { workbench_revision?: unknown }).workbench_revision === 'number'
            ? (latestDetail.workbench as { workbench_revision: number }).workbench_revision
            : undefined,
        savedAt: Date.now(),
      })
    }
    const lineageUnpersisted = latestDetail.sourceLineage
      ? latestDetail.sourceLineage.persistence === 'local_unpersisted'
      : res.lineagePersisted === false
    const isReuseConflict = state.sync.kind === 'conflict' && state.sync.id === latestDetail.id
    notice(
      t(
        isReuseConflict
          ? 'sync.conflict'
          : latestDetail.rejectedReuseDraft
            ? 'sync.error'
            : stillPendingBom
              ? 'community.reusePendingSync'
              : lineageUnpersisted
                ? 'community.reuseSuccessUnpersisted'
                : 'community.reuseSuccess',
        {
          slug: res.sourceSlug,
          rev: res.sourceRevision,
        },
      ),
    )
  } finally {
    communityReusingSlug = ''
    draw()
  }
}
function formatCommunityBomLine(b: CommunityBomItem) {
  const partName = (locale === 'zh' ? b.name_zh || b.name_en : b.name_en || b.name_zh).trim() || b.role
  const sku = b.mpn ? ` (${b.mpn})` : ''
  const opt = b.required === false ? ` [${t('community.optionalTag')}]` : ''
  const notes = b.notes?.trim() ? ` — ${b.notes.trim()}` : ''
  return `${partName}${sku} ×${b.qty}${opt}${notes}`
}
function renderSourceLineageBadge(detail: Detail): HTMLElement | null {
  const lineage = detail.sourceLineage
  if (!lineage?.slug || !lineage?.revision) return null
  const rev = lineage.revision_label || lineage.revision
  const unpersisted = lineage.persistence === 'local_unpersisted'
  const badge = label(
    t(unpersisted ? 'community.sourceLineageUnpersisted' : 'community.sourceLineage', {
      slug: lineage.slug,
      rev,
    }),
    unpersisted ? 'sourceLineageBadge is-unpersisted' : 'sourceLineageBadge',
  )
  badge.dataset.sourceLineage = `${lineage.slug}@${lineage.revision}`
  badge.dataset.sourceSlug = lineage.slug
  badge.dataset.sourceRevision = lineage.revision
  badge.dataset.lineagePersistence = unpersisted ? 'local_unpersisted' : 'cloud'
  return badge
}
function workbenchExtensionsOf(
  detail: Detail,
  cloud?: { extensions?: Record<string, unknown> },
): Record<string, unknown> | undefined {
  const base = cloud?.extensions
  if (!detail.sourceLineage) return base
  if (base && typeof base === 'object' && 'community_source' in base) return base
  const { slug, revision, revision_label, reused_at } = detail.sourceLineage
  return {
    ...(base ?? {}),
    community_source: {
      slug,
      revision,
      ...(revision_label ? { revision_label } : {}),
      ...(reused_at ? { reused_at } : {}),
    },
  }
}
function communityView() {
  const view = group(
    'content communityView',
    group(
      'communityHead',
      el('strong', 'communityTitle', t('community.title')),
      el('p', 'muted communitySubtitle', t('community.subtitle')),
    ),
  )
  const searchInput = el('input', 'communitySearchInput')
  searchInput.type = 'search'
  searchInput.value = communityQuery
  searchInput.placeholder = t('community.searchPlaceholder')
  searchInput.setAttribute('aria-label', t('community.searchPlaceholder'))
  searchInput.oninput = () => {
    communityQuery = searchInput.value
  }
  searchInput.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      run(() => loadCommunityCatalog(communityQuery))
    }
  }
  const searchBtn = button(
    t('community.searchBtn'),
    () => loadCommunityCatalog(communityQuery),
    'filled communitySearchBtn',
  )
  searchBtn.disabled = communityLoading
  view.append(group('communitySearchBar', searchInput, searchBtn))

  if (communityLoading) {
    view.append(label(t('community.loading'), 'muted communityStatus'))
    return view
  }
  if (communityError) {
    const errKey: Key =
      communityError === 'rate_limited'
        ? 'community.rateLimited'
        : communityError === 'invalid_query'
          ? 'community.invalidQuery'
          : 'community.unavailable'
    const errActions = group(
      'line',
      button(t('community.retryBtn'), () => loadCommunityCatalog(communityQuery), 'outline'),
    )
    if (canBrowseCommunity()) {
      errActions.append(
        button(
          t('community.openWebHandoff'),
          () => {
            if (canBrowseCommunity()) external(profile.origin + '/solutions?lang=' + locale)
          },
          'outline',
        ),
      )
    }
    view.append(group('communityDegraded', el('p', 'warn', t(errKey)), errActions))
    return view
  }
  if (!communityItems.length) {
    view.append(
      group(
        'empty',
        label(t('community.empty')),
        button(t('community.retryBtn'), () => loadCommunityCatalog(communityQuery), 'outline'),
      ),
    )
    return view
  }
  const listBox = group('communityList')
  for (const item of communityItems) {
    const revLabel = item.revision_label || item.revision
    const verified = Boolean(item.evidence_status?.physical_test_performed)
    const itemTitle = (locale === 'zh' ? item.title_zh || item.title_en : item.title_en || item.title_zh).trim()
    const itemSummary = (
      locale === 'zh' ? item.summary_zh || item.summary_en : item.summary_en || item.summary_zh
    ).trim()
    const card = group(
      'communityCard',
      group(
        'communityCardHead',
        el('strong', 'communityCardTitle', itemTitle),
        label(t(verified ? 'community.verifiedBench' : 'community.pendingBench'), verified ? 'badge success' : 'badge'),
      ),
      el('p', 'muted communityCardSummary', itemSummary),
      group(
        'communityMeta',
        label(`${t('community.sourceId')}: ${item.slug}`, 'communityMetaChip'),
        label(`${t('community.version')}: ${revLabel}`, 'communityMetaChip'),
        label(`${t('community.author')}: ${item.author_display_name}`, 'communityMetaChip'),
        label(`${t('community.license')}: ${item.license_spdx || item.license_policy || '—'}`, 'communityMetaChip'),
        label(t('community.partsCount', { n: item.bom_items.length }), 'communityMetaChip'),
      ),
    )
    card.dataset.slug = item.slug
    card.dataset.revision = item.revision

    if (item.bom_items.length) {
      const bomDetails = el('details', 'communityBom')
      bomDetails.append(el('summary', '', t('community.bomPreview', { n: item.bom_items.length })))
      const ul = el('ul', 'communityBomList')
      for (const b of item.bom_items) {
        const li = el('li', '', formatCommunityBomLine(b))
        if (b.required === false) li.dataset.bomRequired = 'false'
        ul.append(li)
      }
      bomDetails.append(ul)
      card.append(bomDetails)
    }

    const actionsRow = group('communityCardActions')
    if (!signed()) {
      actionsRow.append(
        label(t('community.reuseSignInHint'), 'muted'),
        button(t('topbar.signIn'), signIn, 'filled'),
      )
    } else {
      const reusing = communityReusingSlug === item.slug
      const reuseBtn = button(
        t(reusing ? 'community.reusingBtn' : 'community.reuseBtn'),
        () => reuseCommunitySolution(item),
        'filled communityReuseBtn',
      )
      reuseBtn.dataset.action = 'reuse-community'
      reuseBtn.dataset.slug = item.slug
      reuseBtn.disabled = Boolean(communityReusingSlug)
      actionsRow.append(reuseBtn)
    }
    card.append(actionsRow)
    listBox.append(card)
  }
  view.append(listBox)
  return view
}
function publishStateLabel(s: CommunityPublishState | 'checking' | 'unknown'): Key {
  if (s === 'checking') return 'publish.stateChecking'
  if (s === 'unknown') return 'publish.stateUnknown'
  if (s === 'pending_public_review') return 'publish.statePending'
  if (s === 'published') return 'publish.statePublished'
  if (s === 'withdrawn') return 'publish.stateWithdrawn'
  return 'publish.statePrivate'
}
function openPublishDrawer(detail: Detail) {
  const modal = popup(t('publish.drawerTitle'))
  modal.classList.add('publishDialog')
  modal.dataset.publishDialog = 'true'
  const body = group('publishBody')
  modal.append(body)

  let status: CommunityPublishStatusResult | null = publishStatuses.get(detail.id) ?? null
  let loading = true
  let submitting = false
  let withdrawingRev: string | null = null
  let feedback: { tone: 'success' | 'warn'; text: string } | null = null
  let licensePolicy: CommunityPublicLicensePolicy = 'cc_by_4_0'
  let attributionMode: 'anonymous' | 'named' = 'anonymous'
  let authorDisplayName = ''
  let consentPublic = false
  let consentLicense = false
  let consentUnverified = false
  let consentedIdentity: string | null = null
  let statusSeq = 0

  const webDrawerUrl = () => account('&tab=work&project=' + encodeURIComponent(detail.id))
  const activeCandidate = () => (status && status.ok ? status.candidates[0] : undefined)
  const candidateIdentity = (cand: CommunityCandidateSummary | undefined) => {
    const sha = cand?.projection_sha256?.trim() ?? ''
    return cand && sha ? `${cand.solution_id}@${cand.revision}#${sha}` : null
  }
  const authoritativeProjection = (
    cand: CommunityCandidateSummary | undefined,
  ): CommunityCandidateProjectionPreview | null => {
    if (!cand || !cand.projection_sha256?.trim()) return null
    const proj = cand.sanitized_projection ?? cand.public_projection ?? cand.projection ?? null
    if (!proj || typeof proj !== 'object') return null
    if (proj.projection_sha256 && proj.projection_sha256 !== cand.projection_sha256) return null
    const hasTitle = Boolean((proj.title_zh || proj.title_en || '').trim())
    const hasSummary = Boolean((proj.summary_zh || proj.summary_en || '').trim())
    const hasBom = Array.isArray(proj.bom_items) && proj.bom_items.length > 0
    if (!hasTitle && !hasSummary && !hasBom) return null
    return proj
  }
  const isCandidateSubmittable = (cand: CommunityCandidateSummary | undefined) =>
    Boolean(
      cand &&
        cand.public_projection_eligible &&
        cand.community_publish_state !== 'pending_public_review' &&
        cand.community_publish_state !== 'published' &&
        authoritativeProjection(cand),
    )
  function clearConsents() {
    consentPublic = false
    consentLicense = false
    consentUnverified = false
    consentedIdentity = null
  }

  async function refreshStatus() {
    const seq = ++statusSeq
    const prevIdentity = candidateIdentity(activeCandidate())
    loading = true
    renderDrawer()
    try {
      const res = await rpc('community.publishStatus', { projectId: detail.id })
      if (seq !== statusSeq) return
      status = res
      publishStatuses.set(detail.id, res)
      const nextIdentity = candidateIdentity(activeCandidate())
      if (!res.ok || !nextIdentity || nextIdentity !== prevIdentity) {
        clearConsents()
      }
    } catch {
      if (seq !== statusSeq) return
      status = { ok: false, error: 'unavailable' }
      clearConsents()
    } finally {
      if (seq === statusSeq) {
        loading = false
        renderDrawer()
      }
    }
  }

  async function handleSubmit() {
    const cand = activeCandidate()
    const identity = candidateIdentity(cand)
    if (!cand || !isCandidateSubmittable(cand) || submitting) return
    if (!identity || consentedIdentity !== identity || !consentPublic || !consentLicense || !consentUnverified) {
      clearConsents()
      feedback = { tone: 'warn', text: t('publish.errConsent') }
      renderDrawer()
      return
    }
    if (attributionMode === 'named' && !authorDisplayName.trim()) {
      feedback = { tone: 'warn', text: t('publish.errAuthor') }
      renderDrawer()
      return
    }
    submitting = true
    feedback = null
    renderDrawer()
    try {
      const res = await rpc('community.publishRequest', {
        projectId: detail.id,
        solutionId: cand.solution_id,
        revision: cand.revision,
        reviewedProjectionSha256: cand.projection_sha256,
        licensePolicy,
        explicitPublicConsent: true,
        licenseAcknowledged: true,
        unverifiedNoticeAcknowledged: true,
        ...(attributionMode === 'anonymous'
          ? { anonymous: true }
          : { authorDisplayName: authorDisplayName.trim() }),
      })
      if (!res.ok) {
        if (res.error === 'projection_changed') {
          clearConsents()
          feedback = { tone: 'warn', text: t('publish.errProjection') }
          await refreshStatus()
          return
        }
        const keyMap: Record<string, Key> = {
          consent_required: 'publish.errConsent',
          license_not_eligible: 'publish.errLicense',
          invalid_author_name: 'publish.errAuthor',
          projection_changed: 'publish.errProjection',
        }
        feedback = { tone: 'warn', text: t(keyMap[res.error] ?? 'publish.errGeneric') }
      } else {
        clearConsents()
        feedback = { tone: 'success', text: t('publish.submittedMsg') }
        await refreshStatus()
        return
      }
    } catch {
      feedback = { tone: 'warn', text: t('publish.errGeneric') }
    } finally {
      submitting = false
      renderDrawer()
    }
  }

  async function handleWithdraw(solutionId: string, revision: string) {
    if (withdrawingRev !== null) return
    withdrawingRev = revision
    feedback = null
    renderDrawer()
    try {
      const res = await rpc('community.unpublish', {
        projectId: detail.id,
        solutionId,
        revision,
      })
      if (!res.ok) {
        feedback = { tone: 'warn', text: t('publish.errGeneric') }
      } else {
        feedback = { tone: 'success', text: t('publish.withdrawnMsg') }
        await refreshStatus()
        return
      }
    } catch {
      feedback = { tone: 'warn', text: t('publish.errGeneric') }
    } finally {
      withdrawingRev = null
      renderDrawer()
    }
  }

  function consentCheckbox(
    checked: boolean,
    onChange: (next: boolean) => void,
    textKey: Key,
    tag: string,
  ) {
    const wrap = el('label', 'publishConsentItem')
    const box = el('input')
    box.type = 'checkbox'
    box.checked = checked
    box.dataset.consent = tag
    box.onchange = () => {
      onChange(box.checked)
      if (consentPublic || consentLicense || consentUnverified) {
        consentedIdentity = candidateIdentity(activeCandidate())
      } else {
        consentedIdentity = null
      }
      renderDrawer()
    }
    wrap.append(box, el('span', '', t(textKey)))
    return wrap
  }

  function renderDrawer() {
    body.replaceChildren()
    const cand = activeCandidate()
    const proj = authoritativeProjection(cand)
    const identity = candidateIdentity(cand)
    const candidates = status && status.ok ? status.candidates : []
    const displayState: CommunityPublishState | 'checking' | 'unknown' = loading
      ? 'checking'
      : !status || !status.ok
        ? 'unknown'
        : cand
          ? cand.community_publish_state
          : 'private_candidate'
    const canSubmit = Boolean(status && status.ok && isCandidateSubmittable(cand))
    const hasValidConsent = Boolean(
      identity && consentedIdentity === identity && consentPublic && consentLicense && consentUnverified,
    )
    const pill = label(t(publishStateLabel(displayState)), `publishVisPill is-${displayState}`)
    pill.dataset.publishState = displayState
    const refreshBtn = button(t('community.retryBtn'), refreshStatus, 'outline')
    refreshBtn.disabled = loading || submitting
    body.append(
      group('publishStatusRow', pill, refreshBtn),
      el('p', 'muted publishIntro', t('publish.intro')),
    )
    if (feedback) {
      body.append(el('p', `publishFeedback ${feedback.tone}`, feedback.text))
    }

    const localPartsCount =
      detail.check?.lines.length ??
      detail.fields.materials
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean).length
    const partsCountText = proj
      ? Array.isArray(proj.bom_items)
        ? t('community.partsCount', { n: proj.bom_items.length })
        : '—'
      : cand
        ? '—'
        : t('community.partsCount', { n: localPartsCount })
    const regionText = proj
      ? countryName(proj.default_country || '') || '—'
      : cand
        ? '—'
        : countryName(detail.fields.country) || '—'
    const verified = Boolean(cand && cand.verification_status === 'bench_verified')
    body.append(
      el('strong', '', t('publish.metaSection')),
      group(
        'publishMetaGrid',
        group(
          'publishMetaCell',
          label(t('publish.metaVersion')),
          el('strong', '', cand ? cand.revision : `v${detail.revision}`),
        ),
        group(
          'publishMetaCell',
          label(t('publish.metaRegion')),
          el('strong', '', regionText),
        ),
        group(
          'publishMetaCell',
          label(t('publish.metaParts')),
          el('strong', '', partsCountText),
        ),
        group(
          'publishMetaCell',
          label(t('publish.metaEvidence')),
          el('strong', '', t(verified ? 'community.verifiedBench' : 'community.pendingBench')),
        ),
      ),
    )

    if (!loading && status && !status.ok) {
      if (status.error === 'web_auth_required') {
        body.append(
          group(
            'communityDegraded',
            el('p', 'warn', t('publish.webAuthHint')),
            button(t('publish.openWebDrawer'), webDrawerUrl, 'outline'),
          ),
        )
      } else {
        const unavailNotice = el('p', 'warn', t('publish.unavailableHint'))
        unavailNotice.dataset.publishUnavailable = 'true'
        body.append(group('communityDegraded', unavailNotice))
      }
      return
    } else if (!loading && !cand) {
      body.append(
        group(
          'communityDegraded',
          el('p', 'muted', t('publish.noCandidateHint')),
          button(t('publish.openWebDrawer'), webDrawerUrl, 'outline'),
        ),
      )
    }

    const previewBox = group('publishPreviewBox', el('strong', '', t('publish.previewSection')))
    if (proj) {
      const projTitle = (locale === 'zh' ? proj.title_zh || proj.title_en : proj.title_en || proj.title_zh)?.trim()
      const projSummary = (
        locale === 'zh' ? proj.summary_zh || proj.summary_en : proj.summary_en || proj.summary_zh
      )?.trim()
      if (projTitle) {
        const titleEl = el('strong', 'publishPreviewTitle', projTitle)
        titleEl.dataset.projectionTitle = 'true'
        previewBox.append(titleEl)
      }
      if (projSummary) {
        const sumEl = el('p', 'muted publishIntro', projSummary)
        sumEl.dataset.projectionSummary = 'true'
        previewBox.append(sumEl)
      }
      if (Array.isArray(proj.bom_items) && proj.bom_items.length) {
        const ul = el('ul', 'communityBomList')
        for (const b of proj.bom_items) {
          const li = el('li', '', formatCommunityBomLine(b))
          if (b.required === false) li.dataset.bomRequired = 'false'
          ul.append(li)
        }
        previewBox.append(ul)
      }
      if (cand?.redactions_applied?.length) {
        previewBox.append(
          el(
            'p',
            'muted publishPrivacyNote',
            t('publish.redactionsApplied', { fields: cand.redactions_applied.join(', ') }),
          ),
        )
      }
      previewBox.append(el('p', 'muted publishPrivacyNote', t('publish.privacyNote')))
    } else if (!loading && cand) {
      const unavail = el('p', 'warn', t('publish.projectionUnavailable'))
      unavail.dataset.projectionUnavailable = 'true'
      const handoffBtn = button(t('publish.openWebDrawer'), webDrawerUrl, 'outline')
      handoffBtn.dataset.action = 'publish-web-handoff'
      previewBox.append(unavail, handoffBtn)
    } else {
      previewBox.append(el('p', 'muted publishPrivacyNote', t('publish.privacyNote')))
    }
    if (cand) {
      const tech = el('details', 'publishTechDetails')
      tech.append(
        el('summary', '', t('publish.techDetails')),
        el(
          'pre',
          '',
          `solution_id: ${cand.solution_id}@${cand.revision}\nprojection_sha256: ${cand.projection_sha256}`,
        ),
      )
      previewBox.append(tech)
    }
    body.append(previewBox)

    const licenseSelect = select(
      [
        ['cc_by_4_0', 'CC-BY-4.0 (Creative Commons Attribution 4.0)'],
        ['mit', 'MIT (MIT License)'],
        ['cern_ohl_p_2', 'CERN-OHL-P-2.0 (CERN Open Hardware Permissive v2)'],
      ],
      licensePolicy,
      'publish.licenseLabel',
      (v) => {
        licensePolicy = v as CommunityPublicLicensePolicy
      },
    )
    licenseSelect.dataset.publishLicense = 'true'
    body.append(
      field('publish.licenseLabel', licenseSelect),
      el('p', 'muted publishLicenseHint', t('publish.licenseHint')),
    )

    const attrSelect = select(
      [
        ['anonymous', t('publish.attrAnonymous')],
        ['named', t('publish.attrNamed')],
      ],
      attributionMode,
      'publish.attributionLabel',
      (v) => {
        attributionMode = v as 'anonymous' | 'named'
        renderDrawer()
      },
    )
    body.append(field('publish.attributionLabel', attrSelect))
    if (attributionMode === 'named') {
      const authorInput = el('input', 'wide')
      authorInput.value = authorDisplayName
      authorInput.maxLength = 80
      authorInput.placeholder = t('publish.attrPlaceholder')
      authorInput.setAttribute('aria-label', t('publish.attrPlaceholder'))
      authorInput.oninput = () => {
        authorDisplayName = authorInput.value
        const submitEl = body.querySelector<HTMLButtonElement>('[data-action="submit-publish"]')
        if (submitEl) {
          submitEl.disabled =
            loading ||
            submitting ||
            !canSubmit ||
            !hasValidConsent ||
            !authorDisplayName.trim()
        }
      }
      body.append(authorInput)
    }

    body.append(
      el('strong', '', t('publish.consentSection')),
      group(
        'publishConsentList',
        consentCheckbox(consentPublic, (v) => (consentPublic = v), 'publish.consentPublic', 'public'),
        consentCheckbox(consentLicense, (v) => (consentLicense = v), 'publish.consentLicense', 'license'),
        consentCheckbox(
          consentUnverified,
          (v) => (consentUnverified = v),
          'publish.consentUnverified',
          'unverified',
        ),
      ),
    )

    const submitBtn = button(
      t(submitting ? 'publish.submittingBtn' : 'publish.submitBtn'),
      handleSubmit,
      'filled publishSubmitBtn',
    )
    submitBtn.dataset.action = 'submit-publish'
    submitBtn.disabled =
      loading ||
      submitting ||
      !canSubmit ||
      !hasValidConsent ||
      (attributionMode === 'named' && !authorDisplayName.trim())
    body.append(submitBtn)

    if (candidates.length) {
      const revBox = group('publishRevisions', el('strong', '', t('publish.revisionsTitle')))
      for (const c of candidates) {
        const row = group(
          'publishRevisionRow',
          label(
            `${c.revision} · ${t(publishStateLabel(c.community_publish_state))}${c.license_policy ? ' · ' + c.license_policy : ''}`,
            '',
          ),
        )
        if (c.community_publish_state === 'pending_public_review' || c.community_publish_state === 'published') {
          const wBtn = button(
            t(withdrawingRev === c.revision ? 'publish.withdrawingBtn' : 'publish.withdrawBtn'),
            () => handleWithdraw(c.solution_id, c.revision),
            'outline',
          )
          wBtn.dataset.action = 'withdraw-publish'
          wBtn.dataset.revision = c.revision
          wBtn.disabled = withdrawingRev !== null || submitting
          row.append(wBtn)
        }
        revBox.append(row)
      }
      body.append(revBox)
    }
  }

  void refreshStatus()
}
function newProject() {
  const body = group(
    'content',
    backButton(() => go('all')),
    exampleBar(true),
  )
  const create = button(
    t('new.createSubmit'),
    async () => {
      create.disabled = true
      try {
        const detail = await rpc('project.create', draft(fresh))
        fresh = { ...blank }
        await pull(true)
        show(detail)
      } finally {
        create.disabled = false
      }
    },
    'filled',
  )
  body.append(
    group('block', textField(fresh, 'title'), textField(fresh, 'purpose'), conditions(fresh), create),
  )
  return body
}
function syncBomControls(d: Editor) {
  if (active !== d.base.id) return
  const hint = root.querySelector<HTMLElement>('.unchecked')
  if (hint) hint.hidden = !d.dirtyFields.has('materials')
  const saveBtn = root.querySelector<HTMLButtonElement>('.bomSaveBtn')
  if (saveBtn) {
    saveBtn.disabled =
      !d.fields.materials.trim() ||
      !writable() ||
      d.saving ||
      d.uncorrectedRejectedKeys.size > 0 ||
      (d.pendingReuseSync && !d.dirtyFields.has('materials'))
  }
  root.querySelectorAll<HTMLButtonElement>('.recalcBtn').forEach((btn) => {
    btn.disabled =
      d.uncorrectedRejectedKeys.size > 0 ||
      d.saving ||
      (d.pendingReuseSync && !d.dirtyFields.has('materials'))
  })
  const hasPendingOrRejected = d.dirtyFields.size > 0 || d.uncorrectedRejectedKeys.size > 0
  const hasAnyPendingDraft = d.pendingReuseSync || Boolean(d.base.pendingReuseDraft)
  const receiptEl = root.querySelector<HTMLElement>('.classicSaveReceipt')
  if (receiptEl) {
    const hideReceipt = hasPendingOrRejected || hasAnyPendingDraft || d.saving
    receiptEl.hidden = hideReceipt
    receiptEl.style.display = hideReceipt ? 'none' : ''
  }
  const sendBtn = root.querySelector<HTMLButtonElement>('.localTools .sendBtn')
  if (sendBtn) sendBtn.disabled = d.saving || hasPendingOrRejected || hasAnyPendingDraft
  const syncBtn = root.querySelector<HTMLButtonElement>('.localTools .syncBtn')
  if (syncBtn) {
    syncBtn.disabled = !d.fields.materials.trim() || hasPendingOrRejected || d.saving || hasAnyPendingDraft
  }
  const saved = root.querySelector<HTMLElement>('.detailTop .saved')
  if (saved && state.sync.kind === 'idle' && writable() && !d.conflict && !d.saving) {
    const isSaved = !hasPendingOrRejected && !hasAnyPendingDraft
    saved.textContent = t(isSaved ? 'detail.saved' : 'pending')
    saved.classList.toggle('done', isSaved)
  }
}
function persistDiscardRejectedMaterials(d: Editor, restoreIntoEditor: boolean) {
  const prevRejectedMaterials = d.base.rejectedReuseDraft?.materials
  if (prevRejectedMaterials === undefined) return
  const prevUnpersistedLineage =
    d.base.sourceLineage?.persistence === 'local_unpersisted' ? d.base.sourceLineage : undefined
  d.discardedRejectedKeys.add('materials')
  if (d.base.rejectedReuseDraft) delete d.base.rejectedReuseDraft.materials
  if (!Object.keys(d.base.rejectedReuseDraft ?? {}).length) delete d.base.rejectedReuseDraft
  if (prevUnpersistedLineage) delete d.base.sourceLineage
  void rpc('project.discardRejectedDraft', { id: d.base.id, fields: ['materials'] }).then(
    (snap) => {
      apply(snap)
    },
    () => {
      d.discardedRejectedKeys.delete('materials')
      d.base.rejectedReuseDraft = {
        ...(d.base.rejectedReuseDraft ?? {}),
        materials: prevRejectedMaterials,
      }
      if (prevUnpersistedLineage && !d.base.sourceLineage) {
        d.base.sourceLineage = prevUnpersistedLineage
      }
      if (
        restoreIntoEditor &&
        editors.get(d.base.id) === d &&
        !d.dirtyFields.has('materials')
      ) {
        d.fields.materials = prevRejectedMaterials
        d.dirtyFields.add('materials')
        d.editing = true
      }
      notice(t('sync.error'))
      draw()
    },
  )
}
function collapseCleanBomEdit(d?: Editor) {
  if (!d || !d.editing || d.saving) return
  if (d.fields.materials === effectiveFieldValue(d.base, 'materials')) {
    d.dirtyFields.delete('materials')
    persistDiscardRejectedMaterials(d, true)
    d.editing = false
  }
}
function exitBomEdit(d: Editor, restoreFocus = false) {
  d.fields.materials = effectiveFieldValue(d.base, 'materials')
  d.dirtyFields.delete('materials')
  persistDiscardRejectedMaterials(d, true)
  d.editing = false
  problem = false
  draw()
  if (restoreFocus && active === d.base.id) {
    root.querySelector<HTMLButtonElement>('.editBomBtn')?.focus()
  }
}
function requestCancelBomEdit(d: Editor, restoreFocus = false) {
  if (!d.editing || d.saving) return
  if (d.fields.materials === effectiveFieldValue(d.base, 'materials')) {
    exitBomEdit(d, restoreFocus)
    return
  }
  const modal = popup(t('detail.discardBomTitle'))
  modal.setAttribute('role', 'alertdialog')
  modal.dataset.discardBom = 'true'
  const keepBtn = button(t('detail.keepEditing'), () => modal.close(), 'outline keepEditingBtn')
  const discardBtn = button(
    t('detail.discardBomConfirm'),
    () => {
      modal.onclose = () => modal.remove()
      modal.close()
      exitBomEdit(d, restoreFocus)
    },
    'danger confirm discardBomConfirmBtn',
  )
  modal.onclose = () => {
    modal.remove()
    if (active === d.base.id && d.editing) {
      root.querySelector<HTMLTextAreaElement>('.materials')?.focus()
    }
  }
  modal.append(el('p', 'muted', t('detail.discardBomDesc')), group('line', keepBtn, discardBtn))
  keepBtn.focus()
}
function mark(d: Editor, k: keyof Fields) {
  if (k === 'materials') {
    if (d.fields.materials !== effectiveFieldValue(d.base, 'materials')) {
      d.dirtyFields.add(k)
      d.discardedRejectedKeys.delete(k)
    } else if (!d.saving) {
      d.dirtyFields.delete(k)
      if (d.base.rejectedReuseDraft?.materials !== undefined) {
        d.discardedRejectedKeys.add(k)
      }
    }
    syncBomControls(d)
    return
  }
  const rejected = d.base.rejectedReuseDraft
  const rejectedReqKeys = rejected
    ? (Object.keys(rejected) as (keyof Fields)[]).filter(
        (f) => f !== 'materials' && rejected[f] !== undefined,
      )
    : []
  const hasChangedRejectedReq = rejectedReqKeys.some(
    (f) => JSON.stringify(d.fields[f]) !== JSON.stringify(rejected![f]),
  )
  for (const field of Object.keys(d.fields) as (keyof Fields)[]) {
    if (field === 'materials') continue
    const baseVal = effectiveFieldValue(d.base, field)
    const rejectedVal = rejected?.[field]
    if (
      !hasChangedRejectedReq &&
      rejectedVal !== undefined &&
      JSON.stringify(d.fields[field]) === JSON.stringify(rejectedVal) &&
      JSON.stringify(d.fields[field]) !== JSON.stringify(baseVal)
    ) {
      if (!d.saving) d.dirtyFields.delete(field)
      d.discardedRejectedKeys.delete(field)
      d.uncorrectedRejectedKeys.add(field)
      continue
    }
    d.uncorrectedRejectedKeys.delete(field)
    if (JSON.stringify(d.fields[field]) !== JSON.stringify(baseVal)) {
      d.dirtyFields.add(field)
      d.discardedRejectedKeys.delete(field)
    } else {
      if (!d.saving) d.dirtyFields.delete(field)
      if (rejectedVal !== undefined) {
        d.discardedRejectedKeys.add(field)
      }
    }
  }
  syncBomControls(d)
  debounce(d, () => run(() => save(d)))
}
function mutation(d: Editor, patch: Partial<Fields>): Mutation {
  return {
    id: d.base.id,
    revision: d.base.revision,
    seq: d.base.seq,
    previousTitle: d.base.fields.title,
    patch,
    locale,
    requestKey: key(),
  }
}
async function save(d: Editor, recalculate = false, captured?: Mutation) {
  clearTimeout(d.timer)
  if (d.saving) {
    if (recalculate) debounce(d, () => run(() => save(d, true, captured)))
    return
  }
  if (!writable() || editors.get(d.base.id) !== d || d.conflict || state.sync.kind === 'conflict') return
  if (
    recalculate &&
    (!d.fields.materials.trim() ||
      d.uncorrectedRejectedKeys.size > 0 ||
      (d.pendingReuseSync && !d.dirtyFields.has('materials')))
  ) {
    if (d.uncorrectedRejectedKeys.size > 0) notice(t('sync.error'))
    return
  }
  if (d.dirtyFields.has('title') && d.fields.title.trim().length < 2) {
    problem = true
    draw()
    return
  }
  const patch = Object.fromEntries(
    [...d.dirtyFields]
      .filter((k) => k !== 'materials' && !d.uncorrectedRejectedKeys.has(k))
      .map((k) => [k, d.fields[k]]),
  )
  const discardedReqs = [...d.discardedRejectedKeys].filter(
    (k) => k !== 'materials' && d.base.rejectedReuseDraft?.[k] !== undefined,
  )
  if (!Object.keys(patch).length && !recalculate && !discardedReqs.length) return
  const session = state.auth.session
  let synced = false
  d.saving = true
  const indicator = root.querySelector('.saved')
  if (indicator && active === d.base.id) indicator.textContent = t('sync.saving')
  const applyPatch = async (bom: boolean) => {
    if (bom && captured && captured.patch.materials !== d.fields.materials) return false
    const payload = bom ? captured ?? mutation(d, { materials: d.fields.materials }) : mutation(d, patch)
    const response = await rpc(bom ? 'project.estimateBom' : 'project.patch', payload)
    if (session !== state.auth.session) return false
    apply(response, false)
    if (response.sync.kind !== 'idle') {
      const row = response.projects.find((p) => p.id === d.base.id)
      if (
        response.sync.kind === 'error' &&
        (!row?.pending || d.pendingReuseSync || Boolean(d.base.pendingReuseDraft))
      ) {
        const cloud = await rpc('project.get', { id: d.base.id, locale }).catch(() => null)
        if (cloud && session === state.auth.session && editors.get(d.base.id) === d) {
          d.incompleteDetail = false
          const committedFields = Object.keys(payload.patch).every((k) => {
            const key = k as keyof Fields
            return JSON.stringify(cloud.fields[key]) === JSON.stringify(payload.patch[key])
          })
          const committedSeq = !bom || (cloud.seq !== null && cloud.seq > (payload.seq ?? 0))
          if (!row?.pending && committedFields && committedSeq) {
            let effectivePayload = reconcilePendingReuse(d, cloud, false, payload) ?? payload
            if (!bom) effectivePayload = reconcileCommittedQueuedBom(d, cloud, false, effectivePayload)
            if (cloud.rejectedReuseDraft && !cloud.pendingReuseDraft) d.pendingReuseSync = false
            const queuedBomCommitted = !bom && effectivePayload.seq !== payload.seq
            const ackedKeys = (Object.keys(payload.patch) as (keyof Fields)[]).filter(
              (k) => JSON.stringify(payload.patch[k]) === JSON.stringify(d.fields[k]),
            )
            for (const k of ackedKeys) d.dirtyFields.delete(k)
            merge(d, cloud, effectivePayload)
            if (d.conflict) {
              for (const k of ackedKeys) d.dirtyFields.add(k)
              return false
            }
            saveReceipts.set(d.base.id, {
              revision: cloud.revision,
              snapshotSeq: cloud.seq,
              savedAt: Date.now(),
            })
            if ((bom || queuedBomCommitted) && !d.dirtyFields.has('materials')) d.editing = false
            return true
          }
          if (cloud.rejectedReuseDraft || d.pendingReuseSync || Boolean(d.base.pendingReuseDraft)) {
            if (!cloud.pendingReuseDraft) d.pendingReuseSync = false
            merge(d, cloud)
          }
        }
      }
      return false
    }
    const cloud = await rpc('project.get', { id: d.base.id, locale })
    const row = response.projects.find((p) => p.id === d.base.id)
    let effectivePayload = reconcilePendingReuse(d, cloud, Boolean(row?.pending), payload) ?? payload
    if (!bom) effectivePayload = reconcileCommittedQueuedBom(d, cloud, Boolean(row?.pending), effectivePayload)
    const queuedBomCommitted = !bom && effectivePayload.seq !== payload.seq
    const ackedKeys = (Object.keys(payload.patch) as (keyof Fields)[]).filter(
      (k) => JSON.stringify(payload.patch[k]) === JSON.stringify(d.fields[k]),
    )
    for (const k of ackedKeys) d.dirtyFields.delete(k)
    merge(d, cloud, effectivePayload)
    if (d.conflict) {
      for (const k of ackedKeys) d.dirtyFields.add(k)
      return false
    }
    saveReceipts.set(d.base.id, {
      revision: cloud.revision,
      snapshotSeq: cloud.seq,
      savedAt: Date.now(),
    })
    if ((bom || queuedBomCommitted) && !d.dirtyFields.has('materials')) d.editing = false
    return true
  }
  const hadQueuedBom =
    !d.discardedRejectedKeys.has('materials') &&
    (d.base.rejectedReuseDraft?.materials !== undefined || d.base.pendingReuseDraft?.materials !== undefined)
  const hadDirtyMaterials = d.dirtyFields.has('materials')
  try {
    let skipRedundantBomRecalc = false
    let reqPatchCommitted = true
    if (Object.keys(patch).length) {
      const prevSeq = d.base.seq
      const wasPendingReuseSync = d.pendingReuseSync
      reqPatchCommitted = await applyPatch(false)
      if (session !== state.auth.session || editors.get(d.base.id) !== d || d.conflict) return
      if (!reqPatchCommitted && state.sync.kind !== 'offline' && !discardedReqs.length) return
      skipRedundantBomRecalc =
        hadQueuedBom && hadDirtyMaterials && !d.dirtyFields.has('materials') && d.base.seq !== prevSeq
      if (captured && reqPatchCommitted) {
        if (
          ((wasPendingReuseSync && !d.pendingReuseSync) || hadQueuedBom) &&
          captured.seq === prevSeq &&
          d.base.seq !== prevSeq
        ) {
          captured.seq = d.base.seq
          captured.revision = d.base.revision
        } else if (captured.seq === d.base.seq) {
          captured.revision = d.base.revision
        }
      }
    }
    const activeDiscardedReqs = discardedReqs.filter((k) => d.base.rejectedReuseDraft?.[k] !== undefined)
    if (activeDiscardedReqs.length) {
      const prevRejectedReqs = Object.fromEntries(
        activeDiscardedReqs.flatMap((k) => {
          const prev = d.base.rejectedReuseDraft?.[k]
          return prev === undefined ? [] : [[k, prev]]
        }),
      ) as Partial<Fields>
      if (d.base.rejectedReuseDraft) {
        for (const k of activeDiscardedReqs) delete d.base.rejectedReuseDraft[k]
        if (!Object.keys(d.base.rejectedReuseDraft).length) delete d.base.rejectedReuseDraft
      }
      try {
        apply(
          await rpc('project.discardRejectedDraft', { id: d.base.id, fields: activeDiscardedReqs }),
          false,
        )
        if (session !== state.auth.session || editors.get(d.base.id) !== d) return
      } catch (err) {
        let restored = false
        for (const k of activeDiscardedReqs) {
          if (d.discardedRejectedKeys.has(k) && !d.dirtyFields.has(k) && prevRejectedReqs[k] !== undefined) {
            d.discardedRejectedKeys.delete(k)
            d.base.rejectedReuseDraft = {
              ...(d.base.rejectedReuseDraft ?? {}),
              [k]: prevRejectedReqs[k],
            }
            Object.assign(d.fields, { [k]: prevRejectedReqs[k] })
            d.uncorrectedRejectedKeys.add(k)
            restored = true
          }
        }
        if (restored) notice(t('sync.error'))
        throw err
      }
    }
    if (!reqPatchCommitted && state.sync.kind !== 'offline' && (!activeDiscardedReqs.length || !hadQueuedBom))
      return
    if (
      state.sync.kind !== 'offline' &&
      (activeDiscardedReqs.length || (reqPatchCommitted && discardedReqs.length)) &&
      hadQueuedBom &&
      !skipRedundantBomRecalc
    ) {
      const flushed = await rpc('sync.flushQueue', undefined)
      if (session !== state.auth.session) return
      apply(flushed, false)
      const row = flushed.projects.find((p) => p.id === d.base.id)
      const cloud = await rpc('project.get', { id: d.base.id, locale }).catch(() => null)
      if (cloud && session === state.auth.session && editors.get(d.base.id) === d) {
        const prevSeq = d.base.seq
        const baseMut = mutation(d, {})
        const effMut = reconcileCommittedQueuedBom(d, cloud, Boolean(row?.pending), baseMut)
        const patchAcked =
          !reqPatchCommitted && flushed.sync.kind === 'idle' && !row?.pending
            ? (Object.keys(patch) as (keyof Fields)[]).filter((k) => {
                if (JSON.stringify(patch[k]) !== JSON.stringify(d.fields[k])) return false
                return k === 'title'
                  ? String(cloud.fields[k] ?? '').trim() === String(patch[k] ?? '').trim()
                  : JSON.stringify(cloud.fields[k]) === JSON.stringify(patch[k])
              })
            : []
        for (const k of patchAcked) d.dirtyFields.delete(k)
        merge(d, cloud, effMut)
        if (d.conflict) {
          for (const k of patchAcked) d.dirtyFields.add(k)
          return
        }
        skipRedundantBomRecalc =
          hadDirtyMaterials && !d.dirtyFields.has('materials') && d.base.seq !== prevSeq
        if (captured && captured.seq === prevSeq && d.base.seq !== prevSeq) {
          captured.seq = d.base.seq
          captured.revision = d.base.revision
        } else if (captured && captured.seq === d.base.seq) {
          captured.revision = d.base.revision
        }
        if (flushed.sync.kind !== 'idle') return
        if (!reqPatchCommitted) {
          const stillHasUncommittedPatch = (Object.keys(patch) as (keyof Fields)[]).some(
            (k) =>
              d.dirtyFields.has(k) && JSON.stringify(patch[k]) === JSON.stringify(d.fields[k]),
          )
          if (stillHasUncommittedPatch) return
          reqPatchCommitted = true
        }
        const committedQueuedBom = effMut.seq !== baseMut.seq && d.base.seq !== prevSeq
        if (committedQueuedBom && !d.dirtyFields.has('materials')) d.editing = false
        if (committedQueuedBom) {
          saveReceipts.set(d.base.id, {
            revision: cloud.revision,
            snapshotSeq: cloud.seq,
            savedAt: Date.now(),
          })
        }
      } else if (flushed.sync.kind !== 'idle' || !reqPatchCommitted) {
        return
      }
    }
    if (recalculate && !skipRedundantBomRecalc && !(await applyPatch(true))) return
    if (!reqPatchCommitted) return
    synced = true
  } finally {
    d.saving = false
    if (active === d.base.id) draw()
    if (
      synced &&
      (state.sync.kind === 'idle' || state.sync.kind === 'error') &&
      !d.conflict &&
      ([...d.dirtyFields].some((k) => k !== 'materials' && !d.uncorrectedRejectedKeys.has(k)) ||
        [...d.discardedRejectedKeys].some(
          (k) => k !== 'materials' && d.base.rejectedReuseDraft?.[k] !== undefined,
        ))
    )
      debounce(d, () => run(() => save(d)))
  }
}
async function conflict(id: string) {
  const modal = popup(t('conflict.title'))
  modal.append(label(t('conflict.desc')))
  async function decide(keep: boolean) {
    const d = editors.get(id)
    const queued = state.sync.kind === 'conflict'
    if (queued) apply(await rpc('project.resolveConflict', { id, keep }), false)
    if (!keep && d?.base.rejectedReuseDraft) {
      try {
        apply(await rpc('project.discardRejectedDraft', { id }), false)
      } catch {
        notice(t('sync.error'))
        return
      }
    }
    const cloud = await rpc('project.get', { id, locale })
    modal.close()
    if (d && keep) {
      d.base = cloud
      d.conflict = false
      merge(d, cloud)
      for (const k of d.dirtyFields)
        if (JSON.stringify(d.fields[k]) === JSON.stringify(effectiveFieldValue(cloud, k))) {
          d.dirtyFields.delete(k)
        }
      if (!queued || state.sync.kind === 'idle') await save(d)
      if (state.sync.kind === 'idle' && d.base.seq !== null && !d.base.pendingReuseDraft) {
        d.pendingReuseSync = false
        d.incompleteDetail = false
      }
    } else {
      if (!keep) delete cloud.rejectedReuseDraft
      editors.set(
        id,
        edit(
          cloud,
          Boolean(cloud.pendingReuseDraft),
          Boolean(cloud.incompleteDetail) ||
            (!cloud.capabilities && !cloud.check && !cloud.workbench && cloud.seq !== null),
        ),
      )
    }
    draw()
  }
  modal.append(
    button(t('conflict.keepMine'), () => decide(true), 'filled'),
    button(t('conflict.takeCloud'), () => decide(false), 'outline'),
  )
}
function workbench(d: Editor) {
  const fields = d.fields,
    detail = d.base
  const lineageBadge = renderSourceLineageBadge(detail)
  const box = group(
    'content',
    group(
      'block',
      textField(fields, 'title', d),
      ...(lineageBadge ? [lineageBadge] : []),
      textField(fields, 'purpose', d),
      conditions(fields, d),
    ),
  )
  const bom = group('block bom')
  const heading = group(
    'line',
    el('strong', '', t('detail.bomHeading') + (detail.check ? ' · ' + detail.check.lines.length : '')),
  )
  if (!d.editing && writable())
    heading.append(
      button(
        t('detail.editBom'),
        () => {
          d.editing = true
          draw()
          root.querySelector<HTMLTextAreaElement>('.materials')?.focus()
        },
        'outline editBomBtn',
      ),
    )
  if (!d.editing && writable() && !detail.impact.length && fields.materials) {
    const recBtn = icon('refresh', t('detail.recalculate'), () => save(d, true), 'recalcBtn')
    recBtn.disabled =
      d.uncorrectedRejectedKeys.size > 0 ||
      d.saving ||
      (d.pendingReuseSync && !d.dirtyFields.has('materials'))
    heading.append(recBtn)
  }
  if (detail.impact.length) {
    const banner = group('impact', label(t('detail.impactBanner', { n: detail.impact.length }), 'warn'))
    if (!d.editing && writable()) {
      const recBtn = button(t('detail.recalculate'), () => save(d, true), 'outline recalcBtn')
      recBtn.disabled =
        d.uncorrectedRejectedKeys.size > 0 ||
        d.saving ||
        (d.pendingReuseSync && !d.dirtyFields.has('materials'))
      banner.append(recBtn)
    }
    box.append(banner)
  }
  const sync = button(
    t('bom.syncBtn'),
    () => exportBom(detail.id),
    'outline syncBtn',
    t(fields.materials.trim() ? 'bom.syncBtnTitle' : 'bom.syncEmptyToast'),
  )
  const hasPendingOrRejected = d.dirtyFields.size > 0 || d.uncorrectedRejectedKeys.size > 0
  const receiptEl = root.querySelector<HTMLElement>('.classicSaveReceipt')
  const hasAnyPendingDraft = d.pendingReuseSync || Boolean(d.base.pendingReuseDraft)
  if (receiptEl) {
    const hideReceipt = hasPendingOrRejected || hasAnyPendingDraft || d.saving
    receiptEl.hidden = hideReceipt
    receiptEl.style.display = hideReceipt ? 'none' : ''
  }
  sync.disabled =
    !fields.materials.trim() || hasPendingOrRejected || d.saving || hasAnyPendingDraft
  const send = button(
    t('dispatch.btn'),
    () => dispatch(state.projects.find((p) => p.id === detail.id)!),
    'outline sendBtn',
  )
  send.disabled = d.saving || hasPendingOrRejected || hasAnyPendingDraft
  const botRun = botRuns.get(detail.id) ?? null
  const projectRuns = botRunLists.get(detail.id) ?? (botRun ? [botRun] : [])
  const tools = group('localTools', send, sync)
  if (canPublishCommunity(detail)) {
    const pubBtn = button(
      t('publish.triggerBtn'),
      () => {
        if (canPublishCommunity(detail)) openPublishDrawer(detail)
      },
      'outline publishTriggerBtn',
    )
    pubBtn.dataset.action = 'open-publish'
    tools.append(pubBtn)
  }
  bom.append(heading, tools)
  const receipt = saveReceipts.get(detail.id)
  if (receipt && !hasPendingOrRejected && !hasAnyPendingDraft && !d.saving) {
    const pill = label(
      t('wb.savedProjectReceipt', { rev: receipt.revision, seq: receipt.snapshotSeq ?? 0 }),
      'swSaveReceipt classicSaveReceipt',
    )
    pill.dataset.saveReceipt = 'true'
    bom.append(pill)
  }
  if (projectRuns.some((r) => r.status === 'pending' || r.status === 'running' || r.status === 'pending_confirm')) {
    const fallbackRun = projectRuns.find(
      (r) =>
        (r.status === 'pending' || r.status === 'running') && r.bridgeStatus === 'inbox_only_fallback',
    )
    if (fallbackRun) {
      const savedRecovery = botRecoveryPrompts.get(fallbackRun.taskRunId)
      const fallbackInbox = fallbackRun.inboxPath ?? `.thingweave/bot-inbox/${fallbackRun.taskRunId}.json`
      const fallbackPrompt =
        savedRecovery?.prompt ??
        (translate(locale, 'wb.botBridge', { fallbackRunProjectId: fallbackRun.projectId, fallbackRunRecordRevision: fallbackRun.recordRevision, fallbackRunTaskRunId: fallbackRun.taskRunId, fallbackRunTargetSessionId: fallbackRun.targetSessionId, fallbackInbox }))
      bom.append(
        group(
          'line bridgeNoticeRow',
          label(t('sop.bridgeNotice'), 'bridgeNotice'),
          button(
            t('dispatch.orcaBotRecoverBtn'),
            () =>
              openOrcaBotRecoveryModal({
                projectId: fallbackRun.projectId,
                intent: savedRecovery?.intent ?? 'custom',
                prompt: fallbackPrompt,
                taskRunId: fallbackRun.taskRunId,
                inboxPath: fallbackInbox,
                degradedReason: savedRecovery?.degradedReason ?? 'no_active_terminal',
              }),
            'outline botRecoverBtn',
          ),
        ),
      )
    } else {
      bom.append(label(t('sop.bridgeNotice'), 'bridgeNotice'))
    }
  }
  const renderedProposalKeys = new Set<string>()
  for (const runEntry of projectRuns) {
    const proposal = runEntry.proposal
    const renderKey = proposal ? `${runEntry.taskRunId}::${proposal.proposalId}` : ''
    if (
      !proposal ||
      renderedProposalKeys.has(renderKey) ||
      !['pending_confirm', 'conflict', 'failed', 'applying'].includes(proposal.status)
    )
      continue
    renderedProposalKeys.add(renderKey)
    bom.append(
      renderProposalBar({
        proposal,
        locale,
        busy: confirmingProposal,
        baselineMaterials: detail.fields.materials,
        onViewDiff: () => openProposalDiff(proposal, detail.fields.materials),
        onConfirm: (rebase) => run(() => confirmProposalWriteback(proposal, rebase)),
        onDismiss: () => run(() => dismissProposal(proposal)),
      }),
    )
  }
  if (updatedId === detail.id) bom.classList.add('reflow')
  if (d.editing) {
    const hint = label(t('detail.unchecked'), 'warn unchecked')
    hint.hidden = !d.dirtyFields.has('materials')
    const cancelBtn = button(t('action.cancel'), () => requestCancelBomEdit(d, true), 'outline bomCancelBtn')
    cancelBtn.disabled = d.saving
    const saveBtn = button(t('detail.save'), () => save(d, true), 'filled bomSaveBtn')
    saveBtn.disabled =
      !fields.materials.trim() ||
      !writable() ||
      d.saving ||
      d.uncorrectedRejectedKeys.size > 0 ||
      (d.pendingReuseSync && !d.dirtyFields.has('materials'))
    bom.append(hint, textField(fields, 'materials', d), group('bomActions', cancelBtn, saveBtn))
  } else if (detail.check) bom.append(summary(detail.check, detail.fields, botRun))
  else bom.append(fields.materials ? el('pre', '', fields.materials) : label(t('empty')))
  if (detail.seq) {
    bom.append(button(t('detail.storeCartsWeb'), () => projectWeb(detail.id, detail.seq), 'outline'))
    const past = el('details')
    past.open = d.historyOpen
    past.append(el('summary', '', t('detail.historyTitle', { n: detail.history.length || detail.seq })))
    for (const item of detail.history)
      past.append(
        button(
          new Date(item.created_at).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US'),
          () => projectWeb(detail.id, item.snapshot_seq),
          'option',
        ),
      )
    past.ontoggle = () => {
      if (past.open === d.historyOpen) return
      d.historyOpen = past.open
      if (past.open && !d.historyLoaded && !d.historyLoading && !detail.history.length) {
        d.historyLoading = true
        void rpc('project.history', { id: detail.id })
          .then((items) => {
            if (d === current() && d.base.id === detail.id) {
              d.base = { ...d.base, history: items }
              d.historyLoaded = true
              draw()
            }
          })
          .catch(() => {})
          .finally(() => {
            d.historyLoading = false
          })
      }
    }
    bom.append(past)
  }
  box.append(bom)
  return box
}
function show(detail: Detail, pendingReuseSync = false) {
  const incompleteDetail =
    pendingReuseSync ||
    Boolean(detail.incompleteDetail) ||
    (!detail.capabilities && !detail.check && !detail.workbench && detail.seq !== null)
  if (active !== detail.id) leaveWorkbench(active)
  const existing = editors.get(detail.id)
  if (existing) {
    if (pendingReuseSync) existing.pendingReuseSync = true
    if (incompleteDetail) existing.incompleteDetail = true
    const row = state.projects.find((p) => p.id === detail.id)
    reconcilePendingReuse(existing, detail, Boolean(row?.pending))
    if (detail.rejectedReuseDraft && !detail.pendingReuseDraft) existing.pendingReuseSync = false
    merge(existing, detail)
  } else editors.set(detail.id, edit(detail, pendingReuseSync, incompleteDetail))
  creating = false
  active = detail.id
  draw()
  root.scrollTop = 0
  if (signed())
    void refreshBotState(detail.id).then((activeWork) => {
      if (activeWork) poller.nudge()
    })
}
async function refreshBotState(projectId: string) {
  if (!signed() || !projectId) return false
  try {
    const res = await rpc('bot.getState', { projectId })
    if (res && typeof res === 'object' && 'activeRun' in res) {
      const nextActive = res.activeRun ?? null
      const nextRuns = Array.isArray(res.runs) ? res.runs : nextActive ? [nextActive] : []
      const prevActive = botRuns.get(projectId) ?? null
      const prevRuns = botRunLists.get(projectId) ?? []
      const changed =
        JSON.stringify(prevActive) !== JSON.stringify(nextActive) ||
        JSON.stringify(prevRuns) !== JSON.stringify(nextRuns)
      botRuns.set(projectId, nextActive)
      botRunLists.set(projectId, nextRuns)
      if (changed && active === projectId) draw()
      return Boolean(res.hasActiveWork)
    }
  } catch {}
  return false
}
function hasActiveBotWork() {
  if (state?.botLoop?.hasActiveWork) return true
  if (!active) return false
  const runs = botRunLists.get(active)
  if (runs?.length) {
    return runs.some(
      (r) => r.status === 'pending' || r.status === 'running' || r.proposal?.status === 'pending_confirm',
    )
  }
  const runState = botRuns.get(active)
  return Boolean(
    runState &&
      (runState.status === 'pending' ||
        runState.status === 'running' ||
        runState.proposal?.status === 'pending_confirm'),
  )
}
function openOrcaBotRecoveryModal(args: {
  projectId: string
  intent: TaskIntent
  prompt: string
  taskRunId?: string
  inboxPath?: string
  degradedReason?: string
}) {
  const modal = popup(t('dispatch.orcaBotRecoveryTitle'))
  modal.dataset.orcaBotRecovery = 'true'
  const path = args.inboxPath ?? '.thingweave/bot-inbox/'
  const descKey: Key =
    args.degradedReason === 'target_session_unavailable'
      ? 'dispatch.orcaBotTargetSessionDesc'
      : 'dispatch.orcaBotNoTerminalDesc'
  const briefField = el('textarea', 'wide')
  briefField.readOnly = true
  briefField.rows = 5
  briefField.value = args.prompt
  briefField.setAttribute('aria-label', t('dispatch.orcaBotCopyBriefBtn'))

  const copyBtn = button(
    t('dispatch.orcaBotCopyBriefBtn'),
    async () => {
      modal.close()
      await copyText(args.prompt, 'dispatch.orcaBotBriefCopiedToast')
    },
    'outline botRecoveryCopyBtn',
  )

  const form = group('form', label(t(descKey, { path }), 'muted'), briefField)
  if (state.capabilities.canLaunchAgent && args.taskRunId) {
    const agent = agentSelect()
    const launchBtn = button(
      t('dispatch.orcaBotLaunchBridgeBtn'),
      async () => {
        launchBtn.disabled = true
        try {
          const recovered = await rpc('agent.dispatch', {
            projectId: args.projectId,
            mode: 'orca_bot',
            intent: args.intent,
            agent: agent.value as AgentKind,
            recoverTaskRunId: args.taskRunId,
            locale,
          })
          modal.close()
          await refreshBotState(args.projectId)
          poller.nudge()
          if (recovered.ok) {
            if (args.taskRunId) botRecoveryPrompts.delete(args.taskRunId)
            notice(t('dispatch.orcaBotRecoveredLaunchToast', { agent: agent.value }))
          } else {
            await copyText(recovered.prompt || args.prompt, 'dispatch.orcaBotBriefCopiedToast')
          }
        } finally {
          launchBtn.disabled = false
        }
      },
      'filled botRecoveryLaunchBtn',
    )
    form.append(field('ws.createAgentLabel', agent), group('line', copyBtn, launchBtn))
  } else {
    form.append(group('line', copyBtn))
  }
  modal.append(form)
}
async function retryBotItem(botRun: BotRunState, item: ItemSopProgress) {
  const result = await rpc('agent.dispatch', {
    projectId: botRun.projectId,
    mode: 'orca_bot',
    intent: 'custom',
    customNote: `Retry SOP item: ${item.partName}${item.sku ? ' [' + item.sku + ']' : ''}`,
    selectedLineKeys: [item.lineKey],
    targetSessionId: botRun.targetSessionId,
    ...(botRun.terminalId ? { terminalId: botRun.terminalId } : {}),
    locale,
  })
  await refreshBotState(botRun.projectId)
  poller.nudge()
  if (result.deduplicated) notice(t('dispatch.orcaBotDedupToast'))
  else if (
    result.ok &&
    (result.degradedReason === 'no_active_terminal' ||
      result.degradedReason === 'target_session_unavailable')
  ) {
    if (result.taskRunId) {
      botRecoveryPrompts.set(result.taskRunId, {
        prompt: result.prompt,
        intent: 'custom',
        degradedReason: result.degradedReason,
      })
    }
    openOrcaBotRecoveryModal({
      projectId: botRun.projectId,
      intent: 'custom',
      prompt: result.prompt,
      taskRunId: result.taskRunId,
      inboxPath: result.inboxPath,
      degradedReason: result.degradedReason,
    })
  } else if (!result.ok) await copyText(result.prompt, 'dispatch.orcaBotStoppedToast')
  else notice(t('dispatch.orcaBotSentToast'))
}
function openProposalDiff(proposal: StagedBomProposal, baselineMaterials?: string) {
  const modal = popup(t('proposal.diffTitle'))
  modal.append(
    renderProposalDiffBody(proposal, locale, baselineMaterials),
    group(
      'line',
      button(
        t('proposal.dismissBtn'),
        async () => {
          modal.close()
          await dismissProposal(proposal)
        },
        'outline',
      ),
      button(
        t(
          proposal.status === 'conflict'
            ? 'proposal.retryLatestBtn'
            : proposal.status === 'failed'
              ? 'proposal.retryBtn'
              : 'proposal.confirmBtn',
        ),
        async () => {
          modal.close()
          await confirmProposalWriteback(proposal, proposal.status === 'conflict')
        },
        'filled',
      ),
    ),
  )
}
async function confirmProposalWriteback(proposal: StagedBomProposal, rebaseToLatest: boolean) {
  if (confirmingProposal) return
  confirmingProposal = true
  draw()
  try {
    const expectedMaterialsHash =
      proposal.proposedMaterialsHash ?? computeBomSnapshotHash(proposal.proposedMaterials)
    const res = await rpc('bot.confirmWriteback', {
      proposalId: proposal.proposalId,
      taskRunId: proposal.taskRunId,
      projectId: proposal.projectId,
      workspaceId: proposal.workspaceId,
      targetSessionId: proposal.targetSessionId,
      expectedMaterialsHash,
      expectedBaseRevision: proposal.baseRecordRevision,
      expectedBaseSnapshotSeq: proposal.baseSnapshotSeq,
      locale,
      rebaseToLatest,
    })
    if (res.snapshot) apply(res.snapshot, false)
    if (res.detail) {
      const existing = editors.get(res.detail.id)
      if (existing) {
        merge(existing, res.detail)
        collapseCleanBomEdit(existing)
      } else editors.set(res.detail.id, edit(res.detail))
      updatedId = res.detail.id
    }
    await refreshBotState(proposal.projectId)
    if (res.status === 'applied') notice(t('proposal.appliedToast'))
  } catch (error) {
    await refreshBotState(proposal.projectId)
    if (
      String(error).includes('proposal_stale') ||
      String(error).includes('409') ||
      String(error).includes('404')
    ) {
      notice(t('proposal.staleToast'))
    } else {
      throw error
    }
  } finally {
    confirmingProposal = false
    draw()
    poller.nudge()
  }
}
async function dismissProposal(proposal: StagedBomProposal) {
  const expectedMaterialsHash =
    proposal.proposedMaterialsHash ?? computeBomSnapshotHash(proposal.proposedMaterials)
  try {
    await rpc('bot.dismissProposal', {
      proposalId: proposal.proposalId,
      taskRunId: proposal.taskRunId,
      projectId: proposal.projectId,
      workspaceId: proposal.workspaceId,
      targetSessionId: proposal.targetSessionId,
      expectedMaterialsHash,
    })
    await refreshBotState(proposal.projectId)
    notice(t('proposal.dismissedToast'))
  } catch (error) {
    await refreshBotState(proposal.projectId)
    if (
      String(error).includes('proposal_stale') ||
      String(error).includes('409') ||
      String(error).includes('404')
    ) {
      notice(t('proposal.staleToast'))
    } else {
      throw error
    }
  }
  poller.nudge()
}
let openRun = 0
let suggestedId = '',
  updatedId = ''
function idle(d: Editor) {
  return (
    !d.saving &&
    !d.editing &&
    !d.conflict &&
    !d.dirtyFields.size &&
    !document.querySelector('dialog') &&
    !pendingLocale &&
    !state.projects.find((p) => p.id === d.base.id)?.pending
  )
}
function followBar(p: Project, suggest: boolean) {
  const args = { title: p.title, ws: linked(p)?.name ?? '' }
  const text = label(t(suggest ? 'ws.followPrompt' : 'ws.followStrip', args), 'truncate')
  text.title = text.textContent!
  const bar = group(
    'follow',
    text,
    button(t(suggest ? 'ws.followSwitchBtn' : 'ws.followOpen'), () => open(p.id)),
  )
  if (suggest)
    bar.append(
      icon('close', t('close'), () => {
        suggestedId = ''
        draw()
      }),
    )
  return bar
}
async function follow(p: Project, d: Editor) {
  const ticket = ++openRun
  const detail = await rpc('project.get', { id: p.id, locale })
  if (ticket !== openRun || current() !== d || state.focusedLinkedProjectId !== p.id) return
  if (!idle(d)) {
    suggestedId = p.id
    draw()
    return
  }
  updatedId = ''
  show(detail)
  notice(t('ws.followSwitchedToast', { title: p.title }))
}
async function open(id: string) {
  if (active && active !== id) {
    collapseCleanBomEdit(current())
    leaveWorkbench(active)
    closeWorkbenchRelationModalState(active)
    closeWorkbenchGroupModalState(active)
    destroyRelationDialog()
    destroyGroupDialog()
  }
  suggestedId = updatedId = ''
  const ticket = ++openRun
  if (editors.has(id) && state.sync.kind === 'offline') {
    active = id
    draw()
    return
  }
  const detail = await rpc('project.get', { id, locale })
  if (ticket === openRun && state.projects.some((p) => p.id === id && !p.deleted_at)) show(detail)
}
function apply(next: Snapshot, render = true) {
  if (state && next.runId === state.runId && next.seq <= state.seq) return
  if (!state || state.auth.session !== next.auth.session) {
    destroyRelationDialog()
    destroyGroupDialog()
    document.querySelector('dialog')?.remove()
    quickRun++
    busy = false
    for (const d of editors.values()) clearTimeout(d.timer)
    leaveWorkbench(active)
    editors.clear()
    workbenchStates.clear()
    drafts.clear()
    contexts.clear()
    askSequences.clear()
    botRuns.clear()
    botRunLists.clear()
    botRecoveryPrompts.clear()
    saveReceipts.clear()
    publishStatuses.clear()
    toast?.remove()
    suggestedId = updatedId = ''
    active = ''
    creating = false
    query = ''
    searching = false
    fresh = { ...blank }
    quick = next.guest?.fields ?? { ...blank }
    result = next.guest?.result
    tab = next.auth.session ? 'all' : 'quick'
  }
  const focusChanged = state && next.focusedWorkspaceId !== state.focusedWorkspaceId
  state = next
  if (tab === 'community' && !canBrowseCommunity()) tab = signed() ? 'all' : 'quick'
  if (active && !next.projects.some((p) => p.id === active && !p.deleted_at)) {
    clearTimeout(current()?.timer)
    leaveWorkbench(active)
    editors.delete(active)
    workbenchStates.delete(active)
    drafts.delete(active)
    contexts.delete(active)
    askSequences.delete(active)
    saveReceipts.delete(active)
    publishStatuses.delete(active)
    destroyRelationDialog()
    destroyGroupDialog()
    active = ''
    openRun++
  }
  if (focusChanged) {
    suggestedId = ''
    const p = next.projects.find((row) => row.id === next.focusedLinkedProjectId && !row.deleted_at)
    const d = current()
    if (d && p && p.id !== active && !creating && tab !== 'quick') {
      if (idle(d)) run(() => follow(p, d))
      else suggestedId = p.id
    }
  }
  locale = setDocumentLocale(pendingLocale ?? panelLocale(next))
  if (!waiting && state.auth.status !== 'signing_in') {
    resetLoginFlow()
  } else if (state.auth.status === 'signing_in' && state.auth.pollError) {
    manualOpen = true
  }
  if (suggestedId && suggestedId !== next.focusedLinkedProjectId) suggestedId = ''
  if (next.openId) run(() => open(next.openId!))
  if (render) draw()
}
async function pull(force: boolean) {
  const data = await rpc('studio.snapshot', { refresh: force, locale })
  apply(data)
  const d = current()
  const row = state.projects.find((p) => p.id === active)
  if (
    d &&
    !d.saving &&
    !pendingLocale &&
    signed() &&
    (state.sync.kind === 'idle' ||
      (state.sync.kind === 'error' &&
        (!row?.pending || d.pendingReuseSync || Boolean(d.base.pendingReuseDraft))))
  ) {
    const before = d.base
    const lang = locale
    const unchanged = Boolean(
      row &&
        row.latest_snapshot_seq === before.seq &&
        row.record_revision === before.revision &&
        row.title === before.fields.title &&
        !d.incompleteDetail &&
        !d.pendingReuseSync,
    )
    if (!unchanged || before.capabilities?.save || before.capabilities?.analyze) {
      const cloud = await rpc('project.get', { id: d.base.id, locale })
      if (!d.saving && d === current() && before === d.base && lang === locale) {
        d.incompleteDetail = false
        reconcilePendingReuse(d, cloud, Boolean(row?.pending))
        if (cloud.rejectedReuseDraft && !cloud.pendingReuseDraft) d.pendingReuseSync = false
        if ((cloud.seq ?? 0) > (before.seq ?? 0)) updatedId = d.base.id
        for (const k of d.dirtyFields)
          if (JSON.stringify(d.fields[k]) === JSON.stringify(effectiveFieldValue(cloud, k)))
            d.dirtyFields.delete(k)
        merge(d, cloud)
        draw()
      }
    }
  }
  if (active && signed()) await refreshBotState(active)
}
function updateBar() {
  const u = state.update!
  return group(
    'updateBar',
    group(
      'updateInfo',
      el('strong', 'updateTitle', t('update.available', { latest: u.latestVersion, current: u.currentVersion })),
      label(t('update.hint'), 'muted updateHint'),
    ),
    group(
      'updateActions',
      button(
        t('update.copyBtn'),
        () => copyText(u.command, 'update.copiedToast'),
        'filled updateCopyBtn',
      ),
      button(
        t('update.dismiss'),
        async () => {
          apply(await rpc('update.dismiss', { version: u.latestVersion }))
        },
        'outline updateDismissBtn',
      ),
    ),
  )
}
function authBanner() {
  if (signed()) {
    if (state.auth.persistPending) {
      return group(
        'authBanner warn',
        label(t('auth.persistPending'), 'bannerText'),
        group(
          'bannerActions',
          button(
            t('auth.retryReadBtn'),
            async () => {
              apply(await rpc('auth.retry', undefined))
            },
            'outline authRetryBtn',
          ),
        ),
      )
    }
    if (state.auth.temporary) return el('p', 'notice', t('auth.keyringUnavailable'))
    return null
  }
  if (state.auth.flowNotice === 'cancelled') {
    return group('authBanner info', label(t('auth.signInCancelled'), 'bannerText'))
  }
  if (state.auth.flowNotice === 'timed_out') {
    return group('authBanner warn', label(t('auth.signInTimedOut'), 'bannerText'))
  }
  if (state.auth.reason === 'keyring_read_failed' || state.auth.reason === 'keyring_unavailable') {
    return group(
      'authBanner warn',
      label(t('auth.keyringReadFailed'), 'bannerText'),
      group(
        'bannerActions',
        button(
          t('auth.retryReadBtn'),
          async () => {
            apply(await rpc('auth.retry', undefined))
          },
          'outline authRetryBtn',
        ),
        button(t('auth.signInAgainBtn'), signIn, 'filled authSignInBtn'),
      ),
    )
  }
  if (state.auth.status === 'expired' || state.auth.reason === 'session_expired') {
    return group(
      'authBanner warn',
      label(t('auth.expiredNotice'), 'bannerText'),
      group('bannerActions', button(t('auth.signInAgainBtn'), signIn, 'filled authSignInBtn')),
    )
  }
  return null
}
function resetCloudView(data: SystemWorkbenchData, old?: SystemWorkbenchState) {
  const fresh = createInitialWorkbenchState(data)
  if (!old) return fresh
  return {
    ...fresh,
    activeStep: old.activeStep,
    selectedMaterialId: old.selectedMaterialId,
    activeCheckByMaterial: old.activeCheckByMaterial,
    previewCsvOverride: old.previewCsvOverride,
    previewJsonOverride: old.previewJsonOverride,
    previewPendingConfirm: old.previewPendingConfirm,
    previewSourceKind: old.previewSourceKind,
    importCheckStage: old.importCheckStage,
  }
}

async function saveCloud(editor: Editor, draft: WorkbenchDraft) {
  const id = editor.base.id
  const currentDraft = () => drafts.get(id) === draft && editors.get(id) === editor
  if (draft.saving || draft.error === 'conflict' || !currentDraft()) return
  draft.saving = true
  delete draft.error
  draw()
  try {
    const result = await rpc('workbench.save', draft.input)
    if (!currentDraft()) return
    if ('error' in result) {
      draft.error = result.error
      if (result.error === 'conflict') {
        const latest = await rpc('project.get', { id, locale })
        if (currentDraft()) {
          merge(editor, latest)
          const local = workbenchStates.get(id)
          if (local) delete local.cloudVersion
        }
      }
    } else {
      drafts.delete(id)
      const view = versionOf(editor.base)
      if (
        id === result.project_id &&
        view.snapshotSeq === result.snapshot_seq &&
        view.revision === result.revision &&
        view.workbenchRevision === draft.input.workbenchRevision
      ) {
        const confirmedCloudLineage = Boolean(
          editor.base.sourceLineage &&
            result.workbench &&
            typeof result.workbench === 'object' &&
            'extensions' in result.workbench &&
            result.workbench.extensions &&
            typeof result.workbench.extensions === 'object' &&
            'community_source' in result.workbench.extensions,
        )
        editor.base = {
          ...editor.base,
          workbench: result.workbench,
          ...(confirmedCloudLineage && editor.base.sourceLineage
            ? { sourceLineage: { ...editor.base.sourceLineage, persistence: 'cloud' } }
            : {}),
        }
      }
      const savedWbRev =
        result.workbench &&
        typeof result.workbench === 'object' &&
        'workbench_revision' in result.workbench &&
        typeof (result.workbench as { workbench_revision?: unknown }).workbench_revision === 'number'
          ? (result.workbench as { workbench_revision: number }).workbench_revision
          : (draft.input.workbenchRevision ?? 0) + 1
      saveReceipts.set(id, {
        revision: result.revision,
        snapshotSeq: result.snapshot_seq,
        workbenchRevision: savedWbRev,
        savedAt: Date.now(),
      })
    }
  } catch {
    if (!draft.error) draft.error = 'unavailable'
  } finally {
    draft.saving = false
    if (current() === editor) draw()
  }
}

function renderSave(
  view: HTMLElement,
  editor: Editor,
  draft: WorkbenchDraft,
  canSave: boolean,
  cloud: SystemWorkbenchData,
) {
  const bar = view.querySelector('.swTopBar')!
  if (draft.error === 'conflict') {
    const compare = el('details', 'swCompare swConflict')
    compare.open = true
    const table = group('swDifference', label(t('wb.localDraft')), label(t('wb.currentProject')))
    for (const change of draft.input.changes) {
      table.append(
        el('span', '', changeSummary(draft.view, change)),
        el('span', '', changeSummary(cloud, change)),
      )
    }
    const raw = el('details')
    raw.append(
      el('summary', '', t('wb.rawChanges')),
      el('pre', 'swImportRawJson', JSON.stringify(draft.input.changes, null, 2)),
      el('pre', 'swImportRawJson', JSON.stringify(editor.base.workbench, null, 2)),
    )
    const cloudVersionInfo = versionOf(editor.base)
    const reconcile = reconcileDraftWithCloud(draft, cloudWorkbenchOf(editor.base))
    const hasOverlap = reconcile.kind === 'overlap'
    const conflictSummary = el(
      'p',
      hasOverlap ? 'warn swConflictSummary' : 'muted swConflictSummary',
      t(hasOverlap ? 'wb.conflictOverlapSummary' : 'wb.conflictVersionSummary', {
        localRev: draft.input.workbenchRevision ?? 0,
        cloudRev: cloudVersionInfo.workbenchRevision ?? 0,
      }),
    )
    conflictSummary.dataset.conflictKind = hasOverlap ? 'overlap' : 'disjoint'
    const rebaseRetryBtn = button(
      t('wb.rebaseAndRetry'),
      async () => {
        const id = editor.base.id
        const latest = await rpc('project.get', { id, locale })
        merge(editor, latest)
        const latestCloud = cloudWorkbenchOf(editor.base)
        const freshReconcile = reconcileDraftWithCloud(draft, latestCloud)
        if (freshReconcile.kind === 'overlap') {
          draft.overlaps = freshReconcile.overlaps
          draft.error = 'conflict'
          draw()
          return
        }
        if (!freshReconcile.changes.length) {
          drafts.delete(id)
          const local = workbenchStates.get(id)
          if (local) local.cloudVersion = JSON.stringify(versionOf(editor.base))
          draw()
          return
        }
        const latestVersion = versionOf(editor.base)
        const rebasedDraft: WorkbenchDraft = {
          base: latestCloud,
          view: draft.view,
          retained: true,
          input: {
            ...draft.input,
            ...latestVersion,
            changes: freshReconcile.changes,
            extensions: workbenchExtensionsOf(editor.base, latestCloud),
            requestKey: key(),
          },
        }
        drafts.set(id, rebasedDraft)
        const local = workbenchStates.get(id)
        if (local) local.cloudVersion = JSON.stringify(latestVersion)
        await saveCloud(editor, rebasedDraft)
      },
      'swPrimaryBtn',
    )
    rebaseRetryBtn.dataset.action = 'rebase-retry-save'
    const forceOverwriteBtn = button(
      t('wb.overwriteCloudWithDraft'),
      async () => {
        const id = editor.base.id
        const reviewedVersion = versionOf(editor.base)
        const latest = await rpc('project.get', { id, locale })
        merge(editor, latest)
        const latestCloud = cloudWorkbenchOf(editor.base)
        const latestVersion = versionOf(editor.base)
        if (
          latestVersion.workbenchRevision !== reviewedVersion.workbenchRevision ||
          latestVersion.revision !== reviewedVersion.revision ||
          latestVersion.snapshotSeq !== reviewedVersion.snapshotSeq
        ) {
          const freshReconcile = reconcileDraftWithCloud(draft, latestCloud)
          draft.overlaps = freshReconcile.kind === 'overlap' ? freshReconcile.overlaps : undefined
          draft.error = 'conflict'
          draw()
          return
        }
        const forcedChanges = draft.input.changes.map((ch) => {
          if (ch.op !== 'order_groups' || !latestCloud) return ch
          const cloudOnly = latestCloud.group_order.filter((gid) => !ch.group_order.includes(gid))
          return cloudOnly.length ? { ...ch, group_order: [...ch.group_order, ...cloudOnly] } : ch
        })
        const forcedDraft: WorkbenchDraft = {
          base: latestCloud,
          view: draft.view,
          retained: true,
          input: {
            ...draft.input,
            ...latestVersion,
            changes: forcedChanges,
            extensions: workbenchExtensionsOf(editor.base, latestCloud),
            requestKey: key(),
          },
        }
        drafts.set(id, forcedDraft)
        const local = workbenchStates.get(id)
        if (local) local.cloudVersion = JSON.stringify(latestVersion)
        await saveCloud(editor, forcedDraft)
      },
      'swSecondaryBtn',
    )
    forceOverwriteBtn.dataset.action = 'force-overwrite-save'
    const discardBtn = button(
      translate(locale, 'wb.discardDraftAndUseCloudCopy'),
      () => {
        drafts.delete(editor.base.id)
        workbenchStates.delete(editor.base.id)
        draw()
      },
      hasOverlap ? 'swPrimaryBtn' : 'swSecondaryBtn',
    )
    discardBtn.dataset.action = 'discard-conflict-draft'
    compare.append(
      el('summary', '', t('wb.conflict')),
      conflictSummary,
      table,
      raw,
      group('swConflictActions', hasOverlap ? discardBtn : rebaseRetryBtn, hasOverlap ? forceOverwriteBtn : discardBtn),
    )
    bar.after(compare)
  } else {
    if (draft.error) bar.after(el('p', 'swImportError', t(`wb.${draft.error}`)))
    const save = button(
      draft.saving ? t('sync.saving') : translate(locale, 'wb.saveToCloud'),
      () => saveCloud(editor, draft),
      'swSecondaryBtn',
    )
    save.dataset.action = 'save-workbench'
    save.disabled = draft.saving || !canSave
    bar.append(save)
    if (draft.retained && !draft.saving) {
      const discard = button(
        translate(locale, 'wb.discardDraftAndUseCloudCopy'),
        () => {
          drafts.delete(editor.base.id)
          workbenchStates.delete(editor.base.id)
          draw()
        },
        'swSecondaryBtn',
      )
      discard.dataset.action = 'discard-conflict-draft'
      bar.append(discard)
    }
  }
  if (draft.saving || draft.error === 'conflict' || draft.retained) {
    view.querySelectorAll<HTMLElement>('.swGrid, .swImportGrid').forEach((grid) => {
      grid.inert = true
    })
  }
}

function draw() {
  if (!state) {
    if (problem) root.replaceChildren(button(t('sync.error'), () => pull(false), 'outline'))
    return
  }
  const activeEditor = current()
  if (activeEditor && !activeEditor.editing && shouldUseSystemWorkbench()) {
    const real = activeEditor.base
    const fixture = real.workbench && 'sample' in real.workbench && real.workbench.sample
    const detail: Detail =
      sampling || fixture
        ? {
            ...real,
            id: sampling ? 'sample-env-sampler' : real.id,
            workbench: createEnvironmentalSamplerPayload(locale),
            capabilities: undefined,
          }
        : real
    const botRun = botRuns.get(detail.id) ?? null
    const baseWbData: SystemWorkbenchData = detail.workbench
      ? normalizeWorkbenchPayload(detail.workbench, detail, state, botRun, locale)
      : buildWorkbenchFromDetail(detail, state, botRun, locale)
    const { id } = detail
    const version = versionOf(detail)
    const context = JSON.stringify([version, locale, baseWbData.bomContentFingerprint, baseWbData.canAnalyze])
    const previous = workbenchStates.get(id)
    let prevWbState = invalidateStaleCloudOverrides(previous, baseWbData)
    let draft = drafts.get(id)
    if (contexts.has(id) && contexts.get(id) !== context) {
      bumpAskSeq(id)
      if (prevWbState) prevWbState = exitMultiSelect(prevWbState)
    }
    if (!baseWbData.agentConnection.connected && requests.has(id)) bumpAskSeq(id)
    contexts.set(id, context)
    const cloudVersion = JSON.stringify(version)
    if ((baseWbData.cloud || draft) && previous && previous.cloudVersion !== cloudVersion) {
      if (draft) draft.error = 'conflict'
      prevWbState = resetCloudView(baseWbData, prevWbState)
    }
    const wbData = applyCommittedWorkbenchData(baseWbData, prevWbState, locale)
    const wbState = reconcileWorkbenchState(prevWbState, wbData)
    wbState.cloudVersion = cloudVersion
    workbenchStates.set(detail.id, wbState)
    const canSave = Boolean(detail.capabilities?.save && baseWbData.cloud && writable())
    if (canSave && !draft?.saving && draft?.error !== 'conflict' && !draft?.retained) {
      const changes = changesFor(baseWbData, wbData, wbState)
      if (!changes.length) {
        drafts.delete(id)
        draft = undefined
      } else if (JSON.stringify(changes) !== JSON.stringify(draft?.input.changes)) {
        draft = {
          base: draft?.base ?? baseWbData.cloud,
          view: wbData,
          input: {
            ...version,
            changes,
            requestKey: key(),
            extensions: workbenchExtensionsOf(detail, baseWbData.cloud),
          },
        }
        drafts.set(id, draft)
      } else if (draft) {
        if (!draft.base && baseWbData.cloud) draft.base = baseWbData.cloud
        draft.view = wbData
      }
    }
    root.classList.add('swActive')
    const scroll = root.scrollTop
    const wbView = renderSystemWorkbench(wbData, wbState, locale, {
      onBack: () => {
        if (sampling) {
          leaveWorkbench(id)
          draw()
        } else go(tab)
      },
      onEditBom:
        !sampling && !draft?.saving && writable()
          ? () => {
              activeEditor.editing = true
              draw()
              root.querySelector<HTMLTextAreaElement>('.materials')?.focus()
            }
          : undefined,
      onSample:
        !sampling && !fixture
          ? () => {
              leaveWorkbench(id)
              sampling = true
              ++importReadSeq
              draw()
            }
          : undefined,
      onQuestion: (question) => {
        const latest = workbenchStates.get(id) ?? wbState
        bumpAskSeq(id)
        workbenchStates.set(id, {
          ...latest,
          question,
          agentAnalysisBusy: false,
          agentAnalysisError: undefined,
          agentAnalysisResult: undefined,
        })
        if (latest.agentAnalysisBusy || latest.agentAnalysisError || latest.agentAnalysisResult) draw()
      },
      onSelectStep: (step) => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, selectWorkbenchStep(latest, step))
        draw()
      },
      onToggleSource: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, { ...latest, sourceExpanded: !latest.sourceExpanded })
        draw()
      },
      onSelectMaterial: (materialId) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, selectMaterial(latest, wbData, materialId))
        draw()
      },
      onSelectCheck: (materialId, checkId) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, selectMaterialCheck(latest, wbData, materialId, checkId))
        draw()
      },
      onSetCheckStatus: (materialId, checkId, status) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, setCheckStatus(latest, wbData, materialId, checkId, status))
        draw()
      },
      onSkipCheck: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, skipActiveCheck(latest, wbData))
        draw()
      },
      onAddGroup: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, openGroupModal(latest, wbData, locale))
        draw()
      },
      onMoveGroup: (groupId, direction) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, moveGroup(latest, wbData, groupId, direction))
        draw()
      },
      onReorderGroup: (sourceGroupId, targetGroupId) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, reorderGroup(latest, wbData, sourceGroupId, targetGroupId))
        draw()
      },
      onAssignMaterialGroup: (materialId, targetGroupId) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, assignMaterialToGroup(latest, wbData, materialId, targetGroupId))
        draw()
      },
      onUndoNewGroup: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, undoNewGroup(latest))
        draw()
      },
      onEditRelations: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, openRelationModal(latest, wbData))
        draw()
      },
      onEnterMultiSelect: () => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, enterMultiSelect(latest, wbData))
        draw()
      },
      onExitMultiSelect: () => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, exitMultiSelect(latest))
        draw()
      },
      onToggleMultiSelectMaterial: (materialId) => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, toggleMultiSelectMaterial(latest, wbData, materialId))
        draw()
      },
      onRemoveMultiSelectMaterial: (materialId) => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, removeMultiSelectMaterial(latest, materialId))
        draw()
      },
      onClearMultiSelect: () => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, clearMultiSelect(latest))
        draw()
      },
      onAskAgentRelations: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        if (
          !latest.multiSelectActive ||
          latest.multiSelectIds.length < 2 ||
          !(latest.question ?? t('wb.question')).trim() ||
          latest.agentAnalysisBusy
        ) {
          return
        }
        const projectId = detail.id
        const capturedIds = [...latest.multiSelectIds]
        const capturedMatById = new Map(wbData.materials.map((m) => [m.id, m]))
        const capturedKeys = capturedIds.map((id) => {
          const mat = capturedMatById.get(id)
          return mat ? getMaterialIdentityKey(mat) : id
        })
        const capturedLocale = locale
        const seq = bumpAskSeq(projectId)
        if (!wbData.agentConnection.connected) {
          const answer = synthesizeSelectedRelationAnalysis(wbData, capturedIds, capturedLocale)
          workbenchStates.set(id, { ...latest, agentAnalysisResult: answer, agentAnalysisError: undefined })
          draw()
          return
        }
        const nextBusy: SystemWorkbenchState = { ...latest, agentAnalysisBusy: true }
        delete nextBusy.agentAnalysisResult
        delete nextBusy.agentAnalysisError
        workbenchStates.set(projectId, nextBusy)
        draw()

        const matchesCapturedSelection = (s: SystemWorkbenchState | undefined): s is SystemWorkbenchState =>
          Boolean(
            s &&
              s.agentAnalysisBusy === true &&
              s.multiSelectActive &&
              s.multiSelectIds.length === capturedIds.length &&
              s.multiSelectIds.every((id, idx) => id === capturedIds[idx]) &&
              capturedIds.every((id, idx) => {
                const stored = s.multiSelectKeys?.[id]
                return stored === undefined || stored === capturedKeys[idx]
              }),
          )

        const question = latest.question ?? t('wb.question')
        const ask = async () => {
          const local = () =>
            relationAnalysisAdapter({
              projectId,
              data: wbData,
              selectedMaterialIds: capturedIds,
              question,
              locale: capturedLocale,
            })
          if (
            !detail.capabilities?.analyze ||
            !wbData.cloud ||
            !wbData.agentConnection.connected ||
            !capturedIds.every((id) => capturedMatById.get(id)?.binding)
          )
            return local()
          const requestId = key()
          requests.set(id, requestId)
          const relations = wbData.relations.flatMap(relationInput)
          const input = {
            ...version,
            requestId,
            question,
            locale: capturedLocale,
            selectedMaterialIds: capturedIds,
            shippingCountry: detail.fields.country || null,
            relations,
            timeoutMs: profile.timeouts.default,
            adoptedRelationIds: relations.filter((r) => r.status === 'adopted').map((r) => r.relation_id),
          }
          try {
            const result = await rpc('workbench.analyzeRelations', input).catch(() => null)
            if (!result || ('error' in result && result.error === 'unavailable')) return local()
            if ('error' in result)
              throw new Error(
                translate(capturedLocale, result.error === 'timeout' ? 'wb.timeout' : 'wb.cancelled'),
              )
            const answer = checkedAnalysis(
              input,
              result,
              wbData,
              synthesizeSelectedRelationAnalysis(wbData, capturedIds, capturedLocale),
            )
            if (!answer) throw new Error(translate(capturedLocale, 'wb.stale'))
            return answer
          } finally {
            if (requests.get(id) === requestId) requests.delete(id)
          }
        }
        void ask()
          .then((analysis) => {
            const cur = workbenchStates.get(projectId)
            if (
              getAskSeq(projectId) !== seq ||
              current() !== activeEditor ||
              locale !== capturedLocale ||
              !matchesCapturedSelection(cur)
            ) {
              return
            }
            const nextState: SystemWorkbenchState = {
              ...cur,
              agentAnalysisBusy: false,
              agentAnalysisResult: analysis,
            }
            delete nextState.agentAnalysisError
            workbenchStates.set(projectId, nextState)
          })
          .catch((err: unknown) => {
            const cur = workbenchStates.get(projectId)
            if (
              getAskSeq(projectId) !== seq ||
              current() !== activeEditor ||
              locale !== capturedLocale ||
              !matchesCapturedSelection(cur)
            ) {
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            const nextState: SystemWorkbenchState = {
              ...cur,
              agentAnalysisBusy: false,
              agentAnalysisError: msg,
            }
            delete nextState.agentAnalysisResult
            workbenchStates.set(projectId, nextState)
          })
          .finally(() => {
            if (getAskSeq(projectId) !== seq) return
            clearAskBusyState(projectId)
            if (current() === activeEditor) draw()
          })
      },
      onPreviewSource: (kind) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, previewImportSource(latest, wbData, kind))
        draw()
      },
      onImportFile: async (kind, file) => {
        const readSeq = ++importReadSeq
        const baseline = wbState.lastCloudBaseline
        const stillCurrent = () => current() === activeEditor && readSeq === importReadSeq
        try {
          const rawText = await file.text()
          if (!stillCurrent()) return
          const parsed =
            kind === 'csv'
              ? parseCsvImport(rawText, file.name, locale)
              : parseSystemModelJson(rawText, file.name, locale)
          const latest = workbenchStates.get(detail.id) ?? wbState
          workbenchStates.set(detail.id, previewImportSource(latest, baseline, kind, parsed))
        } catch (err) {
          if (!stillCurrent()) return
          const message =
            (err instanceof Error && err.message.trim()) ||
            translate(locale, 'wb.couldNotReadFile', { fileName: file.name })
          const latest = workbenchStates.get(detail.id) ?? wbState
          workbenchStates.set(detail.id, setImportError(latest, message))
        }
        draw()
      },
      onToggleRawSource: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, toggleRawSource(latest))
        draw()
      },
      onConfirmImport: () => {
        if (baseWbData.readOnlyRaw !== undefined) return
        if (current() !== activeEditor || activeEditor.base !== real) return
        const latest = workbenchStates.get(detail.id)
        if (!latest?.previewPendingConfirm) return
        const nextState = confirmImportAndStartChecks(latest, wbData)
        if (nextState.previewPendingConfirm) return
        bumpAskSeq(detail.id)
        workbenchStates.set(detail.id, nextState)
        if (!sampling && !fixture && latest.previewSourceKind === 'csv' && latest.previewCsvOverride) {
          persistImportedMaterials(latest.previewCsvOverride.rawText)
        }
        draw()
      },
      onAdvanceCheckStage: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, advanceImportCheckStage(latest))
        draw()
      },
      onToggleDraftRelation: (relationId) => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, toggleDraftRelation(latest, relationId))
        draw()
      },
      onCommitImportRelations: () => {
        bumpAskSeq(detail.id)
        const latest = workbenchStates.get(detail.id) ?? wbState
        const nextState = commitImportRelations(latest, wbData)
        workbenchStates.set(detail.id, nextState)
        draw()
      },
      onSkipImportChecks: () => {
        const latest = workbenchStates.get(detail.id) ?? wbState
        workbenchStates.set(detail.id, skipImportChecks(latest, wbData))
        draw()
      },
      onAgentStatusClick: () => {
        run(() => (signed() ? refreshNow() : signIn()))
      },
    })
    const bar = wbView.querySelector('.swTopBar')!
    const swLineage = !sampling && !fixture ? renderSourceLineageBadge(real) : null
    if (swLineage) bar.append(swLineage)
    bar.append(languageSwitch())
    if (signed()) bar.append(button(translate(locale, 'wb.account'), menu, 'swAccount swLinkAction'))
    if (!sampling && !fixture && canPublishCommunity(real)) {
      const pubBtn = button(
        t('publish.triggerBtn'),
        () => {
          if (canPublishCommunity(real)) openPublishDrawer(real)
        },
        'swSecondaryBtn swPublishBtn',
      )
      pubBtn.dataset.action = 'open-publish'
      bar.append(pubBtn)
    }
    if (!canSave) {
      if (sampling || fixture) {
        bar.append(label(t('wb.session'), 'swSession'))
      } else if (!signed()) {
        bar.append(
          group(
            'swDegradedSave',
            label(t('wb.degradedSignIn'), 'swSession warn'),
            button(t('topbar.signIn'), signIn, 'swSecondaryBtn swRecoverSaveBtn'),
          ),
        )
      } else if (!writable()) {
        bar.append(
          group(
            'swDegradedSave',
            label(t('wb.degradedReadOnly'), 'swSession warn'),
            button(t('sync.readOnly'), signIn, 'swSecondaryBtn swRecoverSaveBtn'),
          ),
        )
      } else {
        bar.append(
          group(
            'swDegradedSave',
            label(t('wb.degradedCapability'), 'swSession warn'),
            button(t('wb.refreshCapabilities'), () => refreshNow(), 'swSecondaryBtn swRecoverSaveBtn'),
          ),
        )
      }
    } else if (!draft) {
      const rec = saveReceipts.get(detail.id)
      if (rec) {
        const recText =
          rec.workbenchRevision != null
            ? t('wb.savedReceipt', { rev: rec.revision, wbRev: rec.workbenchRevision })
            : t('wb.savedProjectReceipt', { rev: rec.revision, seq: rec.snapshotSeq ?? 0 })
        const pill = label(recText, 'swSaveReceipt')
        pill.dataset.saveReceipt = 'true'
        bar.append(pill)
      }
    }
    if (draft) renderSave(wbView, activeEditor, draft, canSave, baseWbData)

    const question = root.querySelector<HTMLInputElement>('.swQuestion')
    const restoreQuestion = question && document.activeElement === question
    const panes = ['.swGroups', '.swGraphViewport', '.swRelationList', '.swImportMain', '.swInspector']
    const offsets = panes.map((selector) => root.querySelector(selector))
    root.replaceChildren(wbView)
    panes.forEach((selector, index) => {
      const old = offsets[index]
      if (old) wbView.querySelector(selector)?.scrollTo(old.scrollLeft, old.scrollTop)
    })
    if (restoreQuestion) {
      const next = wbView.querySelector<HTMLInputElement>('.swQuestion')
      next?.focus()
      next?.setSelectionRange(question.selectionStart, question.selectionEnd)
    }
    root.scrollTop = scroll
    syncRelationDialog(detail.id, wbData, wbState)
    syncGroupDialog(detail.id, wbData, wbState)
    return
  }
  if (activeEditor) {
    leaveWorkbench(activeEditor.base.id)
    closeWorkbenchRelationModalState(activeEditor.base.id)
    closeWorkbenchGroupModalState(activeEditor.base.id)
  }
  destroyRelationDialog()
  destroyGroupDialog()
  root.classList.remove('swActive')
  const focus = document.activeElement
  const restore =
    focus instanceof HTMLTextAreaElement || focus instanceof HTMLInputElement
      ? {
          key: focus.getAttribute('aria-label'),
          start: focus.selectionStart,
          end: focus.selectionEnd,
          top: focus.scrollTop,
        }
      : null
  const scroll = root.scrollTop
  if (tab === 'community' && !canBrowseCommunity()) tab = signed() ? 'all' : 'quick'
  const head = group('head', top())
  if (!active && !creating) head.append(toolbar())
  const suggestion = state.projects.find((p) => p.id === suggestedId && p.id === state.focusedLinkedProjectId)
  if (active && suggestion) head.append(followBar(suggestion, true))
  if (active && active === updatedId)
    head.append(
      group(
        'follow updated',
        label(t('reflow.updatedBanner'), 'truncate'),
        icon('close', t('close'), () => {
          updatedId = ''
          draw()
        }),
      ),
    )
  const page = current()
    ? workbench(current()!)
    : creating
      ? newProject()
      : tab === 'quick'
        ? calculator()
        : tab === 'community'
          ? communityView()
          : list()
  root.replaceChildren(head)
  if (state.update) root.append(updateBar())
  if (flow || state.auth.status === 'signing_in') {
    root.append(loginBar())
  } else {
    const banner = authBanner()
    if (banner) root.append(banner)
  }
  if (problem) root.append(el('p', 'notice warn', t('error')))
  root.append(page)
  if (restore?.key && !document.querySelector('dialog[open]')) {
    const next = [...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea,input')].find(
      (v) => v.getAttribute('aria-label') === restore.key,
    )
    if (next) {
      next.focus({ preventScroll: true })
      if (restore.start != null) next.setSelectionRange(restore.start, restore.end)
      next.scrollTop = restore.top
    }
  }
  root.scrollTop = scroll
}
document.addEventListener('keydown', (e) => {
  if (!state || document.querySelector('dialog') || e.isComposing) return
  if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    const d = current()
    if (d?.editing) {
      e.preventDefault()
      requestCancelBomEdit(d, true)
    }
    return
  }
  if (!(e.metaKey || e.ctrlKey)) return
  if (
    e.key.toLowerCase() === 'f' &&
    signed() &&
    !active &&
    !creating &&
    !(e.target instanceof Element && e.target.closest('input,textarea,select'))
  ) {
    e.preventDefault()
    if (tab === 'quick') tab = 'all'
    focusSearch()
  }
  if (e.key.toLowerCase() === 's' && current()) {
    e.preventDefault()
    run(() => save(current()!))
  }
})
let lastCloudPull = Date.now()
let pollInFlight = false
const poller = createAdaptivePoller({
  activeMs: 3000,
  idleMs: 15000,
  isActive: hasActiveBotWork,
  tick: () => {
    const d = current()
    if (pollInFlight || document.hidden || !d || !signed()) return
    pollInFlight = true
    run(async () => {
      try {
        const now = Date.now()
        if (idle(d) && now - lastCloudPull >= 15000) {
          lastCloudPull = now
          await pull(true)
        } else if (active) {
          await refreshBotState(active)
        }
      } finally {
        pollInFlight = false
      }
    })
  },
})
poller.start()
if (typeof window.matchMedia === 'function') {
  for (const media of ['(min-width: 960px)', '(min-width: 1200px)', '(min-width: 1280px)']) {
    window.matchMedia(media).addEventListener?.('change', () => {
      if (state && current()) draw()
    })
  }
}
root.replaceChildren(...Array.from({ length: 5 }, () => group('skeleton')))
subscribe(
  () => state,
  (force) => run(() => pull(force)),
  () => {
    void rpc('auth.pollNow', undefined).catch(() => {})
  },
)
run(async () => {
  await pull(false)
  if (signed()) await pull(true)
})
async function refreshNow() {
  apply(await rpc('projects.refresh', undefined))
  if (current()) await pull(false)
}
