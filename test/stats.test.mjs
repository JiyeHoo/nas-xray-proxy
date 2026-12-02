import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTrafficSampler, readTrafficCounters } from '../src/xray/stats.mjs'

const counter = (tag, direction, value) => ({ name: 'inbound>>>' + tag + '>>>traffic>>>' + direction, value })
const message = (...stat) => JSON.stringify({ stat })

test('parses both business inbounds and ignores measurement or gRPC traffic', () => {
  assert.deepEqual(readTrafficCounters(message(
    counter('proxy-http', 'uplink', 12),
    counter('proxy-socks', 'uplink', '5'),
    counter('proxy-http', 'downlink', '123'),
    counter('probe-http', 'downlink', '4000'),
    counter('api-in', 'uplink', 9000),
  )), { totalUpBytes: 17, totalDownBytes: 123 })
  assert.deepEqual(readTrafficCounters('{}'), { totalUpBytes: 0, totalDownBytes: 0 })
  assert.throws(() => readTrafficCounters(message(counter('proxy-http', 'uplink', -1))), /counter/)
})

test('samples on demand, shares in-flight reads, respects the cache and derives rates', async () => {
  let now = 1000
  let calls = 0
  const response = [message(counter('proxy-http', 'uplink', '10'), counter('proxy-http', 'downlink', 200)),
    message(counter('proxy-http', 'uplink', '50'), counter('proxy-http', 'downlink', 500))]
  const sampler = createTrafficSampler({ command: '/tmp/xray-fixture', port: 12345, now: () => now,
    async run(command, args, options) {
      assert.equal(command, '/tmp/xray-fixture')
      assert.deepEqual(args, ['api', 'statsquery', '--server=127.0.0.1:12345', '-pattern', 'inbound>>>'])
      assert.equal(options.timeout, 1500)
      return { stdout: response[calls++] }
    },
  })
  assert.equal(calls, 0)
  const [first, parallel] = await Promise.all([sampler.sample(), sampler.sample()])
  assert.deepEqual(first, parallel)
  assert.equal(first.totalDownBytes, 200)
  assert.equal(first.downBps, 0)
  assert.equal(sampler.supported(), true)
  now = 2200
  await sampler.sample()
  assert.equal(calls, 1)
  now = 3000
  const second = await sampler.sample()
  assert.equal(second.upBps, 20)
  assert.equal(second.downBps, 150)
  assert.equal(second.totalDownBytes, 500)
  assert.deepEqual(second.series.at(-1), { ts: now, upBps: 20, downBps: 150 })
})

test('degrades on query errors and skips negative speed after counter resets', async () => {
  let now = 0
  let attempt = 0
  const sampler = createTrafficSampler({ command: 'fixture', port: 12345, now: () => now,
    async run() {
      attempt++
      if (attempt === 2) throw new Error('test unavailable')
      return { stdout: message(counter('proxy-http', 'uplink', attempt === 1 ? 100 : attempt)) }
    },
  })
  assert.equal((await sampler.sample()).supported, true)
  now += 2000
  const failed = await sampler.sample()
  assert.equal(failed.supported, false)
  assert.equal(failed.upBps, 0)
  assert.equal(failed.totalUpBytes, 100)
  now += 2000
  const reset = await sampler.sample()
  assert.equal(reset.supported, true)
  assert.equal(reset.totalUpBytes, 3)
  assert.equal(reset.upBps, 0)
  for (let index = 0; index < 62; index++) {
    now += 2000
    await sampler.sample()
  }
  assert.equal((await sampler.sample()).series.length, 60)
})
