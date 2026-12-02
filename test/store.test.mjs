import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { createStore, defaultGuard } from '../src/store.mjs'

const options = { managementPort: 3092 }
const legacyModes = new Set(['bypass-cn', 'direct'])
const legacyRouting = {
  mode: 'domains', proxyPort: 10820, socksEnabled: false, socksPort: 10821,
  groups: ['openai'], domains: [], unmatched: 'reject',
}
const oldState = { schemaVersion: 1, nodes: [], subscriptions: [], activeNodeId: null, previousNodeId: null, routing: legacyRouting }
const aiId = 'b1af87c8-bbcc-4330-908f-df9cc44a42ad'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'xray-state-compat-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'state.json')
  return {
    store: () => createStore(directory, options),
    read: async () => JSON.parse(await readFile(path, 'utf8')),
    write: async state => writeFile(path, JSON.stringify(state), { mode: 0o600 }),
  }
}

// The old store removes routingPreset when it loads the snapshot, then
// writes a new one only for expanded modes. Unrecognized top keys survive.
function saveAsV11(file, change) {
  const { routingPreset, ...base } = file
  const mode = routingPreset?.routing?.mode
  const effective = legacyModes.has(mode) && isDeepStrictEqual(base.routing, routingPreset.legacy) ? routingPreset.routing : base.routing
  const next = change({ ...base, routing: effective })
  if (!legacyModes.has(next.routing.mode)) return next
  const legacy = next.routing.mode === 'direct'
    ? { ...next.routing, mode: 'domains', groups: [], domains: [], unmatched: 'direct' }
    : { ...next.routing, mode: 'domains', unmatched: 'reject' }
  return { ...next, routing: legacy, routingPreset: { routing: next.routing, legacy } }
}

test('adds AI and guard defaults to a v1.1 state without rewriting its effective routing', async t => {
  const { store, write } = await fixture(t)
  await write(oldState)
  const state = store().initial
  assert.deepEqual(state.routing, { ...legacyRouting, aiPolicyEnabled: false, aiNodeId: null, aiGroups: ['openai', 'anthropic', 'gemini'] })
  assert.deepEqual(state.guard, defaultGuard)
  assert.equal(state.proxyEnabled, true)
})

test('v2 AI settings survive a v1.1 save of an unrelated change but yield to actual routing edits', async t => {
  const { store, read, write } = await fixture(t)
  const current = store()
  const aiRouting = { ...current.initial.routing, mode: 'bypass-cn', aiPolicyEnabled: true, aiNodeId: aiId, aiGroups: ['openai'] }
  current.save({ ...current.initial, routing: aiRouting, nodes: [{ id: aiId, name: 'Original name', outbound: {} }] })
  const disk = await read()
  assert.deepEqual(Object.keys(disk.routing).sort(), Object.keys(legacyRouting).sort())
  assert.equal(disk.routingPreset.routing.mode, 'bypass-cn')
  assert.equal(disk.routingPreset.v2Routing.aiNodeId, aiId)

  const oldEdit = saveAsV11(disk, state => ({ ...state, nodes: state.nodes.map(node => ({ ...node, name: 'Renamed' })) }))
  assert.equal(oldEdit.routingPreset.v2Routing, undefined)
  await write(oldEdit)
  const upgraded = store().initial
  assert.equal(upgraded.nodes[0].name, 'Renamed')
  assert.deepEqual(upgraded.routing, aiRouting)
  assert.equal(upgraded.routingV2, undefined)
  assert.equal(upgraded.routingPreset, undefined)

  const oldRoutingEdit = saveAsV11(disk, state => ({ ...state, routing: { ...state.routing, domains: ['example.org'] } }))
  await write(oldRoutingEdit)
  assert.equal(store().initial.routing.aiPolicyEnabled, false)
  assert.deepEqual(store().initial.routing.domains, ['example.org'])

  // Switching from bypass to domains can leave the seven top-level fallback
  // keys unchanged. The old effective policy, which lacks the preset, differs.
  const oldModeEdit = saveAsV11(disk, state => ({ ...state, routing: { ...state.routing, mode: 'domains' } }))
  assert.deepEqual(oldModeEdit.routing, disk.routing)
  await write(oldModeEdit)
  assert.equal(store().initial.routing.mode, 'domains')
  assert.equal(store().initial.routing.aiPolicyEnabled, false)

  await write(saveAsV11(disk, state => ({ ...state, nodes: [] })))
  assert.equal(store().initial.routing.aiNodeId, null)
})
