# CinemaFlow — Personal Ad Blocker & AI Subtitle Generator

CinemaFlow is a Chrome Manifest V3 extension paired with a local Node.js backend that:

1. **Blocks ads, trackers, and ad pop-ups** using Chrome's `declarativeNetRequest` API (with EasyList & EasyPrivacy rulesets) and safe Shadow-DOM-aware cosmetic filtering.
2. **Generates near-real-time AI subtitles** for movies and videos directly over the player using Chrome `tabCapture`, an offscreen `AudioWorklet` PCM16 resampler, a loopback-only Fastify WebSocket server (`127.0.0.1:47831`), and the Google Gen AI SDK (`@google/genai`).

---

## Architecture

- **Ad Blocker (Independent)**:
  `Browser network requests -> Chrome declarativeNetRequest static & dynamic rules -> Allow or Block`
  plus targeted `MutationObserver` cosmetic filtering that protects `<video>` players and navigation.
- **AI Subtitles (Independent)**:
  `Browser Tab Audio -> MV3 Offscreen Document -> AudioWorklet (mono 16 kHz PCM16 + speaker passthrough) -> Authenticated Loopback WebSocket -> Local Fastify Server -> Google Gemini Live / Fallback Model -> Subtitle Sync Engine -> Shadow DOM Video Overlay`
- Both systems are completely decoupled: a Gemini outage never disables ad blocking, and disabling ad blocking never interrupts subtitles.
- Closing the extension popup does **not** interrupt active audio capture or subtitle generation.

---

## Prerequisites

- **Windows 11** (or macOS/Linux)
- **Node.js 20+** (tested with Node 24) and **npm 10+**
- **Google Chrome** (supports Manifest V3 `tabCapture.getMediaStreamId` in offscreen documents, Chrome 116+)
- A **Google Gemini API key** from Google AI Studio

---

## 1. Obtain a Gemini API Key

1. Visit [Google AI Studio](https://aistudio.google.com/apikey).
2. Sign in with your Google account and click **Create API key**.
3. Copy the generated key (`AIza...`). Keep it strictly private.

---

## 2. Configure Environment Variables

Copy `.env.example` to `.env` in the repository root:

```powershell
Copy-Item .env.example .env
```

Edit `.env` and paste your Gemini key (and optional OpenSubtitles credentials for automatic **Find & Sync Subtitles**):

```env
GEMINI_API_KEY=your_google_ai_studio_api_key_here
GEMINI_TRANSCRIPTION_MODEL=gemini-3.5-transcribe-live
GEMINI_FALLBACK_TRANSCRIPTION_MODEL=gemini-2.5-flash
GEMINI_TRANSLATION_MODEL=gemini-2.5-flash

# Optional: OpenSubtitles REST API v1 (https://www.opensubtitles.com/consumers)
OPENSUBTITLES_API_KEY=your_opensubtitles_api_key
OPENSUBTITLES_USERNAME=your_opensubtitles_username
OPENSUBTITLES_PASSWORD=your_opensubtitles_password
OPENSUBTITLES_USER_AGENT=CinemaFlow v1.0.0

HOST=127.0.0.1
PORT=47831
```

> **Security note:** `GEMINI_API_KEY` and OpenSubtitles credentials are read exclusively by the local Node.js backend. They are never bundled into the Chrome extension, stored in `chrome.storage`, or sent to websites.

---

## 3. Install & Build

```powershell
npm install
npm run build:rules
npm run build
```

For active development (runs the local backend and extension Vite watcher together):

```powershell
npm run dev
```

---

## 4. Start the Local Backend

In a terminal at the repository root:

```powershell
npm run start -w apps/server
```

Or use the provided Windows convenience script (manual launch only, no auto-startup is installed):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-server.ps1
```

When running, the server binds strictly to `http://127.0.0.1:47831` and creates a local pairing token at `.cinemaflow-token`.

---

## 5. Install the Chrome Extension (Load Unpacked)

1. Open Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked**.
4. Select the generated directory:
   `d:\new-projects\ad-blocker\apps\extension\dist`
5. Pin **CinemaFlow** to your Chrome toolbar.

---

## 6. Using CinemaFlow

### Ad Blocking

- Ad and tracker blocking are active immediately after loading the extension via bundled EasyList & EasyPrivacy rulesets.
- Click the CinemaFlow toolbar icon to toggle **Ad protection**, **Tracker protection**, or **Pop-up protection**, or click **Pause site** to allowlist the current website if a page breaks.
- To update filter lists from upstream `easylist.to`, open **Settings → Filter lists → Update filter lists**. Invalid or HTML error responses are rejected without touching existing rules.

### Generating AI Subtitles

1. Open a movie or video website and start playing the video.
2. Click the CinemaFlow toolbar icon and click **Generate Subtitles**.
3. On first use, review and accept the **Audio Processing Notice** (explaining that tab audio is transmitted via `127.0.0.1` to Google Gemini; raw audio is never stored).
4. Subtitles appear directly over the video player (including fullscreen). Movie audio continues playing normally.
5. You can close the popup—subtitles keep running until you click **Stop subtitles**, close the tab, or press `Alt+Shift+S`.

### Keyboard Shortcuts

Default shortcuts (customizable at `chrome://extensions/shortcuts`):

- `Alt+Shift+S` — Start or stop AI subtitles
- `Alt+Shift+Up` — Increase subtitle size
- `Alt+Shift+Down` — Decrease subtitle size
- `Alt+Shift+V` — Toggle subtitle overlay visibility

---

## 7. Usage Limits & Cost Control

Open **Settings → Usage & costs** to configure:

- **Maximum session duration (minutes)**
- **Estimated daily spending limit (USD)**
- **Estimated monthly spending limit (USD)**
- **Warning threshold (%)**

> Note: Displayed dollar figures are local estimates based on published Gemini Developer API rates (approx. `$0.009/min` blended for `gemini-3.5-transcribe-live`) and are not guaranteed billing caps at Google's infrastructure level.

---

## 8. Running Tests, Typecheck, and Lint

```powershell
npm run typecheck
npm run lint
npm run test
npm run test:e2e
```

To run the opt-in live Gemini API check (requires a valid `GEMINI_API_KEY` in `.env` and incurs standard API usage):

```powershell
$env:RUN_LIVE_GEMINI_TESTS="1"; npm run test
```

---

## 9. Troubleshooting

- **Backend unavailable:** Confirm `npm run start -w apps/server` is running and listening on `127.0.0.1:47831`.
- **Pairing failed:** Click **Pair** in the popup or open **Settings → Advanced settings** and paste the token from `.cinemaflow-token`.
- **API key invalid / model unavailable:** Verify `GEMINI_API_KEY` and `GEMINI_TRANSCRIPTION_MODEL` in `.env`. If your project lacks access to `gemini-3.5-transcribe-live`, CinemaFlow falls back to `GEMINI_FALLBACK_TRANSCRIPTION_MODEL` (`gemini-2.5-flash`) in chunked mode.
- **No audio captured:** Ensure the tab is actively playing unmuted audio and is an `http://` or `https://` page (`chrome://` pages cannot be captured).

---

## 10. Safe Removal

1. Stop any running local server process (`Ctrl+C`).
2. Open `chrome://extensions` and click **Remove** on CinemaFlow.
3. Delete the repository folder (including `.env`, `.cinemaflow-token`, and `apps/server/data/`).

---

## Attribution

Default network and cosmetic rules are compatible with **EasyList** and **EasyPrivacy** ([https://easylist.to](https://easylist.to)), dual-licensed under the GNU General Public License v3.0 and Creative Commons Attribution-ShareAlike 3.0 Unported.

