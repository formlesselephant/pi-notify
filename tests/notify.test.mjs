import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_NOTIFY_CONFIG,
  buildOsc777Notification,
  canEmitOsc,
  checkNativeNotifyApp,
  createPiNotifyExtension,
  createNotifyTracker,
  formatDuration,
  formatNotificationTitle,
  formatPromptBody,
  isUserTerminalInput,
  loadNotifyConfig,
  resolveHostBundleId,
  sanitizeOscText,
  saveNotifyConfig,
  sendNativeNotification,
  sendOscNotification,
} from '../index.ts'

function createFakeClock(initialMs = 1_000_000) {
  let currentMs = initialMs
  let nextId = 1
  const timers = new Map()

  function now() {
    return currentMs
  }

  function setTimer(fn, ms) {
    const id = nextId++
    timers.set(id, { id, fn, fireAt: currentMs + ms })
    return id
  }

  function clearTimer(id) {
    timers.delete(id)
  }

  function advanceBy(ms) {
    const target = currentMs + ms
    while (true) {
      let earliest
      for (const timer of timers.values()) {
        if (timer.fireAt <= target) {
          if (!earliest || timer.fireAt < earliest.fireAt) {
            earliest = timer
          }
        }
      }
      if (!earliest) break
      currentMs = earliest.fireAt
      timers.delete(earliest.id)
      earliest.fn()
    }
    currentMs = target
  }

  return { now, setTimer, clearTimer, advanceBy, pendingCount: () => timers.size }
}

function createHarness(options = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-notify-test-'))
  const configPath = join(tempRoot, 'notify.json')
  if (options.initialConfig) {
    saveNotifyConfig(options.initialConfig, configPath)
  }
  const clock = createFakeClock(options.initialMs ?? 1_000_000)
  const notifications = []
  const uiNotices = []
  const commands = new Map()
  const eventHandlers = new Map()
  let terminalInputHandler
  let terminalUnsubscribed = 0

  const register = createPiNotifyExtension({
    configPath,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    resolveTty: () => options.tty ?? '/dev/ttys016',
    resolveBundleId: () => options.bundleId ?? 'com.mitchellh.ghostty',
    sendNotification(title, body) {
      notifications.push({ channel: 'osc777', title, body, at: clock.now() })
      return { sent: true }
    },
    async sendNative(payload) {
      notifications.push({ channel: 'native', ...payload, at: clock.now() })
      return options.nativeResult ?? { sent: true }
    },
    checkEnvironment: () => options.envCheck ?? { ok: true },
  })

  const api = {
    on(event, handler) {
      if (!eventHandlers.has(event)) eventHandlers.set(event, [])
      eventHandlers.get(event).push(handler)
    },
    registerCommand(name, def) {
      commands.set(name, def)
    },
    getSessionName() {
      return options.sessionName
    },
  }

  register(api)

  const ctx = {
    cwd: options.cwd ?? '/tmp/sample-project',
    hasUI: options.hasUI ?? true,
    ui: {
      notify(message, level) {
        uiNotices.push({ message, level })
      },
      onTerminalInput(handler) {
        terminalInputHandler = handler
        return () => {
          terminalUnsubscribed += 1
          terminalInputHandler = undefined
        }
      },
    },
  }

  async function emit(event, payload = {}) {
    const handlers = eventHandlers.get(event) ?? []
    let result
    for (const handler of handlers) {
      result = await handler(payload, ctx)
    }
    return result
  }

  function sendTerminal(data) {
    if (!terminalInputHandler) return undefined
    return terminalInputHandler(data)
  }

  async function runCommand(args = '') {
    const cmd = commands.get('notify')
    assert.ok(cmd, 'expected /notify command to be registered')
    await cmd.handler(args, ctx)
  }

  function cleanup() {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  return {
    configPath,
    clock,
    notifications,
    uiNotices,
    commands,
    emit,
    sendTerminal,
    runCommand,
    terminalUnsubscribed: () => terminalUnsubscribed,
    cleanup,
  }
}

test('config load/save validates defaults, channel, sound, and invalid values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notify-cfg-'))
  try {
    const cfgPath = join(dir, 'nested', 'notify.json')
    assert.deepEqual(loadNotifyConfig(cfgPath), DEFAULT_NOTIFY_CONFIG)

    const saved = saveNotifyConfig(
      {
        enabled: false,
        thresholdSec: 45,
        promptDelaySec: 8,
        channel: 'osc777',
        sound: false,
      },
      cfgPath,
    )
    assert.deepEqual(saved, {
      enabled: false,
      thresholdSec: 45,
      promptDelaySec: 8,
      channel: 'osc777',
      sound: false,
    })
    assert.deepEqual(loadNotifyConfig(cfgPath), saved)

    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: 'yes',
        thresholdSec: -5,
        promptDelaySec: NaN,
        channel: 'invalid',
        sound: 'loud',
      }),
      'utf8',
    )
    assert.deepEqual(loadNotifyConfig(cfgPath), DEFAULT_NOTIFY_CONFIG)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OSC 777 sanitizes control sequences, semicolons, and lengths', () => {
  const dirtyTitle = 'Pi; \x1b[31mRepo\x1b[0m\n\x07Test'
  const dirtyBody = 'Line1\r\nLine2\x1b]0;evil\x07\tEnd'
  const seq = buildOsc777Notification(dirtyTitle, dirtyBody)

  assert.equal(seq, '\x1b]777;notify;Pi: Repo Test;Line1 Line2 End\x07')
  assert.equal(sanitizeOscText('abcdef', 5), 'abcd…')
  assert.equal(
    formatNotificationTitle('/tmp/Chill Chats', '[agy]'),
    'Pi · Chill Chats · [agy]',
  )
  assert.equal(formatDuration(78_000), '1m 18s')
  assert.equal(formatPromptBody('custom'), 'Waiting for your answer or selection')
  assert.equal(
    formatPromptBody('select', 'AGY Permission Required — Edit foo.ts'),
    'Waiting for input: AGY Permission Required — Edit foo.ts',
  )
})

