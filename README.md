# ChronicleAI — YouTube Playlist Summarizer, Slide Extractor & Study Notes Workbench

ChronicleAI is a full-stack YouTube & local video knowledge workbench. It turns any public YouTube playlist into structured per-video summaries and a cohesive **Master Blog**, extracts presentation slides with **OCR**, **visual cropping**, **manual frame capture**, and **PowerPoint/ZIP export**, and includes a persistent **Markdown Study Notes** workspace—both per playlist video and in a standalone **Slide & Note Studio** mode.

---

## Key Features

### 1. Playlist & Master Blog Mode
- **Multi-Tier YouTube Extraction**:
  - Uses YouTube Data API v3 (`YOUTUBE_API_KEY`) when configured, with automatic HTML web-scraping fallback (supporting both `lockupViewModel` and legacy `playlistVideoRenderer` playlist layouts).
  - 5-tier transcript extractor (YouTube Innertube, Watch-page player JSON, `youtube-transcript`, `youtube-captions-scraper`, plus chunked Gemini multimodal YouTube URL transcription fallback when captions are disabled or blocked).
- **Dynamic 2-Panel Workbench**:
  - **Left Sidebar**: Playlist queue, Select All / Select None checkboxes, live transcript/summary/slide/note status tags, per-video activity cues/errors, and the dynamic **Master Blog** launch box.
  - **Main Reader**: Per-video tabs for **Summary**, **Transcript**, **Slides & OCR**, **Notes**, and **Video Details & Chapters**.
- **Flexible Synthesis Modes & Prompts**:
  - **Summarize Only** or **Summaries + Master Blog** mode.
  - **Cumulative Rewrite (Per Video)** or **Single-Pass Synthesis (Low Token)**.
  - Editable **General Video Prompt**, **Per-Video Custom Prompt**, **Settings Master Blog Prompt**, and **Optional Custom Master Blog Prompt**.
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
├── server.ts                        # Express server, YouTube playlist/transcript & AI routes, Vite/static hosting
├── server/
│   └── slidesRoutes.ts              # /api/slides/* REST endpoints, streaming upload, task queue & exports
├── scripts/
│   └── slide_engine.py              # Python OpenCV, imagehash, Tesseract/OCR.space, yt-dlp & python-pptx worker
├── src/
│   ├── App.tsx                      # Main workbench, Playlist & Blog mode, mode switcher & persistent state
│   ├── aiClient.ts                  # Client helpers for summarization, Master Blog & IDE prompt builders
│   ├── slidesClient.ts              # Typed client for /api/slides/* APIs and task polling
│   ├── types.ts                     # Shared TypeScript interfaces
│   ├── index.css                    # Tailwind theme, Markdown styling & dual-range slider styles
│   └── components/
│       ├── DualRangeSlider.tsx      # Two-handle range bar for crop bounds and video time range
│       ├── SlidesStudioMode.tsx     # Standalone 5-video YouTube/local queue & studio workspace
│       ├── VideoNotesPanel.tsx      # Markdown study notes editor/preview & Study Pack exporter
│       └── VideoSlidesWorkbench.tsx # Visual crop, time range, manual capture, OCR & slide gallery
├── docs/
│   └── SLIDE_STUDIO_GUIDE.md        # Detailed guide for Slide & Note Studio, crop, OCR & exports
├── requirements.txt                 # Python dependencies for Slide & OCR Engine
├── package.json                     # Node.js dependencies and build scripts
└── .env.example                     # Optional server-side API keys & configuration
```

---

## Security & Privacy Model

- All external API keys (`GEMINI_API_KEY`, `YOUTUBE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OCR_SPACE_API_KEY`) live **strictly on the Express backend** via `.env` or host environment secrets—no keys are ever exposed in browser code.
- User settings, video selections, transcripts, summaries, personal study notes, and slide preferences live per-browser in client memory/`localStorage`.
- Temporary downloaded/uploaded videos and extracted slides are stored in the OS temp directory (`SLIDES_CACHE_DIR`, defaulting to `<tmpdir>/chronicle-ai-slides`).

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

Edit `.env` and add any optional server-side keys:

- `GEMINI_API_KEY` — Enables built-in Gemini models (`gemini-4-hydrogen`, `gemini-3.1-flash-lite`) and Gemini YouTube transcription fallback.
- `YOUTUBE_API_KEY` — Recommended for full playlist metadata, durations, chapters, and tags (falls back to HTML extraction if left blank).
- `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` — Optional if you want to select GPT-4o or Claude models in **Settings**.
- `OCR_SPACE_API_KEY` — Optional for OCR.space cloud OCR (can also be entered in the UI or left blank for the demo key).
- Leave AI keys blank if you want to extract transcripts/slides/notes and run **IDE Chat Assistant (Zero-Token Mode)**.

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
