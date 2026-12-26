import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Icon, IconButton, MenuButton } from '@renderer/ui'
import { AgentLifecycleControls } from '@renderer/components/agent/AgentLifecycleControls'
import { useDiskUsage, DiskUsagePopover } from '@renderer/components/DiskUsageButton'
import type { DiskUsageResult } from '@renderer/lib/workspace'
import { characterMenu, type CharacterMenuActions } from './characterMenu'
import { showsSignIn } from './agentTableModel'
import { existingSessionLabel, type OwnSession } from './ownSession'
import type { OfficeAgent } from './officeTypes'
import { SessionEndBar } from './SessionEndBar'
import { paneEndKind, type SessionEnd } from '../../../../shared/sessionEnd'
import './office.css'

/**
 * The action controls one office character offers, shared by the character card
 * and the agents table so both behave the same:
 *
 *   CharacterPrimaryAction — the one main action: Connect (offline), Operate
 *                            (online, Advanced), Stop + Restart (running here),
 *                            Connect to existing session (the user's own session
 *                            runs it: only shows it), or Watch (online but not
 *                            managed here).
 *   CharacterMoreMenu      — the ⋯ menu (characterMenu items, portalled so it is
 *                            never clipped) plus the folder-size popover it opens.
 */

/** Size of the secondary icon buttons on cards and table rows. */
export const ACTION_ICON_SIZE = 28
export const ACTION_GLYPH_SIZE = 13

export interface CharacterPrimaryActionProps {
  name: string
  connected: boolean
  /** This app runs a live Operate session for the character. */
  running: boolean
  /** Online but not managed from this app → watch-only. */
  elsewhere: boolean
  busy: boolean
  advanced: boolean
  onOperate: () => void
  onStop?: () => void
  onRestart?: () => void
  onWatch: () => void
  /** The user's own session of this character / in its folder, if any. */
  ownSession?: OwnSession
  /** Its tab is open already. */
  sessionOpen?: boolean
  /** Show that session (never starts anything). */
  onOpenSession?: () => void
  /** Runs on its own cloud VM: a "☁ cloud" chip instead of Connect (never started here). */
  cloud?: boolean
  /** Table rows: short copy ("Connect"), an icon-only Console, no "not managed
   *  here" badge (the status column says it). Full wording stays in the labels. */
  compact?: boolean
}

const stopThen = (fn?: () => void) => (e: React.MouseEvent): void => {
  e.stopPropagation()
  fn?.()
}

export function CharacterPrimaryAction({
  name,
  connected,
  running,
  elsewhere,
  busy,
  advanced,
  onOperate,
  onStop,
  onRestart,
  onWatch,
  ownSession,
  sessionOpen = false,
  onOpenSession,
  cloud = false,
  compact = false
}: CharacterPrimaryActionProps): React.JSX.Element | null {
  if (cloud && !running) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span
          className="ad-cta-cloud"
          title={`${name} runs on its own cloud VM — it is not started from this computer`}
          aria-label={`${name} runs on a cloud VM`}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0,
            padding: '2px 8px', borderRadius: 'var(--r-pill)',
            background: 'var(--bg-input)', border: '1px solid var(--bd-1)',
            color: 'var(--tx-3)', fontSize: 'var(--fs-tiny)', fontWeight: 600, whiteSpace: 'nowrap'
          }}
        >
          <span aria-hidden="true">☁</span> cloud
        </span>
        {connected && (
          <Button
            variant="ghost"
            size="sm"
            onClick={stopThen(onWatch)}
            aria-label={`Watch ${name} (read-only)`}
            title={`Watch ${name} (read-only)`}
            className="ad-cta"
          >
            <Icon name="eye" size={11} /> Watch
          </Button>
        )}
      </span>
    )
  }
  if (running) {
    return (
      <AgentLifecycleControls
        running
        name={name}
        size={ACTION_ICON_SIZE}
        iconSize={ACTION_GLYPH_SIZE - 1}
        busy={busy}
        hideStart
        onStop={() => onStop?.()}
        onRestart={() => onRestart?.()}
        style={{ flexWrap: 'nowrap', gap: 6 }}
        after={
          advanced &&
          (compact ? (
            <IconButton
              label={busy ? 'Opening…' : `Open console for ${name}`}
              icon="terminal"
              size={ACTION_ICON_SIZE}
              iconSize={ACTION_GLYPH_SIZE - 1}
              disabled={busy}
              onClick={stopThen(onOperate)}
            />
          ) : (
            <Button
              variant="ghost"
              size="sm"
              onClick={stopThen(onOperate)}
              disabled={busy}
              aria-label={`Open console for ${name}`}
              title={`Open the live console for ${name}`}
              className="ad-cta"
              style={{ color: 'var(--accent)', paddingLeft: 6, paddingRight: 6 }}
            >
              <Icon name="terminal" size={11} />
              <span className="ad-cta-long">{busy ? 'Opening…' : 'Console'}</span>
            </Button>
          ))
        }
      />
    )
  }
  const existing = existingSessionLabel(ownSession, sessionOpen)
  if (existing) {
    return (
      <Button
        variant="secondary"
        size="sm"
        onClick={stopThen(onOpenSession)}
        aria-label={existing}
        title={existing}
        className="ad-cta ad-cta-primary ad-cta-wrap"
        style={{ color: 'var(--accent)', paddingLeft: 10, paddingRight: 10 }}
      >
        <Icon name="eye" size={11} />
        <span>{existing}</span>
      </Button>
    )
  }
  if (elsewhere) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {!compact && (
          <span
            className="ad-cta-elsewhere"
            title="Online, but not managed from this app — watch-only here"
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0,
              padding: '2px 8px', borderRadius: 'var(--r-pill)',
              background: 'var(--bg-input)', border: '1px solid var(--bd-1)',
              color: 'var(--tx-4)', fontSize: 'var(--fs-tiny)', fontWeight: 600,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
            }}
          >
            <Icon name="external" size={10} /> not managed here
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={stopThen(onWatch)}
          aria-label={`Watch ${name} (read-only)`}
          title={compact ? 'Online, but not managed from this app — watch it read-only' : `Watch ${name} (read-only)`}
          className="ad-cta"
        >
          <Icon name="eye" size={11} /> Watch
        </Button>
      </span>
    )
  }
  // Basic hides Operate for an already-online character (operating a live terminal
  // is an Advanced action); an offline character always gets Connect.
  if (!advanced && connected) return null
  const label = connected ? 'Operate' : 'Connect'
  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={stopThen(onOperate)}
      disabled={busy}
      aria-label={`${label} ${name}`}
      title={connected ? `Open a live console for ${name}` : `Start ${name} on this computer`}
      className="ad-cta ad-cta-primary"
      style={{ color: 'var(--accent)', paddingLeft: 10, paddingRight: 10 }}
    >
      <Icon name="play" size={10} /> {busy ? 'Connecting…' : label}
    </Button>
  )
}

