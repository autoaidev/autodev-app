// "Make anything happen" — start a cloud office from a preset, a prompt, or a file.
import type { CSSProperties, DragEvent, FormEvent } from 'react'
import { Button, Chip, Icon, IconButton, Modal, SearchInput, SegmentedTabs } from '@renderer/ui'
import { urlChipLabel, type StartChip } from '../../../../shared/startFlow'
import { useStartFlow, type StartFlowOptions } from './useStartFlow'
import { useSkin } from '@renderer/services/skin'

const field: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '8px 10px',
  borderRadius: 'var(--r-button)',
  border: '1px solid var(--bd-1)',
  background: 'var(--bg-input)',
  color: 'var(--tx-1)',
  fontFamily: 'var(--font-sans)',
  fontSize: 'var(--fs-body)'
}

const labelStyle: CSSProperties = {
  display: 'block',
  margin: '0 0 6px',
  fontSize: 'var(--fs-desc)',
  color: 'var(--tx-2)',
  fontWeight: 600
}

function chipText(chip: StartChip): string {
  if (chip.kind === 'url') return urlChipLabel(chip.url || chip.name)
  return chip.name
}

function Switch({ on, label, disabled, onClick }: { on: boolean; label: string; disabled?: boolean; onClick: () => void }): JSX.Element {
  // Classic: the same switch the Settings rows use (grey knob when off, white on the
  // accent when on). The knob used to be the heading colour in both states, so an
  // off switch showed a black dot that read as "on" in the light theme.
  const classic = useSkin().skin !== 'modern'
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 9,
        background: 'transparent',
        border: 'none',
        padding: 0,
        cursor: disabled ? 'default' : 'pointer',
        fontFamily: 'var(--font-sans)',
        color: 'var(--tx-1)',
        fontSize: 'var(--fs-body)'
      }}
    >
      <span
        aria-hidden
        style={{
          position: 'relative',
          width: 34,
          height: 18,
          borderRadius: 99,
          background: on ? 'var(--accent)' : 'var(--bg-input)',
          border: `1px solid ${classic && on ? 'var(--accent)' : 'var(--bd-1)'}`,
          transition: classic ? 'background var(--dur) var(--ease)' : undefined
        }}
      >
        <span
          style={{
            position: 'absolute',
            top: 1,
            left: on ? (classic ? 17 : 16) : 1,
            width: 14,
            height: 14,
            borderRadius: 99,
            background: classic ? (on ? 'var(--tx-onaccent)' : 'var(--tx-4)') : 'var(--tx-hi)',
            transition: classic ? 'left var(--dur) var(--ease)' : undefined
          }}
        />
      </span>
      {label}
    </button>
  )
}

