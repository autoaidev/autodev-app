import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Modal, Button, ProviderChip, AdvancedSection } from '@renderer/ui'
import { ModelSelect } from '@renderer/components/ModelSelect'
import { PROVIDER_FAMILIES, providerAccent, type ProviderFamily } from '@renderer/services/identity'
import { useDefaultModels, defaultModelFor, vendorOf } from '@renderer/lib/providers'
import * as officeService from '@renderer/services/officeService'
import { useAppActions } from '@renderer/services/appActions'
import { CharacterFolderPicker, type FolderChoice } from './CharacterFolderPicker'
import { refreshCloudAgents, useCloudAgentsAccount } from '@renderer/services/cloudAgentsAccount'
import { unsupportedAccount } from '../../../../shared/cloudAgentsAccount'
import { requestSettingsFocus } from '@renderer/lib/workspace'
import {
  placementWithAccount, buildCloudPayload, cloudCostNote, cloudOptsForSubmit, maxMinutesFor, noteParts, CLOUD_LABELS, MIN_MINUTES,
  type CloudTeammateOptions, type Placement, type CloudKind
} from '../../../../shared/cloudTeammate'

/**
 * AddCharacterModal — create ONE office character from the office manage window.
 *
 * This is the SINGLE-character add, deliberately distinct from the "Generate a
 * starter team" wizard (which AI-authors a whole roster from a description). Here
 * the user names one character, picks its engine + model, and (optionally) a face,
 * and it's created in the selected office.
 *
 * It reuses the same vocabulary as CharacterSettingsModal — identity's
 * PROVIDER_FAMILIES / providerAccent + ProviderChip (the brand hues the avatar ring
 * and card badge use) and the shared ModelSelect. The model seeds from the
 * per-vendor default-model preference (Settings → wave 2) so a house model is
 * inherited without picking it every time.
 *
 * Create path (no server round-trip is duplicated):
 *   1. officeCreateCharacter(officeId, name, { avatarIndex, color, emoji })  → id/slug
 *   2. updateCharacter(id, { provider, model })  → PATCH the chosen engine/model in
 * The numeric officeId isn't carried on the folded OfficeGroup, so we resolve it on
 * demand from officeOffices() by slug (mirrors the old inline create tile).
 *
 * A second mode — "Generate team" — AI-authors N complementary teammates in one
 * shot via officeGenerateTeam(officeId, prompt, count). The pixel-office
 * /api/agents/generate endpoint already seeds the LLM with the office's existing
 * roster names ("Do NOT reuse these existing names …"), so duplicate roles are
 * avoided SERVER-SIDE from the officeId alone; we keep a client-side dedupe check
 * purely to surface a note if the model repeats a name anyway.
 */

/** A small, distinct default palette (hex, office `color` shape) + emoji faces. */
const COLORS = ['#00d4ff', '#7c5cff', '#ff8a5c', '#31c48d', '#f6c445', '#ff6b9d', '#4dabf7', '#b197fc']
const EMOJIS = ['🤖', '🦊', '🐙', '🦉', '🐝', '🐬', '🦁', '🐸', '🦄', '👾', '🧠', '⚡']

const label: React.CSSProperties = {
  display: 'block', fontSize: 'var(--fs-section)', fontWeight: 600, letterSpacing: 'var(--ls-section)',
  textTransform: 'uppercase', color: 'var(--tx-dim)', marginBottom: 6
}
const inputStyle: React.CSSProperties = {
  width: '100%', background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)',
  color: 'var(--tx-1)', fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', padding: '7px 9px', outline: 'none'
}

export interface AddCharacterModalProps {
  open: boolean
  officeSlug: string
  officeName: string
  /** Current character count in the office — rotates the default face/hue so a fresh
   *  character isn't identical to the last one. */
  existingCount: number
  /** The office's existing character names — used ONLY for a client-side dedupe
   *  note after a team generation (server-side avoidance is the primary guard). */
  existingNames?: string[]
  onClose: () => void
  onCreated: (agent: { id: string; slug: string }) => void
  /** Called after a successful team generation so the office can refresh its roster. */
  onTeamGenerated?: (count: number) => void
}

