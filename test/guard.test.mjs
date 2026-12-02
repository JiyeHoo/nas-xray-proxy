import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createGuardScheduler, subscriptionNeedsRefresh } from '../src/xray/guard.mjs'

const hour = 3_600_000
const subscriptionCheck = 900_000

function mockClock() {
  let time = Date.parse('2026-12-02T12:00:00Z')
  const timers = new Set()
  return {
    now: () => time,
    setTimer(callback, delay) {
      const timer = { callback, delay, deadline: time + delay, unref() { timer.unreferenced = true } }
      timers.add(timer)
      return timer
    },
    clearTimer: timer => timers.delete(timer),
    pending: () => [...timers],
    async pass(ms) {
      time += ms
      for (const timer of [...timers]) {
        if (timer.deadline <= time && timers.delete(timer)) timer.callback()
      }
      await setImmediate()
    },
  }
}

test('guard timers run only when enabled, reschedule on settings changes and release on close', async () => {
  const clock = mockClock()
  let settings = { enabled: false, intervalSec: 60 }
  let calls = 0
  const scheduler = createGuardScheduler({
    ...clock,
    getGuardSettings: () => settings,
    checkGuard: () => { calls++ },
    getSubscriptions: () => [],
    refreshSubscription: () => assert.fail('no subscriptions are configured'),
  })
  scheduler.start()
  scheduler.start()
  assert.deepEqual(clock.pending().map(timer => timer.delay), [subscriptionCheck])
  settings = { ...settings, enabled: true }
  scheduler.reschedule()
  assert.ok(clock.pending().every(timer => timer.unreferenced))
  await clock.pass(59_999)
  assert.equal(calls, 0)
  await clock.pass(1)
  assert.equal(calls, 1)
  settings = { ...settings, intervalSec: 180 }
  scheduler.reschedule()
  await clock.pass(179_000)
  assert.equal(calls, 1)
  await clock.pass(1_000)
  assert.equal(calls, 2)
  settings.enabled = false
  scheduler.reschedule()
  await clock.pass(60_000)
  assert.equal(calls, 2)
  await scheduler.close()
  assert.deepEqual(clock.pending(), [])
})

test('guard checks never overlap and close waits for the in-flight callback', async () => {
  const clock = mockClock()
  const held = Promise.withResolvers()
  let calls = 0
  const scheduler = createGuardScheduler({
    ...clock,
    getGuardSettings: () => ({ enabled: true, intervalSec: 60 }),
    async checkGuard() {
      calls++
      await held.promise
    },
    getSubscriptions: () => [],
    refreshSubscription: () => {},
  })
  scheduler.start()
  await clock.pass(60_000)
  scheduler.reschedule()
  await clock.pass(60_000)
  assert.equal(calls, 1)
  let finished = false
  const closing = scheduler.close().then(() => { finished = true })
  await setImmediate()
  assert.equal(finished, false)
  held.resolve()
  await closing
  assert.equal(finished, true)
  assert.deepEqual(clock.pending(), [])
})

test('subscription sweeps process due subscriptions in order and continue after sanitized failures', async () => {
  const clock = mockClock()
  const refreshed = []
  const failures = []
  const ago = hours => new Date(clock.now() - hours * hour).toISOString()
  const subscriptions = [
    { id: 'old', autoRefreshHours: 12, lastRefreshedAt: ago(12) },
    { id: 'off', autoRefreshHours: 0, lastRefreshedAt: ago(12) },
    { id: 'error', autoRefreshHours: 24, updatedAt: ago(24) },
    { id: 'current', autoRefreshHours: 24, lastRefreshedAt: ago(23) },
    { id: 'new', autoRefreshHours: 168 },
  ]
  const scheduler = createGuardScheduler({
    ...clock,
    getGuardSettings: () => ({ enabled: false }),
    checkGuard: () => assert.fail('guard is disabled'),
    getSubscriptions: () => subscriptions,
    async refreshSubscription(id) {
      refreshed.push(id)
      if (id === 'error') throw new Error('fixture-private-subscription-token')
    },
    onRefreshError: (...args) => failures.push(args),
  })
  scheduler.start()
  assert.equal(subscriptionNeedsRefresh(subscriptions[0], clock.now()), true)
  await clock.pass(subscriptionCheck)
  assert.deepEqual(refreshed, ['old', 'error', 'new'])
  assert.deepEqual(failures, [['error']])
  await scheduler.close()
})

test('closing an in-flight subscription sweep prevents the remaining refreshes', async () => {
  const clock = mockClock()
  const held = Promise.withResolvers()
  const refreshed = []
  const scheduler = createGuardScheduler({
    ...clock,
    getGuardSettings: () => ({ enabled: false }),
    checkGuard: () => {},
    getSubscriptions: () => ['one', 'two'].map(id => ({ id, autoRefreshHours: 12 })),
    async refreshSubscription(id) {
      refreshed.push(id)
      await held.promise
    },
  })
  scheduler.start()
  await clock.pass(subscriptionCheck)
  const closing = scheduler.close()
  held.resolve()
  await closing
  assert.deepEqual(refreshed, ['one'])
  assert.deepEqual(clock.pending(), [])
})