test('canEmitOsc and sendOscNotification check TTY and tmux/screen guards', () => {
  assert.deepEqual(canEmitOsc({ isTTY: false, write() {} }, {}), {
    ok: false,
    reason: 'Standard output is not an interactive TTY',
  })
  assert.deepEqual(canEmitOsc({ isTTY: true, write() {} }, { TMUX: '/tmp/tmux' }), {
    ok: false,
    reason: 'Running inside tmux (OSC 777 passthrough is disabled by default)',
  })

  const written = []
  const res = sendOscNotification('Pi', 'Done', {
    stdout: {
      isTTY: true,
      write(chunk) {
        written.push(chunk)
      },
    },
    env: {},
  })
  assert.equal(res.sent, true)
  assert.deepEqual(written, ['\x1b]777;notify;Pi;Done\x07'])
})

test('resolveHostBundleId identifies Ghostty, VS Code, Cursor, iTerm2, Terminal, and fallback', () => {
  assert.equal(
    resolveHostBundleId({ __CFBundleIdentifier: 'com.microsoft.VSCode', TERM_PROGRAM: 'vscode' }),
    'com.microsoft.VSCode',
  )
  assert.equal(
    resolveHostBundleId({
      __CFBundleIdentifier: 'com.todesktop.230313mzl4w4u92',
      TERM_PROGRAM: 'vscode',
    }),
    'com.todesktop.230313mzl4w4u92',
  )
  assert.equal(
    resolveHostBundleId({ GHOSTTY_RESOURCES_DIR: '/Applications/Ghostty.app/Contents/Resources' }),
    'com.mitchellh.ghostty',
  )
  assert.equal(resolveHostBundleId({ TERM_PROGRAM: 'iTerm.app' }), 'com.googlecode.iterm2')
  assert.equal(resolveHostBundleId({ TERM_PROGRAM: 'Apple_Terminal' }), 'com.apple.Terminal')
  assert.equal(resolveHostBundleId({ TERM_PROGRAM: 'vscode' }), 'com.microsoft.VSCode')
  assert.equal(resolveHostBundleId({}), '')
})

