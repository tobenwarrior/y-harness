/**
 * Composer provider, model, effort, and speed picker over the shared ModelDirectory.
 * Provider browsing remains local until an explicit qualified model selection succeeds.
 * Escape and Shift+Tab leave a pane before closing; reopening discards provider drafts.
 * A selection completion belongs only to the menu opening that submitted it.
 */
import { MenuSurface } from '@yharness/client-ui-primitives'
import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent, type FocusEvent,
} from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import type { ModelReasoningEffort, ModelSelection } from '@yharness/api-remotes/client'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseFillRegular,
  IconDataOutlineRegular, IconWarningOutlineRegular, Input, rankByName, StateDot, Toast,
} from '@yharness/client-ui-primitives'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@yharness/client-ui-slots'
import type { ModelLabelOwner, ModelSelectInjected } from './slots.ts'
import css from './ModelSelect.module.css'
import { orderModelProviders } from './provider-order.ts'
import { SelectionOption } from './SelectionOption.tsx'

/** Which pane the dropdown shows: the root menu or one drilled-in list. */
type Pane = 'root' | 'provider' | 'model' | 'effort' | 'speed'

/** One dynamic effort row; undefined means preserve the provider default. */
interface EffortChoice {
  key: string
  effort: string | undefined
  label: string
}

/** One dynamic speed row; 'default' is the adapter's standard-speed tier. */
interface TierChoice {
  key: string
  tier: string
  label: string
}

/** Unplaced portal card: hidden but laid out at a fixed origin so offsetWidth/offsetHeight are real (Menu primitive's measure pass). */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/**
 * Render the composer model seat.
 * @param props - owner share (locked) + injected face (shared directory
 * store/verbs) + the standard locale seat.
 * @returns the trigger and, while open, the two-level menu.
 */
