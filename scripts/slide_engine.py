import argparse
import base64
import io
import json
import math
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

try:
    import cv2
except Exception:
    cv2 = None

try:
    import numpy as np
except Exception:
    np = None

try:
    from PIL import Image
except Exception:
    Image = None

try:
    import imagehash
except Exception:
    imagehash = None

try:
    import pytesseract
except Exception:
    pytesseract = None

try:
    import yt_dlp as youtube_dl
except Exception:
    youtube_dl = None

try:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.util import Inches, Pt
except Exception:
    Presentation = None
    RGBColor = None
    Inches = None
    Pt = None


TESSERACT_WINDOWS_PATHS = [
    r"C:\Program Files\Tesseract-OCR\tesseract.exe",
    r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
]

for _tess_path in TESSERACT_WINDOWS_PATHS:
    if pytesseract is not None and os.path.exists(_tess_path):
        pytesseract.pytesseract.tesseract_cmd = _tess_path
        break


DEFAULT_OCR_SETTINGS = {
    "method": "local",
    "api_key": "",
    "engine": "3",
    "language": "auto",
    "is_table": False,
    "crop_mode": "auto",
}


def is_tesseract_available():
    if pytesseract is None:
        return False
    if shutil.which("tesseract"):
        return True
    return any(os.path.exists(p) for p in TESSERACT_WINDOWS_PATHS)


def write_progress(progress_file, progress_ratio, message, phase="working"):
    if not progress_file:
        return
    try:
        tmp_path = f"{progress_file}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "progress": max(0.0, min(1.0, float(progress_ratio))),
                    "message": message,
                    "phase": phase,
                    "updatedAt": time.time(),
                },
                f,
            )
        os.replace(tmp_path, progress_file)
    except OSError:
        pass


def format_timestamp(total_seconds):
    total_seconds = max(0, int(round(total_seconds)))
    minutes, seconds = divmod(total_seconds, 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours}:{minutes:02d}:{seconds:02d}"
    return f"{minutes}:{seconds:02d}"


def extract_youtube_video_id(url_or_id):
    raw = (url_or_id or "").strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", raw):
        return raw
    match = re.search(r"(?:v=|youtu\.be/|shorts/|embed/|live/)([A-Za-z0-9_-]{11})", raw)
    return match.group(1) if match else None


def get_video_metadata(cap):
    fps = cap.get(cv2.CAP_PROP_FPS) or 0
    frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    duration_seconds = frame_count / fps if fps > 0 and frame_count > 0 else 0
    return fps, frame_count, duration_seconds, width, height


def get_video_metadata_from_path(video_path):
    if cv2 is None:
        raise RuntimeError("OpenCV (cv2) is not installed.")
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return 0.0, 0, 0.0, 0, 0
    metadata = get_video_metadata(cap)
    cap.release()
    return metadata


def get_video_frame_at_time(video_path, time_seconds):
    if cv2 is None:
        raise RuntimeError("OpenCV (cv2) is not installed.")
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return None

    fps, frame_count, _, _, _ = get_video_metadata(cap)
    cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, float(time_seconds)) * 1000.0)
    ret, frame = cap.read()

    if not ret and fps > 0 and frame_count > 0:
        target_frame = min(int(float(time_seconds) * fps), frame_count - 1)
        cap.set(cv2.CAP_PROP_POS_FRAMES, target_frame)
        ret, frame = cap.read()

    cap.release()
    return frame if ret else None


def apply_frame_crop(frame, crop_settings=None):
    if not crop_settings or not crop_settings.get("enabled"):
        return frame

    height, width = frame.shape[:2]
    left = int(width * float(crop_settings.get("left", 0)) / 100.0)
    right = int(width * float(crop_settings.get("right", 100)) / 100.0)
    top = int(height * float(crop_settings.get("top", 0)) / 100.0)
    bottom = int(height * float(crop_settings.get("bottom", 100)) / 100.0)

    left = max(0, min(left, width - 1))
    right = max(left + 1, min(right, width))
    top = max(0, min(top, height - 1))
    bottom = max(top + 1, min(bottom, height))

    return frame[top:bottom, left:right]


