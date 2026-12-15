import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export type NotifyChannel = 'native' | 'osc777'

export interface NotifyConfig {
  enabled: boolean
  thresholdSec: number
  promptDelaySec: number
  channel: NotifyChannel
  sound: boolean
}

export const DEFAULT_NOTIFY_CONFIG: Readonly<NotifyConfig> = Object.freeze({
  enabled: true,
  thresholdSec: 30,
  promptDelaySec: 5,
  channel: 'native',
  sound: true,
})

const MAX_SECONDS = 86_400

export function getDefaultNotifyConfigPath(homeDir = homedir()): string {
  return join(homeDir, '.pi', 'agent', 'notify.json')
}

function normalizeSeconds(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  if (value < 0) return fallback
  return Math.min(value, MAX_SECONDS)
}

function normalizeChannel(value: unknown): NotifyChannel {
  if (value === 'native' || value === 'osc777') return value
  return DEFAULT_NOTIFY_CONFIG.channel
}

export function normalizeNotifyConfig(raw: unknown): NotifyConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_NOTIFY_CONFIG }
  }
  const obj = raw as Record<string, unknown>
  return {
    enabled:
      typeof obj.enabled === 'boolean'
        ? obj.enabled
        : DEFAULT_NOTIFY_CONFIG.enabled,
    thresholdSec: normalizeSeconds(
      obj.thresholdSec,
      DEFAULT_NOTIFY_CONFIG.thresholdSec,
    ),
    promptDelaySec: normalizeSeconds(
      obj.promptDelaySec,
      DEFAULT_NOTIFY_CONFIG.promptDelaySec,
    ),
    channel: normalizeChannel(obj.channel),
    sound:
      typeof obj.sound === 'boolean' ? obj.sound : DEFAULT_NOTIFY_CONFIG.sound,
  }
}

export function loadNotifyConfig(
  configPath = getDefaultNotifyConfigPath(),
): NotifyConfig {
  try {
    const raw = readFileSync(configPath, 'utf8')
    return normalizeNotifyConfig(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_NOTIFY_CONFIG }
  }
}

export function saveNotifyConfig(
  config: NotifyConfig,
  configPath = getDefaultNotifyConfigPath(),
): NotifyConfig {
  const normalized = normalizeNotifyConfig(config)
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  return normalized
}