test('sendNativeNotification passes expected CLI arguments and checks binary presence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notify-app-'))
  try {
    const fakeBin = join(dir, 'PiNotify')
    writeFileSync(fakeBin, '#!/bin/sh\n', 'utf8')

    assert.equal(checkNativeNotifyApp(fakeBin, 'linux').ok, false)
    assert.equal(checkNativeNotifyApp(join(dir, 'missing'), 'darwin').ok, false)
    assert.equal(checkNativeNotifyApp(fakeBin, 'darwin').ok, true)

    let captured
    const res = await sendNativeNotification(
      {
        appPath: fakeBin,
        title: 'Pi; Demo',
        body: 'Task\nfinished',
        tty: '/dev/ttys019',
        cwd: '/tmp/demo',
        bundleId: 'com.microsoft.VSCode',
        sound: false,
      },
      {
        platform: 'darwin',
        execFileFn(file, args, _opts, cb) {
          captured = { file, args }
          cb(null, '', '')
        },
      },
    )

    assert.equal(res.sent, true)
    assert.equal(captured.file, fakeBin)
    assert.deepEqual(captured.args, [
      '--notify',
      '--title',
      'Pi; Demo',
      '--body',
      'Task finished',
      '--tty',
      '/dev/ttys019',
      '--cwd',
      '/tmp/demo',
      '--bundle-id',
      'com.microsoft.VSCode',
      '--no-sound',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('terminal input filter ignores focus and protocol queries but accepts real keys', () => {
  assert.equal(isUserTerminalInput('\x1b[I'), false)
  assert.equal(isUserTerminalInput('\x1b[O'), false)
  assert.equal(isUserTerminalInput('\x1b[12;34R'), false)
  assert.equal(isUserTerminalInput('\x1b[?1;2c'), false)
  assert.equal(isUserTerminalInput('\x1b[?2026;2$y'), false)
  assert.equal(isUserTerminalInput('\x1b[?1u'), false)
  assert.equal(isUserTerminalInput('\x1b]11;rgb:00/00/00\x07'), false)

  assert.equal(isUserTerminalInput('a'), true)
  assert.equal(isUserTerminalInput('\r'), true)
  assert.equal(isUserTerminalInput('\x1b[A'), true)
  assert.equal(isUserTerminalInput('\x1b[27u'), true)
  assert.equal(isUserTerminalInput('\x1b[Ia'), true)
})

test('completion notification requires both >= 30s active turn and >= 30s since last interaction', async () => {
  const h = createHarness()
  try {
    await h.emit('session_start')
    await h.emit('input', { text: 'run long job', source: 'interactive' })
    await h.emit('agent_start')

    // Short turn (10s) -> silent
    h.clock.advanceBy(10_000)
    await h.emit('agent_settled', { aborted: false })
    assert.equal(h.notifications.length, 0)

    // Long turn (40s), user interacted at 20s -> only 20s since interaction -> silent
    await h.emit('input', { text: 'another job', source: 'interactive' })
    await h.emit('agent_start')
    h.clock.advanceBy(20_000)
    h.sendTerminal(' ')
    h.clock.advanceBy(20_000)
    await h.emit('agent_settled', { aborted: false })
    assert.equal(h.notifications.length, 0)

    // Long turn (35s), no interaction for 35s -> notifies via native channel with tty/cwd
    await h.emit('input', { text: 'unmonitored job', source: 'interactive' })
    await h.emit('agent_start')
    h.clock.advanceBy(35_000)
    await h.emit('agent_settled', { aborted: false })
    await Promise.resolve()
    assert.equal(h.notifications.length, 1)
    assert.equal(h.notifications[0].channel, 'native')
    assert.equal(h.notifications[0].tty, '/dev/ttys016')
    assert.equal(h.notifications[0].bundleId, 'com.mitchellh.ghostty')
    assert.equal(h.notifications[0].sound, true)
    assert.match(h.notifications[0].body, /Turn completed in 35s/)

    // Long turn aborted by user (Esc) -> silent
    await h.emit('input', { text: 'aborted job', source: 'interactive' })
    await h.emit('agent_start')
    h.clock.advanceBy(40_000)
    await h.emit('agent_settled', { aborted: true })
    assert.equal(h.notifications.length, 1)
  } finally {
    h.cleanup()
  }
})

test('idle time at prompt does not count as a long conversation when turn is short', async () => {
  const h = createHarness()
  try {
    await h.emit('session_start')
    h.clock.advanceBy(60_000)
    await h.emit('agent_start')
    h.clock.advanceBy(5_000)
    await h.emit('agent_settled', { aborted: false })
    assert.equal(h.notifications.length, 0)
  } finally {
    h.cleanup()
  }
})

test('prompt wait notification fires after 5s untouched, cancels permanently if user interacts once, and ignores idle menus', async () => {
  const h = createHarness()
  try {
    await h.emit('session_start')

    // Idle menu (e.g. /agy resume) -> never triggers waiting notification
    await h.emit('ui_prompt_start', { kind: 'select', title: 'Resume session' })
    h.clock.advanceBy(10_000)
    await h.emit('ui_prompt_end')
    assert.equal(h.notifications.length, 0)

    // Active turn prompt: user presses Down arrow at 2s, waits 20s reading -> NO notification!
    await h.emit('input', { text: 'ask me', source: 'interactive' })
    await h.emit('agent_start')
    h.clock.advanceBy(3_000)
    await h.emit('ui_prompt_start', { kind: 'custom' })
    h.clock.advanceBy(2_000)
    h.sendTerminal('\x1b[B')
    h.clock.advanceBy(20_000)
    assert.equal(h.notifications.length, 0)
    await h.emit('ui_prompt_end')

    h.clock.advanceBy(2_000)
    await h.emit('agent_settled', { aborted: false })
    assert.equal(h.notifications.length, 0)

    // New turn prompt: focus-in report arrives at 2s (ignored), untouched for 5s -> notifies!
    await h.emit('input', { text: 'approve edit', source: 'interactive' })
    await h.emit('agent_start')
    h.clock.advanceBy(1_000)
    await h.emit('ui_prompt_start', {
      kind: 'select',
      title: 'AGY Permission Required — Edit a.ts',
    })
    h.clock.advanceBy(2_000)
    h.sendTerminal('\x1b[I')
    h.clock.advanceBy(3_000)
    await Promise.resolve()
    assert.equal(h.notifications.length, 1)
    assert.match(
      h.notifications[0].body,
      /Waiting for input: AGY Permission Required — Edit a\.ts/,
    )

    h.clock.advanceBy(35_000)
    await h.emit('ui_prompt_end')
    h.clock.advanceBy(3_000)
    await h.emit('agent_settled', { aborted: false })
    assert.equal(h.notifications.length, 1)
  } finally {
    h.cleanup()
  }
})

test('prompt paused duration is excluded from active duration so 25s pause + 10s work stays silent', () => {
  const clock = createFakeClock(0)
  const events = []
  const tracker = createNotifyTracker({
    getConfig: () => ({
      enabled: true,
      thresholdSec: 30,
      promptDelaySec: 5,
      channel: 'native',
      sound: true,
    }),
    onNotify: (payload) => events.push(payload),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })

  tracker.onSessionStart()
  tracker.onUserInteraction()
  tracker.onAgentStart()
  clock.advanceBy(5_000)
  tracker.onPromptStart({ kind: 'confirm', title: 'Proceed?' })
  clock.advanceBy(25_000)
  tracker.onPromptEnd()
  clock.advanceBy(10_000)
  tracker.onAgentSettled({ aborted: false })

  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'waiting')
})

test('/notify commands update channel, sound, persisted settings, completions, and /notify test', async () => {
  const h = createHarness({ sessionName: '[agy]' })
  try {
    await h.emit('session_start')

    const cmd = h.commands.get('notify')
    assert.deepEqual(
      cmd.getArgumentCompletions('').map((c) => c.value),
      ['status', 'on', 'off', 'channel', 'sound', 'threshold', 'delay', 'test'],
    )
    assert.deepEqual(
      cmd.getArgumentCompletions('channel ').map((c) => c.value),
      ['native', 'osc777'],
    )
    assert.deepEqual(
      cmd.getArgumentCompletions('sound o').map((c) => c.value),
      ['on', 'off'],
    )

    await h.runCommand('off')
    await h.runCommand('channel osc777')
    await h.runCommand('sound off')
    await h.runCommand('threshold 45')
    await h.runCommand('delay 8')
    await h.runCommand('on')

    assert.deepEqual(JSON.parse(readFileSync(h.configPath, 'utf8')), {
      enabled: true,
      thresholdSec: 45,
      promptDelaySec: 8,
      channel: 'osc777',
      sound: false,
    })

    await h.runCommand('test')
    assert.equal(h.notifications.length, 1)
    assert.equal(h.notifications[0].channel, 'osc777')

    await h.runCommand('channel native')
    await h.runCommand('test')
    assert.equal(h.notifications.length, 2)
    assert.equal(h.notifications[1].channel, 'native')
    assert.equal(h.notifications[1].sound, false)
    assert.equal(h.notifications[1].title, 'Pi · sample-project · [agy]')

    await h.runCommand('status')
    assert.match(h.uiNotices.at(-1).message, /native \(macOS PiNotify\.app\)/)
    assert.match(h.uiNotices.at(-1).message, /sound: off/)
    assert.match(h.uiNotices.at(-1).message, /45s/)
    assert.match(h.uiNotices.at(-1).message, /8s/)

    await h.emit('session_shutdown')
    assert.equal(h.terminalUnsubscribed(), 1)
  } finally {
    h.cleanup()
  }
})