export interface CharacterMoreMenuProps extends Omit<CharacterMenuActions, 'onFolderSize'> {
  agent: OfficeAgent
  /** Measure the character's folder; absent → no Folder size item. */
  onDiskUsage?: (opts?: { refresh?: boolean }) => Promise<DiskUsageResult | { error: string }>
  /** Resolve that folder's path so a running measurement can be stopped. */
  onResolveDir?: () => Promise<string | null>
}

/** Everything one character can do — OfficeView builds it once per character and
 *  hands the same object to the card and the table row. */
export interface CharacterHandlers extends Omit<CharacterMoreMenuProps, 'agent' | 'pinned'> {
  onOperate: () => void
  /** Show the user's existing session. */
  onOpenSession?: () => void
  onStop?: () => void
  onRestart?: () => void
  /** Provider-aware re-auth (grok → the sign-in modal). */
  onSignIn?: () => void
}

/**
 * The folder-size popover, mounted only once "Folder size" is chosen, so a row or
 * card that never measures holds no disk-usage state. It starts the walk on mount;
 * closing it (or unmounting) dismisses — and stops — a walk still in flight.
 */
function FolderSizePopover({
  name,
  anchorRef,
  onDiskUsage,
  onResolveDir,
  onClose
}: {
  name: string
  anchorRef: React.RefObject<HTMLElement | null>
  onDiskUsage: NonNullable<CharacterMoreMenuProps['onDiskUsage']>
  onResolveDir?: CharacterMoreMenuProps['onResolveDir']
  onClose: () => void
}): React.JSX.Element | null {
  const disk = useDiskUsage(onDiskUsage, undefined, onResolveDir)
  const diskRef = useRef(disk)
  diskRef.current = disk
  useEffect(() => {
    diskRef.current.run(false)
    return () => diskRef.current.dismiss()
  }, [])
  if (disk.status === 'idle') return null
  return <DiskUsagePopover du={disk} anchorRef={anchorRef} title={`${name} — folder size`} onClose={onClose} />
}

export function CharacterMoreMenu({ agent, onDiskUsage, onResolveDir, ...actions }: CharacterMoreMenuProps): React.JSX.Element | null {
  const anchorRef = useRef<HTMLElement | null>(null)
  // Bumped per "Folder size" pick so choosing it again re-measures (fresh mount).
  const [diskRun, setDiskRun] = useState(0)
  const closeDisk = useCallback(() => setDiskRun(0), [])
  const menu = characterMenu(!!agent.isLeader, {
    ...actions,
    onFolderSize: onDiskUsage ? () => setDiskRun((n) => n + 1) : undefined
  })
  if (!menu.items.length) return null
  return (
    <>
      <MenuButton
        label={`More actions for ${agent.name}`}
        anchorRef={anchorRef}
        items={menu.items}
        header={menu.header}
        size={ACTION_ICON_SIZE}
        iconSize={ACTION_GLYPH_SIZE}
        iconColor="var(--tx-3)"
        className="ad-iconbtn"
        quiet
        minWidth={200}
      />
      {diskRun > 0 && onDiskUsage && (
        <FolderSizePopover
          key={diskRun}
          name={agent.name}
          anchorRef={anchorRef}
          onDiskUsage={onDiskUsage}
          onResolveDir={onResolveDir}
          onClose={closeDisk}
        />
      )}
    </>
  )
}