def extract_frames(
    video_path,
    sample_interval_seconds=30,
    max_samples=120,
    start_time_seconds=0,
    end_time_seconds=None,
    frame_crop_settings=None,
    progress_file=None,
):
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError("Could not open the video file. Please try another video.")

    fps, frame_count, duration_seconds, _, _ = get_video_metadata(cap)
    frames = []
    start_time_seconds = max(0.0, float(start_time_seconds or 0.0))

    if end_time_seconds is not None and float(end_time_seconds) > 0:
        end_time_seconds = float(end_time_seconds)
        if duration_seconds > 0:
            end_time_seconds = min(end_time_seconds, duration_seconds)
        if end_time_seconds <= start_time_seconds:
            cap.release()
            raise RuntimeError(
                "The selected video time range is empty. Move the end handle after the start handle."
            )
    else:
        end_time_seconds = duration_seconds if duration_seconds > 0 else None

    if fps <= 0 or frame_count <= 0:
        frame_interval = 150
        frame_id = 0
        write_progress(progress_file, 0.05, "Reading video stream frames...", "sampling")
        while cap.isOpened() and len(frames) < max_samples:
            ret, frame = cap.read()
            if not ret:
                break
            if frame_id % frame_interval == 0:
                est_sec = frame_id / 30.0
                frames.append((est_sec, apply_frame_crop(frame, frame_crop_settings)))
                write_progress(
                    progress_file,
                    min(0.35, 0.05 + 0.30 * (len(frames) / max(max_samples, 1))),
                    f"Sampled {len(frames)} frame(s)...",
                    "sampling",
                )
            frame_id += 1
        cap.release()
        return frames

    selected_duration = max(0.0, (end_time_seconds or duration_seconds) - start_time_seconds)
    sample_count = min(max_samples, max(1, math.ceil(selected_duration / max(sample_interval_seconds, 0.5))))
    if selected_duration <= 0:
        cap.release()
        return []

    for sample_index in range(sample_count):
        target_seconds = start_time_seconds + (sample_index * sample_interval_seconds)
        if end_time_seconds and target_seconds > end_time_seconds:
            break

        target_msec = target_seconds * 1000.0
        target_frame = min(int(target_seconds * fps), frame_count - 1)

        cap.set(cv2.CAP_PROP_POS_MSEC, target_msec)
        ret, frame = cap.read()

        if not ret:
            cap.set(cv2.CAP_PROP_POS_FRAMES, target_frame)
            ret, frame = cap.read()

        if ret:
            frames.append((target_seconds, apply_frame_crop(frame, frame_crop_settings)))

        write_progress(
            progress_file,
            0.05 + 0.35 * ((sample_index + 1) / sample_count),
            f"Sampling frames ({sample_index + 1}/{sample_count}) at {format_timestamp(target_seconds)}...",
            "sampling",
        )

    cap.release()
    return frames


def get_unique_slides(frames_with_ts, hash_difference_threshold=5, progress_file=None):
    hashes = []
    unique_frames = []
    total = max(len(frames_with_ts), 1)

    for idx, (ts_seconds, frame) in enumerate(frames_with_ts):
        pil_image = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
        pil_image.thumbnail((640, 360))
        hash_val = imagehash.phash(pil_image)

        if all(abs(hash_val - h) > hash_difference_threshold for h in hashes):
            unique_frames.append((ts_seconds, frame))
            hashes.append(hash_val)

        write_progress(
            progress_file,
            0.40 + 0.20 * ((idx + 1) / total),
            f"Filtering duplicate slides ({idx + 1}/{total}) — {len(unique_frames)} unique...",
            "deduping",
        )

    return unique_frames


