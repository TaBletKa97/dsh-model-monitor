# Model Monitor

A portable DSH plugin that shows the status of a local model, starts and stops
it from the chat dock, and provides a full monitoring dashboard — all driven by
user-configurable settings, with **no machine-specific values baked in**.

## What it does

- **Status dot** in the chat composer dock: indicator only, no text — the
  state reads from the dot colour, and a smooth green→blue wave means the
  model is asleep. The full wording stays in the tooltip.
- **One toggle button** next to the pill whose behaviour depends on the status:
  start when off, stop-with-confirm when running. A gear button opens the
  settings popover when the model is off or no launch command is configured.
- **Floating pill in a new chat**: the composer dock only exists in an open
  conversation, so the hero (new-chat) view shows the same status pill and
  toggle button as a floating control in the bottom-right corner of the
  window; it hides again once a conversation is open, where the dock takes
  over. Start/stop, the stop confirmation, and the settings popover all work
  from the floating pill too.
- **Open-in-browser button** in the monitoring panel header, right before the
  start/stop button: opens the model's own monitoring web UI in an external
  browser. The URL is derived from the configured health URL (its origin) or,
  failing that, the detection port — nothing is hardcoded. The button is
  disabled until one of those is set.
- **Compact metrics strip** (GPU % / temperature / RAM %) with an unlabelled
  hairline VRAM bar underneath; clicking it opens the full **Model Monitor**
  tab in the right sidebar.
- **Monitoring dashboard** with GPU, system, model-process, and model/context
  cards, SVG sparklines, and KV-cache / context-occupancy bars.

Stopping the model is always a deliberate action: closing or restarting DSH
never touches it.

Everything about *how* a model is launched, detected, and stopped is
configured in **Settings → Model Monitor**. The plugin knows nothing about any
specific model server, so it works for anyone who installs it.

## Install

From this folder, link it into a DSH profile (example: the `desktop` profile):

```powershell
dsh plugin --profile desktop add <absolute-path-to-this-folder>
```

Then enable the bundle from the DSH plugin manager (or it is picked up on the
next profile boot) and reload the web GUI.

## Configuration

Open **Settings → Model Monitor** (or the gear button in the dock). Fields:

### Launch
- **Command** — executable or script that starts the model. For a `.ps1`
  script the plugin automatically prepends `-NoProfile -ExecutionPolicy Bypass
  -File`. Any other command is spawned directly with your arguments (no shell
  interpolation, so quoting is not a concern).
- **Arguments** — one argument per line.
- **Working directory** — optional.

### Detection
- **Health URL** — polled for readiness, e.g. `http://127.0.0.1:8080/health`.
  A body with `loaded` / `loading` fields is understood; any `200` counts as
  online. Optional.
- **Detection port** — a loopback port checked for a listening server. Without
  a health URL, a listening port counts as online. `0` disables.

### Stop
- **Process names** — comma-separated process names to stop (without `.exe`).
- **Extra stop command** — optional PowerShell command run during stop.

Stop order: the plugin's own launch process tree first (so a watcher script
cannot relaunch the stack), then the configured process names, then whatever
owns the detection port, then the extra stop command.

### Behaviour
- **Poll interval (seconds)** — status probe cadence.
- **Collect GPU metrics** — enable/disable `nvidia-smi` sampling.

Settings persist as JSON under the DSH home (`$DSH_HOME` or `~/.dsh`, in
`model-monitor/config.json`) and survive restarts. The plugin has no
third-party dependencies, so it is fully portable.

## Example

A typical local setup that serves an OpenAI-compatible API:

| Field | Value |
|---|---|
| Command | `D:\Models\my-server\watch-server.ps1` |
| Health URL | `http://127.0.0.1:8080/health` |
| Detection port | `8080` |
| Process names | `my-server` |

If your launch stack includes a helper process that is not named after the
model, either add its process name or set an **Extra stop command**, e.g.:

```powershell
Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'my-server' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

## Session commands

- `/model-status` — show the current status.
- `/model-start` — start the model.
- `/model-stop` — stop the model.

## Notes and limitations

- CPU/RAM come from the Node `os` module (no subprocess). GPU comes from
  `nvidia-smi`; if it is unavailable the GPU card degrades gracefully.
- Model/context details (`/v1/models`, `/metrics`) are shown only when the
  server exposes them; otherwise those fields read "not reported".