# pi-notify

Desktop notification extension for [Pi Coding Agent](https://github.com/earendil-works/pi-mono), supporting both a native macOS notification helper (`PiNotify.app`) and Ghostty OSC 777 escape sequences.

Notifies you when Pi finishes a long unmonitored turn or when an interactive prompt stays unanswered after a configurable delay.

## Features

- **Long-Turn Completion Alerts**: Fires only after both the active turn duration and idle time since last user interaction exceed the configured threshold (default `30s`).
- **Prompt Wait Alerts**: Fires if a prompt or confirmation waits untouched past the delay (default `5s`), and automatically cancels if you interact with the terminal.
- **Dual Delivery Channels**:
  - `native`: Uses macOS `PiNotify.app` (persists notifications even when Ghostty is focused and focuses the matching terminal tab on click).
  - `osc777`: Uses Ghostty OSC 777 terminal escape sequences (with TTY and tmux/screen guards).

## Install

```bash
pi install git:github.com/formlesselephant/pi-notify
```

### Optional: Build macOS Native Helper (`PiNotify.app`)

On macOS, if you want to use the `native` delivery channel (instead of `osc777`), build the local helper app once after installing:

```bash
./macos/build.sh
```

If `PiNotify.app` is not built, switch to OSC 777 with `/notify channel osc777`.

## Commands

- `/notify status` — Show notification status, channel, sound, and thresholds
- `/notify on` / `/notify off` — Enable or disable notifications
- `/notify channel [native|osc777]` — Set delivery channel
- `/notify sound [on|off]` — Toggle notification sound
- `/notify threshold <seconds>` — Set long-turn completion threshold
- `/notify delay <seconds>` — Set prompt wait notification delay
- `/notify test` — Send a test notification immediately

Configuration is persisted at `~/.pi/agent/notify.json`.

## Development

```bash
npm install
npm run check
npm test
```

## License

MIT
