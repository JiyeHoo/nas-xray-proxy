import { spawn } from 'node:child_process'

// IPC keeps the Xray process tied to the app even when the app is killed
// without receiving a shutdown signal. Both children share this worker's group.
let child
let stopping = false
let timer
let started = false

function send(event) {
  if (process.connected) process.send(event, () => {})
}

function stop() {
  if (stopping) return
  stopping = true
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    process.exit(0)
  }
  child.kill('SIGTERM')
  timer = setTimeout(() => child.kill('SIGKILL'), 2500)
}

process.on('disconnect', stop)
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

process.on('message', ({ binary, path, config }) => {
  if (started || stopping) return
  started = true
  child = spawn(binary, ['run', '-c', path], { stdio: config === undefined ? 'ignore' : ['pipe', 'ignore', 'ignore'] })
  if (child.stdin) {
    child.stdin.on('error', () => {})
    child.stdin.end(config)
  }
  child.once('spawn', () => send('spawned'))
  child.once('error', () => send('failed'))
  child.once('close', code => {
    clearTimeout(timer)
    send('stopped')
    process.exit(stopping || code === 0 ? 0 : 1)
  })
})
