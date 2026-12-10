# ChronicleAI — YouTube Playlist Summarizer, Slide Extractor & Study Notes Workbench

ChronicleAI is a full-stack YouTube & local video knowledge workbench. It turns any public YouTube **playlist or single video** into structured summaries and a cohesive **Master Blog**, extracts presentation slides with **OCR**, **visual cropping**, **manual frame capture**, and **PowerPoint/ZIP export**, and includes a persistent **Markdown Study Notes** workspace—both inside the main queue and in a standalone **Slide & Note Studio** mode.

---

## Key Features

### 1. Playlist / Single-Video & Master Blog Mode
- **Multi-Tier YouTube Extraction (Playlists & Single Videos)**:
  - Accepts **any YouTube Playlist URL/ID** OR **Single Video URL/ID** (`watch?v=...`, `youtu.be/...`, `shorts/...`, `live/...`, or 11-character ID), populating the sidebar queue with identical controls and sub-tabs whether 1 video or 100 are loaded (plus a 1-click **"Just this video" / "Load full playlist"** toggle when a URL contains both `v=` and `list=`).
  - Uses YouTube Data API v3 (`YOUTUBE_API_KEY`) when configured, with automatic HTML/Innertube/oEmbed web-scraping fallback (`GET /api/playlist/:playlistId` and `GET /api/video/:videoId`).
  - 5-tier transcript extractor (YouTube Innertube, Watch-page player JSON, `youtube-transcript`, `youtube-captions-scraper`, plus chunked Gemini multimodal YouTube URL transcription fallback when captions are disabled or blocked).
- **Persistent Workspace & Background Synthesis Recovery**:
  - Continuously auto-saves loaded videos/playlists, selections, extracted transcripts, completed summaries, Master Blogs, per-video/blog prompts, IDE `.txt` bundles, settings, and personal study notes to browser **IndexedDB + `localStorage`**.
  - Runs synthesis and transcript extraction in persistent backend background jobs (`/api/jobs/run`, `/api/jobs/:jobId`), so if your browser tab reloads or gets discarded by Chrome Memory Saver while you work on other apps, returning automatically restores everything and reconnects live to any running job.
- **Dynamic 2-Panel Workbench**:
  - **Left Sidebar**: Playlist queue, Select All / Select None checkboxes, live transcript/summary/slide/note status tags, per-video activity cues/errors, and the dynamic **Master Blog** launch box.
  - **Main Reader**: Per-video tabs for **Summary**, **Transcript**, **Slides & OCR**, **Notes**, and **Video Details & Chapters**.
- **Flexible Synthesis Modes & Prompts**:
  - **Summarize Only** or **Summaries + Master Blog** mode.
  - **Cumulative Rewrite (Per Video)** or **Single-Pass Synthesis (Low Token)**.
  - Editable **General Video Prompt**, **Per-Video Custom Prompt**, **Settings Master Blog Prompt**, and **Optional Custom Master Blog Prompt**.
- **Dynamic Multi-Provider AI & Model Switching**:
  - Live header model switcher + dynamic model discovery (`GET /api/ai/config`, `POST /api/ai/discover-models`) supporting **Google Gemini / AI Studio**, **OpenAI / OpenAI-compatible** endpoints (OpenRouter, Groq, LM Studio, and auto-detected local **Ollama**), **Anthropic Claude**, **Local IDE CLIs** (auto-detected `agy` Antigravity CLI, `codex`, `claude`, `gemini` CLIs), and custom model ID overrides.
  - Supports both server `.env` secrets and optional browser-local runtime API keys / custom Base URLs in **Settings**.
- **Zero-Token IDE Chat Assistant Mode**:
  - Extract transcripts/metadata with zero API calls and **Download Prompt 1 (.txt)** / **Download Prompt 2 (.txt)** (or copy to clipboard) to attach directly in **Google AI Studio**, **Codex**, **Antigravity**, **ChatGPT**, or **Claude**, then paste results back to render & export Markdown.

