import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sanitizeOscText } from './osc.ts'

export interface NativeEnvCheckResult {
  ok: boolean
  reason?: string
}

export interface NativeNotifyOptions {
  title: string
  body: string
  tty?: string
  cwd?: string
  bundleId?: string
  sound?: boolean
  appPath?: string
}

export interface NativeNotifyResult {
  sent: boolean
  reason?: string
}

export interface NativeNotifyDeps {
  platform?: NodeJS.Platform
  execFileFn?: typeof execFile
  timeoutMs?: number
}

export function getDefaultPiNotifyAppPath(): string {
  return fileURLToPath(
    new URL('../macos/PiNotify.app/Contents/MacOS/PiNotify', import.meta.url),
  )
}

export function resolveCurrentTty(pid = process.pid): string {
  for (const fdPath of ['/dev/fd/1', '/dev/fd/0', '/dev/fd/2']) {
    try {
      const target = readlinkSync(fdPath)
      if (target.startsWith('/dev/tty')) return target
    } catch {
      // Fall through to `ps` lookup if fd symlink is unavailable.
    }
  }
  try {
    const out = execFileSync('ps', ['-o', 'tty=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 500,
    }).trim()
    if (!out || out === '??' || out === '?') return ''
    return out.startsWith('/dev/') ? out : `/dev/${out}`
  } catch {
    return ''
  }
}

export function resolveHostBundleId(env: NodeJS.ProcessEnv = process.env): string {
  const cfBundleId = env.__CFBundleIdentifier?.trim()
  if (cfBundleId && cfBundleId !== 'com.pi.notify') {
    return cfBundleId
  }

  const termProgram = env.TERM_PROGRAM?.trim()
  if (termProgram === 'ghostty' || env.GHOSTTY_RESOURCES_DIR) {
    return 'com.mitchellh.ghostty'
  }
  if (termProgram === 'iTerm.app' || env.ITERM_SESSION_ID) {
    return 'com.googlecode.iterm2'
  }
  if (termProgram === 'Apple_Terminal') {
    return 'com.apple.Terminal'
  }
  if (termProgram === 'WezTerm') {
    return 'com.github.wez.wezterm'
  }
  if (termProgram === 'WarpTerminal') {
    return 'dev.warp.Warp-Stable'
  }
  if (termProgram === 'vscode' || env.VSCODE_IPC_HOOK_CLI) {
    return 'com.microsoft.VSCode'
  }
  return ''
}

export function checkNativeNotifyApp(
  appPath = getDefaultPiNotifyAppPath(),
  platform: NodeJS.Platform = process.platform,
): NativeEnvCheckResult {
  if (platform !== 'darwin') {
    return { ok: false, reason: 'Native PiNotify.app is only supported on macOS' }
  }
  if (!existsSync(appPath)) {
    return { ok: false, reason: `PiNotify.app binary missing at ${appPath}` }
  }
  return { ok: true }
}

export function sendNativeNotification(
  options: NativeNotifyOptions,
  deps: NativeNotifyDeps = {},
): Promise<NativeNotifyResult> {
  const appPath = options.appPath ?? getDefaultPiNotifyAppPath()
  const platform = deps.platform ?? process.platform
  const check = checkNativeNotifyApp(appPath, platform)
  if (!check.ok) {
    return Promise.resolve({ sent: false, reason: check.reason })
  }

  const title = sanitizeOscText(options.title, 80) || 'Pi'
  const body = sanitizeOscText(options.body, 180) || 'Attention needed'
  const args = [
    '--notify',
    '--title',
    title,
    '--body',
    body,
    '--tty',
    options.tty ?? '',
    '--cwd',
    options.cwd ?? '',
    '--bundle-id',
    options.bundleId ?? '',
    options.sound === false ? '--no-sound' : '--sound',
  ]

  const runExecFile = deps.execFileFn ?? execFile
  const timeoutMs = deps.timeoutMs ?? 20_000

  return new Promise((resolve) => {
    runExecFile(appPath, args, { timeout: timeoutMs }, (error, _stdout, stderr) => {
      if (!error) {
        resolve({ sent: true })
        return
      }
      const stderrText = typeof stderr === 'string' ? stderr.trim() : ''
      resolve({
        sent: false,
        reason: stderrText || error.message,
      })
    })
  })
}