/** The provider-aware "sign in" affordance for a character whose loop paused for
 *  re-authentication (grok today) — shared by the card and the table row. */
export function SignInButton({ name, onSignIn, compact = false }: { name: string; onSignIn: () => void; compact?: boolean }): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={stopThen(onSignIn)}
      aria-label={`Sign in to grok for ${name}`}
      title={`Sign in to grok so ${name} can resume`}
      style={{
        alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 5, flex: 'none',
        padding: compact ? '3px 8px' : '2px 8px', borderRadius: 'var(--r-pill)',
        background: 'var(--st-warn-tint)', border: '1px solid var(--st-warn-ink)',
        color: 'var(--st-warn-ink)', fontFamily: 'var(--font-sans)', whiteSpace: 'nowrap',
        fontSize: 'var(--fs-tiny)', fontWeight: 700, cursor: 'pointer'
      }}
    >
      <span aria-hidden="true">🔑</span> {compact ? 'Sign in' : 'grok — sign in'}
    </button>
  )
}

/** The live state the action controls read — the agents table's row info has it. */
export interface CharacterActionState {
  running: boolean
  busy: boolean
  elsewhere: boolean
  pinned: boolean
  sessionOpen: boolean
  needsAuth: boolean
  authProvider?: string
  /** Set when this app's terminal just ended. The chat header uses the same buttons as the card. */
  sessionEnd?: SessionEnd | null
}

/**
 * CharacterActionBar — one character's whole action cluster in a row: sign-in (when
 * its loop waits for it), the primary action (Connect / Operate / Stop + Restart /
 * Watch), the pin star and the ⋯ menu. It is the card's and the table row's controls
 * laid out for a header, built from the SAME three components and the SAME handlers
 * object (OfficeView's characterHandlers), so the Chat view manages a character
 * exactly like the Cards and Table views do.
 */
export function CharacterActionBar({
  agent,
  state,
  handlers,
  advanced,
  onWatch
}: {
  agent: OfficeAgent
  state: CharacterActionState
  handlers: CharacterHandlers
  advanced: boolean
  /** "Watch" for a character that is not managed here (focuses its stream). */
  onWatch: () => void
}): React.JSX.Element {
  const paneKind = paneEndKind(state.sessionEnd?.reason)
  const signIn = showsSignIn(state.needsAuth, state.authProvider, agent.provider, !!handlers.onSignIn) && state.sessionEnd?.reason !== 'needs-auth'
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
      {state.sessionEnd && paneKind && (
        <SessionEndBar
          end={state.sessionEnd}
          provider={agent.provider}
          onSignIn={handlers.onSignIn}
          onRestart={handlers.onRestart}
          compact
        />
      )}
      {signIn && handlers.onSignIn && <SignInButton compact name={agent.name} onSignIn={handlers.onSignIn} />}
      <CharacterPrimaryAction
        name={agent.name}
        connected={agent.online}
        running={state.running}
        elsewhere={state.elsewhere}
        busy={state.busy}
        advanced={advanced}
        onOperate={handlers.onOperate}
        onStop={handlers.onStop}
        onRestart={handlers.onRestart}
        onWatch={onWatch}
        ownSession={agent.ownSession}
        cloud={!!agent.cloud}
        sessionOpen={state.sessionOpen}
        onOpenSession={handlers.onOpenSession}
        compact
      />
      {handlers.onTogglePin && (
        <IconButton
          label={state.pinned ? `Unpin ${agent.name}` : `Pin ${agent.name} to the top`}
          aria-pressed={state.pinned}
          size={ACTION_ICON_SIZE}
          onClick={stopThen(handlers.onTogglePin)}
          style={{ background: 'transparent', borderColor: 'transparent' }}
        >
          <Icon name={state.pinned ? 'star-fill' : 'star'} size={ACTION_GLYPH_SIZE} color={state.pinned ? 'var(--accent)' : 'var(--tx-3)'} />
        </IconButton>
      )}
      <CharacterMoreMenu
        agent={agent}
        pinned={state.pinned}
        onTogglePin={handlers.onTogglePin}
        onSettings={handlers.onSettings}
        onOpenEvents={handlers.onOpenEvents}
        onOpenFolder={handlers.onOpenFolder}
        onDiskUsage={handlers.onDiskUsage}
        onResolveDir={handlers.onResolveDir}
        onMakeLeader={handlers.onMakeLeader}
        onRemoveLeader={handlers.onRemoveLeader}
        onStartSeparate={handlers.onStartSeparate}
        onRename={handlers.onRename}
        onDelete={handlers.onDelete}
      />
    </div>
  )
}
