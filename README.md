# Gemini Multi-Queue

Chrome/Chromium Manifest V3 extension for running independent **CSV** and **Quick Prompt** queues inside open [Gemini](https://gemini.google.com/) conversations with configurable post-output delays, stability settlement windows, model enforcement, and CSV export.

## Screenshots

| CSV File Queue | Quick Prompts Mode |
| :---: | :---: |
| ![Gemini Multi-Queue CSV UI](assets/preview.png) | ![Gemini Multi-Queue Quick Prompts](assets/preview-quick-prompts.png) |

## Features

- **Per-Tab Independent Workspaces** — Control multiple open `gemini.google.com` tabs independently, with **Start All** / **Stop All** controls and an active-runs strip.
- **CSV File Import & Quick Prompts** — Drag-and-drop CSV files with configurable prompt/response columns, start row, and skip-filled-rows toggle; or paste quick prompts directly with optional dash-separator splitting.
- **Multiple & Repeat Queues** — Stack multiple CSV or text queues per tab and set repeat counts per queue.
- **Service-Worker Polling Engine** — Driven from `background.js` so active runs stay immune to 5-minute background tab timer throttling, keeps tabs non-discardable, and requests system keep-awake (`power` permission) during runs.
- **Post-Output Delay & Stability Window** — Waits for Gemini's response to settle (configurable settle seconds) before starting the post-output delay countdown and advancing to the next prompt.
- **Model Detection & Enforcement** — Detects available Gemini models (`Fast`, `Thinking`, `Pro`, `2.5 Flash`, `2.5 Pro`, or custom) and verifies the target model before sending each prompt.
- **Live Controls & Logs** — Pause, resume, or stop individual tabs; persists session state and per-tab logs (up to 200 entries) in `chrome.storage.local`.
- **CSV Export** — Auto-download results after each run or export all completed runs at once.

## Permissions

Declared in [`manifest.json`](manifest.json):
- `tabs`, `scripting`, `storage`, `alarms`, `power`
- Host permission limited strictly to `https://gemini.google.com/*`

## Install (Developer Mode)

1. Open `chrome://extensions`, `brave://extensions`, or `edge://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this repository folder.
4. Pin **Gemini Multi-Queue** to your browser toolbar.

## Usage

1. Open one or more conversations on [gemini.google.com](https://gemini.google.com/) and sign in.
2. Click the extension icon and pick the target tab in the top tab strip.
3. Choose **CSV File** (drop a CSV, map prompt/response columns, optionally skip filled rows) or **Quick Prompts** (enter prompts separated by lines or `---`), then click **Add Queue**.
4. Configure **Model**, **Post-Output Delay (s)**, **Settle Time (s)**, and **Auto-Download CSV** / **Auto-Focus Tab**.
5. Click **Start** (or **Start All** for multiple tabs). Use **Pause**, **Resume**, or **Stop** at any time; completed CSV outputs appear in the Results panel.

## Project Files

- `manifest.json` — Manifest V3 extension definition (`v1.0.0`)
- `popup.html` / `popup.css` / `popup.js` — Multi-tab queue workspace popup UI
- `background.js` — Service worker queue runner, state persistence, and tab keep-awake
- `icons/` — Extension icons (`16`, `48`, `128`)
- `assets/` — Popup UI preview screenshots

## License

MIT — see [LICENSE](LICENSE).