def crop_to_slide_region(pil_image):
    image = np.array(pil_image.convert("RGB"))
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    mask = cv2.inRange(gray, 185, 255)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    image_area = image.shape[0] * image.shape[1]
    best_box = None
    best_area = 0

    for contour in contours:
        x, y, width, height = cv2.boundingRect(contour)
        area = width * height
        if area > best_area and area > image_area * 0.12 and width > image.shape[1] * 0.25:
            best_box = (x, y, width, height)
            best_area = area

    if best_box is None:
        return pil_image.convert("RGB")

    x, y, width, height = best_box
    region_aspect = width / max(height, 1)
    original_aspect = image.shape[1] / max(image.shape[0], 1)

    if original_aspect > 1.6 and region_aspect < 1.45:
        target_aspect = 16 / 9
        target_width = width
        target_height = int(target_width / target_aspect)

        if target_height > height:
            target_height = height
            target_width = int(target_height * target_aspect)

        x = x + max(0, (width - target_width) // 2)
        y = y + max(0, int((height - target_height) * 0.35))
        width = target_width
        height = target_height

    padding = 8
    left = max(0, x - padding)
    top = max(0, y - padding)
    right = min(image.shape[1], x + width + padding)
    bottom = min(image.shape[0], y + height + padding)
    return pil_image.crop((left, top, right, bottom)).convert("RGB")


def get_ocr_source_image(pil_image, ocr_settings=None):
    settings = {**DEFAULT_OCR_SETTINGS, **(ocr_settings or {})}
    if settings.get("crop_mode") == "manual":
        return pil_image.convert("RGB")
    return crop_to_slide_region(pil_image)


def prepare_image_for_ocr(pil_image, ocr_settings=None):
    source_image = get_ocr_source_image(pil_image, ocr_settings)
    image = np.array(source_image)
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)

    scale = max(2.0, min(4.0, 1800 / max(gray.shape[1], 1)))
    gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    gray = cv2.fastNlMeansDenoising(gray, h=10)
    gray = cv2.equalizeHist(gray)

    return Image.fromarray(gray)


def score_ocr_text(text):
    if not text:
        return 0
    readable_chars = sum(char.isalnum() for char in text)
    words = re.findall(r"[A-Za-z0-9][A-Za-z0-9&().,:%/-]*", text)
    long_words = sum(1 for word in words if len(word) >= 3)
    noise_penalty = text.count("|") + text.count("_") + text.count("~")
    return readable_chars + (long_words * 8) - noise_penalty


def run_local_tesseract_ocr(pil_image, ocr_settings=None):
    if not is_tesseract_available():
        return None

    source_image = get_ocr_source_image(pil_image, ocr_settings)
    prepared_image = prepare_image_for_ocr(pil_image, ocr_settings)
    local_variants = [
        prepared_image,
        source_image.convert("L").resize(
            (source_image.width * 2, source_image.height * 2),
            Image.Resampling.LANCZOS,
        ),
    ]
    configs = [
        "--oem 3 --psm 6 -c preserve_interword_spaces=1",
        "--oem 3 --psm 4 -c preserve_interword_spaces=1",
        "--oem 3 --psm 11",
    ]
    results = []

    for variant in local_variants:
        for config in configs:
            try:
                text = pytesseract.image_to_string(variant, config=config).strip()
                results.append(text)
            except pytesseract.TesseractError:
                results.append("")

    return max(results, key=score_ocr_text, default="")