export function AddCharacterModal({
  open,
  officeSlug,
  officeName,
  existingCount,
  existingNames = [],
  onClose,
  onCreated,
  onTeamGenerated
}: AddCharacterModalProps): React.JSX.Element {
  const { defaults } = useDefaultModels()
  const actions = useAppActions()

  // Two modes in one modal: "one" adds a single hand-configured character; "team"
  // AI-authors a whole complementary roster (no duplicate roles vs the office).
  const [mode, setMode] = useState<'one' | 'team'>('one')
  const [name, setName] = useState('')
  const [family, setFamily] = useState<ProviderFamily>('claude')
  const [model, setModel] = useState('')
  const [color, setColor] = useState(COLORS[0])
  const [emoji, setEmoji] = useState(EMOJIS[0])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  // Generate-team inputs.
  const [teamPrompt, setTeamPrompt] = useState('')
  const [teamCount, setTeamCount] = useState(3)
  // Track whether the user hand-edited the model, so a family switch can re-seed the
  // default without clobbering a deliberate choice.
  const [modelTouched, setModelTouched] = useState(false)
  // Where the character works: its own new folder (default), or an existing one —
  // e.g. the folder a Claude Code already running in VS Code is working in.
  const [folder, setFolder] = useState<FolderChoice>({ kind: 'default' })
  const [folderOk, setFolderOk] = useState(true)
  const [connectSessions, setConnectSessions] = useState(true)
  const [runLoop, setRunLoop] = useState(true)
  const [wake, setWake] = useState(true)
  // WHERE IT RUNS — Local (default) or its own cloud VM. Remote and Ephemeral stay
  // visible when the account says they are not available; they are disabled and
  // the server's reason is the hint. The preference itself lives in Settings.
  const [cloudOpts, setCloudOpts] = useState<CloudTeammateOptions | null>(null)
  const [optsReady, setOptsReady] = useState(false)
  const cloudAcct = useCloudAgentsAccount()
  useEffect(() => {
    if (!open) return
    refreshCloudAgents()
  }, [open])
  const [placement, setPlacement] = useState<Placement>('local')
  const [cloudRole, setCloudRole] = useState('')
  const [brief, setBrief] = useState('')
  const [cloud, setCloud] = useState('')
  const [maxMinutes, setMaxMinutes] = useState<number | ''>('')
  const [repo, setRepo] = useState('')
  const [baseBranch, setBaseBranch] = useState('')
  useEffect(() => {
    if (!open || !officeSlug) { setOptsReady(false); return }
    let live = true
    setOptsReady(false)
    setCloudOpts(null)
    void window.api.officeCloudTeammateOptions(officeSlug).then((o) => {
      if (!live) return
      setCloudOpts(o ?? null)
      setOptsReady(true)
    }).catch(() => { if (live) { setCloudOpts(null); setOptsReady(true) } })
    return () => { live = false }
  }, [open, officeSlug])
  const accountForPlacement = cloudAcct.view.state === 'ok'
    ? cloudAcct.view.account
    : cloudAcct.view.state === 'unsupported'
      ? unsupportedAccount()
      : null
  const accountArg = cloudAcct.view.state === 'signed-out' ? 'signed-out' as const : accountForPlacement
  const view = useMemo(() => placementWithAccount(cloudOpts, accountArg, optsReady), [cloudOpts, accountArg, optsReady])
  const onCloud = placement !== 'local' && !!cloudOpts
  // A cloud choice the options no longer allow falls back to Local.
  useEffect(() => {
    if (placement !== 'local' && !view.options.some((o) => o.value === placement && o.enabled)) setPlacement('local')
  }, [view, placement])
  const pickPlacement = (p: Placement): void => {
    setPlacement(p)
    setStatus('')
    if (p !== 'local' && cloudOpts) {
      setCloud((c) => c || cloudOpts.defaultCloud)
      setMaxMinutes(p === 'ephemeral' ? cloudOpts.limits.ephemeralMaxMinutes : '')
      // Only providers the owner allows on VMs.
      if (cloudOpts.providers.length && !cloudOpts.providers.includes(family)) {
        const first = cloudOpts.providers.find((x) => (PROVIDER_FAMILIES as string[]).includes(x)) as ProviderFamily | undefined
        if (first) onFamily(first)
      }
    }
  }

  // Seed a fresh, distinct-looking character ONCE per open (rotate face/hue by count)
  // and seed the model from the house default for the initial family. Guarded by a
  // ref so the office's 8s roster poll — which re-supplies `existingCount`/`defaults`
  // while the modal is open — can't reset a half-typed character.
  const seeded = useRef(false)
  // The user's default runner (Settings → Default runner & model), e.g. `grok-acp`.
  // '' = not set → the historic Claude pre-selection.
  const [defaultRunner, setDefaultRunner] = useState('')
  useEffect(() => {
    if (!open) return
    let live = true
    void (async () => {
      try {
        const st = (await window.api.getSettings()) as { defaultProvider?: string }
        const id = typeof st?.defaultProvider === 'string' ? st.defaultProvider.trim() : ''
        if (!live) return
        setDefaultRunner(id)
        // Pre-select the default runner's family — unless the user already picked one.
        const fam = vendorOf(id) as ProviderFamily
        if (id && (PROVIDER_FAMILIES as string[]).includes(fam) && !familyTouched.current) {
          setFamily(fam)
          if (!modelTouchedRef.current) setModel(defaultModelFor(defaults, fam))
        }
      } catch { /* keep the Claude pre-selection */ }
    })()
    return () => { live = false }
  }, [open, defaults])
  const familyTouched = useRef(false)
  const modelTouchedRef = useRef(false)
  useEffect(() => {
    if (!open) { seeded.current = false; return }
    if (seeded.current) return
    seeded.current = true
    familyTouched.current = false
    modelTouchedRef.current = false
    setMode('one')
    setName('')
    setFamily('claude')
    setColor(COLORS[existingCount % COLORS.length])
    setEmoji(EMOJIS[existingCount % EMOJIS.length])
    setModel(defaultModelFor(defaults, 'claude'))
    setModelTouched(false)
    setTeamPrompt('')
    setTeamCount(3)
    setFolder({ kind: 'default' })
    setFolderOk(true)
    setConnectSessions(true)
    setRunLoop(true)
    setPlacement('local')
    setCloudRole('')
    setBrief('')
    setCloud('')
    setMaxMinutes('')
    setRepo('')
    setBaseBranch('')
    setBusy(false)
    setStatus('')
  }, [open, existingCount, defaults])

  // On a provider switch, re-seed the model from that vendor's house default unless
  // the user already typed one (a grok id must never carry into a claude character).
  const onFamily = (fam: ProviderFamily): void => {
    familyTouched.current = true
    setFamily(fam)
    if (!modelTouched) setModel(defaultModelFor(defaults, fam))
  }

  const avatarIndex = useMemo(() => existingCount % 7, [existingCount])

  // CLOUD — the office creates the character AND its VM; nothing starts on this computer.
  const createCloud = async (): Promise<void> => {
    if (busy || !cloudOpts || placement === 'local') return
    const chosen = view.options.find((o) => o.value === placement)
    if (!chosen?.enabled) { setStatus(chosen?.reason || 'That placement isn’t available.'); return }
    const built = buildCloudPayload({
      placement: placement as CloudKind, name, role: cloudRole, brief, provider: family, model,
      cloud, maxMinutes: maxMinutes === '' ? null : maxMinutes, repo, baseBranch
    }, cloudOptsForSubmit(cloudOpts, placement as CloudKind, accountForPlacement))
    if ('error' in built) { setStatus(built.error); return }
    setBusy(true)
    setStatus('')
    try {
      const r = await window.api.officeCreateCloudTeammate(officeSlug, built.body)
      if ('error' in r) { setStatus(r.error); return }
      const a = r.agent as Record<string, unknown>
      const id = String(a.id)
      const slug = String(a.slug ?? '')
      const nm = String(a.name ?? name.trim() ?? '')
      officeService.insertOptimisticCharacter({
        office: officeName, officeSlug, id, name: nm, slug, online: false, status: 'starting its cloud VM',
        provider: typeof a.provider === 'string' ? a.provider : family, model: typeof a.model === 'string' ? a.model : model,
        avatarIndex: typeof a.avatarIndex === 'number' ? a.avatarIndex : avatarIndex,
        color: typeof a.color === 'string' ? a.color : color, emoji: typeof a.emoji === 'string' ? a.emoji : emoji,
        cloud: true
      })
      void officeService.refresh()
      actions.toast(`${nm || 'The agent'} is starting on its own ${placement} cloud VM — online in a few minutes.`)
      onCreated({ id, slug })
      onClose()
    } catch (e) {
      setStatus(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  const create = async (): Promise<void> => {
    if (onCloud) return createCloud()
    const nm = name.trim()
    if (!nm || busy || (folder.kind === 'folder' && !folderOk)) return
    setBusy(true)
    setStatus('')
    try {
      const list = (await window.api.officeOffices()) as Array<{ slug: string; id: number }>
      const off = Array.isArray(list) ? list.find((o) => o.slug === officeSlug) : undefined
      if (!off) {
        setStatus('Could not resolve this office to add a character.')
        return
      }
      // A folder that is not already AutoDev's is confirmed in main before the
      // office mints the character, so Cancel leaves nothing behind.
      if (folder.kind === 'folder') {
        const confirmed = await window.api.confirmFolder(folder.path)
        if ('error' in confirmed) { setStatus(confirmed.error); return }
      }
      const created = (await window.api.officeCreateCharacter(off.id, nm, {
        avatarIndex, color, emoji,
        // Chosen folder is checked before the office mints this character.
        ...(folder.kind === 'folder' ? { folder: folder.path } : {})
      })) as {
        ok?: boolean
        id?: string
        slug?: string
        error?: string
      }
      if (created?.error || !created?.id) {
        setStatus(created?.error || 'Could not create the character.')
        return
      }
      // Persist the chosen engine + model on the new row (createCharacter sets neither).
      // grok runs two ways — default a NEW grok character to the persistent ACP runner
      // (grok-acp) rather than the bare family (which would operate as TUI); every other
      // family stores its bare family (the runner, where it has one, is chosen later).
      // When the chosen family IS the default runner's family, store that exact runner
      // (e.g. `claude-cli`, `grok-cli`) so the character launches on the default.
      const providerId = defaultRunner && vendorOf(defaultRunner) === family
        ? defaultRunner
        : family === 'grok' ? 'grok-acp' : family
      const r = await officeService.updateCharacter(created.id, { provider: providerId, model })
      if ('error' in r) {
        // The character exists — only the engine write failed; surface it but still
        // hand the row back so the roster shows it.
        setStatus(r.error)
      }
      // Its folder: an existing one the user picked (applies from its first start).
      if (folder.kind === 'folder') {
        const f = await window.api.characterFolderSet(officeSlug, { id: created.id, slug: String(created.slug ?? ''), name: nm }, folder.path, { mode: runLoop ? 'loop' : 'session', connectSessions, ...(!runLoop && connectSessions && family === 'claude' ? { wake } : {}) })
        if ('error' in f) actions.toast(`${nm} was added, but couldn’t use that folder — ${f.error} Change it in the character’s settings.`, true)
        else if (f.connection?.status === 'error') actions.toast(`${nm} works in ${f.path}, but its office connection isn’t set up yet — ${f.connection.message}`, true)
        else if (f.connection) actions.toast(`${nm} works in ${f.path}. ${f.connection.message}`)
      }
      // Optimistically insert the new character's card NOW so it appears immediately
      // (in its offline/pending state) instead of ~5s later on the next WS round-trip
      // — a silent delay reads as failure and invites double-submits. The store
      // reconciles this placeholder to the real row on the next poll (matched by id).
      officeService.insertOptimisticCharacter({
        office: officeName,
        officeSlug,
        id: created.id,
        name: nm,
        slug: String(created.slug ?? ''),
        online: false,
        status: 'just added',
        provider: providerId,
        model,
        avatarIndex,
        color,
        emoji
      })
      onCreated({ id: created.id, slug: String(created.slug ?? '') })
      onClose()
    } catch (e) {
      setStatus(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  // GENERATE TEAM — AI-author N complementary teammates in one shot. Server-side
  // avoidance (the endpoint seeds the LLM with the office roster) keeps roles
  // distinct; we additionally dedupe client-side to surface a note if the model
  // repeats an existing name anyway.
  const generateTeam = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setStatus('')
    try {
      const list = (await window.api.officeOffices()) as Array<{ slug: string; id: number }>
      const off = Array.isArray(list) ? list.find((o) => o.slug === officeSlug) : undefined
      if (!off) {
        setStatus('Could not resolve this office to generate a team.')
        return
      }
      const count = Math.max(1, Math.min(12, teamCount || 1))
      const r = (await window.api.officeGenerateTeam(off.id, teamPrompt.trim(), count)) as {
        ok?: boolean
        agents?: Array<{ id?: string; slug?: string; name?: string; role?: string }>
        error?: string
      }
      if (r?.error || !r?.ok) {
        setStatus(r?.error || 'Could not generate the team.')
        return
      }
      const created = Array.isArray(r.agents) ? r.agents : []
      // Client-side dedupe check (safety net over the server's avoid-list): count how
      // many generated names collide with the existing roster, case-insensitively.
      const existing = new Set(existingNames.map((n) => n.trim().toLowerCase()).filter(Boolean))
      const dupes = created.filter((a) => existing.has(String(a?.name ?? '').trim().toLowerCase())).length
      onTeamGenerated?.(created.length)
      void officeService.refresh()
      const note = dupes > 0 ? ` (${dupes} matched an existing role)` : ''
      actions.toast(`Generated ${created.length} character${created.length === 1 ? '' : 's'}${note}`)
      onClose()
    } catch (e) {
      setStatus(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  const accent = providerAccent(family)

  // What still has to be filled in before the main button works (shown beside it).
  const blocker =
    mode !== 'one'
      ? ''
      : onCloud
        ? (placement === 'ephemeral' && !brief.trim() ? 'Say what it should do first.' : '')
        : !name.trim()
          ? 'Give it a name first.'
          : folder.kind === 'folder' && !folderOk
            ? 'Choose a folder first.'
            : ''

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={468}
      title={<>Add a character <span style={{ color: 'var(--tx-5)', fontWeight: 400 }}>· {officeName}</span></>}
      subtitle={mode === 'one' ? (onCloud ? 'One new agent on its own cloud computer. It is never started on this computer.' : 'Give it a name. Everything else is already filled in.') : 'Describe the work and AutoDev proposes a team with no duplicate roles.'}
      footer={
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          {status && <span role="alert" style={{ fontSize: 'var(--fs-meta)', maxWidth: 230, lineHeight: 1.35, color: status.startsWith('Saved') ? 'var(--st-running)' : 'var(--st-error)' }}>{status}</span>}
          {/* Why the button is off, next to the button: a greyed "Add character" with
              no reason reads as a broken dialog. */}
          {!status && !busy && blocker && <span role="status" style={{ fontSize: 'var(--fs-meta)', maxWidth: 230, lineHeight: 1.35, color: 'var(--tx-3)' }}>{blocker}</span>}
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          {mode === 'one' ? (
            onCloud ? (
              <Button variant="primary" onClick={() => void createCloud()} disabled={busy || (placement === 'ephemeral' && !brief.trim())}>
                {busy ? 'Starting…' : placement === 'ephemeral' ? 'Start ephemeral agent' : 'Start remote agent'}
              </Button>
            ) : (
              <Button variant="primary" onClick={() => void create()} disabled={busy || !name.trim() || (folder.kind === 'folder' && !folderOk)}>
                {busy ? 'Adding…' : 'Add character'}
              </Button>
            )
          ) : (
            <Button variant="primary" onClick={() => void generateTeam()} disabled={busy}>
              {busy ? 'Generating…' : 'Generate team'}
            </Button>
          )}
        </div>
      }
    >
      {/* MODE TOGGLE — "Add one" hand-configures a single character; "Generate team"
          AI-authors a whole complementary roster. */}
      <div role="tablist" aria-label="Add mode" style={{ display: 'flex', gap: 6, padding: 3, marginBottom: 16, background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-card)' }}>
        {([['one', 'Add one'], ['team', 'Generate team']] as const).map(([m, lbl]) => {
          const on = mode === m
          return (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => { if (!busy) { setMode(m); setStatus('') } }}
              disabled={busy}
              style={{
                flex: 1, padding: '7px 10px', borderRadius: 'calc(var(--r-card) - 2px)', cursor: busy ? 'default' : 'pointer',
                background: on ? 'var(--bg-panel)' : 'transparent',
                border: `1px solid ${on ? 'var(--accent)' : 'transparent'}`,
                color: on ? 'var(--tx-1)' : 'var(--tx-4)',
                fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', fontWeight: 600, outline: 'none'
              }}
            >
              {lbl}
            </button>
          )
        })}
      </div>

      {mode === 'one' && (<>
      {/* WHERE IT RUNS — Remote and Ephemeral stay visible when unavailable. */}
      {view.show && (
        <div style={{ marginBottom: 16 }}>
          <span style={label}>Where it runs</span>
          <div role="radiogroup" aria-label="Where it runs" style={{ display: 'flex', gap: 6, padding: 3, background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-card)' }}>
            {view.options.map((o) => {
              const on = placement === o.value
              const dis = busy || !o.enabled
              const why = !o.enabled ? (o.reason ?? view.note ?? undefined) : undefined
              return (
                <span key={o.value} title={why} style={{ flex: 1, display: 'flex', cursor: dis ? 'not-allowed' : undefined }}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-disabled={!o.enabled}
                  aria-label={why ? `${o.label}. ${why}` : undefined}
                  onClick={() => { if (!dis) pickPlacement(o.value) }}
                  disabled={dis}
                  style={{
                    flex: 1, padding: '7px 10px', borderRadius: 'calc(var(--r-card) - 2px)', cursor: dis ? 'not-allowed' : 'pointer',
                    background: on ? 'var(--bg-panel)' : 'transparent',
                    border: `1px solid ${on ? 'var(--accent)' : 'transparent'}`,
                    color: on ? 'var(--tx-1)' : o.enabled ? 'var(--tx-4)' : 'var(--tx-5)',
                    opacity: o.enabled ? 1 : 0.6,
                    pointerEvents: why ? 'none' : undefined,
                    fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', fontWeight: 600, outline: 'none'
                  }}
                >
                  {o.value === 'local' ? 'Local' : `☁ ${o.label}`}
                </button>
                </span>
              )
            })}
          </div>
          {/* What the chosen option means comes first; why the others are greyed out
              sits under it, apart. Run together they read as one dense paragraph. */}
          <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-3)', marginTop: 8, lineHeight: 1.5 }}>
            {placement === 'local'
              ? 'Local: it runs on the computer that starts this office — this one, when you connect the office here. Free.'
              : view.options.some((o) => o.value === placement && o.enabled) && cloudOpts
                ? cloudCostNote(placement as CloudKind, cloud || cloudOpts.defaultCloud)
                : null}
            {onCloud && cloudOpts && cloudOpts.active > 0 && (
              <div style={{ marginTop: 4 }}>{cloudOpts.active} of {cloudOpts.limits.maxConcurrent} cloud agents running for this account.</div>
            )}
            {view.note && (
              <div style={{ color: 'var(--tx-5)', marginTop: 4 }}>
                {noteParts(view.note).map((part, i) => part.settingsLink ? (
                  <button
                    key={i}
                    type="button"
                    onClick={() => { actions.navigate('settings'); requestSettingsFocus('cloud-agents') }}
                    style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', font: 'inherit', textDecoration: 'underline' }}
                  >
                    {part.text}
                  </button>
                ) : <span key={i}>{part.text}</span>)}
                {view.upgradeUrl && (
                  <> · <a href={view.upgradeUrl} onClick={(e) => { e.preventDefault(); void window.api.openExternal(view.upgradeUrl!) }} style={{ color: 'var(--accent)' }}>Upgrade</a></>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* NAME + FACE — the face preview sits beside the name so the identity reads at a glance. */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', marginBottom: 16 }}>
        <div
          aria-hidden
          style={{
            width: 40, height: 40, flex: 'none', borderRadius: 'var(--r-card)',
            background: color, display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 20, boxShadow: `0 0 0 2px ${accent.ring}`
          }}
        >
          {emoji}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <span style={label}>Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 20))}
            placeholder={onCloud ? 'Name (optional — from its role)…' : 'Character name…'}
            aria-label="New character name"
            autoFocus
            maxLength={20}
            onKeyDown={(e) => { if (e.key === 'Enter' && (name.trim() || onCloud)) { e.preventDefault(); void create() } }}
            style={inputStyle}
          />
        </div>
      </div>

      {/* PROVIDER — the four families, recoloring to the brand accent when picked. */}
      <div style={{ marginBottom: 12 }}>
        <span style={label}>Provider</span>
        <div role="radiogroup" aria-label="Provider" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
          {PROVIDER_FAMILIES.filter((fam) => !onCloud || !cloudOpts!.providers.length || cloudOpts!.providers.includes(fam)).map((fam) => {
            const acc = providerAccent(fam)
            const on = family === fam
            return (
              <button
                key={fam}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => onFamily(fam)}
                style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
                  padding: '10px 6px', borderRadius: 'var(--r-card)', cursor: 'pointer',
                  background: on ? acc.tint : 'var(--bg-input)',
                  border: `1px solid ${on ? acc.fg : 'var(--bd-1)'}`,
                  boxShadow: on ? `inset 0 0 0 1px ${acc.ring}` : undefined,
                  color: on ? acc.ink : 'var(--tx-3)',
                  fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-meta)', fontWeight: 600, outline: 'none'
                }}
              >
                <ProviderChip provider={fam} compact />
              </button>
            )
          })}
        </div>
      </div>

      {/* MODEL */}
      <div style={{ marginBottom: 16 }}>
        <span style={label}>Model</span>
        <ModelSelect vendor={family} value={model} onChange={(v) => { setModel(v); setModelTouched(true); modelTouchedRef.current = true }} />
        <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', marginTop: 6 }}>
          Leave as Provider default to use the engine&rsquo;s own model.
        </div>
      </div>

      {onCloud && cloudOpts && (
        <div style={{ marginBottom: 4 }}>
          <div style={{ marginBottom: 12 }}>
            <span style={label}>Role <span style={{ textTransform: 'none', fontWeight: 400 }}>(optional)</span></span>
            <input value={cloudRole} onChange={(e) => setCloudRole(e.target.value.slice(0, 120))} placeholder="e.g. Researcher, QA engineer…" aria-label="Role" maxLength={120} style={inputStyle} />
          </div>
          <div style={{ marginBottom: 12 }}>
            <span style={label}>First task {placement !== 'ephemeral' && <span style={{ textTransform: 'none', fontWeight: 400 }}>(optional)</span>}</span>
            <textarea
              value={brief}
              onChange={(e) => setBrief(e.target.value.slice(0, 4000))}
              placeholder={placement === 'ephemeral' ? 'What should it do? It is deleted once this work is done.' : 'What should it start on?'}
              aria-label="First task"
              rows={3}
              maxLength={4000}
              style={{ ...inputStyle, resize: 'vertical', minHeight: 66 }}
            />
          </div>
          <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <span style={label}>Cloud</span>
              <select value={cloud || cloudOpts.defaultCloud} onChange={(e) => setCloud(e.target.value)} aria-label="Cloud" style={inputStyle}>
                {(cloudOpts.clouds.length ? cloudOpts.clouds : [cloudOpts.defaultCloud]).map((c) => (
                  <option key={c} value={c}>{CLOUD_LABELS[c] ?? c}{c === cloudOpts.defaultCloud ? ' (default)' : ''}</option>
                ))}
              </select>
            </div>
            <div style={{ width: 130 }}>
              <span style={label}>Max minutes</span>
              <input
                type="number"
                min={MIN_MINUTES}
                max={maxMinutesFor(cloudOpts, placement as CloudKind)}
                value={maxMinutes}
                placeholder={String(maxMinutesFor(cloudOpts, placement as CloudKind))}
                onChange={(e) => setMaxMinutes(e.target.value === '' ? '' : Math.trunc(Number(e.target.value)))}
                aria-label="Max minutes"
                style={inputStyle}
              />
            </div>
          </div>
          <AdvancedSection label="Repository (optional)" hint="Clone a GitHub repo onto the VM; uses the owner’s GitHub connection.">
            <div style={{ display: 'flex', gap: 10 }}>
              <input value={repo} onChange={(e) => setRepo(e.target.value.trim())} placeholder="https://github.com/owner/name" aria-label="Repository" style={{ ...inputStyle, flex: 1 }} />
              <input value={baseBranch} onChange={(e) => setBaseBranch(e.target.value.trim())} placeholder="main" aria-label="Base branch" style={{ ...inputStyle, width: 110 }} />
            </div>
          </AdvancedSection>
        </div>
      )}

      {/* FOLDER — its own new folder, or work where an agent already runs here. */}
      {!onCloud && (<>
      <div style={{ marginBottom: 16 }}>
        <CharacterFolderPicker
          open={open && mode === 'one'}
          value={folder}
          onChange={setFolder}
          officeSlug={officeSlug}
          onAgentPicked={(fam) => { if (fam && fam !== family) onFamily(fam) }}
          onValidity={setFolderOk}
          disabled={busy}
          characterName={name.trim()}
          connectSessions={connectSessions}
          onConnectSessions={setConnectSessions}
          runLoop={runLoop}
          onRunLoop={setRunLoop}
          wake={wake}
          onWake={family === 'claude' ? setWake : undefined}
        />
      </div>

      {/* APPEARANCE — optional; sensible distinct defaults are pre-filled. */}
      <div style={{ marginBottom: 4 }}>
        <span style={label}>Face</span>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {EMOJIS.map((e) => (
            <button
              key={e}
              type="button"
              aria-label={`Face ${e}`}
              aria-pressed={emoji === e}
              onClick={() => setEmoji(e)}
              style={{
                width: 30, height: 30, borderRadius: 'var(--r-input)', cursor: 'pointer', fontSize: 16,
                background: emoji === e ? 'var(--bg-panel)' : 'var(--bg-input)',
                border: `1px solid ${emoji === e ? 'var(--accent)' : 'var(--bd-1)'}`
              }}
            >
              {e}
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Color ${c}`}
              aria-pressed={color === c}
              onClick={() => setColor(c)}
              style={{
                width: 24, height: 24, borderRadius: '50%', cursor: 'pointer', background: c,
                border: color === c ? '2px solid var(--tx-hi)' : '2px solid transparent',
                boxShadow: color === c ? '0 0 0 1px var(--bd-1)' : undefined
              }}
            />
          ))}
        </div>
      </div>
      </>)}
      </>)}

      {mode === 'team' && (
        <div>
          {/* DESCRIPTION — what the team should do. Optional; the office name seeds a
              default server-side when left blank. */}
          <div style={{ marginBottom: 16 }}>
            <span style={label}>What should this team do?</span>
            <textarea
              value={teamPrompt}
              onChange={(e) => setTeamPrompt(e.target.value.slice(0, 600))}
              placeholder="e.g. ship and support a mobile game — design, engineering, QA, community…"
              aria-label="Team description"
              rows={3}
              maxLength={600}
              style={{ ...inputStyle, resize: 'vertical', minHeight: 66, fontFamily: 'var(--font-sans)' }}
            />
            <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', marginTop: 6 }}>
              New roles avoid your {existingNames.length} existing character{existingNames.length === 1 ? '' : 's'} — no duplicate roles.
            </div>
          </div>

          {/* COUNT — how many teammates to author (1–12). */}
          <div style={{ marginBottom: 4 }}>
            <span style={label}>How many teammates?</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                type="number"
                min={1}
                max={12}
                value={teamCount}
                onChange={(e) => setTeamCount(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
                aria-label="Number of teammates to generate"
                style={{ ...inputStyle, width: 90 }}
              />
              <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)' }}>complementary AI workers</span>
            </div>
          </div>
        </div>
      )}
    </Modal>
  )
}

export default AddCharacterModal
