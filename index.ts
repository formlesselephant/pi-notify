import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import {
  getDefaultNotifyConfigPath,
  loadNotifyConfig,
  saveNotifyConfig,
  type NotifyChannel,
  type NotifyConfig,
} from './src/config.ts'
import {
  checkNativeNotifyApp,
  getDefaultPiNotifyAppPath,
  resolveCurrentTty,
  resolveHostBundleId,
  sendNativeNotification,
  type NativeNotifyResult,
} from './src/native-macos.ts'
import {
  canEmitOsc,
  formatDuration,
  formatNotificationTitle,
  formatPromptBody,
  sendOscNotification,
} from './src/osc.ts'
import { createNotifyTracker, type NotifyEventPayload } from './src/tracker.ts'

export {
  DEFAULT_NOTIFY_CONFIG,
  getDefaultNotifyConfigPath,
  loadNotifyConfig,
  saveNotifyConfig,
  type NotifyChannel,
  type NotifyConfig,
} from './src/config.ts'
export {
  checkNativeNotifyApp,
  getDefaultPiNotifyAppPath,
  resolveCurrentTty,
  resolveHostBundleId,
  sendNativeNotification,
  type NativeNotifyResult,
} from './src/native-macos.ts'
export {
  buildOsc777Notification,
  canEmitOsc,
  formatDuration,
  formatNotificationTitle,
  formatPromptBody,
  sanitizeOscText,
  sendOscNotification,
} from './src/osc.ts'
export {
  createNotifyTracker,
  isUserTerminalInput,
  type NotifyEventPayload,
  type NotifyTrackerSnapshot,
} from './src/tracker.ts'

const NOTIFY_SUBCOMMANDS = [
  { value: 'status', label: 'status', description: 'Show notification status and thresholds' },
  { value: 'on', label: 'on', description: 'Enable desktop notifications' },
  { value: 'off', label: 'off', description: 'Disable desktop notifications' },
  { value: 'channel', label: 'channel', description: 'Set delivery channel (native or osc777)' },
  { value: 'sound', label: 'sound', description: 'Toggle notification sound (on or off)' },
  { value: 'threshold', label: 'threshold', description: 'Set long-turn completion threshold (seconds)' },
  { value: 'delay', label: 'delay', description: 'Set prompt wait notification delay (seconds)' },
  { value: 'test', label: 'test', description: 'Send a test desktop notification now' },
] as const

const CHANNEL_OPTIONS = [
  { value: 'native', label: 'native', description: 'macOS PiNotify.app (persists even when Ghostty is focused)' },
  { value: 'osc777', label: 'osc777', description: 'Ghostty OSC 777 escape sequence' },
] as const

const SOUND_OPTIONS = [
  { value: 'on', label: 'on', description: 'Play default notification sound' },
  { value: 'off', label: 'off', description: 'Deliver silent notifications' },
] as const

export interface PiNotifyDeps {
  configPath?: string
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  resolveTty?: () => string
  resolveBundleId?: () => string
  sendNotification?: (title: string, body: string) => {
    sent: boolean
    reason?: string
  }
  sendNative?: (opts: {
    title: string
    body: string
    tty: string
    cwd: string
    bundleId: string
    sound: boolean
  }) => Promise<NativeNotifyResult>
  checkEnvironment?: (channel: NotifyChannel) => { ok: boolean; reason?: string }
}

function formatStatusText(
  config: NotifyConfig,
  configPath: string,
  envCheck: { ok: boolean; reason?: string },
): string {
  const channelLabel =
    config.channel === 'native'
      ? 'native (macOS PiNotify.app)'
      : 'osc777 (Ghostty escape sequence)'
  const lines = [
    `Desktop notifications: ${config.enabled ? 'enabled' : 'disabled'}`,
    `Delivery channel: ${channelLabel}`,
    `Notification sound: ${config.sound ? 'on' : 'off'}`,
    `Completion threshold: ${config.thresholdSec}s (active turn >= ${config.thresholdSec}s and idle >= ${config.thresholdSec}s)`,
    `Prompt wait delay: ${config.promptDelaySec}s (notifies if prompt stays untouched for ${config.promptDelaySec}s)`,
    `Channel status: ${envCheck.ok ? 'ready' : envCheck.reason ?? 'unavailable'}`,
    `Config file: ${configPath}`,
  ]
  return lines.join('\n')
}

function parseNonNegativeSeconds(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0 || num > 86_400) return undefined
  return Math.round(num * 10) / 10
}