### 2. Slide Extractor, OCR & Study Notes (Integrated + Standalone Studio)
Powered by the slide extraction pipeline from [`youtube-slide-extractor`](https://github.com/amansingh2116/youtube-slide-extractor), available both inside every playlist video's **Slides & OCR** / **Notes** tabs and in the dedicated **Slide & Note Studio** mode:
- **Two Input Modes (Studio Queue up to 5 videos)**: Load one or more **YouTube URLs** (downloaded via `yt-dlp`) or upload **local video files** (`.mp4`, `.mov`, `.mkv`, `.avi`, `.webm`), or import videos straight from your loaded playlist.
- **Visual Crop & Time Range Selection**:
  - Scrub through any timestamp on a live preview frame.
  - Drag dual-handle **Horizontal** and **Vertical** crop sliders with a real-time dual-canvas preview (`Preview frame with crop box` + `Frame used for slide detection and OCR`) to remove toolbars, taskbars, borders, or presenter cameras.
  - Drag the dual-handle **Video time range** bar to process only a selected clip.
- **Automatic & Manual Slide Extraction**:
  - Configurable frame sampling (`Sample every N seconds`, `Max frames to check`, `Max slides to export`) and perceptual hashing (`imagehash.phash`) duplicate removal.
  - **Manual Slide Extractor**: Scrub to any exact timestamp within the selected range, **Add frame to slides**, or **Download frame image (.png)**.
- **Local & Cloud OCR**:
  - **Enhanced Local Tesseract**: Bright-canvas auto-crop (`crop_to_slide_region`), upscaling, `fastNlMeansDenoising`, histogram equalization, and multi-PSM scoring (`--psm 6/4/11`), or **Use generated slide as-is** when manually cropped.
  - **OCR.space Cloud**: Optional cloud OCR with Engine 1/2/3 selection, `auto`/`eng` language, and Table/List mode.
  - Run or re-run OCR on any individual slide in the gallery and copy recognized text.
- **Study Notes & Multi-Format Export**:
  - Auto-saved Markdown **Video Study Notes** with Edit / Split / Preview modes, `+ Timestamp`, `+ Insert Slide & OCR`, `+ All Slides OCR`, and `+ Insert AI Summary` quick-insert tools, plus per-slide notes.
  - Export **PowerPoint (`.pptx`)** (numbered slides, images, OCR text, and speaker notes), **ZIP** (`slide_XXX.png`, `slide_XXX_ocr.txt`, `slide_XXX_note.md`, `notes.md`), individual **PNGs**, **Notes `.md`**, and **Full Study Pack `.md`**.

See [`docs/SLIDE_STUDIO_GUIDE.md`](docs/SLIDE_STUDIO_GUIDE.md) for the complete Slide Extractor & Note Studio usage guide.

---

## Project Structure

```text
├── server.ts                        # Express server, YouTube playlist/video/transcript & AI routes, Vite/static hosting
├── server/
│   ├── aiProviders.ts               # Dynamic AI model discovery, API providers & Local IDE CLI runners (agy, codex, claude, gemini)
│   ├── slidesRoutes.ts              # /api/slides/* REST endpoints, streaming upload, task queue & exports
│   └── synthJobs.ts                 # /api/jobs/* persistent background synthesis & transcript job runner
├── scripts/
│   └── slide_engine.py              # Python OpenCV, imagehash, Tesseract/OCR.space, yt-dlp & python-pptx worker
├── src/
│   ├── App.tsx                      # Main workbench, Playlist/Single-Video & Blog mode, mode switcher & recovery
│   ├── aiClient.ts                  # Client helpers for summarization, Master Blog, background jobs & IDE prompt builders
│   ├── slidesClient.ts              # Typed client for /api/slides/* APIs and task polling
│   ├── workspaceStorage.ts          # IndexedDB + localStorage persistence for full session restoration across reloads
│   ├── types.ts                     # Shared TypeScript interfaces
│   ├── index.css                    # Tailwind theme, Markdown styling & dual-range slider styles
│   └── components/
│       ├── DualRangeSlider.tsx      # Two-handle range bar for crop bounds and video time range
│       ├── SlidesStudioMode.tsx     # Standalone 5-video YouTube/local queue & studio workspace
│       ├── VideoNotesPanel.tsx      # Markdown study notes editor/preview & Study Pack exporter
│       └── VideoSlidesWorkbench.tsx # Visual crop, time range, manual capture, OCR & slide gallery
├── docs/
│   └── SLIDE_STUDIO_GUIDE.md        # Detailed guide for Slide & Note Studio, crop, OCR & exports
├── Dockerfile                       # Container image including Node.js, Python 3, FFmpeg, and Tesseract
├── requirements.txt                 # Python dependencies for Slide & OCR Engine
├── package.json                     # Node.js dependencies and build scripts
└── .env.example                     # Optional server-side API keys & configuration
```

---

## Security & Privacy Model

- Server-side API keys (`GEMINI_API_KEY`, `YOUTUBE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OCR_SPACE_API_KEY`) live strictly in `.env` or host environment variables and are never sent to the browser.
- Optionally, you may enter **runtime API keys** or custom **OpenAI-compatible Base URLs** inside **Settings -> API Keys & Custom Endpoints**; these are stored only in your own browser (`localStorage`), forwarded per-request to your local Express backend, and never written to disk on the server.
- Local IDE / Agent CLIs (`agy`, `codex`, `claude`, `gemini`) run non-interactively using your own existing local IDE/CLI logins.
- User settings, loaded queues, video selections, transcripts, summaries, prompts, personal study notes, and slide preferences live per-browser in IndexedDB / `localStorage`.
- Temporary downloaded/uploaded videos, extracted slides, and sanitized background synthesis job snapshots are stored in the OS temp directory (`SLIDES_CACHE_DIR`, defaulting to `<tmpdir>/chronicle-ai-slides`).

---

## 1. Run Locally

### Prerequisites

- **Node.js 20+** and `npm`
- **For Slide Extractor & OCR features** *(optional if you only use Playlist Summaries)*:
  - **Python 3.10+** and `pip`
  - **FFmpeg** on `PATH` (used by `yt-dlp` and OpenCV)
  - **Tesseract OCR** for local offline OCR (on Windows: `C:\Program Files\Tesseract-OCR\tesseract.exe` or on `PATH`; on macOS: `brew install tesseract`; on Ubuntu/Debian: `sudo apt install tesseract-ocr`)

### Setup

```bash
git clone https://github.com/amansingh2116/youtube-summary-notes.git
cd youtube-summary-notes
npm install
pip install -r requirements.txt
cp .env.example .env
```

Edit `.env` and add any optional server-side keys, or configure runtime keys / local CLIs directly in the app:

- **Local IDE / Agent CLIs (No API key needed)**: ChronicleAI auto-detects installed & signed-in local CLI tools on `PATH` and exposes their live models in the top header dropdown:
  - **Antigravity CLI (`agy`)** — Uses your signed-in Antigravity IDE session (`agy --output-format stream-json`).
  - **OpenAI Codex CLI (`codex`)** — Reads locally cached Codex models from `~/.codex/models_cache.json` and executes non-interactively via `codex exec`.
  - **Claude Code CLI (`claude`)** — Invokes `claude -p` (requires active Claude Code / configured API gateway access).
  - **Gemini CLI (`gemini`)** — Enabled once signed in (`gemini` login or `GEMINI_API_KEY`).
- `GEMINI_API_KEY` — Enables built-in Google Gemini / AI Studio dynamic model discovery (`POST /api/ai/discover-models`) and Gemini YouTube transcription fallback.
- `YOUTUBE_API_KEY` — Recommended for full playlist metadata, durations, chapters, and tags (falls back to HTML extraction if left blank).
- `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `ANTHROPIC_API_KEY` — Optional for OpenAI, OpenRouter, Groq, LM Studio, local **Ollama** (auto-detected on `127.0.0.1:11434`), or Anthropic models.
- `OCR_SPACE_API_KEY` — Optional for OCR.space cloud OCR (can also be entered in the UI or left blank for the demo key).
- Leave all keys blank if you want to use **Local IDE CLIs**, extract transcripts/slides/notes, or use **IDE Chat Assistant (Zero-Token Mode)** with downloadable `.txt` prompt files.

### Development Mode

```bash
npm run dev
```

Open `http://localhost:3000`.

### Local Production Build

```bash
npm run build
npm start
```

---

## 2. Deploy Online

ChronicleAI builds into a single full-stack Node.js server (`dist/server.cjs`) serving both the compiled Vite React frontend (`dist/`) and `/api/*` endpoints on `0.0.0.0:$PORT`.

1. **Build Command**: `npm install && npm run build`
2. **Start Command**: `npm start`
3. **Environment Variables**: `NODE_ENV=production`, `GEMINI_API_KEY`, `YOUTUBE_API_KEY`, and optional `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OCR_SPACE_API_KEY`.
4. **Health Check**: `GET /api/health` (and `GET /api/slides/capabilities` for Python/OCR status).

---

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Starts Express + Vite dev middleware on `http://localhost:3000` |
| `npm run build` | Builds frontend (`dist/`) and bundles server (`dist/server.cjs`) |
| `npm start` | Starts the compiled production server on `0.0.0.0:${PORT:-3000}` |
| `npm run lint` | Runs TypeScript type checking (`tsc --noEmit`) |
| `npm run clean` | Removes build artifacts (`dist/`) |

---

## Future Roadmap

Planned enhancements for upcoming releases:

- **AI Audio-to-Transcript for Uncaptioned & Local Videos**: Automatic speech-to-text transcription (e.g., Whisper / local STT / Gemini audio) for YouTube videos without subtitles and uploaded local video files in **Slide & Note Studio**.
- **Live Captions, Save, Translate & AI Synthesis with Multi-Tier Fallback**: Real-time caption capture/streaming, multi-language translation, and saving of transcripts/notes backed by cascading fallback layers:
  1. **Backend / API Caption Tier** (YouTube captions & metadata extractors).
  2. **Audio Tier** (audio-track extraction & AI speech recognition when captions are missing).
  3. **Visual / OCR Tier** (periodic frame capture & OCR text synthesis when narration alone misses on-screen slides, code, or diagrams).
