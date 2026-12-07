/**
 * Sidebar shell: column geometry and global panel navigation.
 * Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. The bottom-pinned
 * settings control only fades. The workspace/session browsing region between
 * global panel rows and the foot is the `sidebar.workspaces` registrant's,
 * and the foot holds `sidebar.settings` plus `sidebar.footer.action`; the shell
 * hands them the wide flag (plus an expand request callback for the browser).
 *
 * The column also owns whether the scroll regions nested in it draw a
 * scrollbar at all: the shell tracks the pointer and rebinds ui-theme's
 * scrollbar indirection away while it is elsewhere, so a list the user is not
 * pointing at carries no bar.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  IconSidebarBotsOutlineRegular, IconSidebarCodeOutlineRegular, IconSidebarCollapseOutlineRegular,
  IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconSidebarNewSessionOutlineRegular,
  IconSidebarSearchOutlineRegular, isDarwinDesktop, Tooltip,
} from '@yharness/client-ui-primitives'
import type { InjectFace, PropsRenderSlots, PropsRuntime } from '@yharness/client-ui-slots'
import type { MainPanelId } from '@yharness/client-ui-layout/client'
import type {
  SidebarPanelMetadata, SidebarRootComponentProps, SidebarRootInjected,
} from './contract/slots.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/**
 * How long the column's scrollbars stay drawn after the pointer leaves it.
 * The bar is a pointer affordance here, and hiding it on the leave event
 * itself makes it blink out while the pointer is only crossing the column's
 * edge — on the way to the conversation, or around a portalled menu.
 */
const SCROLLBAR_LINGER_MS = 2000

type PanelRowProps =
  Pick<SidebarPanelMetadata, 'id' | 'label'>
  & { showLabel: boolean; iconSize: number }
  & Pick<PropsRuntime<'sidebar'>, 'usePanelInfo'>
  & Pick<InjectFace<SidebarRootInjected>, 'selectPanel'>
  & PropsRenderSlots<'sidebar.panellist'>

/** Each panel row subscribes only to its own selection state. */
function PanelRow({ id, label, showLabel, iconSize, usePanelInfo, selectPanel, renderSlot }: PanelRowProps) {
  const active = usePanelInfo(info => info.activePanelId === id)
  return (
    <Tooltip label={label} delayMs={500} disabled={showLabel} portal>
      <button
        type="button"
        className={clsx(css.panelRow, active && css.panelActive)}
        data-yh-part="sidebar-nav-row"
        data-yh-live-target={`sidebar-panel-${id}`}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        onClick={() => { selectPanel(id) }}
      >
        <span className={css.panelGlyph} aria-hidden="true">
          {renderSlot('sidebar.panellist', { size: iconSize, active }, { only: id })}
        </span>
        {showLabel && (
          <span className={clsx(css.panelTitle, css.wide)}>
            {label}
          </span>
        )}
      </button>
    </Tooltip>
  )
}

const BOT_PANEL_ID = 'bots' as MainPanelId
const SIDEBAR_UTILITY_PANELS = new Set<string>(['plugins', 'skills', 'code-map'])

