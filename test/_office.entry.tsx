// Bundled by the office component tests: renders components to a string.
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import TerminalTabs, { type OpenTerm } from '../src/renderer/src/TerminalTabs'
import { CharacterCard } from '../src/renderer/src/components/office/CharacterCard'
import { AgentTable } from '../src/renderer/src/components/office/AgentTable'
import { ExistingSessionPanel, SessionPane } from '../src/renderer/src/components/office/SessionPane'
import { ConnectionView, ManualSteps } from '../src/renderer/src/components/office/ConnectionControl'
import { WakeView } from '../src/renderer/src/components/office/WakeControl'
import { LongMessage } from '../src/renderer/src/components/sessions/TranscriptPane'
import type { OfficeAgent } from '../src/renderer/src/components/office/officeTypes'
import { ProviderOutageBanner } from '../src/renderer/src/components/office/ProviderOutageBanner'
import type { ProviderOutage } from '../src/shared/providerOutage'

const noop = (): void => {}
const html = (e: ReactElement): string => renderToStaticMarkup(e)

export const tabs = (terms: OpenTerm[], activeId: string, extra: Record<string, unknown> = {}): string => html(
  <TerminalTabs
    terms={terms} activeId={activeId} endedIds={new Set()} onlineAgentIds={new Set()}
    getLog={() => ''} subscribeLog={() => noop} onSelect={noop} onClose={noop} onExit={noop}
    renderSession={(t) => <p>SESSION PANE {t.cwd}</p>} {...extra}
  />
)
export const card = (agent: OfficeAgent, extra: Record<string, unknown> = {}): string => html(
  <CharacterCard agent={agent} selected={false} busy={false} onSelect={noop} onOperate={noop} {...extra} />
)
export const table = (agent: OfficeAgent, info: Record<string, unknown> = {}): string => html(
  <AgentTable
    agents={[agent]} officeName="Team" focusedId="" onSelect={noop} advanced selectable={false} selected={new Set()}
    onToggleSelect={noop} onSelectAll={noop} handlers={() => ({ onOperate: noop })}
    info={() => ({ working: false, needsAuth: false, running: false, busy: false, elsewhere: false, modelLabel: '', pinned: false, sessionOpen: false, ...info })}
  />
)
export const panel = (agent: OfficeAgent): string => html(<ExistingSessionPanel agent={agent} onOpen={noop} onStartSeparate={agent.ownSession?.setUp ? undefined : noop} />)
export const pane = (agent: OfficeAgent, notice?: { open: 'yes' | 'unknown'; reason: string }): string => html(
  <SessionPane agent={agent} folder="/code" active={false} onSend={async () => ({ ok: true })} onConnect={noop} connecting={false} notice={notice} />
)
export const longMessage = (): string => html(<LongMessage m={{ role: 'user', text: 'start', more: 1234, id: 'u1' }} agent="Claude CEO" file="/x.jsonl" />)
export const connection = (state: Parameters<typeof ConnectionView>[0]['state'], reach?: OfficeAgent['reach']): string => html(<ConnectionView agent={{ name: 'Claude CEO', reach }} state={state} busy={false} onChange={noop} />)
export const manual = (m: Parameters<typeof ManualSteps>[0]['manual']): string => html(<ManualSteps manual={m} />)
export const wake = (p: Omit<Parameters<typeof WakeView>[0], 'busy' | 'onSet'>): string => html(<WakeView busy={false} onSet={noop} {...p} />)
export const outageBanner = (outages: ProviderOutage[]): string => html(<ProviderOutageBanner outages={outages} />)
