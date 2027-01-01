// Claude picker: current family, default tier, and legacy ids kept for saved settings.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLAUDE_MODELS,
  CONTEXT_200K,
  DEFAULT_CLAUDE_HAIKU,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CLAUDE_SONNET,
  ONE_M,
  claudeDefaultId,
  claudeLabelFor,
  isRecognisedClaudeModel
} from '../src/shared/claudeModels.ts'
import {
  fmtCtx,
  isUnknownModel,
  modelLabel,
  modelsForFamily,
  offeredModels,
  matchOfferedModel,
  providerDefaultLabel,
  type ModelCatalogEntry
} from '../src/renderer/src/lib/providers.ts'

const STALE: ModelCatalogEntry[] = [
  {
    family: 'claude',
    default: 'claude-opus-4-8',
    models: [
      { id: 'claude-opus-4-8', label: 'Opus 4.8', contextLimit: 200000 },
      { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', contextLimit: 200000 }
    ]
  },
  { family: 'grok', default: 'grok-4', models: [{ id: 'grok-4', label: 'Grok 4', contextLimit: 256000 }] }
]

test('claude picker lists the current family, then the models still served', () => {
  assert.deepEqual(CLAUDE_MODELS.map((m) => m.id), [
    'claude-fable-5-2',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-sonnet-5',
    'claude-haiku-4-5'
  ])
  assert.deepEqual(CLAUDE_MODELS.map((m) => m.label), [
    'Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Opus 5', 'Opus 4.8', 'Sonnet 5', 'Haiku 4.5'
  ])
  assert.deepEqual(CLAUDE_MODELS.map((m) => m.contextLimit), [
    ONE_M, ONE_M, ONE_M, ONE_M, ONE_M, ONE_M, ONE_M, CONTEXT_200K
  ])
  assert.equal(fmtCtx(ONE_M), '1M')
  assert.equal(fmtCtx(CONTEXT_200K), '200k')
})

test('picker ignores a stale CLI claude list and leaves other families alone', () => {
  assert.deepEqual(modelsForFamily(STALE, 'claude-tui').map((m) => m.id), CLAUDE_MODELS.map((m) => m.id))
  assert.deepEqual(modelsForFamily(STALE, 'claude'), modelsForFamily([], 'claude'))
  assert.deepEqual(modelsForFamily(STALE, 'grok'), [{ id: 'grok-4', label: 'Grok 4', contextLimit: 256000 }])
  assert.deepEqual(modelsForFamily([], 'grok'), [])
})

test('default is Opus 5.5 unless the previous default was a cheaper tier', () => {
  assert.equal(claudeDefaultId(undefined), DEFAULT_CLAUDE_MODEL)
  assert.equal(claudeDefaultId(''), DEFAULT_CLAUDE_MODEL)
  assert.equal(claudeDefaultId('claude-opus-4-8'), DEFAULT_CLAUDE_MODEL)
  assert.equal(claudeDefaultId('claude-fable-5-2'), DEFAULT_CLAUDE_MODEL)
  assert.equal(claudeDefaultId('opus'), DEFAULT_CLAUDE_MODEL)
  assert.equal(claudeDefaultId('claude-sonnet-4-5'), DEFAULT_CLAUDE_SONNET)
  assert.equal(claudeDefaultId('claude-sonnet-5'), DEFAULT_CLAUDE_SONNET)
  assert.equal(claudeDefaultId('sonnet'), DEFAULT_CLAUDE_SONNET)
  assert.equal(claudeDefaultId('claude-haiku-4-5'), DEFAULT_CLAUDE_HAIKU)
  assert.equal(claudeDefaultId('haiku'), DEFAULT_CLAUDE_HAIKU)
  assert.equal(providerDefaultLabel(STALE, 'claude'), 'Opus 5.5')
  assert.equal(providerDefaultLabel([{ family: 'claude', default: 'claude-sonnet-4-5', models: [] }], 'claude-cli'), 'Sonnet 5.5')
  assert.equal(providerDefaultLabel([{ family: 'claude', default: 'claude-haiku-4-5', models: [] }], 'claude'), 'Haiku 5.5')
  assert.equal(providerDefaultLabel([], 'claude'), 'Opus 5.5')
  assert.equal(providerDefaultLabel(STALE, 'grok'), 'Grok 4')
  assert.equal(providerDefaultLabel([], 'grok'), '')
})

test('saved legacy claude ids stay recognised and labelled, and are not rewritten', () => {
  for (const id of ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-opus-4', 'claude-sonnet-4', 'claude-haiku-4', 'opus', 'sonnet', 'haiku', 'claude-sonnet-4-5-20250929', 'anthropic/claude-opus-4-8', 'claude-opus-4-6[1m]', 'claude-3-5-sonnet', 'claude-3-opus-20240229']) {
    assert.equal(isRecognisedClaudeModel(id), true, id)
    assert.equal(isUnknownModel(STALE, 'claude-tui', id), false, id)
  }
  assert.equal(modelLabel(STALE, 'claude', 'claude-sonnet-4-5'), 'Sonnet 4.5')
  assert.equal(modelLabel(STALE, 'claude', 'claude-opus-4-5-20251101'), 'Opus 4.5')
  assert.equal(modelLabel(STALE, 'claude', 'opus'), 'Opus')
  assert.equal(modelLabel(STALE, 'claude', 'claude-3-5-sonnet'), 'Sonnet 3.5')
  assert.equal(modelLabel(STALE, 'claude', 'claude-3-opus-20240229'), 'Opus 3')
  assert.equal(modelLabel(STALE, 'claude', 'claude-opus-5-5', true), 'Opus 5.5 · 1M')
  assert.equal(modelLabel(STALE, 'claude', 'claude-haiku-4-5', true), 'Haiku 4.5 · 200k')
  assert.equal(claudeLabelFor('claude-fable-5-2'), 'Fable 5.2')
  // Not in the picker, but offered as its own row so the saved value stays selected.
  const offered = offeredModels(STALE, 'claude', 'claude-sonnet-4-5')
  assert.equal(offered.at(-1)?.id, 'claude-sonnet-4-5')
  assert.equal(offered.at(-1)?.label, 'Sonnet 4.5')
  assert.equal(offered.filter((m) => m.id === 'claude-opus-5-5').length, 1)
  // A current id is not duplicated, and a typo is still unknown.
  assert.equal(offeredModels(STALE, 'claude', 'claude-opus-5-5').length, CLAUDE_MODELS.length)
  assert.equal(isUnknownModel(STALE, 'claude', 'claude-not-a-model'), true)
  assert.equal(isUnknownModel(STALE, 'claude', ''), false)
  assert.equal(isUnknownModel(STALE, 'grok', 'grok-4'), false)
  assert.equal(isUnknownModel(STALE, 'grok', 'grok-nope'), true)
  assert.equal(modelLabel(STALE, 'grok', 'grok-4', true), 'Grok 4 · 256k')
})

test('still-served models keep their real context windows (only Haiku 4.5 is 200K)', () => {
  const ctx = Object.fromEntries(CLAUDE_MODELS.map((m) => [m.id, m.contextLimit]))
  for (const id of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) assert.equal(ctx[id], ONE_M, id)
  for (const id of ['claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5']) assert.equal(ctx[id], ONE_M, id)
  assert.equal(ctx['claude-haiku-4-5'], CONTEXT_200K)
  assert.equal(modelLabel(STALE, 'claude', 'claude-opus-4-8', true), 'Opus 4.8 · 1M')
  assert.equal(modelLabel(STALE, 'claude', 'claude-sonnet-5', true), 'Sonnet 5 · 1M')
  assert.equal(modelLabel(STALE, 'claude', 'claude-fable-5-2', true), 'Fable 5.2 · 1M')
  // No date suffixes on the picker ids.
  for (const m of CLAUDE_MODELS) assert.doesNotMatch(m.id, /\d{8}/, m.id)
})

test('typos that only look like versions still warn', () => {
  for (const id of ['claude-opus-55', 'claude-opus-5-5-5', 'claude-sonet-5-5', 'claude-opus-4.55', 'claude-35-sonnet']) {
    assert.equal(isRecognisedClaudeModel(id), false, id)
    assert.equal(isUnknownModel(STALE, 'claude', id), true, id)
  }
  // Gateways write the minor version with a dot; those saved ids still load.
  for (const [id, label] of [['anthropic/claude-sonnet-4.5', 'Sonnet 4.5'], ['anthropic/claude-3.5-sonnet', 'Sonnet 3.5'], ['anthropic/claude-opus-4.1', 'Opus 4.1']]) {
    assert.equal(isRecognisedClaudeModel(id), true, id)
    assert.equal(claudeLabelFor(id), label, id)
  }
  // Dated legacy ids keep a short label.
  assert.equal(claudeLabelFor('claude-opus-4-20250514'), 'Opus 4')
  assert.equal(claudeLabelFor('claude-sonnet-4-5-20250929'), 'Sonnet 4.5')
  assert.equal(claudeLabelFor('claude-3-5-sonnet-20241022'), 'Sonnet 3.5')
})

test('saved id matching: Claude is lenient, other families are exact', () => {
  const claude = offeredModels(STALE, 'claude', '')
  assert.equal(matchOfferedModel(claude, 'claude', 'claude-opus-5-5')?.id, 'claude-opus-5-5')
  assert.equal(matchOfferedModel(claude, 'claude-tui', 'anthropic/claude-opus-5-5')?.id, 'claude-opus-5-5')
  assert.equal(matchOfferedModel(claude, 'claude', 'Claude-Opus-5-5')?.id, 'claude-opus-5-5')
  assert.equal(matchOfferedModel(claude, 'claude', 'claude-opus-5-5[1m]')?.id, 'claude-opus-5-5')
  assert.equal(matchOfferedModel(claude, 'claude', ''), undefined)
  assert.equal(matchOfferedModel(claude, 'claude', 'claude-nope'), undefined)
  // A gateway-prefixed or differently-cased id for another family is its own
  // setting, not the bare row with the same tail.
  const oc: ModelCatalogEntry[] = [{ family: 'opencode', default: 'gpt-5', models: [{ id: 'gpt-5', label: 'GPT-5', contextLimit: 400000 }] }]
  const ocModels = offeredModels(oc, 'opencode', 'openai/gpt-5')
  assert.deepEqual(ocModels.map((m) => m.id), ['gpt-5'])
  assert.equal(matchOfferedModel(ocModels, 'opencode', 'gpt-5')?.id, 'gpt-5')
  assert.equal(matchOfferedModel(ocModels, 'opencode', 'openai/gpt-5'), undefined)
  assert.equal(matchOfferedModel(ocModels, 'opencode', 'GPT-5'), undefined)
  assert.equal(matchOfferedModel(ocModels, 'opencode', 'gpt-5:latest'), undefined)
})