/** Compact Code/Bots switch that reuses the current sidebar column. */
function SidebarModeSwitch({ botMode, wide, selectCodePanel, selectPanel, t }: {
  botMode: boolean
  wide: boolean
  selectCodePanel: () => void
  selectPanel: SidebarRootInjected['selectPanel']
  t: SidebarRootComponentProps['t']
}) {
  return (
    <div className={css.modeSwitch} data-yh-live-target="sidebar-modes" role="group" aria-label={t('mode.label')}>
      <Tooltip label={t('mode.code')} delayMs={500} disabled={wide}>
        <button
          type="button"
          className={clsx(css.modeButton, !botMode && css.modeButtonActive)}
          aria-pressed={!botMode}
          aria-label={t('mode.code')}
          onClick={selectCodePanel}
        >
          <IconSidebarCodeOutlineRegular size={wide ? 15 : 18} />
          {wide && <span>{t('mode.code')}</span>}
        </button>
      </Tooltip>
      <Tooltip label={t('mode.bots')} delayMs={500} disabled={wide}>
        <button
          type="button"
          className={clsx(css.modeButton, botMode && css.modeButtonActive)}
          aria-pressed={botMode}
          aria-label={t('mode.bots')}
          onClick={() => { selectPanel(BOT_PANEL_ID) }}
        >
          <IconSidebarBotsOutlineRegular size={wide ? 15 : 18} />
          {wide && <span>{t('mode.bots')}</span>}
        </button>
      </Tooltip>
    </div>
  )
}

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  startSession,
  showSearch,
  toggleSidebar,
  selectPanel,
  usePanels,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const globalPanels = panels.filter(panel => panel.id !== BOT_PANEL_ID)
  const utilityPanels = globalPanels.filter(panel => SIDEBAR_UTILITY_PANELS.has(panel.id))
  const botsAvailable = panels.some(panel => panel.id === BOT_PANEL_ID)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const botMode = botsAvailable && activePanelId === BOT_PANEL_ID
  const previousCodePanel = useRef<Parameters<SidebarRootInjected['selectPanel']>[0]>(null)
  if (activePanelId !== BOT_PANEL_ID) previousCodePanel.current = activePanelId
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const searchShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.search'))
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  const brandName = process.env.DSH_CLIENT_DISPLAY_NAME ?? t('brand.localBuild')
  // Wide content stays mounted while the collapse animates (fading via
  // .collapsed .wide), unmounts at settle, and remounts right away on expand.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (!collapsed) { setSettled(false); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed])
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const wide = windowsTitlebar ? !collapsed : !collapsed || !settled
  // The Windows caption menus occupy the strip to the right of these controls
  // (that is what --dsh-windows-menu-start reserves), so a right-side bubble
  // lands under their text. Below the caption is the only clear side.
  const captionTooltipSide = windowsTitlebar ? 'bottom' : 'right'
  // Freeze the content at its expanded width while it fades out (collapsed
  // && wide): the sliding column then clips it instead of reflowing it. The
  // rail layout (.collapsed styles) only applies once the fade settles.
  const lastWideWidth = useRef(width)
  if (!collapsed) lastWideWidth.current = width

  // Rail-in only crossfades a live collapse: a refresh straight into the
  // collapsed state renders the rail statically (no delay-hidden icons).
  const everWide = useRef(!collapsed)
  if (!collapsed) everWide.current = true

  // Scrollbars in the column follow the pointer (.quietBars rebinds them
  // away): drawn while it is inside, and for SCROLLBAR_LINGER_MS after it
  // leaves. A pointer that returns within that window cancels the pending
  // hide rather than restarting from a hidden bar.
  const column = useRef<HTMLDivElement>(null)
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }
  // Leaving is decided by the column's BOX, not by DOM containment, and only
  // while the bars are drawn. ui-settings renders its full-viewport panel as a
  // fixed-position DESCENDANT of this column, so a pointer moved onto that
  // panel — or onto the conversation once it closes — fires no `pointerleave`
  // here, and the bars would stay drawn over a column nobody is pointing at.
  // The element's own leave stays as the one signal geometry cannot give: a
  // pointer that leaves the window emits no further moves.
  useEffect(() => {
    if (!pointerInside) return
    const onMove = (event: PointerEvent): void => {
      const rect = column.current?.getBoundingClientRect()
      /* v8 ignore next -- the listener only exists while the column is mounted and revealed. */
      if (rect === undefined) return
      const inside = event.clientX >= rect.left && event.clientX < rect.right
        && event.clientY >= rect.top && event.clientY < rect.bottom
      if (inside) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside])

  const primaryPanels = wide ? globalPanels.filter(panel => !SIDEBAR_UTILITY_PANELS.has(panel.id)) : globalPanels
  const darwinDesktop = isDarwinDesktop()
  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide}>
      <span className={css.toggleAnchor}>
        <button
          type="button"
          className={clsx(css.iconButton, css.toggle)}
          aria-label={toggleLabel}
          aria-keyshortcuts={shortcut?.aria}
          onClick={() => { toggleSidebar() }}
        >
          {/* Rail icons render at 18 (figma rail spec); expanded keeps the glyph-native sizes. */}
          <IconSidebarCollapseOutlineRegular size={wide || windowsTitlebar ? 16 : 18} />
        </button>
        {!wide && !windowsTitlebar && renderSlot('sidebar.toggle.badge', {})}
      </span>
    </Tooltip>
  )

  const owner = { wide, expandSidebar: () => { if (collapsed) toggleSidebar() } }
  const newSession = (
    <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} side={wide ? 'bottom' : captionTooltipSide}>
      <button
        type="button"
        className={clsx(css.newSession, wide && css.sectionNew)}
        data-yh-part="new-session"
        aria-label={t('session.new.label')}
        aria-keyshortcuts={newShortcut?.aria}
        onClick={() => { startSession() }}
      >
        <IconSidebarNewSessionOutlineRegular size={wide || windowsTitlebar ? 16 : 18} />
      </button>
    </Tooltip>
  )
  const [expandedSections, setExpandedSections] = useState<Partial<Record<'projects' | 'bots', boolean>>>({})
  const projectsOpen = expandedSections.projects ?? !botMode
  const botsOpen = expandedSections.bots ?? botMode
  const openProjects = () => { selectPanel(previousCodePanel.current) }
  const showSection = (kind: 'projects' | 'bots') => {
    setExpandedSections(current => current[kind] === false ? { ...current, [kind]: true } : current)
    if (kind === 'projects') openProjects()
    else selectPanel(BOT_PANEL_ID)
  }
  const section = (kind: 'projects' | 'bots', expanded: boolean, active: boolean, content: ReactNode) => (
    <div key={kind} className={clsx(css.section, expanded && css.sectionExpanded)} data-yh-sidebar-section={kind}>
      <div className={css.sectionBar} data-yh-live-target="sidebar-modes">
        <button type="button" className={css.sectionFold} aria-expanded={expanded}
          aria-label={t(kind === 'projects' ? 'section.projects.toggle' : 'section.bots.toggle')}
          onClick={() => { setExpandedSections(current => ({ ...current, [kind]: !expanded })) }}>
          {expanded ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
        </button>
        <button type="button" className={css.sectionToggle} aria-pressed={active} onClick={() => { showSection(kind) }}>
          {t(kind === 'projects' ? 'section.projects' : 'mode.bots')}
        </button>
        {kind === 'projects' && expanded && newSession}
      </div>
      {expanded && <div className={css.sectionBody}>{content}</div>}
    </div>
  )

  const projectsSection = wide && section('projects', projectsOpen, !botMode,
    projectsOpen ? renderSlot('sidebar.workspaces', owner) : null)
  const botsSection = wide && botsAvailable && section('bots', botsOpen, botMode,
    botsOpen ? renderSlot('sidebar.bots', owner) : null)

  return (
    <div
      ref={column}
      data-yh-part="sidebar"
      className={clsx(
        css.root, !wide && css.collapsed, !wide && everWide.current && css.railIn,
        collapsed && wide && css.fading, !pointerInside && css.quietBars,
      )}
      style={wide ? { width: collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger()
        setPointerInside(true)
      }}
      onPointerLeave={() => { armLinger() }}
    >
      <div className={clsx(css.logoRow, darwinDesktop && css.topStrip)} data-window-drag>
        {wide && (() => {
          const identity = (
            <span className={css.brandIdentity} aria-hidden="true">
              <span className={css.brandName}>
                {renderSlot('sidebar.brand.name', {}, {
                  fallback: <span className={css.fallbackBrandName}>{brandName}</span>,
                })}
              </span>
            </span>
          )
          return darwinDesktop || botMode
            ? <span className={clsx(css.brand, css.wide)} data-yh-live-target="sidebar-brand">{identity}</span>
            : (
              <button
                type="button"
                className={clsx(css.brand, css.wide)}
                data-yh-live-target="sidebar-brand"
                aria-label={t('session.new.label')}
                aria-keyshortcuts={newShortcut?.aria}
                onClick={() => { startSession() }}
              >
                {identity}
              </button>
            )
        })()}
        {toggle}
      </div>

      {wide && (
        <button type="button" className={css.searchBar} aria-keyshortcuts={searchShortcut?.aria}
          onClick={() => {
            setExpandedSections(current => current.projects === false ? { ...current, projects: true } : current)
            showSearch()
          }}>
          <IconSidebarSearchOutlineRegular size={16} />
          <span>{t('search')}</span>
        </button>
      )}

      {!wide && botsAvailable && <SidebarModeSwitch
        botMode={botMode} wide={false} selectCodePanel={openProjects} selectPanel={selectPanel} t={t}
      />}
      {!wide && !botMode && newSession}
      {!wide && windowsTitlebar && renderSlot('sidebar.toggle.badge', {})}

      {primaryPanels.length > 0 && (
        <nav className={css.panelList} data-yh-part="sidebar-nav" aria-label={t('panels.label')}>
          {primaryPanels.map(({ id, label }) => (
            <PanelRow key={id} id={id} label={label} showLabel={wide} iconSize={wide ? 15 : 18}
              usePanelInfo={usePanelInfo} selectPanel={selectPanel} renderSlot={renderSlot} />
          ))}
        </nav>
      )}

      <div className={clsx(css.regionArea, wide && projectsOpen && botsAvailable && botsOpen && css.splitSections)}
        data-yh-live-target="sidebar-workspaces">
        {wide ? (
          botMode ? <>{botsSection}{projectsSection}</> : <>{projectsSection}{botsSection}</>
        ) : renderSlot(botMode ? 'sidebar.bots' : 'sidebar.workspaces', owner)}
      </div>

      {/* Footer actions stack above Settings in both sidebar widths. */}
      <div className={css.footArea}>
        {wide && utilityPanels.length > 0 && (
          <nav className={css.utilityPanels} aria-label={t('panels.utilities')}>
            {utilityPanels.map(({ id, label }) => (
              <PanelRow key={id} id={id} label={label} showLabel={false} iconSize={15}
                usePanelInfo={usePanelInfo} selectPanel={selectPanel} renderSlot={renderSlot} />
            ))}
          </nav>
        )}
        <div className={css.footerActions}>
          {renderSlot('sidebar.footer.action', { wide })}
        </div>
        <div className={css.settingsArea}>
          {renderSlot('sidebar.settings', { wide })}
        </div>
      </div>
    </div>
  )
}
