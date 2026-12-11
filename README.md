# CinemaFlow

CinemaFlow is a free Chrome extension that removes annoying video ads and pop-up tabs on movie websites and adds synchronized subtitles right on top of your video player (including fullscreen).

You can use it completely for free:
- **Ad & pop-up blocking** works right out of the box with no accounts or keys needed.
- **Importing your own subtitle files (`.srt` / `.vtt`)** works for free with no accounts needed.
- **Automatic movie subtitles ("Find & Sync Subtitles")** uses a free OpenSubtitles account (up to 20 free downloads per day) and a free Google Gemini API key to lock subtitles onto the actors' voices.
- **Live AI subtitles ("Generate Subtitles")** uses your free Google Gemini API key to listen to the movie and generate captions when no subtitle file exists.

---

## Step 1: Install Node.js (One-Time Setup)

CinemaFlow runs a small helper app privately on your own computer so your API keys stay safe on your machine. To run it, you just need **Node.js**.

1. Go to **[nodejs.org](https://nodejs.org)**.
2. Download the **LTS** version (the green button) for Windows.
3. Run the installer and click **Next** until it finishes.

---

## Step 2: Download CinemaFlow

1. Open the project page: **[github.com/DeepakRizal/cinemaflow](https://github.com/DeepakRizal/cinemaflow)**
2. Click the green **`<> Code`** button, then click **Download ZIP**.
3. Right-click the downloaded ZIP file and choose **Extract All...** to put the folder somewhere safe (for example, `Documents\cinemaflow`).

---

## Step 3: Get Your Free Keys

### A. Free Google Gemini API Key (For AI Subtitles & Smart Sync)
1. Go to **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)** and sign in with your Google account.
2. Click **Create API key** and copy the key (it starts with `AIza...`).

### B. Free OpenSubtitles Account & Key (For "Find & Sync Subtitles")
*Skip this if you only want ad blocking, live AI subtitles, or importing your own `.srt` files.*

1. Create a free account at **[opensubtitles.com](https://www.opensubtitles.com)** and verify your email.
2. Once logged in, go to **[opensubtitles.com/consumers](https://www.opensubtitles.com/consumers)**.
3. Create a new consumer (you can name it `CinemaFlow`), then copy the **API key** shown next to it.

---

## Step 4: Save Your Keys Locally

1. Open your extracted `cinemaflow` folder.
2. Find the file named `.env.example`, make a copy of it in the same folder, and rename the copy to **`.env`** *(just `.env`, no `.example` or `.txt` at the end)*.
   - **Tip:** If Windows doesn't let you rename it cleanly in File Explorer, right-click inside the folder, click **Open in Terminal**, and run:
     ```powershell
     Copy-Item .env.example .env
     ```
3. Open `.env` in **Notepad** and fill in your keys:
   ```env
   GEMINI_API_KEY=paste_your_google_gemini_key_here

   OPENSUBTITLES_API_KEY=paste_your_opensubtitles_api_key_here
   OPENSUBTITLES_USERNAME=your_opensubtitles_username
   OPENSUBTITLES_PASSWORD=your_opensubtitles_password
   ```
4. Save the file (`Ctrl+S`) and close Notepad. Leave the rest of the file as it is.

*(Your keys never leave your computer except when talking directly to Google Gemini / OpenSubtitles. Nobody else can see them.)*

---

## Step 5: Build the Extension

Right-click an empty space inside your `cinemaflow` folder, click **Open in Terminal** (or PowerShell), and run these two commands one after the other:

```powershell
npm install
npm run build
```

Wait a minute until both finish with no red errors. This builds the Chrome extension inside `apps\extension\dist`.

---

## Step 6: Add CinemaFlow to Chrome

1. Open Google Chrome and go to **`chrome://extensions`** (type it in the address bar and press Enter).
2. Turn on **Developer mode** using the switch in the top-right corner.
3. Click **Load unpacked** in the top-left corner.
4. Browse to your `cinemaflow` folder and select the **`apps\extension\dist`** folder inside it.
5. Click the puzzle icon next to Chrome's address bar and **Pin** CinemaFlow so it stays visible.

---

## Step 7: Turn On One-Click Start (Recommended)

So you don't have to open a terminal every time you watch a movie, connect Chrome to the local helper once:

1. Look at the CinemaFlow card on `chrome://extensions` and copy its **ID** (the 32 random letters, like `abcdefghijklmnopabcdefghijklmnop`).
2. In your `cinemaflow` Terminal/PowerShell window, run this command (replace `YOUR_ID` with the 32-letter ID you copied):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\install-native-host.ps1 -ExtensionId YOUR_ID
   ```
3. Now you can click **Start** directly inside the CinemaFlow extension popup whenever you want subtitles.

*(If you ever prefer to start it manually instead, just run `powershell -ExecutionPolicy Bypass -File .\scripts\start-server.ps1` in the folder before watching.)*

---

## How to Use CinemaFlow

1. **Open any movie or video page** and refresh it once (`F5`) after installing.
2. **Ad & Pop-up Blocking**
   - Ads and tracking scripts are blocked automatically.
   - If clicking the video opens annoying extra ad tabs, click the CinemaFlow icon and turn on **Strict** mode for that website.
   - If a website stops working properly, click **Pause site** to temporarily allow ads only on that site.
3. **Subtitles**
   - Press **Play** on your movie, then open CinemaFlow:
   - Click **Find & Sync Subtitles** to automatically find subtitles in your language and sync them to the voices (keep the video playing for ~15 seconds so CinemaFlow can verify exact lip sync).
   - If no subtitle file exists or you prefer live captions, click **Generate Subtitles**.
   - Or click **Import Subtitle File** to load an `.srt` or `.vtt` file from your computer.
4. **Customize Looks & Shortcuts**
   - Use `+` / `-` in the popup to resize subtitles on the spot, or click **Settings & Appearance** to adjust colors, background opacity, vertical height, and translation language—even while watching in fullscreen.
   - Handy keyboard shortcuts:
     - `Alt + Shift + S` — Start or stop subtitles
     - `Alt + Shift + V` — Show or hide subtitles
     - `Alt + Shift + Up / Down` — Make subtitle text bigger or smaller

---

## Quick Troubleshooting

- **Subtitles say "Subtitle engine: Stopped"**: Click **Start** next to it inside the popup (make sure you finished Step 7, or run `.\scripts\start-server.ps1`).
- **"No suitable subtitles found"**: Some sites use generic player titles. Type the movie name in the search box shown in the popup and click **Search**, or click **Generate Subtitles** instead.
- **Timing looks slightly off right at first**: Make sure the movie is **playing** (not paused) for ~15 seconds, or click **Verify Sync** while someone is talking so CinemaFlow locks onto the dialogue.
- **No audio captured for AI subtitles**: Make sure the movie tab isn't muted and isn't a browser page like `chrome://settings`.
