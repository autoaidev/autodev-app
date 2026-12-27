import React from 'react'
import { Button, IconButton, Icon } from '@renderer/ui'

/**
 * AgentLifecycleControls — the ONE Start / Stop / Restart control cluster shared
 * by every agent-card surface (office CharacterCard, Fleet rows, the Agents-view
 * detail card). Before this, each surface hand-rolled the same running→Stop/Start
 * toggle + Restart with slightly different labels and busy handling; this unifies
 * the decision + a11y + disabled logic so look and behavior stay identical.
 *
 * Which control shows follows `running`:
 *   • running  → Stop + Restart
 *   • !running → Start (+ Restart in the compact icon variant only)
 * Restart is available when the agent has a workspace here. `hideStart` /
 * `hideRestart` drop the control for a character that runs on another computer
 * (`agent:start` refuses it). A refusal that still comes back is shown under the
 * cluster — the click must not look like it did nothing.
 *
 * Two presentations, one behavior:
 *   • variant="icon"   — compact IconButton cluster (CharacterCard, Fleet rows).
 *   • variant="button" — labeled Buttons with a CTA hierarchy (AgentDetail header):
 *                        Start is the accent hero, Stop/Restart are demoted.
 *
 * The wiring is the caller's: office cards pass OfficeView's operate/stop/restart,
 * local cards pass agentStore start/stop/restart. This component never reaches for
 * a store itself.
 */
/** A click may hand back the refusal string (`agent:start`'s `{ error }`) instead of throwing. */
type LifeHandler = () => void | string | Promise<void | string>

export interface AgentLifecycleControlsProps {
  /** True when a live loop/session this surface can stop is running. */
  running: boolean
  onStart?: LifeHandler
  onStop?: LifeHandler
  onRestart?: LifeHandler
  /** Disables every control + softens the label (e.g. while an operate call is in flight). */
  busy?: boolean
  /** Disable only Stop (e.g. an external loop this app didn't launch and can't kill). */
  stopDisabled?: boolean
  /** Agent name — folded into the accessible labels ("Stop <name>"). */
  name?: string
  /** Presentation. Default 'icon'. */
  variant?: 'icon' | 'button'
  /** icon variant only — IconButton box + glyph px (defaults 22 / 11). */
  size?: number
  iconSize?: number
  /** Hide Start when stopped (office cards drive Start through their own Connect CTA,
   *  or the character runs on another computer and cannot be started here). */
  hideStart?: boolean
  /** Leave Restart out (the caller offers it in a menu, or it runs elsewhere). */
  hideRestart?: boolean
  /** The caller draws its own labeled Stop (the card footer). Skip the icon. */
  hideStop?: boolean
  /** Extra node rendered after the cluster (e.g. an "Open console" link). */
  after?: React.ReactNode
  style?: React.CSSProperties
}

export function AgentLifecycleControls({
  running,
  onStart,
  onStop,
  onRestart,
  busy = false,
  stopDisabled = false,
  name,
  variant = 'icon',
  size = 22,
  iconSize = 11,
  hideStart = false,
  hideRestart = false,
  hideStop = false,
  after,
  style
}: AgentLifecycleControlsProps): React.JSX.Element {
  const who = name ? ` ${name}` : ''
  // A refusal from the handler (or a thrown error) sits under the buttons.
  const [refusal, setRefusal] = React.useState('')
  React.useEffect(() => { setRefusal('') }, [running, name])
  // Keep clicks off the enclosing clickable row/card, then run the handler.
  const guard = (fn?: LifeHandler) => (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!fn) return
    setRefusal('')
    void Promise.resolve()
      .then(() => fn())
      .then((msg) => {
        if (typeof msg === 'string' && msg.trim()) setRefusal(msg)
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err ?? '')
        if (msg.trim()) setRefusal(msg)
      })
  }
  const refusalNote = refusal ? (
    <span role="alert" style={{ flex: '1 0 100%', maxWidth: 280, fontSize: 'var(--fs-tiny)', fontWeight: 600, color: 'var(--st-error)', lineHeight: 1.35 }}>
      {refusal}
    </span>
  ) : null

  if (variant === 'button') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, ...style }}>
        {running ? (
          !hideStop && (
            <Button size="sm" variant="secondary" onClick={guard(onStop)} disabled={busy || stopDisabled}>
              <Icon name="stop" size={10} /> Stop
            </Button>
          )
        ) : (
          !hideStart && (
            <Button size="sm" variant="cta" onClick={guard(onStart)} disabled={busy}>
              <Icon name="play" size={10} color="var(--tx-onaccent)" /> Start
            </Button>
          )
        )}
        {/* Restart beside a stopped agent's Start reads as two ways to do one thing
            ("which do I press?"). On the labeled header, offer it only while running;
            a crashed/needs-you agent gets Retry from its attention banner instead. */}
        {running && !hideRestart && (
          <Button size="sm" variant="ghost" onClick={guard(onRestart)} disabled={busy}>
            <Icon name="restart" size={11} /> Restart
          </Button>
        )}
        {after}
        {refusalNote}
      </div>
    )
  }

  // icon variant
  return (
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, minWidth: 0, ...style }}>
      {running ? (
        !hideStop && (
          <IconButton
            label={`Stop${who}`}
            icon="stop"
            size={size}
            iconSize={iconSize}
            disabled={busy || stopDisabled}
            onClick={guard(onStop)}
          />
        )
      ) : (
        !hideStart && (
          <IconButton
            label={`Start${who}`}
            icon="play"
            size={size}
            iconSize={iconSize}
            disabled={busy}
            onClick={guard(onStart)}
          />
        )
      )}
      {!hideRestart && (
        <IconButton
          label={`Restart${who}`}
          icon="restart"
          size={size}
          iconSize={iconSize}
          disabled={busy}
          onClick={guard(onRestart)}
        />
      )}
      {after}
      {refusalNote}
    </div>
  )
}

export default AgentLifecycleControls