export function StartSection(opts: StartFlowOptions): JSX.Element {
  const flow = useStartFlow(opts)
  const onDragOver = (event: DragEvent): void => { event.preventDefault() }

  return (
    <section className="start-hero" aria-label="Start from a preset" style={{ marginBottom: 22 }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 'var(--fs-page-title)', fontWeight: 700, color: 'var(--tx-hi)' }}>
        Make anything happen
      </h2>
      <p style={{ margin: '0 0 12px', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>
        Describe it, paste a screenshot, or pick a starting point.
      </p>

      <div role="listbox" aria-label="Starting points" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        {flow.presets.map((preset) => {
          const selected = preset.id === flow.presetId
          return (
            <button
              key={preset.id}
              type="button"
              role="option"
              aria-selected={selected}
              onClick={() => flow.selectPreset(preset.id)}
              style={{
                minHeight: 44,
                textAlign: 'left',
                padding: '8px 12px',
                borderRadius: 'var(--r-button)',
                border: `1px solid ${selected ? 'var(--accent)' : 'var(--bd-1)'}`,
                background: selected ? 'var(--accent-tint)' : 'var(--bg-1)',
                color: 'var(--tx-1)',
                cursor: 'pointer',
                fontFamily: 'var(--font-sans)'
              }}
            >
              <span style={{ display: 'block', fontSize: 'var(--fs-body)', fontWeight: 650 }}>{preset.icon} {preset.title}</span>
              <span style={{ display: 'block', fontSize: 'var(--fs-micro)', color: 'var(--tx-dim)' }}>{preset.subtitle}</span>
            </button>
          )
        })}
      </div>

      <div
        onDragOver={onDragOver}
        onDrop={flow.onDrop}
        style={{ border: '1px solid var(--bd-1)', borderRadius: 'var(--r-card)', background: 'var(--bg-1)', padding: 10 }}
      >
        <textarea
          className="makeapp-input"
          value={flow.prompt}
          onChange={(event) => flow.setPrompt(event.target.value)}
          onPaste={flow.onPaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              flow.start()
            }
          }}
          rows={4}
          placeholder="A booking page for the bakery, or paste a screenshot of the bug."
          aria-label="What should the office make?"
          style={{ ...field, resize: 'vertical', minHeight: 96, marginBottom: 8 }}
        />

        {flow.chips.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
            {flow.chips.map((chip) => (
              <span key={chip.id} style={{ display: 'inline-flex', flexDirection: 'column', gap: 2, maxWidth: '100%' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <Chip variant={chip.error ? 'crit' : chip.pending ? 'info' : 'neutral'}>
                    {chipText(chip)}
                    {chip.pending ? ` ${Math.round(chip.progress ?? 0)}%` : ''}
                  </Chip>
                  <IconButton label={`Remove ${chipText(chip)}`} icon="close" onClick={() => void flow.removeChip(chip)} />
                </span>
                {chip.error && <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--st-crit-ink)' }}>{chip.error}</span>}
                {chip.secretHint && !chip.error && (
                  <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--st-warn-ink)' }}>
                    This file looks like it contains a key. It will be visible to the agents.
                  </span>
                )}
              </span>
            ))}
          </div>
        )}
        {flow.filesNote && (
          <p role="status" style={{ margin: '0 0 8px', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>{flow.filesNote}</p>
        )}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <Button type="button" variant="secondary" size="sm" onClick={flow.pickFiles}>
            <Icon name="paperclip" size={12} /> Add files
          </Button>
          <form
            onSubmit={(event: FormEvent) => {
              event.preventDefault()
              const value = flow.linkDraft.trim()
              if (!value) return
              void flow.addUrl(value)
              flow.setLinkDraft('')
            }}
            style={{ display: 'flex', gap: 6, flex: '1 1 180px' }}
          >
            <input
              value={flow.linkDraft}
              onChange={(event) => flow.setLinkDraft(event.target.value)}
              placeholder="https://…"
              aria-label="Link to include"
              style={{ ...field, flex: 1 }}
            />
            <Button type="submit" variant="secondary" size="sm">Add link</Button>
          </form>
        </div>
      </div>

      {flow.hoursLine && (
        <p role="status" style={{ margin: '10px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-2)' }}>{flow.hoursLine}</p>
      )}
      {flow.planLine && (
        <button
          type="button"
          onClick={flow.openPlan}
          style={{
            marginTop: 8,
            padding: 0,
            border: 'none',
            background: 'transparent',
            color: 'var(--tx-1)',
            fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-body)',
            cursor: 'pointer',
            textAlign: 'left'
          }}
        >
          {flow.planLine} · Edit
        </button>
      )}

      {flow.launchNote && (
        <p role="status" style={{ margin: '10px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-2)' }}>{flow.launchNote}</p>
      )}
      {flow.alert && (
        <div
          role={flow.alert.tone === 'error' ? 'alert' : 'status'}
          style={{
            marginTop: 10,
            padding: '8px 10px',
            borderRadius: 'var(--r-button)',
            border: '1px solid var(--bd-1)',
            background: 'var(--bg-1)',
            color: 'var(--tx-1)',
            fontSize: 'var(--fs-desc)',
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            flexWrap: 'wrap'
          }}
        >
          <span style={{ flex: '1 1 200px' }}>{flow.alert.message}</span>
          {flow.canResend && (
            <Button type="button" variant="secondary" size="sm" onClick={flow.resendVerification}>Resend verification email</Button>
          )}
          {flow.alert.actionLabel && (
            <Button type="button" variant="secondary" size="sm" onClick={flow.runAlert}>{flow.alert.actionLabel}</Button>
          )}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 12 }}>
        <Button type="button" variant="secondary" size="sm" onClick={flow.openRepo} style={{ minHeight: 44 }}>
          {flow.repoLabel}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={flow.toggleModel} style={{ minHeight: 44 }} aria-expanded={flow.modelOpen}>
          {flow.modelLabel}
        </Button>
        {flow.showHost && <Switch on={flow.hostOn} label="Host it for me" onClick={flow.toggleHost} />}
        {!flow.startHidden && (
          <Button type="button" variant="cta" onClick={flow.start} disabled={flow.startDisabled} style={{ minHeight: 44, marginLeft: 'auto' }}>
            {flow.signedIn ? flow.startLabel : 'Sign in to start'}
          </Button>
        )}
      </div>
      {flow.showHost && flow.hostNote && (
        <p style={{ margin: '6px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>{flow.hostNote}</p>
      )}
      {flow.showHost && flow.hostOn && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
          {flow.hostPlans.length > 1 && (
            <label style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-2)' }}>
              Plan
              <select value={flow.hostPlan} onChange={(event) => flow.setHostPlan(event.target.value)} style={{ ...field, marginLeft: 6, width: 'auto' }}>
                {flow.hostPlans.map((plan) => <option key={plan.key} value={plan.key}>{plan.name}</option>)}
              </select>
            </label>
          )}
          <label style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-2)' }}>
            Address
            <input
              value={flow.subdomain}
              onChange={(event) => flow.setSubdomain(event.target.value)}
              placeholder="my-app"
              aria-label="Host address"
              style={{ ...field, marginLeft: 6, width: 160 }}
            />
          </label>
        </div>
      )}
      {flow.modelOpen && (
        <div role="menu" aria-label="Model" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {flow.providers.length === 0 && <span style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>Connect a model in Settings.</span>}
          {flow.providers.map((provider) => (
            <Button
              key={provider.id}
              type="button"
              size="sm"
              variant={provider.id === flow.providerId ? 'primary' : 'secondary'}
              disabled={!provider.connected}
              onClick={() => flow.pickProvider(provider.id)}
            >
              {provider.label}{provider.connected ? '' : ' (not connected)'}
            </Button>
          ))}
          <Button type="button" variant="ghost" size="sm" onClick={flow.closeModel}>Close</Button>
        </div>
      )}

      <Modal
        open={flow.repoOpen}
        onClose={flow.closeRepo}
        title="Repository"
        subtitle={flow.githubConnected ? 'Pick one you can push to, or name a new one.' : 'Connect GitHub in your account, then come back.'}
        width={560}
      >
        <SegmentedTabs
          variant="segmented"
          value={flow.repoTab}
          onChange={(id) => {
            if (id === 'new' && flow.presetMode === 'existing') return
            if (id !== 'new' && flow.presetMode === 'new') return
            flow.setRepoTab(id as 'yours' | 'new' | 'link')
          }}
          tabs={[
            { id: 'yours', label: 'Yours' },
            { id: 'new', label: 'New' },
            { id: 'link', label: 'Link' }
          ]}
        />
        {flow.reposError && <p role="alert" style={{ color: 'var(--st-crit-ink)', fontSize: 'var(--fs-desc)' }}>{flow.reposError}</p>}
        {flow.repoTab === 'yours' && (
          <div style={{ marginTop: 10 }}>
            <SearchInput
              width="100%"
              value={flow.repoQuery}
              onChange={(event) => flow.setRepoQuery(event.target.value)}
              placeholder="Search repositories"
              aria-label="Search repositories"
            />
            {flow.reposLoading && <p style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>Loading repositories…</p>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8, maxHeight: 240, overflow: 'auto' }}>
              {flow.repos.map((repo) => (
                <button
                  key={repo.fullName}
                  type="button"
                  disabled={repo.canPush === false}
                  onClick={() => flow.pickRepo(repo.fullName)}
                  style={{ ...field, textAlign: 'left', cursor: repo.canPush === false ? 'not-allowed' : 'pointer', minHeight: 44 }}
                >
                  {repo.fullName}{repo.private ? ' · private' : ''}{repo.canPush === false ? ' · no push access' : ''}
                </button>
              ))}
            </div>
          </div>
        )}
        {flow.repoTab === 'new' && (
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={labelStyle}>
              Repository name
              <input value={flow.newRepoName} onChange={(event) => flow.setNewRepoName(event.target.value)} style={{ ...field, marginTop: 4 }} placeholder="my-app" />
            </label>
            <Switch on={flow.newRepoPrivate} label="Private repository" onClick={() => flow.setNewRepoPrivate(!flow.newRepoPrivate)} />
            <Button type="button" variant="primary" onClick={flow.confirmNewRepo}>Use this name</Button>
            <p style={{ margin: 0, fontSize: 'var(--fs-micro)', color: 'var(--tx-dim)' }}>The repository is created when the office starts.</p>
          </div>
        )}
        {flow.repoTab === 'link' && (
          <form
            style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}
            onSubmit={(event) => { event.preventDefault(); void flow.submitPastedRepo() }}
          >
            <label style={labelStyle}>
              github.com owner/repo
              <input value={flow.pasteUrl} onChange={(event) => flow.setPasteUrl(event.target.value)} style={{ ...field, marginTop: 4 }} placeholder="owner/repo" />
            </label>
            {flow.pasteError && <p role="alert" style={{ margin: 0, color: 'var(--st-crit-ink)', fontSize: 'var(--fs-desc)' }}>{flow.pasteError}</p>}
            <Button type="submit" variant="primary">Use this repository</Button>
          </form>
        )}
      </Modal>

      <Modal
        open={flow.planOpen}
        onClose={flow.closePlan}
        title="Office plan"
        subtitle={flow.plan?.reason || 'Adjust the office before it starts.'}
        width={560}
        footer={
          <Button type="button" variant="cta" onClick={flow.acceptPlan} disabled={!flow.plan || flow.plan.roles.length === 0}>
            Use this office
          </Button>
        }
      >
        {!flow.plan && <p style={{ color: 'var(--tx-dim)', fontSize: 'var(--fs-desc)' }}>We could not compose an office yet. Add a sentence or a file, then try again.</p>}
        {flow.plan && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={labelStyle}>
              Office name
              <input value={flow.plan.officeName} onChange={(event) => flow.setOfficeName(event.target.value)} style={{ ...field, marginTop: 4 }} />
            </label>
            <label style={labelStyle}>
              What this office is for
              <textarea value={flow.plan.reason} onChange={(event) => flow.setPurpose(event.target.value)} rows={3} style={{ ...field, marginTop: 4, resize: 'vertical' }} />
            </label>
            {flow.plan.roles.map((role, index) => (
              <div key={index} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  aria-label={`Role ${index + 1}`}
                  value={role.title}
                  onChange={(event) => flow.updateRole(index, { title: event.target.value })}
                  style={{ ...field, flex: 1 }}
                />
                <input
                  aria-label={`Count for ${role.title || 'role'}`}
                  type="number"
                  min={1}
                  max={12}
                  value={role.count}
                  onChange={(event) => flow.updateRole(index, { count: Math.max(1, parseInt(event.target.value, 10) || 1) })}
                  style={{ ...field, width: 70 }}
                />
                <IconButton label={`Remove ${role.title || 'role'}`} icon="trash" onClick={() => flow.removeRole(index)} />
              </div>
            ))}
          </div>
        )}
      </Modal>
    </section>
  )
}
