import AppKit
import Foundation
import UserNotifications

private let ghosttyBundleID = "com.mitchellh.ghostty"

struct CliOptions {
  var isNotify = false
  var title = "Pi"
  var body = "Attention needed"
  var tty = ""
  var cwd = ""
  var bundleId = ""
  var sound = true
}

func parseCliArgs(_ args: [String]) -> CliOptions {
  var opts = CliOptions()
  var i = 1
  while i < args.count {
    let arg = args[i]
    switch arg {
    case "--notify":
      opts.isNotify = true
    case "--title":
      if i + 1 < args.count {
        opts.title = args[i + 1]
        i += 1
      }
    case "--body":
      if i + 1 < args.count {
        opts.body = args[i + 1]
        i += 1
      }
    case "--tty":
      if i + 1 < args.count {
        opts.tty = args[i + 1]
        i += 1
      }
    case "--cwd":
      if i + 1 < args.count {
        opts.cwd = args[i + 1]
        i += 1
      }
    case "--bundle-id":
      if i + 1 < args.count {
        opts.bundleId = args[i + 1]
        i += 1
      }
    case "--sound":
      opts.sound = true
    case "--no-sound":
      opts.sound = false
    default:
      break
    }
    i += 1
  }
  return opts
}

func activateApp(bundleIdentifier: String) {
  guard !bundleIdentifier.isEmpty else { return }
  if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleIdentifier) {
    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    let sem = DispatchSemaphore(value: 0)
    NSWorkspace.shared.openApplication(at: url, configuration: config) { _, _ in
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + .seconds(2))
  }
}

func focusGhosttyTerminal(tty: String, cwd: String, activateIfUnmatched: Bool) {
  let script = """
  on run argv
    set targetTty to item 1 of argv
    set targetCwd to item 2 of argv
    set shouldActivate to (item 3 of argv) is "1"
    tell application "Ghostty"
      if targetTty is not "" then
        set matches to (every terminal whose tty is targetTty)
        if (count of matches) > 0 then
          focus (item 1 of matches)
          return "focused-tty"
        end if
      end if
      if shouldActivate and targetCwd is not "" then
        set dirMatches to (every terminal whose working directory is targetCwd)
        if (count of dirMatches) > 0 then
          focus (item 1 of dirMatches)
          return "focused-cwd"
        end if
      end if
      if shouldActivate then
        activate
        return "activated"
      end if
      return "ignored"
    end tell
  end run
  """

  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
  proc.arguments = ["-e", script, "--", tty, cwd, activateIfUnmatched ? "1" : "0"]
  proc.standardOutput = Pipe()
  proc.standardError = Pipe()

  do {
    try proc.run()
    proc.waitUntilExit()
    if proc.terminationStatus == 0 {
      return
    }
  } catch {
    // Fall back to opening Ghostty directly if osascript fails.
  }
  if activateIfUnmatched {
    activateApp(bundleIdentifier: ghosttyBundleID)
  }
}

func handleNotificationActivation(bundleId: String, tty: String, cwd: String) {
  if bundleId == ghosttyBundleID {
    focusGhosttyTerminal(tty: tty, cwd: cwd, activateIfUnmatched: true)
    return
  }
  if !bundleId.isEmpty {
    activateApp(bundleIdentifier: bundleId)
    return
  }
  // If host bundle ID is unknown, only focus Ghostty when the exact TTY belongs to it.
  if !tty.isEmpty {
    focusGhosttyTerminal(tty: tty, cwd: cwd, activateIfUnmatched: false)
  }
}

final class NotifyAppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  private let opts: CliOptions
  private var handledClick = false

  init(opts: CliOptions) {
    self.opts = opts
  }

  func applicationWillFinishLaunching(_ notification: Notification) {
    UNUserNotificationCenter.current().delegate = self
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    if opts.isNotify {
      postNotificationAndExit()
      return
    }

    // Launched by macOS when user clicks a notification (or opens app manually).
    // Give UNUserNotificationCenter a short window to deliver didReceive.
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(2500)) { [weak self] in
      guard let self else { return }
      if !self.handledClick {
        NSApp.terminate(nil)
      }
    }
  }

  private func postNotificationAndExit() {
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { [weak self] settings in
      guard let self else { return }
      if settings.authorizationStatus == .denied {
        FileHandle.standardError.write(
          Data("Pi Notify notification permission is denied. Enable it in System Settings -> Notifications -> Pi Notify.\n".utf8)
        )
        exit(2)
      }

      center.requestAuthorization(options: [.alert, .sound]) { granted, authError in
        if let authError {
          FileHandle.standardError.write(
            Data("Notification authorization failed: \(authError.localizedDescription)\n".utf8)
          )
          exit(1)
        }
        guard granted else {
          FileHandle.standardError.write(
            Data("Notification permission was not granted.\n".utf8)
          )
          exit(2)
        }

        let content = UNMutableNotificationContent()
        content.title = self.opts.title
        content.body = self.opts.body
        if self.opts.sound {
          content.sound = .default
        }
        content.userInfo = [
          "tty": self.opts.tty,
          "cwd": self.opts.cwd,
          "bundleId": self.opts.bundleId,
        ]

        let request = UNNotificationRequest(
          identifier: UUID().uuidString,
          content: content,
          trigger: nil
        )
        center.add(request) { addError in
          if let addError {
            FileHandle.standardError.write(
              Data("Failed to deliver notification: \(addError.localizedDescription)\n".utf8)
            )
            exit(1)
          }
          // Brief delay to ensure UNUserNotificationCenter flushes XPC delivery before exit.
          DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(150)) {
            exit(0)
          }
        }
      }
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    handledClick = true
    let info = response.notification.request.content.userInfo
    let tty = info["tty"] as? String ?? ""
    let cwd = info["cwd"] as? String ?? ""
    let bundleId = info["bundleId"] as? String ?? ""
    handleNotificationActivation(bundleId: bundleId, tty: tty, cwd: cwd)
    completionHandler()
    DispatchQueue.main.async {
      NSApp.terminate(nil)
    }
  }
}

@main
struct PiNotifyMain {
  static func main() {
    let opts = parseCliArgs(CommandLine.arguments)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = NotifyAppDelegate(opts: opts)
    app.delegate = delegate
    app.run()
  }
}
