# Slide Extractor & Study Notes Guide

ChronicleAI integrates the full `youtube-slide-extractor` workflow in two places:

1. **Inside any Playlist Video**: Open a video in **Playlist & Blog** mode and switch to the **Slides & OCR** or **Notes** tab.
2. **Standalone Studio Mode**: Click **Slide & Note Studio** in the top header to work with any YouTube URL(s) or local video file(s) without loading a playlist.

---

## Input Modes & 5-Video Studio Queue

In **Slide & Note Studio**, you can load up to **5 videos** at once:

- **YouTube URL**: Paste one or more complete YouTube URLs (one per line) or pick a video from your currently loaded playlist, then click **Download YouTube video(s)**.
- **Local video upload**: Select one or more `.mp4`, `.mov`, `.mkv`, `.avi`, or `.webm` files and click **Load uploaded video(s)**.
- **Loaded Videos**: Switch between loaded videos in the queue or click **Remove selected video** to free a slot. Each video keeps its own independent processing, crop, time range, OCR, and note settings.

---

## Processing & OCR Settings

- **Sample every N seconds** (`5`–`60`, default `30`): Controls how frequently frames are sampled. Lower values catch rapid slide changes; higher values (`30`–`45`s) run faster on long lectures.
- **Max frames to check** (`25`–`500`, default `120`): Upper limit on sampled frames inspected per run.
- **Max slides to export** (`25`–`300`, default `75`): Caps unique slides kept for OCR and export.
- **Run OCR during processing**: When enabled, OCR runs automatically on every unique slide. Disable for faster extraction and run OCR on demand per slide afterward.
- **OCR Method**:
  - **Enhanced local Tesseract**: Runs offline using white-canvas detection, 2–4x upscaling, denoising (`fastNlMeansDenoising`), histogram equalization, and multi-PSM scoring (`--psm 6`, `4`, `11`).
  - **OCR.space cloud**: Sends cropped slide images to OCR.space with selectable Engine (`3` best accuracy, `2` balanced, `1` fastest), language (`auto`/`eng`), Table mode, and optional API key.
- **OCR Crop Behavior**:
  - **Auto-detect slide canvas**: Automatically crops away toolbars, taskbars, and presenter bubbles before OCR.
  - **Use generated slide as-is**: Use this when you already isolated the slide via manual frame cropping or when slides have dark/non-standard backgrounds.

---

## Visual Crop, Time Range & Manual Slide Extractor

- **Preview and capture time**: Scrub to any timestamp to inspect a live frame.
- **Crop frame area before slide detection and OCR**: Enable and drag the **Horizontal crop range** (`left`–`right %`) and **Vertical crop range** (`top`–`bottom %`) handles while watching the live side-by-side preview (`Preview frame with crop box` and `Frame used for slide detection and OCR`).
- **Video time range to extract**: Drag the two handles to restrict sampling, OCR, and export to a specific section of the video.
- **Manual slide extractor**: Expand to scrub with the **Video position** slider, click **Add frame to slides** to capture that exact cropped frame into your gallery (with optional OCR), or click **Download frame image (.png)**.

---

## Slide Gallery, Study Notes & Exports

Each extracted or manually captured slide card provides:
- Slide number, timestamp badge, and `Manual` badge (when captured manually).
- Lightbox zoom view, selection checkbox, single-slide `.png` download, and delete button.
- **Run OCR** / **Re-run OCR** button, expandable OCR text viewer, and **Copy** button.
- Inline **Add Note / Edit Note** for per-slide annotations (included in `.pptx` speaker notes and `.zip` exports).
- **`+` Insert into Video Notes** button to push a slide's timestamp, note, and OCR text into the **Notes** tab.

### Exports
- **Download PowerPoint (`.pptx`)**: Generates a deck with numbered slides, full slide images, OCR text boxes, and speaker notes.
- **Download all / selected slide images (`.zip`)**: Exports `slide_001.png`, `slide_001_ocr.txt`, `slide_001_note.md`, and `notes.md`.
- **Notes `.md` & Full Study Pack `.md`**: Export your Markdown study notes alone or combined with the AI summary and all extracted slides' OCR text.
