import type { NotifyConfig } from './config.ts'

// Terminal protocol query/focus reports that are emitted automatically rather
// than caused by direct keyboard/paste/mouse interaction from the user.
const FOCUS_REPORT_RE = /\x1b\[[IO]/g
const DA_REPORT_RE = /\x1b\[[?>=]?[0-9;]*c/g
const CPR_REPORT_RE = /\x1b\[[0-9]+;[0-9]+R/g
const DECRPM_REPORT_RE = /\x1b\[\?[0-9;]*\$y/g
const KITTY_QUERY_REPORT_RE = /\x1b\[\?[0-9;]*u/g
const OSC_REPORT_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const DCS_APC_REPORT_RE = /\x1b[P_][^\x1b]*\x1b\\/g

export function isUserTerminalInput(data: string): boolean {
  if (!data) return false
  const remaining = data
    .replace(FOCUS_REPORT_RE, '')
    .replace(DA_REPORT_RE, '')
    .replace(CPR_REPORT_RE, '')
    .replace(DECRPM_REPORT_RE, '')
    .replace(KITTY_QUERY_REPORT_RE, '')
    .replace(OSC_REPORT_RE, '')
    .replace(DCS_APC_REPORT_RE, '')
  return remaining.length > 0
}

export interface NotifyEventPayload {
  kind: 'waiting' | 'completed'
  promptKind?: string
  title?: string
  activeDurationMs?: number
  idleDurationMs?: number
}

export interface PromptStartInfo {
  kind?: string
  title?: string
}

export interface NotifyTrackerDeps {
  getConfig: () => NotifyConfig
  onNotify: (payload: NotifyEventPayload) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface NotifyTrackerSnapshot {
  turnActive: boolean
  turnStartedAt: number | undefined
  pausedDurationMs: number
  pausedAt: number | undefined
  promptDepth: number
  hasPendingPromptTimer: boolean
  lastInteractionAt: number | undefined
}

export function createNotifyTracker(deps: NotifyTrackerDeps) {
  const now = deps.now ?? (() => Date.now())
  const setTimer =
    deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    })

  let turnActive = false
  let turnStartedAt: number | undefined
  let pausedDurationMs = 0
  let pausedAt: number | undefined
  let promptDepth = 0
  let promptTimer: unknown | undefined
  let lastInteractionAt: number | undefined

  function cancelPromptTimer(): void {
    if (promptTimer !== undefined) {
      clearTimer(promptTimer)
      promptTimer = undefined
    }
  }

  function resetTurn(): void {
    cancelPromptTimer()
    turnActive = false
    turnStartedAt = undefined
    pausedDurationMs = 0
    pausedAt = undefined
    promptDepth = 0
  }

  function flushPause(timestamp: number): void {
    if (pausedAt !== undefined) {
      pausedDurationMs += Math.max(0, timestamp - pausedAt)
      pausedAt = undefined
    }
  }

  function onSessionStart(timestamp = now()): void {
    resetTurn()
    lastInteractionAt = timestamp
  }

  function onSessionShutdown(): void {
    resetTurn()
  }

  function onUserInteraction(timestamp = now()): void {
    lastInteractionAt = timestamp
    // Once the user interacts while a prompt is open, suppress the pending
    // waiting notification for this prompt instance without restarting it.
    cancelPromptTimer()
  }

  function onTerminalInput(data: string, timestamp = now()): void {
    if (!isUserTerminalInput(data)) return
    onUserInteraction(timestamp)
  }

  function onAgentStart(timestamp = now()): void {
    resetTurn()
    turnActive = true
    turnStartedAt = timestamp
    if (lastInteractionAt === undefined) {
      lastInteractionAt = timestamp
    }
  }

  function onPromptStart(
    info: PromptStartInfo = {},
    timestamp = now(),
  ): void {
    if (!turnActive) return

    if (promptDepth === 0 && pausedAt === undefined) {
      pausedAt = timestamp
    }
    promptDepth += 1

    cancelPromptTimer()
    const config = deps.getConfig()
    if (!config.enabled) return

    const delayMs = Math.max(0, Math.round(config.promptDelaySec * 1000))
    const promptKind = info.kind
    const promptTitle = info.title

    promptTimer = setTimer(() => {
      promptTimer = undefined
      if (!turnActive || promptDepth === 0) return
      if (!deps.getConfig().enabled) return
      deps.onNotify({
        kind: 'waiting',
        promptKind,
        title: promptTitle,
      })
    }, delayMs)
  }

  function onPromptEnd(timestamp = now()): void {
    cancelPromptTimer()
    lastInteractionAt = timestamp

    if (!turnActive) {
      promptDepth = 0
      pausedAt = undefined
      return
    }

    if (promptDepth > 0) {
      promptDepth -= 1
    }
    if (promptDepth === 0) {
      flushPause(timestamp)
    }
  }

  function onAgentSettled(
    event: { aborted?: boolean } = {},
    timestamp = now(),
  ): void {
    if (!turnActive || turnStartedAt === undefined) {
      resetTurn()
      return
    }

    flushPause(timestamp)
    const activeDurationMs = Math.max(
      0,
      timestamp - turnStartedAt - pausedDurationMs,
    )
    const idleDurationMs =
      lastInteractionAt !== undefined
        ? Math.max(0, timestamp - lastInteractionAt)
        : activeDurationMs

    resetTurn()

    const config = deps.getConfig()
    if (!config.enabled || event.aborted) return

    const thresholdMs = Math.max(0, Math.round(config.thresholdSec * 1000))
    if (activeDurationMs >= thresholdMs && idleDurationMs >= thresholdMs) {
      deps.onNotify({
        kind: 'completed',
        activeDurationMs,
        idleDurationMs,
      })
    }
  }

  function getSnapshot(): NotifyTrackerSnapshot {
    return {
      turnActive,
      turnStartedAt,
      pausedDurationMs,
      pausedAt,
      promptDepth,
      hasPendingPromptTimer: promptTimer !== undefined,
      lastInteractionAt,
    }
  }

  return {
    onSessionStart,
    onSessionShutdown,
    onUserInteraction,
    onTerminalInput,
    onAgentStart,
    onPromptStart,
    onPromptEnd,
    onAgentSettled,
    getSnapshot,
  }
}