def image_to_base64_payload(pil_image, ocr_settings=None):
    cropped_image = get_ocr_source_image(pil_image, ocr_settings)
    max_width = 2200

    if cropped_image.width > max_width:
        ratio = max_width / cropped_image.width
        cropped_image = cropped_image.resize(
            (max_width, int(cropped_image.height * ratio)),
            Image.Resampling.LANCZOS,
        )

    image_buffer = io.BytesIO()
    cropped_image.convert("RGB").save(image_buffer, format="JPEG", quality=92, optimize=True)
    encoded_image = base64.b64encode(image_buffer.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{encoded_image}"


def run_ocr_space_ocr(pil_image, ocr_settings):
    api_key = ocr_settings.get("api_key") or os.environ.get("OCR_SPACE_API_KEY") or "helloworld"
    engine = str(ocr_settings.get("engine", "3"))
    language = ocr_settings.get("language", "auto")

    data = urllib.parse.urlencode(
        {
            "base64Image": image_to_base64_payload(pil_image, ocr_settings),
            "language": language,
            "OCREngine": engine,
            "scale": "true",
            "detectOrientation": "true",
            "isTable": "true" if ocr_settings.get("is_table") else "false",
            "isOverlayRequired": "false",
            "filetype": "JPG",
        }
    ).encode("utf-8")
    request = urllib.request.Request(
        "https://api.ocr.space/parse/image",
        data=data,
        headers={
            "apikey": api_key,
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        return ""

    parsed_results = payload.get("ParsedResults") or []
    parsed_text = "\n".join(
        result.get("ParsedText", "").strip()
        for result in parsed_results
        if result.get("ParsedText")
    ).strip()
    return parsed_text


def run_ocr_on_image(pil_image, ocr_settings=None):
    settings = {**DEFAULT_OCR_SETTINGS, **(ocr_settings or {})}

    if settings.get("method") == "ocr_space":
        text = run_ocr_space_ocr(pil_image, settings)
        if text:
            return text

    return run_local_tesseract_ocr(pil_image, settings)


def create_ppt(slides, ppt_path, use_ocr=True):
    if Presentation is None:
        raise RuntimeError("python-pptx is not installed.")
    prs = Presentation()

    for idx, slide_item in enumerate(slides, start=1):
        image_path = slide_item["imagePath"]
        if not os.path.exists(image_path):
            continue
        text = slide_item.get("ocrText") or ""
        note_text = slide_item.get("note") or ""
        ts_formatted = slide_item.get("timestampFormatted") or ""

        slide = prs.slides.add_slide(prs.slide_layouts[5])
        number_box = slide.shapes.add_textbox(Inches(0.3), Inches(0.2), Inches(3.2), Inches(0.35))
        number_frame = number_box.text_frame
        number_frame.clear()
        number_paragraph = number_frame.paragraphs[0]
        number_run = number_paragraph.add_run()
        number_run.text = f"Slide {idx}" + (f" ({ts_formatted})" if ts_formatted else "")
        number_run.font.size = Pt(13)
        number_run.font.bold = True
        number_run.font.color.rgb = RGBColor(70, 70, 70)

        left = top = Inches(1)
        slide.shapes.add_picture(image_path, left, top, width=Inches(8.5), height=Inches(6))

        if use_ocr or text:
            tx_box = slide.shapes.add_textbox(Inches(1), Inches(6.5), Inches(8.5), Inches(1))
            tf = tx_box.text_frame
            p = tf.add_paragraph()
            p.text = text

        if text or note_text:
            notes_parts = []
            if note_text:
                notes_parts.append(f"Notes:\n{note_text}")
            if text:
                notes_parts.append(f"OCR Text:\n{text}")
            slide.notes_slide.notes_text_frame.text = "\n\n".join(notes_parts)

    prs.save(ppt_path)
    return ppt_path


def cmd_check(_args):
    return {
        "pythonAvailable": True,
        "packages": {
            "cv2": cv2 is not None,
            "numpy": np is not None,
            "pillow": Image is not None,
            "imagehash": imagehash is not None,
            "pytesseract": pytesseract is not None,
            "yt_dlp": youtube_dl is not None,
            "pptx": Presentation is not None,
        },
        "tesseractAvailable": bool(is_tesseract_available()),
        "hasOcrSpaceEnvKey": bool(os.environ.get("OCR_SPACE_API_KEY", "").strip()),
    }


def cmd_download_youtube(args):
    if youtube_dl is None:
        raise RuntimeError("yt-dlp Python package is not installed.")
    url = args["url"]
    output_path = args["outputPath"]
    progress_file = args.get("progressFile")

    video_id = extract_youtube_video_id(url)
    if not video_id:
        raise RuntimeError("Please enter a complete YouTube URL with an 11-character video ID.")

    canonical_url = f"https://www.youtube.com/watch?v={video_id}"
    write_progress(progress_file, 0.05, f"Fetching video info for {video_id}...", "downloading")

    def progress_hook(d):
        status = d.get("status")
        if status == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            downloaded = d.get("downloaded_bytes") or 0
            ratio = (downloaded / total) if total > 0 else 0.3
            write_progress(
                progress_file,
                0.10 + 0.75 * ratio,
                f"Downloading YouTube video ({int(ratio * 100)}%)...",
                "downloading",
            )
        elif status == "finished":
            write_progress(progress_file, 0.90, "Merging video & audio streams...", "downloading")

    ydl_opts = {
        "format": "bv*+ba/b",
        "outtmpl": output_path,
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "progress_hooks": [progress_hook],
    }
    if shutil.which("node"):
        ydl_opts["js_runtimes"] = {"node": {}}

    try:
        with youtube_dl.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(canonical_url, download=True)
    except Exception as exc:
        err_msg = str(exc)
        if "CERTIFICATE_VERIFY_FAILED" in err_msg or "CertificateVerifyError" in err_msg:
            write_progress(
                progress_file,
                0.08,
                f"Retrying YouTube download for {video_id} (local SSL issuer fallback)...",
                "downloading",
            )
            retry_opts = {**ydl_opts, "nocheckcertificate": True}
            with youtube_dl.YoutubeDL(retry_opts) as ydl:
                info = ydl.extract_info(canonical_url, download=True)
        else:
            raise

    actual_path = output_path
    if not os.path.exists(actual_path):
        # yt-dlp may append extension if template didn't match merged container
        base_no_ext = os.path.splitext(output_path)[0]
        for ext in [".mp4", ".mkv", ".webm", ".mov"]:
            if os.path.exists(base_no_ext + ext):
                actual_path = base_no_ext + ext
                break

    if not os.path.exists(actual_path):
        raise RuntimeError("yt-dlp finished but the downloaded video file was not found.")

    fps, frame_count, duration_seconds, width, height = get_video_metadata_from_path(actual_path)
    title = (info or {}).get("title") or f"YouTube Video ({video_id})"
    channel_title = (info or {}).get("uploader") or (info or {}).get("channel") or ""
    try:
        with open(f"{actual_path}.meta.json", "w", encoding="utf-8") as meta_fp:
            json.dump(
                {"videoId": video_id, "title": title, "channelTitle": channel_title},
                meta_fp,
                ensure_ascii=False,
            )
    except Exception:
        pass
    write_progress(progress_file, 1.0, "Video ready.", "done")
    return {
        "videoId": video_id,
        "videoPath": actual_path,
        "title": title,
        "channelTitle": channel_title,
        "fps": fps,
        "frameCount": frame_count,
        "durationSeconds": duration_seconds,
        "width": width,
        "height": height,
    }


def cmd_metadata(args):
    video_path = args["videoPath"]
    fps, frame_count, duration_seconds, width, height = get_video_metadata_from_path(video_path)
    return {
        "fps": fps,
        "frameCount": frame_count,
        "durationSeconds": duration_seconds,
        "width": width,
        "height": height,
    }


def cmd_frame(args):
    video_path = args["videoPath"]
    time_seconds = float(args.get("timeSeconds", 0))
    crop = args.get("crop")
    output_path = args["outputPath"]
    img_format = (args.get("format") or "JPEG").upper()

    frame = get_video_frame_at_time(video_path, time_seconds)
    if frame is None:
        raise RuntimeError("Could not read a frame at this timestamp.")

    frame = apply_frame_crop(frame, crop)
    pil_image = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
    if img_format == "PNG":
        pil_image.save(output_path, format="PNG")
    else:
        pil_image.save(output_path, format="JPEG", quality=88)

    return {"outputPath": output_path, "width": pil_image.width, "height": pil_image.height}


def normalize_ocr_settings(raw):
    raw = raw or {}
    return {
        "method": "ocr_space" if raw.get("method") == "ocr_space" else "local",
        "api_key": raw.get("apiKey") or raw.get("api_key") or "",
        "engine": str(raw.get("engine") or "3"),
        "language": raw.get("language") or "auto",
        "is_table": bool(raw.get("isTable") if "isTable" in raw else raw.get("is_table", False)),
        "crop_mode": "manual" if (raw.get("cropMode") or raw.get("crop_mode")) == "manual" else "auto",
    }


def cmd_extract(args):
    video_path = args["videoPath"]
    slides_dir = args["slidesDir"]
    ppt_path = args["pptPath"]
    progress_file = args.get("progressFile")

    os.makedirs(slides_dir, exist_ok=True)

    sample_interval = max(1, int(args.get("sampleIntervalSeconds", 30)))
    max_samples = max(1, int(args.get("maxSamples", 120)))
    max_slides = max(1, int(args.get("maxSlides", 75)))
    hash_threshold = int(args.get("hashThreshold", 5))
    start_time = float(args.get("startTimeSeconds", 0) or 0)
    end_time = args.get("endTimeSeconds")
    end_time = float(end_time) if end_time is not None else None
    crop = args.get("crop")
    use_ocr = bool(args.get("useOcr", True))
    ocr_settings = normalize_ocr_settings(args.get("ocrSettings"))

    write_progress(progress_file, 0.02, "Opening video and sampling frames...", "sampling")
    frames = extract_frames(
        video_path,
        sample_interval_seconds=sample_interval,
        max_samples=max_samples,
        start_time_seconds=start_time,
        end_time_seconds=end_time,
        frame_crop_settings=crop,
        progress_file=progress_file,
    )
    if not frames:
        raise RuntimeError("No frames were extracted from the video.")

    write_progress(progress_file, 0.40, "Detecting unique slides...", "deduping")
    unique_slides = get_unique_slides(
        frames, hash_difference_threshold=hash_threshold, progress_file=progress_file
    )
    if not unique_slides:
        raise RuntimeError("No unique slides were detected.")

    capped_notice = None
    if len(unique_slides) > max_slides:
        capped_notice = (
            f"Detected {len(unique_slides)} unique frames. "
            f"Exported the first {max_slides} to keep this run responsive."
        )
        unique_slides = unique_slides[:max_slides]

    extracted_slides = []
    total_unique = len(unique_slides)
    tesseract_missing = False

    for idx, (ts_seconds, slide_bgr) in enumerate(unique_slides):
        pil_image = Image.fromarray(cv2.cvtColor(slide_bgr, cv2.COLOR_BGR2RGB))
        text = ""
        if use_ocr:
            write_progress(
                progress_file,
                0.60 + 0.30 * ((idx + 1) / total_unique),
                f"Running OCR on slide {idx + 1}/{total_unique}...",
                "ocr",
            )
            ocr_out = run_ocr_on_image(pil_image, ocr_settings)
            if ocr_out is None:
                tesseract_missing = True
                text = ""
            else:
                text = ocr_out
        else:
            write_progress(
                progress_file,
                0.60 + 0.30 * ((idx + 1) / total_unique),
                f"Saving slide {idx + 1}/{total_unique}...",
                "saving",
            )

        slide_id = uuid.uuid4().hex[:10]
        image_path = os.path.join(slides_dir, f"slide_{slide_id}.png")
        pil_image.save(image_path, format="PNG")

        extracted_slides.append(
            {
                "id": slide_id,
                "imagePath": image_path,
                "ocrText": text,
                "timestampSeconds": round(float(ts_seconds), 2),
                "timestampFormatted": format_timestamp(ts_seconds),
                "source": "auto",
                "note": "",
                "width": pil_image.width,
                "height": pil_image.height,
            }
        )

    existing_manual_slides = args.get("existingManualSlides") or []
    combined_slides = extracted_slides + existing_manual_slides
    ppt_use_ocr = use_ocr or any(s.get("ocrText") for s in combined_slides)

    write_progress(progress_file, 0.92, "Generating PowerPoint presentation...", "ppt")
    create_ppt(combined_slides, ppt_path, use_ocr=ppt_use_ocr)
    write_progress(progress_file, 1.0, "Slide extraction complete.", "done")

    return {
        "autoSlides": extracted_slides,
        "pptPath": ppt_path,
        "sampledCount": len(frames),
        "cappedNotice": capped_notice,
        "tesseractMissing": tesseract_missing,
    }


def cmd_manual_capture(args):
    video_path = args["videoPath"]
    time_seconds = float(args.get("timeSeconds", 0))
    crop = args.get("crop")
    slides_dir = args["slidesDir"]
    use_ocr = bool(args.get("useOcr", True))
    ocr_settings = normalize_ocr_settings(args.get("ocrSettings"))

    os.makedirs(slides_dir, exist_ok=True)
    frame = get_video_frame_at_time(video_path, time_seconds)
    if frame is None:
        raise RuntimeError("Could not read a frame at this timestamp.")

    captured_frame = apply_frame_crop(frame, crop)
    pil_image = Image.fromarray(cv2.cvtColor(captured_frame, cv2.COLOR_BGR2RGB))

    ocr_text = ""
    tesseract_missing = False
    if use_ocr:
        ocr_out = run_ocr_on_image(pil_image, ocr_settings)
        if ocr_out is None:
            tesseract_missing = True
        else:
            ocr_text = ocr_out

    slide_id = uuid.uuid4().hex[:10]
    image_path = os.path.join(slides_dir, f"slide_{slide_id}.png")
    pil_image.save(image_path, format="PNG")

    return {
        "slide": {
            "id": slide_id,
            "imagePath": image_path,
            "ocrText": ocr_text,
            "timestampSeconds": round(time_seconds, 2),
            "timestampFormatted": format_timestamp(time_seconds),
            "source": "manual",
            "note": "",
            "width": pil_image.width,
            "height": pil_image.height,
        },
        "tesseractMissing": tesseract_missing,
    }


def cmd_run_ocr(args):
    image_path = args["imagePath"]
    ocr_settings = normalize_ocr_settings(args.get("ocrSettings"))
    pil_image = Image.open(image_path)
    result = run_ocr_on_image(pil_image, ocr_settings)
    if result is None:
        return {
            "tesseractMissing": True,
            "text": "",
        }
    return {
        "tesseractMissing": False,
        "text": result,
    }


def cmd_build_ppt(args):
    slides = args.get("slides") or []
    ppt_path = args["pptPath"]
    use_ocr = bool(args.get("useOcr", True))
    create_ppt(slides, ppt_path, use_ocr=use_ocr)
    return {"pptPath": ppt_path}


def cmd_build_zip(args):
    slides = args.get("slides") or []
    zip_path = args["zipPath"]
    video_notes = (args.get("videoNotes") or "").strip()

    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for idx, slide in enumerate(slides, start=1):
            slide_num = int(slide.get("slideNumber") or idx)
            image_path = slide["imagePath"]
            if os.path.exists(image_path):
                zf.write(image_path, f"slide_{slide_num:03d}.png")
            ocr_text = (slide.get("ocrText") or "").strip()
            if ocr_text:
                zf.writestr(f"slide_{slide_num:03d}_ocr.txt", ocr_text)
            note = (slide.get("note") or "").strip()
            if note:
                ts = slide.get("timestampFormatted") or ""
                header = f"# Slide {slide_num}" + (f" ({ts})" if ts else "") + "\n\n"
                zf.writestr(f"slide_{slide_num:03d}_note.md", header + note)
        if video_notes:
            zf.writestr("notes.md", video_notes)

    return {"zipPath": zip_path}


COMMANDS = {
    "check": cmd_check,
    "download-youtube": cmd_download_youtube,
    "metadata": cmd_metadata,
    "frame": cmd_frame,
    "extract": cmd_extract,
    "manual-capture": cmd_manual_capture,
    "run-ocr": cmd_run_ocr,
    "build-ppt": cmd_build_ppt,
    "build-zip": cmd_build_zip,
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=list(COMMANDS.keys()))
    parser.add_argument("--payload-file", required=False)
    parser.add_argument("--result-file", required=False)
    parsed = parser.parse_args()

    payload = {}
    if parsed.payload_file:
        with open(parsed.payload_file, "r", encoding="utf-8") as f:
            payload = json.load(f)

    try:
        result = {"ok": True, "data": COMMANDS[parsed.command](payload)}
    except Exception as exc:
        result = {"ok": False, "error": str(exc)}

    if parsed.result_file:
        with open(parsed.result_file, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
    else:
        print(json.dumps(result, ensure_ascii=False))

    if not result["ok"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
