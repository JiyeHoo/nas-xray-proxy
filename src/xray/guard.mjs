const subscriptionCheckMs = 15 * 60 * 1000
const refreshIntervals = new Set([12, 24, 168])
const guardIntervals = new Set([60, 180, 300, 600])

export function subscriptionNeedsRefresh(subscription, now = Date.now()) {
  if (!refreshIntervals.has(subscription?.autoRefreshHours)) return false
  const refreshedAt = Date.parse(subscription.lastRefreshedAt ?? subscription.updatedAt ?? '')
  return !Number.isFinite(refreshedAt) || now - refreshedAt >= subscription.autoRefreshHours * 3_600_000
}

export function createGuardScheduler({
  getGuardSettings, checkGuard, getSubscriptions, refreshSubscription, onRefreshError = () => {},
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let lifecycle = 'idle'
  let guardTimer
  let subscriptionsTimer
  let guardTask
  let subscriptionsTask

  function arm(callback, delay) {
    const timer = setTimer(callback, delay)
    timer.unref?.()
    return timer
  }

  function reschedule() {
    if (guardTimer !== undefined) clearTimer(guardTimer)
    guardTimer = undefined
    if (lifecycle !== 'running' || guardTask) return
    const settings = getGuardSettings()
    if (!settings?.enabled || !guardIntervals.has(settings.intervalSec)) return
    guardTimer = arm(() => {
      guardTimer = undefined
      guardTask = Promise.resolve().then(() => {
        if (lifecycle === 'running') return checkGuard()
      }).catch(() => {
        // The service distinguishes failed probes from unavailable checks.
      }).finally(() => {
        guardTask = undefined
        reschedule()
      })
    }, settings.intervalSec * 1000)
  }

  async function refreshDueSubscriptions() {
    for (const subscription of getSubscriptions()) {
      if (lifecycle !== 'running') return
      if (!subscriptionNeedsRefresh(subscription, now())) continue
      try {
        await refreshSubscription(subscription.id)
      } catch {
        // Only the ID is handed back; network and parser messages can contain private data.
        onRefreshError(subscription.id)
      }
    }
  }

  function scheduleSubscriptions() {
    if (lifecycle !== 'running') return
    subscriptionsTimer = arm(() => {
      subscriptionsTimer = undefined
      subscriptionsTask = Promise.resolve().then(refreshDueSubscriptions).catch(() => {
        // A failed scan must leave scheduling running.
      }).finally(() => {
        subscriptionsTask = undefined
        scheduleSubscriptions()
      })
    }, subscriptionCheckMs)
  }

  function start() {
    if (lifecycle !== 'idle') return
    lifecycle = 'running'
    reschedule()
    scheduleSubscriptions()
  }

  async function close() {
    lifecycle = 'closed'
    if (guardTimer !== undefined) clearTimer(guardTimer)
    if (subscriptionsTimer !== undefined) clearTimer(subscriptionsTimer)
    guardTimer = undefined
    subscriptionsTimer = undefined
    await Promise.all([guardTask, subscriptionsTask])
  }

  return { start, reschedule, close }
}
