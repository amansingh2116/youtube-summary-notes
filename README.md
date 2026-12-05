# ChronicleAI — YouTube Playlist to Summaries & Master Blog Workbench

ChronicleAI turns any public YouTube playlist into structured, concise yet complete per-video research summaries and a **Master Blog** built by cumulatively collecting, rearranging, and rewriting concepts across every selected video.

## Key Features

- **Multi-Tier YouTube Extraction**:
  - Uses YouTube Data API v3 (`YOUTUBE_API_KEY`) when configured, with automatic web-scraping fallback if omitted.
  - 5-tier transcript extractor (YouTube Innertube, Watch-page player JSON, `youtube-transcript`, `youtube-captions-scraper`, plus chunked Gemini multimodal YouTube URL transcription fallback when captions are disabled or blocked).
- **Dynamic 2-Panel Workbench**:
  - **Left Sidebar**: Playlist queue, Select All / Select None checkboxes, live transcript & summary status tags, per-video activity cues/errors, and the dynamic **Master Blog** launch box.
  - **Main Reader**: Read, scroll, copy, and download `.md` summaries, inspect timestamped transcripts, view video chapters/metadata, and review/confirm selected videos before generating or updating the Master Blog.
- **Flexible Synthesis Modes & Prompts**:
  - Default **Summarize Only** or **Summaries + Master Blog** mode.
  - **Cumulative Rewrite (Per Video)** (merges, rearranges, and rewrites as each video passes) or **Single-Pass Synthesis (Low Token)**.
  - Editable **General Video Prompt**, **Per-Video Custom Prompt**, **Settings Master Blog Prompt**, and **Optional Custom Master Blog Prompt** applied in real time.
- **Zero-Token IDE Chat Assistant Mode**:
  - Even without any AI API key configured, extract transcripts/metadata and copy structured prompts for **Google AI Studio**, **Codex**, **Antigravity**, **ChatGPT**, or **Claude**, then paste the output back to render & export Markdown.

---

## Architecture & Security Model

- All external API keys (`GEMINI_API_KEY`, `YOUTUBE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) live **strictly on the Express backend** (`server.ts`) via `.env` or host environment secrets—no keys are ever stored in or transmitted from browser code.
- User settings, selections, transcripts, summaries, and generated blogs live per-browser in client memory/`localStorage`, so multiple public online users can use the hosted app concurrently without colliding.
- Includes `/api/health`, strict YouTube ID validation, per-IP rate limiting on metadata and AI endpoints, and safe HTTP headers.

---

## 1. Run Locally from GitHub

### Prerequisites

- **Node.js 20+** and `npm`

### Setup

```bash
git clone <your-github-repo-url>
cd <repo-folder>
npm install
cp .env.example .env
```

Edit `.env` and add your server-side keys (all optional depending on mode):

- `GEMINI_API_KEY` — Enables built-in Gemini models (`gemini-4-hydrogen`, `gemini-3.1-flash-lite`) and Gemini YouTube transcription fallback.
- `YOUTUBE_API_KEY` — Recommended for full playlist metadata, durations, chapters, and tags (falls back to HTML extraction if left blank).
- `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` — Optional if you want to select GPT-4o or Claude models in **Settings**.
- Leave AI keys blank if you want to extract transcripts/metadata and run **IDE Chat Assistant (Zero-Token Mode)**.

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

## 2. Deploy Online (Public Multi-User Hosting)

ChronicleAI builds into a single full-stack Node.js server (`dist/server.cjs`) serving both the compiled Vite React frontend (`dist/`) and `/api/*` endpoints on `0.0.0.0:$PORT`.

### Option A: PaaS (Render, Railway, Fly.io, Heroku)

1. Connect your GitHub repository.
2. Set:
   - **Build Command**: `npm install && npm run build`
   - **Start Command**: `npm start`
3. Add Environment Variables in your host dashboard:
   - `NODE_ENV=production`
   - `GEMINI_API_KEY=...`
   - `YOUTUBE_API_KEY=...` *(recommended for cloud IPs)*
   - Optional: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`
4. Health check path: `/api/health`

> **Tip for Cloud Hosting**: Datacenter IPs are sometimes rate-limited by YouTube's unauthenticated caption endpoints. Setting both `YOUTUBE_API_KEY` and `GEMINI_API_KEY` enables full YouTube Data API v3 metadata and Gemini multimodal URL transcription fallback so online users succeed even on restricted videos.

### Option B: Docker / Google Cloud Run

```bash
docker build -t chronicle-ai .
docker run -p 3000:3000 \
  -e GEMINI_API_KEY="your_key" \
  -e YOUTUBE_API_KEY="your_key" \
  chronicle-ai
```

---

## Roadmap

- **Visual Slide & Frame Notes Integration**: Upcoming plans include merging features from the [`youtube-slide-extractor`](https://github.com/Adityakeshav/youtube-slide-extractor) fork into ChronicleAI—combining automated slide/keyframe capture with transcript summaries and cumulative Master Blog synthesis to make this a complete end-to-end video notes taker.

---

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Starts Express + Vite dev middleware on `http://localhost:3000` |
| `npm run build` | Builds frontend (`dist/`) and bundles server (`dist/server.cjs`) |
| `npm start` | Starts the compiled production server on `0.0.0.0:${PORT:-3000}` |
| `npm run lint` | Runs TypeScript type checking (`tsc --noEmit`) |
| `npm run clean` | Removes build artifacts (`dist/`) |
