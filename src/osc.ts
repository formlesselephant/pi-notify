import { basename } from 'node:path'

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g

export interface OscSanitizeOptions {
  disallowSemicolon?: boolean
}

export function sanitizeOscText(
  text: string,
  maxLength: number,
  options?: OscSanitizeOptions,
): string {
  let cleaned = text
    .replace(ANSI_OSC_RE, ' ')
    .replace(ANSI_CSI_RE, ' ')
    .replace(CONTROL_CHAR_RE, ' ')
  if (options?.disallowSemicolon) {
    cleaned = cleaned.replace(/;/g, ':')
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  if (maxLength > 0 && cleaned.length > maxLength) {
    return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
  }
  return cleaned
}

export function buildOsc777Notification(title: string, body: string): string {
  const safeTitle = sanitizeOscText(title, 60, { disallowSemicolon: true }) || 'Pi'
  const safeBody = sanitizeOscText(body, 140) || 'Attention needed'
  return `\x1b]777;notify;${safeTitle};${safeBody}\x07`
}

export function formatNotificationTitle(
  cwd: string,
  sessionName?: string,
): string {
  const project = sanitizeOscText(basename(cwd) || cwd, 28, {
    disallowSemicolon: true,
  })
  const cleanSession = sessionName
    ? sanitizeOscText(sessionName, 24, { disallowSemicolon: true })
    : ''
  const base = project ? `Pi · ${project}` : 'Pi'
  if (cleanSession && cleanSession !== project) {
    return sanitizeOscText(`${base} · ${cleanSession}`, 60, {
      disallowSemicolon: true,
    })
  }
  return base
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

export function formatPromptBody(kind?: string, title?: string): string {
  const cleanTitle = title ? sanitizeOscText(title, 120) : ''
  if (cleanTitle) {
    return `Waiting for input: ${cleanTitle}`
  }
  switch (kind) {
    case 'custom':
      return 'Waiting for your answer or selection'
    case 'confirm':
      return 'Waiting for confirmation'
    case 'select':
      return 'Waiting for selection'
    case 'input':
    case 'editor':
      return 'Waiting for your input'
    default:
      return 'Waiting for response'
  }
}

export interface OscEnvCheckResult {
  ok: boolean
  reason?: string
}

export interface OscStream {
  isTTY?: boolean
  write(chunk: string): unknown
}

export function canEmitOsc(
  stdout: OscStream | undefined = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): OscEnvCheckResult {
  if (!stdout || !stdout.isTTY) {
    return { ok: false, reason: 'Standard output is not an interactive TTY' }
  }
  if (env.TMUX) {
    return {
      ok: false,
      reason: 'Running inside tmux (OSC 777 passthrough is disabled by default)',
    }
  }
  if (env.STY) {
    return {
      ok: false,
      reason: 'Running inside GNU screen (OSC 777 passthrough is disabled by default)',
    }
  }
  return { ok: true }
}

export interface SendOscDeps {
  stdout?: OscStream
  env?: NodeJS.ProcessEnv
}

export interface SendOscResult {
  sent: boolean
  sequence?: string
  reason?: string
}

export function sendOscNotification(
  title: string,
  body: string,
  deps: SendOscDeps = {},
): SendOscResult {
  const check = canEmitOsc(deps.stdout ?? process.stdout, deps.env ?? process.env)
  if (!check.ok) {
    return { sent: false, reason: check.reason }
  }
  const sequence = buildOsc777Notification(title, body)
  const stream = deps.stdout ?? process.stdout
  stream.write(sequence)
  return { sent: true, sequence }
}