export function ModelSelect(
  { locked, available, directory, load, select, runComparison, t, renderSlot }:
  ModelSelectInjected & Pick<PropsRuntime<'conversation.input.model'>, 'locked'> & PropsLocale<'model'>
    & Omit<PropsRenderSlots<'conversation.input.model.label'>, 'SessionProvider'>,
) {
  const state = useSyncExternalStore(
    fn => directory.subscribe(fn),
    () => directory.getSnapshot(),
  )
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<Pane>('root')
  const [rootQuery, setRootQuery] = useState('')
  const [rootHighlightedIndex, setRootHighlightedIndex] = useState<number | null>(null)
  const [query, setQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null)
  const [selectionFocus, setSelectionFocus] = useState(false)
  const [providerDraft, setProviderDraft] = useState<{ provider: string; base: string } | null>(null)
  /** Shift-clicked model routes for the optional same-prompt comparison run. */
  const [comparisonSelections, setComparisonSelections] = useState<ReadonlyMap<string, ModelSelection>>(() => new Map())
  const comparisonInFlight = useRef(false)
  const [comparisonPending, setComparisonPending] = useState(false)
  const menuGeneration = useRef(0)
  // The in-menu error strip serves catalog loads (its Retry re-runs the
  // load); a rejected SELECTION announces through the transient toast
  // instead, so the strip renders only while the latest failure-capable
  // action was a load.
  const lastActionRef = useRef<'load' | 'select'>('load')
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const rootSearchRef = useRef<HTMLInputElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuPos, setMenuPos] = useState<CSSProperties | null>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  /** Model rows by their position in the selected provider's filtered list. */
  const modelRefs = useRef(new Map<number, HTMLButtonElement>())
  const id = useId()

  const accountProviderName = t('provider.account')
  const groups = useMemo(() => orderModelProviders(state.groups).map(group => ({
    ...group,
    provider: {
      id: group.id,
      name: group.id === 'deepseek-account' ? accountProviderName : group.name,
    },
  })), [state.groups, accountProviderName])
  const choices = useMemo(() => groups.flatMap(group =>
    group.models.map(model => ({
      group,
      model,
      selection: {
        provider: group.id,
        model: model.id,
        ...model.reasoning?.defaultEffort === undefined
          ? {}
          : { reasoningEffort: model.reasoning.defaultEffort },
      } satisfies ModelSelection,
    }))), [groups])
  const selectionKey = JSON.stringify(state.current)
  useEffect(() => {
    if (providerDraft !== null && providerDraft.base !== selectionKey) setProviderDraft(null)
  }, [providerDraft, selectionKey])
  // An authoritative change invalidates a draft without waiting for an effect.
  const providerId = providerDraft?.base === selectionKey ? providerDraft.provider : state.current?.provider
  const selectedGroup = groups.find(group => group.id === providerId)
  const selectedFailure = selectedGroup === undefined ? state.failures.find(failure => failure.id === providerId) : undefined
  const showSearch = (selectedGroup?.models.length ?? 0) > 4
  const visibleModels = useMemo(() => {
    if (selectedGroup === undefined) return []
    return rankByName(
      selectedGroup.models.map(model => ({ name: model.name, label: model.id, model })),
      showSearch ? query.trim() : '',
    ).map(({ model }) => ({ ...model, provider: selectedGroup.id }))
  }, [selectedGroup, query, showSearch])
  const currentVisibleIndex = visibleModels.findIndex(model =>
    state.current !== null && model.provider === state.current.provider && model.id === state.current.model)
  const activeModelIndex = Math.min(highlightedIndex ?? Math.max(0, currentVisibleIndex), visibleModels.length - 1)
  const selectedIndex = state.current === null
    ? -1
    : choices.findIndex(c => c.selection.provider === state.current?.provider && c.selection.model === state.current.model)
  const currentChoice = choices[selectedIndex]
  const providers = new Map([...state.failures, ...groups].map(provider => [
    provider.id,
    provider.id === 'deepseek-account' ? t('provider.account') : provider.name.trim() === '' ? provider.id : provider.name,
  ]))
  const providerOptions = orderModelProviders([...providers].map(([id, name]) => ({ id, name })))
  const providerLabelFor = (id: string): string => {
    const name = providers.get(id) ?? id
    return [...providers].some(([otherId, otherName]) => otherId !== id && otherName.trim() === name.trim())
      ? t('provider.route', { name, id }) : name
  }
  const rootSearchEnabled = choices.length > 4 || providerOptions.length > 1
  const rootMatches = useMemo(() => {
    if (!rootSearchEnabled || rootQuery.trim() === '') return []
    const candidates = choices.map(choice => ({
      ...choice,
      name: choice.model.name,
      label: [choice.group.provider.name, choice.group.id, choice.model.id, choice.model.description].filter(
        (part): part is string => part !== undefined,
      ).join(' '),
    }))
    return rankByName(candidates, rootQuery.trim())
  }, [choices, rootQuery, rootSearchEnabled])
  const activeRootIndex = Math.min(
    rootHighlightedIndex ?? 0,
    rootMatches.length - 1,
  )
  const providerLabel = providerId === undefined ? t('provider.select') : providerLabelFor(providerId)
  const modelLabelFor = (model: NonNullable<typeof selectedGroup>['models'][number]): string =>
    selectedGroup?.models.some(other => other.id !== model.id && other.name.trim() === model.name.trim()) === true
      ? t('model.route', { name: model.name, id: model.id }) : model.name
  const compatibleProvider = providerId === state.current?.provider
  const reasoning = currentChoice?.model.reasoning
  const effectiveEffort = state.current?.reasoningEffort ?? reasoning?.defaultEffort
  const effortLabel = reasoning === undefined
    ? state.retainedEffort
    : effectiveEffort === undefined
      ? t('effort.providerDefault')
      : reasoning.efforts.find(level => level.id === effectiveEffort)?.name ?? effectiveEffort
  const effortChoices = useMemo<readonly EffortChoice[]>(() => reasoning === undefined
    ? []
    : [
      ...reasoning.defaultEffort === undefined
        ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
        : [],
      ...reasoning.efforts.map((effort: ModelReasoningEffort) => ({
        key: `effort:${effort.id}`,
        effort: effort.id,
        label: effort.name,
      })),
    ], [reasoning, t])
  const serviceTiers = currentChoice?.model.serviceTiers
  // The adapter materializes its own default tier, so an unset conversation
  // value already reads as the tier the next request would use.
  const effectiveTier = state.current?.serviceTier ?? serviceTiers?.defaultTier
  const tierLabel = serviceTiers === undefined
    ? state.retainedTier
    : effectiveTier === undefined
      ? undefined
      : serviceTiers.tiers.find(choice => choice.id === effectiveTier)?.name ?? effectiveTier
  const tierChoices = useMemo<readonly TierChoice[]>(() => serviceTiers === undefined
    ? []
    : serviceTiers.tiers.map(tier => ({
      key: `tier:${tier.id}`,
      tier: tier.id,
      label: tier.name,
    })), [serviceTiers])
  const { pending } = state
  const busy = pending !== null

  const reload = (): void => {
    lastActionRef.current = 'load'
    load()
  }

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      // The portaled card is outside the trigger subtree; check both.
      if (rootRef.current?.contains(event.target as Node) === true) return
      if (menuRef.current?.contains(event.target as Node) === true) return
      menuGeneration.current += 1
      setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    return () => { document.removeEventListener('mousedown', closeOutside) }
  }, [open])

  useLayoutEffect(() => {
    setQuery('')
    setHighlightedIndex(null)
  }, [showSearch, providerId])

  // Pane switches unmount the focused row; restore focus inside the menu so
  // keyboard navigation remains available.
  const paneFocus = useRef<'drill' | 'rootSearch' | Exclude<Pane, 'root'> | null>(null)
  const previousShowSearch = useRef(showSearch)
  const previousProvider = useRef(providerId)
  useEffect(() => {
    const changedSearchMode = previousShowSearch.current !== showSearch
    const changedProvider = previousProvider.current !== providerId
    previousShowSearch.current = showSearch
    previousProvider.current = providerId
    const intent = paneFocus.current ?? ((changedSearchMode || changedProvider) && pane === 'model' ? 'drill' : null)
    paneFocus.current = null
    if (!open || intent === null) return
    if (intent === 'rootSearch') {
      rootSearchRef.current?.focus()
      return
    }
    if (intent === 'drill') {
      if (pane === 'model' && showSearch) {
        searchRef.current?.focus()
        return
      }
      // The checked row is the value in use; a pane without one opens on its
      // first model, not on a provider heading, so the first keystroke lands
      // where a choice can be made. Headings stay reachable by arrow.
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled]),[role="menuitemcheckbox"][aria-checked="true"]:not([disabled])')
      const rows = (item: HTMLButtonElement | null): boolean =>
        item !== null && item.getAttribute('role') === 'menuitemradio' && !item.disabled
      const target = checked
        ?? itemRefs.current.find(rows)
        ?? itemRefs.current.find(item => item !== null && !item.disabled)
      // Rows a selection in flight disabled cannot take the keyboard; the
      // trigger does, so the card's keys still reach the menu.
      ;(target ?? triggerRef.current)?.focus()
      return
    }
    const cell = itemRefs.current.find(item => item?.dataset.modelPane === intent)
    ;(cell !== null && cell !== undefined && !cell.disabled ? cell : triggerRef.current)?.focus()
  }, [open, pane, showSearch, providerId])

  useLayoutEffect(() => {
    if (open && pane === 'model' && activeModelIndex >= 0) {
      modelRefs.current.get(activeModelIndex)?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, pane, activeModelIndex, visibleModels])

  // The portal needs viewport coordinates from the trigger and the menu's
  // measured size before paint. Slot content can resize without parent renders.
  useLayoutEffect(() => {
    if (!available || !open) { setMenuPos(null); return }
    const place = (): void => {
      /* v8 ignore next 2 -- the trigger ref is attached whenever the menu is open. */
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect === undefined) return
      const MARGIN = 12
      const lw = menuRef.current?.offsetWidth ?? 0
      const lh = menuRef.current?.offsetHeight ?? 0
      let x = rect.right - lw
      let y = rect.top - 8 - lh
      if (lw > 0) x = Math.min(Math.max(x, MARGIN), window.innerWidth - lw - MARGIN)
      if (lh > 0) y = Math.min(Math.max(y, MARGIN), window.innerHeight - lh - MARGIN)
      setMenuPos({ left: x, top: y })
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    const menu = menuRef.current
    const observer = typeof ResizeObserver !== 'undefined' && menu !== null
      ? new ResizeObserver(place)
      : null
    if (menu !== null) observer?.observe(menu)
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [available, open, pane, state, query, rootQuery])

  if (!available) return null

  const show = (): void => {
    setSelectionFocus(false)
    triggerRef.current?.focus()
    setRootQuery('')
    setRootHighlightedIndex(null)
    setQuery('')
    setHighlightedIndex(null)
    setComparisonSelections(new Map())
    menuGeneration.current += 1
    setProviderDraft(null)
    if (state.current === null) paneFocus.current = 'drill'
    else if (rootSearchEnabled) paneFocus.current = 'rootSearch'
    setPane(state.current === null ? 'provider' : 'root')
    setOpen(true)
    reload()
  }

  const changeQuery = (next: string): void => {
    setQuery(next)
    setHighlightedIndex(0)
  }

  const changeRootQuery = (next: string): void => {
    setRootQuery(next)
    setRootHighlightedIndex(0)
  }

  const close = (restoreFocus = false): void => {
    menuGeneration.current += 1
    setOpen(false)
    setPane('root')
    setComparisonSelections(new Map())
    if (restoreFocus) queueMicrotask(() => { triggerRef.current?.focus() })
  }

  const closeAfterSelection = (): void => {
    setSelectionFocus(true)
    close(true)
  }

  const drill = (next: Pane): void => {
    setRootQuery('')
    setRootHighlightedIndex(null)
    setQuery('')
    setHighlightedIndex(null)
    paneFocus.current = 'drill'
    setPane(next)
  }

  /** Leave a drilled pane for the root one, handing the keyboard back to its cell. */
  const back = (from: Exclude<Pane, 'root'>): void => {
    if (state.current === null) {
      if (from === 'provider') close(true)
      else drill('provider')
      return
    }
    paneFocus.current = from
    setPane('root')
  }

  const moveFocus = (offset: number): void => {
    const items = itemRefs.current.filter(item => item !== null)
    if (items.length === 0) return
    const active = items.findIndex(item => item === document.activeElement)
    // Focus outside the rows (the trigger, which keeps it while the menu
    // opens) enters at the end the step comes from: the first row forward,
    // the last row backward.
    const next = active === -1
      ? (offset > 0 ? 0 : items.length - 1)
      : (active + offset + items.length) % items.length
    items[next]?.focus()
  }

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      // Escape backs out of a drilled pane first, then closes.
      if (pane !== 'root') back(pane)
      else close(true)
      return
    }
    if (!open) return
    if (pane === 'root' && rootSearchEnabled && event.target instanceof HTMLInputElement
      && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      if (!busy && rootMatches.length > 0) {
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setRootHighlightedIndex((activeRootIndex + direction + rootMatches.length) % rootMatches.length)
        rootSearchRef.current?.focus()
      }
      return
    }
    if (pane === 'root' && rootSearchEnabled && event.target instanceof HTMLInputElement
      && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      if (rootMatches.length === 0) return
      event.preventDefault()
      const highlighted = rootMatches[activeRootIndex]
      if (!busy && highlighted !== undefined) choose({ provider: highlighted.group.id, model: highlighted.model.id })
      return
    }
    if (pane === 'model' && showSearch && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      if (!busy && visibleModels.length > 0) {
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setHighlightedIndex((activeModelIndex + direction + visibleModels.length) % visibleModels.length)
        searchRef.current?.focus()
      }
      return
    }
    if (pane === 'model' && showSearch && event.target instanceof HTMLInputElement
      && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      if (event.key === 'Tab' && visibleModels.length === 0) return
      event.preventDefault()
      const highlighted = visibleModels[activeModelIndex]
      if (!busy && highlighted !== undefined) choose({ provider: highlighted.provider, model: highlighted.id })
      return
    }
    // Tab settles like Enter and Shift+Tab leaves like Escape, so the menu's
    // keys mean what they mean in the composer. Both are consumed: the card
    // keeps the browser's focus traversal out while it is open.
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault()
        if (pane !== 'root') back(pane)
        else close(true)
        return
      }
      // Settling activates the row the keyboard is on; with focus still on the
      // trigger, Tab enters the menu at the value in use instead. Any other
      // control inside the card (a retry button) keeps the browser's traversal,
      // so the keystroke stays unconsumed there.
      const focused = document.activeElement
      const rows = itemRefs.current.filter((item): item is HTMLButtonElement => item !== null)
      if (focused instanceof HTMLButtonElement && rows.includes(focused)) {
        event.preventDefault()
        focused.click()
        return
      }
      if (focused !== triggerRef.current) return
      event.preventDefault()
      if (pane === 'model' && showSearch) {
        setHighlightedIndex(null)
        searchRef.current?.focus()
        return
      }
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled]),[role="menuitemcheckbox"][aria-checked="true"]:not([disabled])')
      ;(checked ?? rows.find(item => !item.disabled))?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (event.relatedTarget instanceof Node && (
      rootRef.current?.contains(event.relatedTarget) === true
      || menuRef.current?.contains(event.relatedTarget) === true
    )) return
    close()
  }

  const settleSelection = (result: Awaited<ReturnType<ModelSelectInjected['select']>>): void => {
    if (result === undefined) return
    if (result.ok) {
      if (rootRef.current !== null) closeAfterSelection()
      return
    }
    const { error } = result
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text: error.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : t('error.action', { message: `${error.code}: ${error.message}` }),
    })
  }

  /** Keep explicitly chosen effort and speed only when the target supports them. */
  const selectionForModel = (provider: string, modelId: string): ModelSelection => {
    const model = groups.find(group => group.id === provider)?.models.find(candidate => candidate.id === modelId)
    const effort = state.current?.reasoningEffort
    const tier = state.current?.serviceTier
    return {
      provider,
      model: modelId,
      ...effort !== undefined && model?.reasoning?.efforts.some(level => level.id === effort) === true
        ? { reasoningEffort: effort } : {},
      ...tier !== undefined && model?.serviceTiers?.tiers.some(level => level.id === tier) === true
        ? { serviceTier: tier } : {},
    }
  }

  /** Opaque key for a route; provider/model ids may contain slashes. */
  const comparisonKey = (selection: Pick<ModelSelection, 'provider' | 'model'>): string =>
    JSON.stringify([selection.provider, selection.model])

  /** Toggle one route without changing the current Session selection. */
  const toggleComparison = (selection: ModelSelection): void => {
    if (runComparison === undefined || comparisonPending) return
    setComparisonSelections((previous) => {
      const next = new Map(previous)
      const key = comparisonKey(selection)
      // Shift-clicking a second row implicitly includes the current route so a
      // user can start with the visible model and add one more in one gesture.
      if (next.size === 0 && state.current !== null && comparisonKey(state.current) !== key) {
        next.set(comparisonKey(state.current), state.current)
      }
      if (next.has(key)) next.delete(key)
      else next.set(key, selection)
      return next
    })
  }

  /** Launch each selected route once, keeping partial successes visible. */
  const launchComparison = (): void => {
    if (runComparison === undefined || comparisonInFlight.current || comparisonSelections.size < 2) return
    const selections = [...comparisonSelections.values()]
    const generation = menuGeneration.current
    comparisonInFlight.current = true
    setComparisonPending(true)
    void runComparison(selections).then((result) => {
      if (result === undefined) return
      if (!result.ok) {
        toastSeq.current += 1
        setToast({
          seq: toastSeq.current,
          text: t('error.action', { message: `${result.error.code}: ${result.error.message}` }),
        })
        return
      }
      const { launched, failures } = result.value
      toastSeq.current += 1
      setToast({
        seq: toastSeq.current,
        text: failures.length === 0
          ? t('comparison.started', { count: launched.length })
          : t('comparison.partial', { started: launched.length, failed: failures.length }),
      })
      if (generation === menuGeneration.current) closeAfterSelection()
    }).catch((error: unknown) => {
      toastSeq.current += 1
      setToast({
        seq: toastSeq.current,
        text: t('error.action', { message: error instanceof Error ? error.message : String(error) }),
      })
    }).finally(() => {
      comparisonInFlight.current = false
      setComparisonPending(false)
    })
  }

  const submit = (selection: ModelSelection): void => {
    lastActionRef.current = 'select'
    // Disabled option rows cannot retain focus while a selection is pending.
    setSelectionFocus(true)
    triggerRef.current?.focus()
    const generation = menuGeneration.current
    void select(selection).then((result) => {
      if (generation === menuGeneration.current) settleSelection(result)
    })
  }

  const choose = (selection: ModelSelection): void => {
    if (state.current?.provider === selection.provider && state.current.model === selection.model) {
      closeAfterSelection()
      return
    }
    submit(selectionForModel(selection.provider, selection.model))
  }

  const chooseEffort = (effort: string | undefined): void => {
    if (state.current === null) return
    if (effectiveEffort === effort) {
      closeAfterSelection()
      return
    }
    // Preserve the conversation's speed: omitting the tier would re-materialize
    // the adapter default and silently undo an explicit Standard choice.
    const selection: ModelSelection = {
      provider: state.current.provider,
      model: state.current.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
      ...state.current.serviceTier === undefined ? {} : { serviceTier: state.current.serviceTier },
    }
    submit(selection)
  }

  const chooseTier = (tier: string): void => {
    if (state.current === null) return
    if (effectiveTier === tier) {
      closeAfterSelection()
      return
    }
    // Preserve the conversation's effort for the same reason as above.
    const selection: ModelSelection = {
      provider: state.current.provider,
      model: state.current.model,
      ...state.current.reasoningEffort === undefined ? {} : { reasoningEffort: state.current.reasoningEffort },
      serviceTier: tier,
    }
    submit(selection)
  }

  const waiting = state.current === null && state.status === 'loading'
  const rootModelLabel = waiting
    ? t('trigger.loading')
    : currentChoice?.model.name
      ?? (state.current === null ? t('trigger.fallback') : state.current.model)
  const modelLabel = state.current !== null && currentChoice === undefined
    ? `${state.current.provider}/${state.current.model}` : rootModelLabel
  const caption = [effortLabel, tierLabel].filter((part): part is string => part !== undefined).join(' · ')
  const triggerLabel = caption === '' ? modelLabel : `${modelLabel} · ${caption}`
  const triggerAria = waiting
    ? t('trigger.loading')
    : state.current === null
      ? t('trigger.selectAria')
      : effortLabel !== undefined && tierLabel !== undefined
        ? t('trigger.ariaEffortSpeed', { model: modelLabel, effort: effortLabel, speed: tierLabel })
        : tierLabel !== undefined
          ? t('trigger.ariaSpeed', { model: modelLabel, speed: tierLabel })
          : effortLabel !== undefined
            ? t('trigger.ariaEffort', { model: modelLabel, effort: effortLabel })
            : t('trigger.aria', { model: modelLabel })
  const renderModelLabel = (
    provider: ModelLabelOwner['provider'], model: ModelLabelOwner['model'],
    placement: ModelLabelOwner['placement'], selected: boolean, fallback: string,
  ) => (
    <span data-provider-id={provider.id} data-model-id={model.id}>
      {renderSlot('conversation.input.model.label', {
        provider, model, placement, selected,
      }, { fallback })}
    </span>
  )
  let itemIndex = 0
  const itemRef = () => {
    const at = itemIndex++
    return (node: HTMLButtonElement | null) => { itemRefs.current[at] = node }
  }
  /** Seat one model row at its DOM position and under its flat model index. */
  const modelRef = (index: number) => {
    const at = itemIndex++
    return (node: HTMLButtonElement | null) => {
      itemRefs.current[at] = node
      if (node === null) modelRefs.current.delete(index)
      else modelRefs.current.set(index, node)
    }
  }
  const catalogStatus = (
    <>
      {state.status === 'loading' && <div className={css.status} role="status">{t('status.loading')}</div>}
      {state.error !== null && lastActionRef.current === 'load' && (
        <div className={css.error}>
          <span>{t('error.action', { message: state.error })}</span>
          <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
        </div>
      )}
    </>
  )

  return (
    <div
      ref={rootRef}
      className={css.root}
      onKeyDown={onRootKeyDown}
      onBlur={onBlur}
      onMouseDown={(event) => {
        // WebKit blurs a focused row before click unless the button's mousedown keeps focus.
        if (event.target instanceof Element && event.target.closest('button') !== null) event.preventDefault()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={triggerAria}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        title={triggerLabel}
        aria-busy={busy}
        data-selection-focus={selectionFocus ? '' : undefined}
        onBlur={() => { setSelectionFocus(false) }}
        disabled={locked}
        onClick={() => {
          if (open) {
            close(true)
          } else {
            show()
          }
        }}
      >
        <IconDataOutlineRegular className={css.triggerIcon} size={16} />
        <span className={css.triggerLabel}>
          {currentChoice === undefined
            ? modelLabel
            : renderModelLabel(currentChoice.group, currentChoice.model, 'trigger', true, modelLabel)}
        </span>
        {caption !== '' && <span className={css.triggerEffort}>{caption}</span>}
        {busy
          ? <StateDot state="ongoing" />
          : <IconChevronDownOutlineRegular className={clsx(css.chevron, open && css.chevronOpen)} />}
      </button>

      {/* Portaled to body (Menu primitive's portal mode) so the sidebar and
          column overflow clips cannot crop the card; synthetic events still
          bubble through this React subtree, keeping onKeyDown/onBlur live. */}
      {open && createPortal(
        <MenuSurface
          ref={menuRef}
          id={`${id}-menu`}
          className={css.menu}
          style={menuPos ?? MEASURE_STYLE}
          role={pane === 'model' ? 'group' : 'menu'}
          aria-label={t('menu.aria')}
          aria-busy={state.status === 'loading' || busy}
        >
          {pane === 'root' && (
            <>
              {rootSearchEnabled && <div className={css.searchRow}>
                <Input
                  ref={rootSearchRef}
                  className={clsx(css.search, rootQuery !== '' && css.searchWithQuery)}
                  type="text"
                  role="searchbox"
                  aria-label={t('search.allPlaceholder')}
                  aria-controls={`${id}-root-models`}
                  aria-activedescendant={activeRootIndex < 0 ? undefined : `${id}-root-model-${activeRootIndex}`}
                  placeholder={t('search.allPlaceholder')}
                  value={rootQuery}
                  readOnly={busy}
                  onChange={(event) => { changeRootQuery(event.target.value) }}
                />
                {rootQuery !== '' && (
                  <button
                    type="button"
                    className={css.searchClear}
                    aria-label={t('search.clear')}
                    disabled={busy}
                    onClick={() => {
                      changeRootQuery('')
                      rootSearchRef.current?.focus()
                    }}
                  >
                    <IconCloseFillRegular />
                  </button>
                )}
              </div>}
              {rootQuery.trim() === ''
                ? <>
                  <button ref={itemRef()} type="button" role="menuitem" className={css.cell}
                    data-model-pane="provider"
                    aria-labelledby={`${id}-provider-label`} aria-describedby={`${id}-provider-value`}
                    onClick={() => { drill('provider') }}>
                    <span id={`${id}-provider-label`} className={css.cellLabel}>{t('menu.provider')}</span>
                    <span id={`${id}-provider-value`} className={css.cellValue} title={providerLabel}>{providerLabel}</span>
                    <IconChevronRightOutlineRegular className={css.cellChevron} />
                  </button>
                  <button ref={itemRef()} type="button" role="menuitem" className={css.cell} data-model-pane="model" onClick={() => { drill('model') }}>
                    <span className={css.cellLabel}>{t('menu.model')}</span>
                    <span className={css.cellValue}>
                      {compatibleProvider && currentChoice !== undefined
                        ? renderModelLabel(currentChoice.group, currentChoice.model, 'menu', true, rootModelLabel)
                        : compatibleProvider ? rootModelLabel : t('trigger.fallback')}
                    </span>
                    <IconChevronRightOutlineRegular className={css.cellChevron} />
                  </button>
                  {compatibleProvider && reasoning !== undefined && (
                    <button ref={itemRef()} type="button" role="menuitem" className={css.cell} data-model-pane="effort" onClick={() => { drill('effort') }}>
                      <span className={css.cellLabel}>{t('menu.effort')}</span>
                      <span className={css.cellValue}>{effortLabel}</span>
                      <IconChevronRightOutlineRegular className={css.cellChevron} />
                    </button>
                  )}
                  {compatibleProvider && serviceTiers !== undefined && (
                    <button ref={itemRef()} type="button" role="menuitem" className={css.cell} data-model-pane="speed" onClick={() => { drill('speed') }}>
                      <span className={css.cellLabel}>{t('menu.speed')}</span>
                      <span className={css.cellValue}>{tierLabel ?? t('effort.providerDefault')}</span>
                      <IconChevronRightOutlineRegular className={css.cellChevron} />
                    </button>
                  )}
                </>
                : <>
                  {catalogStatus}
                  <div id={`${id}-root-models`} className={clsx(css.groups, 'scrollable')}
                    role="menu" aria-label={t('menu.model')} hidden={rootMatches.length === 0}>
                    {rootMatches.map((choice, index) => {
                      const selected = state.current !== null
                        && state.current.provider === choice.group.id && state.current.model === choice.model.id
                      const selection = selectionForModel(choice.group.id, choice.model.id)
                      const comparisonSelected = comparisonSelections.has(comparisonKey(selection))
                      const label = choice.group.models.some(other => other.id !== choice.model.id
                        && other.name.trim() === choice.model.name.trim())
                        ? t('model.route', { name: choice.model.name, id: choice.model.id }) : choice.model.name
                      const provider = providerLabelFor(choice.group.id)
                      return (
                        <button ref={itemRef()} type="button"
                          role={comparisonSelections.size > 0 ? 'menuitemcheckbox' : 'menuitemradio'}
                          aria-checked={comparisonSelections.size > 0 ? comparisonSelected : selected}
                          id={`${id}-root-model-${index}`} tabIndex={-1}
                          onFocus={() => { setRootHighlightedIndex(index) }}
                          data-highlighted={index === activeRootIndex ? '' : undefined}
                          className={clsx(
                            css.option, css.modelOption, css.rootModelOption, selected && css.selected,
                            comparisonSelected && css.comparisonSelected, index === activeRootIndex && css.optionActive,
                          )}
                          onMouseMove={busy || index === activeRootIndex ? undefined : () => {
                            setRootHighlightedIndex(index)
                          }}
                          key={`${choice.group.id}:${choice.model.id}`}
                          title={`${label} · ${provider}`}
                          disabled={busy || comparisonPending}
                          onClick={(event) => {
                            if (event.shiftKey && runComparison !== undefined) toggleComparison(selection)
                            else choose(selection)
                          }}>
                          <span className={css.optionCopy}>
                            <span className={css.modelName}>{renderModelLabel(
                              choice.group.provider, choice.model, 'option', selected, label,
                            )}</span>
                            <span className={css.modelProvider}>{provider}</span>
                          </span>
                          <span className={css.check}>
                            {pending !== null && pending.provider === choice.group.id && pending.model === choice.model.id
                              ? <StateDot state="ongoing" /> : comparisonSelected || selected ? <IconCheckOutlineRegular /> : null}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  {state.status === 'ready' && rootMatches.length === 0 && (
                    <div className={css.empty} role="status">{t('search.empty')}</div>
                  )}
                </>}
            </>
          )}

          {pane === 'provider' && (
            <>
              {catalogStatus}
              <div className={clsx(css.groups, 'scrollable')}>
                {providerOptions.map(provider => (
                  <SelectionOption key={provider.id} buttonRef={itemRef()} label={providerLabelFor(provider.id)}
                    selected={providerId === provider.id} disabled={busy} pending={pending?.provider === provider.id}
                    onChoose={() => {
                      setProviderDraft({ provider: provider.id, base: selectionKey })
                      drill('model')
                    }} />
                ))}
              </div>
              {state.status === 'ready' && providerOptions.length === 0 && (
                <div className={css.empty} role="status">{t('empty.providers')}</div>
              )}
            </>
          )}

          {pane === 'model' && (
            <>
              {showSearch && <div className={css.searchRow}>
                <Input
                  ref={searchRef}
                  className={clsx(css.search, query !== '' && css.searchWithQuery)}
                  type="text"
                  role="searchbox"
                  aria-label={t('search.placeholder')}
                  aria-controls={`${id}-models`}
                  aria-activedescendant={activeModelIndex < 0 ? undefined : `${id}-model-${activeModelIndex}`}
                  placeholder={t('search.placeholder')}
                  value={query}
                  readOnly={busy}
                  onChange={(event) => { changeQuery(event.target.value) }}
                />
                {query !== '' && (
                  <button
                    type="button"
                    className={css.searchClear}
                    aria-label={t('search.clear')}
                    disabled={busy}
                    onClick={() => {
                      changeQuery('')
                      searchRef.current?.focus()
                    }}
                  >
                    <IconCloseFillRegular />
                  </button>
                )}
              </div>}
              {catalogStatus}
              {selectedFailure !== undefined && (
                <div className={css.warning}>
                  <span>{t('warning.groupLoad', { name: providerLabel, message: selectedFailure.message })}</span>
                  <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
                </div>
              )}
              <div id={`${id}-models`} className={clsx(css.groups, 'scrollable')}
                role="menu" aria-label={t('menu.model')} hidden={visibleModels.length === 0}>
                {visibleModels.map((model, index) => {
                  const selected = state.current !== null
                    && state.current.provider === model.provider && state.current.model === model.id
                  const selection = selectionForModel(model.provider, model.id)
                  const comparisonSelected = comparisonSelections.has(comparisonKey(selection))
                  const label = modelLabelFor(model)
                  return (
                    <button ref={modelRef(index)} type="button"
                      role={comparisonSelections.size > 0 ? 'menuitemcheckbox' : 'menuitemradio'}
                      aria-checked={comparisonSelections.size > 0 ? comparisonSelected : selected}
                      id={`${id}-model-${index}`} tabIndex={showSearch ? -1 : 0}
                      onFocus={() => { setHighlightedIndex(index) }}
                      data-highlighted={index === activeModelIndex ? '' : undefined}
                      className={clsx(
                        css.option, css.modelOption, selected && css.selected,
                        comparisonSelected && css.comparisonSelected, index === activeModelIndex && css.optionActive,
                      )}
                      onMouseMove={busy || index === activeModelIndex ? undefined : () => {
                        if (showSearch) setHighlightedIndex(index)
                        else itemRefs.current[index]?.focus()
                      }}
                      key={model.id} title={label} disabled={busy || comparisonPending}
                      onClick={(event) => {
                        const nextSelection = selectionForModel(model.provider, model.id)
                        if (event.shiftKey && runComparison !== undefined) toggleComparison(nextSelection)
                        else choose(nextSelection)
                      }}>
                      <span className={css.optionCopy}><span className={css.modelName}>
                        {renderModelLabel(
                          { id: model.provider, name: selectedGroup?.name ?? model.provider },
                          model, 'option', selected, label,
                        )}
                      </span></span>
                      <span className={css.check}>
                        {pending !== null && pending.provider === model.provider && pending.model === model.id
                          ? <StateDot state="ongoing" /> : comparisonSelected || selected ? <IconCheckOutlineRegular /> : null}
                      </span>
                    </button>
                  )
                })}
              </div>
              {runComparison !== undefined && comparisonSelections.size >= 2 && (
                <div className={css.comparisonFooter}>
                  <span className={css.comparisonHint}>{t('comparison.hint')}</span>
                  <button
                    type="button"
                    className={css.comparisonAction}
                    disabled={comparisonPending}
                    aria-busy={comparisonPending}
                    onClick={launchComparison}
                  >
                    <span>{t('comparison.action', { count: comparisonSelections.size })}</span>
                    {comparisonPending && <StateDot state="ongoing" />}
                  </button>
                </div>
              )}
              {state.status === 'ready' && visibleModels.length === 0 && selectedFailure === undefined && (
                <div className={css.empty} role="status">{t(selectedGroup === undefined
                  ? 'empty.provider' : selectedGroup.models.length === 0 ? 'empty.models' : 'search.empty')}</div>
              )}
            </>
          )}

          {(pane === 'effort' || pane === 'speed') && (
            <>
              {state.error !== null && lastActionRef.current === 'load' && (
                <div className={css.error}>
                  <span>{t('error.action', { message: state.error })}</span>
                  <button type="button" className={css.retry} onClick={reload}>{t('action.reload')}</button>
                </div>
              )}
              {pane === 'effort'
                ? effortChoices.length === 0
                  ? <div className={css.empty}>{t('empty.efforts')}</div>
                  : effortChoices.map(level => (
                    <SelectionOption key={level.key} buttonRef={itemRef()} label={level.label}
                      selected={effectiveEffort === level.effort} disabled={busy}
                      pending={pending !== null && pending.provider === state.current?.provider
                        && pending.model === state.current.model && pending.reasoningEffort === level.effort}
                      onChoose={() => { chooseEffort(level.effort) }} />
                  ))
                : tierChoices.length === 0
                  ? <div className={css.empty}>{t('empty.tiers')}</div>
                  : tierChoices.map(level => (
                    <SelectionOption key={level.key} buttonRef={itemRef()} label={level.label}
                      selected={effectiveTier === level.tier} disabled={busy}
                      pending={pending !== null && pending.provider === state.current?.provider
                        && pending.model === state.current.model && pending.serviceTier === level.tier}
                      onChoose={() => { chooseTier(level.tier) }} />
                  ))}
            </>
          )}
        </MenuSurface>,
        document.body,
      )}
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          anchor={rootRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
          onDone={() => { setToast(null) }}
        />
      )}
    </div>
  )
}