export function createPiNotifyExtension(deps: PiNotifyDeps = {}) {
  return function registerPiNotifyExtension(pi: ExtensionAPI): void {
    const configPath = deps.configPath ?? getDefaultNotifyConfigPath()
    let config = loadNotifyConfig(configPath)
    let latestCwd = process.cwd()
    let latestCtx: ExtensionContext | undefined
    let sessionTty = ''
    let sessionBundleId = ''
    let unsubscribeTerminalInput: (() => void) | undefined
    let warnedNativeFailure = false

    const resolveTty = deps.resolveTty ?? (() => resolveCurrentTty())
    const resolveBundleId = deps.resolveBundleId ?? (() => resolveHostBundleId())
    const sendOsc =
      deps.sendNotification ?? ((title: string, body: string) => sendOscNotification(title, body))
    const sendNative =
      deps.sendNative ??
      ((opts) => sendNativeNotification(opts))
    const checkEnv =
      deps.checkEnvironment ??
      ((channel: NotifyChannel) =>
        channel === 'native' ? checkNativeNotifyApp() : canEmitOsc())

    function getNotificationTitle(): string {
      const sessionName =
        typeof pi.getSessionName === 'function' ? pi.getSessionName() : undefined
      return formatNotificationTitle(latestCwd, sessionName)
    }

    async function dispatchNotification(
      title: string,
      body: string,
      currentConfig: NotifyConfig,
    ): Promise<NativeNotifyResult> {
      if (currentConfig.channel === 'native') {
        if (!sessionTty) sessionTty = resolveTty()
        if (!sessionBundleId) sessionBundleId = resolveBundleId()
        return await sendNative({
          title,
          body,
          tty: sessionTty,
          cwd: latestCwd,
          bundleId: sessionBundleId,
          sound: currentConfig.sound,
        })
      }
      const oscRes = sendOsc(title, body)
      return { sent: oscRes.sent, reason: oscRes.reason }
    }

    function handleNotify(payload: NotifyEventPayload): void {
      const title = getNotificationTitle()
      const body =
        payload.kind === 'waiting'
          ? formatPromptBody(payload.promptKind, payload.title)
          : `Turn completed in ${formatDuration(payload.activeDurationMs ?? 0)}`

      void dispatchNotification(title, body, config).then((res) => {
        if (!res.sent && config.channel === 'native' && !warnedNativeFailure) {
          warnedNativeFailure = true
          if (latestCtx?.hasUI) {
            latestCtx.ui.notify(
              `Desktop notification failed (${res.reason ?? 'unknown error'}).`,
              'warning',
            )
          }
        }
      })
    }

    const tracker = createNotifyTracker({
      getConfig: () => config,
      onNotify: handleNotify,
      now: deps.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    })

    function detachTerminalInput(): void {
      if (unsubscribeTerminalInput) {
        try {
          unsubscribeTerminalInput()
        } catch {
          // Ignore teardown errors if UI is already disposed.
        }
        unsubscribeTerminalInput = undefined
      }
    }

    function attachTerminalInput(ctx: ExtensionContext): void {
      detachTerminalInput()
      latestCtx = ctx
      latestCwd = ctx.cwd || latestCwd
      if (ctx.hasUI && typeof ctx.ui.onTerminalInput === 'function') {
        unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
          tracker.onTerminalInput(data)
          return undefined
        })
      }
    }

    pi.on('session_start', (_event, ctx) => {
      config = loadNotifyConfig(configPath)
      warnedNativeFailure = false
      sessionTty = resolveTty()
      sessionBundleId = resolveBundleId()
      attachTerminalInput(ctx)
      tracker.onSessionStart()
    })

    pi.on('session_shutdown', () => {
      detachTerminalInput()
      latestCtx = undefined
      tracker.onSessionShutdown()
    })

    pi.on('input', (event, ctx) => {
      latestCtx = ctx
      latestCwd = ctx.cwd || latestCwd
      if (event.source === 'interactive') {
        tracker.onUserInteraction()
      }
      return { action: 'continue' }
    })

    pi.on('agent_start', (_event, ctx) => {
      latestCtx = ctx
      latestCwd = ctx.cwd || latestCwd
      tracker.onAgentStart()
    })

    pi.on('ui_prompt_start', (event, ctx) => {
      latestCtx = ctx
      latestCwd = ctx.cwd || latestCwd
      tracker.onPromptStart({ kind: event.kind, title: event.title })
    })

    pi.on('ui_prompt_end', (_event, ctx) => {
      latestCtx = ctx
      latestCwd = ctx.cwd || latestCwd
      tracker.onPromptEnd()
    })

    pi.on('agent_settled', (event, ctx) => {
      latestCtx = ctx
      latestCwd = ctx.cwd || latestCwd
      tracker.onAgentSettled({ aborted: event.aborted })
    })

    pi.registerCommand('notify', {
      description: 'Manage desktop notifications for long unmonitored turns and idle prompts',
      getArgumentCompletions: (argumentPrefix: string) => {
        const leadingTrimmed = argumentPrefix.trimStart()
        const spaceIdx = leadingTrimmed.indexOf(' ')
        if (spaceIdx === -1) {
          const matches = NOTIFY_SUBCOMMANDS.filter((item) =>
            item.value.startsWith(leadingTrimmed),
          )
          return matches.length > 0 ? [...matches] : null
        }
        const sub = leadingTrimmed.slice(0, spaceIdx).toLowerCase()
        const rest = leadingTrimmed.slice(spaceIdx + 1).trimStart()
        if (rest.includes(' ')) return null
        if (sub === 'channel') {
          const matches = CHANNEL_OPTIONS.filter((item) =>
            item.value.startsWith(rest),
          )
          return matches.length > 0 ? [...matches] : null
        }
        if (sub === 'sound') {
          const matches = SOUND_OPTIONS.filter((item) =>
            item.value.startsWith(rest),
          )
          return matches.length > 0 ? [...matches] : null
        }
        return null
      },
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        latestCtx = ctx
        latestCwd = ctx.cwd || latestCwd
        const parts = args.trim().split(/\s+/).filter(Boolean)
        const sub = (parts[0] ?? 'status').toLowerCase()

        if (sub === 'status') {
          ctx.ui.notify(
            formatStatusText(config, configPath, checkEnv(config.channel)),
            'info',
          )
          return
        }

        if (sub === 'on') {
          config = saveNotifyConfig({ ...config, enabled: true }, configPath)
          ctx.ui.notify('Desktop notifications enabled.', 'info')
          return
        }

        if (sub === 'off') {
          config = saveNotifyConfig({ ...config, enabled: false }, configPath)
          ctx.ui.notify('Desktop notifications disabled.', 'info')
          return
        }

        if (sub === 'channel') {
          const nextChannel = parts[1]?.toLowerCase()
          if (nextChannel !== 'native' && nextChannel !== 'osc777') {
            ctx.ui.notify('Usage: /notify channel <native|osc777>', 'warning')
            return
          }
          config = saveNotifyConfig({ ...config, channel: nextChannel }, configPath)
          warnedNativeFailure = false
          ctx.ui.notify(`Notification channel set to ${nextChannel}.`, 'info')
          return
        }

        if (sub === 'sound') {
          const nextSound = parts[1]?.toLowerCase()
          if (nextSound !== 'on' && nextSound !== 'off') {
            ctx.ui.notify('Usage: /notify sound <on|off>', 'warning')
            return
          }
          config = saveNotifyConfig(
            { ...config, sound: nextSound === 'on' },
            configPath,
          )
          ctx.ui.notify(`Notification sound ${nextSound === 'on' ? 'enabled' : 'disabled'}.`, 'info')
          return
        }

        if (sub === 'threshold') {
          const seconds = parseNonNegativeSeconds(parts[1])
          if (seconds === undefined) {
            ctx.ui.notify(
              'Usage: /notify threshold <seconds> (0 - 86400, e.g. /notify threshold 30)',
              'warning',
            )
            return
          }
          config = saveNotifyConfig(
            { ...config, thresholdSec: seconds },
            configPath,
          )
          ctx.ui.notify(`Completion threshold set to ${seconds}s.`, 'info')
          return
        }

        if (sub === 'delay') {
          const seconds = parseNonNegativeSeconds(parts[1])
          if (seconds === undefined) {
            ctx.ui.notify(
              'Usage: /notify delay <seconds> (0 - 86400, e.g. /notify delay 5)',
              'warning',
            )
            return
          }
          config = saveNotifyConfig(
            { ...config, promptDelaySec: seconds },
            configPath,
          )
          ctx.ui.notify(`Prompt wait delay set to ${seconds}s.`, 'info')
          return
        }

        if (sub === 'test') {
          const body =
            config.channel === 'native'
              ? 'Test notification via PiNotify.app (click to focus this terminal)'
              : 'Test notification via Ghostty OSC 777'
          const res = await dispatchNotification(getNotificationTitle(), body, config)
          if (res.sent) {
            ctx.ui.notify(
              config.channel === 'native'
                ? 'Test notification sent via PiNotify.app (for persistent banners, set Pi Notify to Alerts in System Settings).'
                : 'Test notification sent via OSC 777 (check Notification Center or unfocus Ghostty).',
              'info',
            )
          } else {
            ctx.ui.notify(
              `Test notification not sent: ${res.reason ?? 'channel unavailable'}`,
              'warning',
            )
          }
          return
        }

        ctx.ui.notify(
          'Unknown subcommand. Usage: /notify [status|on|off|channel <native|osc777>|sound <on|off>|threshold <seconds>|delay <seconds>|test]',
          'warning',
        )
      },
    })
  }
}

export default createPiNotifyExtension()
