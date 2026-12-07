import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawn, ChildProcess } from "child_process";

const MAX_STUDIO_JOBS = 5;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const ALLOWED_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm"]);
const SAFE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const SLIDES_CACHE_DIR =
  process.env.SLIDES_CACHE_DIR || path.join(os.tmpdir(), "chronicle-ai-slides");
const VIDEOS_DIR = path.join(SLIDES_CACHE_DIR, "videos");
const JOBS_DIR = path.join(SLIDES_CACHE_DIR, "jobs");
const TMP_DIR = path.join(SLIDES_CACHE_DIR, "tmp");
const JOBS_INDEX_PATH = path.join(SLIDES_CACHE_DIR, "jobs.json");

for (const dir of [SLIDES_CACHE_DIR, VIDEOS_DIR, JOBS_DIR, TMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export interface SlideItemServer {
  id: string;
  imagePath: string;
  ocrText: string;
  timestampSeconds: number;
  timestampFormatted: string;
  source: "auto" | "manual";
  note: string;
  width: number;
  height: number;
}

export interface SlideJobServer {
  id: string;
  label: string;
  sourceType: "youtube" | "local" | "playlist";
  youtubeVideoId?: string;
  videoPath: string;
  fps: number;
  frameCount: number;
  durationSeconds: number;
  width: number;
  height: number;
  slides: SlideItemServer[];
  pptPath?: string;
  useOcrInResults: boolean;
  lastSampledCount?: number;
  lastCappedNotice?: string | null;
  createdAt: string;
}

interface SlideTaskRecord {
  taskId: string;
  kind: "download-youtube" | "extract";
  status: "running" | "done" | "error" | "cancelled";
  progress: number;
  message: string;
  phase: string;
  progressFile: string;
  child?: ChildProcess;
  jobIds?: string[];
  job?: any;
  tesseractMissing?: boolean;
  cappedNotice?: string | null;
  error?: string;
  createdAt: number;
}

function safeFileLabel(label: string): string {
  const cleaned = (label || "video").replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 80) || "video";
}

function extractYouTubeVideoId(urlOrId: string): string | null {
  const raw = (urlOrId || "").trim();
  if (YT_VIDEO_ID_RE.test(raw)) return raw;
  const match = raw.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/);
  return match ? match[1] : null;
}

function resolveSlideEnginePath(): string {
  const candidates = [path.join(process.cwd(), "scripts", "slide_engine.py")];
  if (typeof __dirname === "string") {
    candidates.push(
      path.resolve(__dirname, "scripts", "slide_engine.py"),
      path.resolve(__dirname, "..", "scripts", "slide_engine.py")
    );
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

let cachedPythonCmd: string | null = null;

async function resolvePythonCommand(): Promise<string> {
  if (cachedPythonCmd) return cachedPythonCmd;
  const candidates = process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
  for (const cmd of candidates) {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(cmd, ["--version"], { stdio: "ignore", windowsHide: true });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    });
    if (ok) {
      cachedPythonCmd = cmd;
      return cmd;
    }
  }
  throw new Error("Python 3 was not found on PATH. Install Python 3 with OpenCV, Pillow, imagehash, pytesseract, yt-dlp, and python-pptx.");
}

async function runSlideEngine(
  command: string,
  payload: Record<string, any> = {},
  options?: {
    progressFile?: string;
    onSpawn?: (child: ChildProcess) => void;
    timeoutMs?: number;
  }
): Promise<any> {
  const pythonCmd = await resolvePythonCommand();
  const enginePath = resolveSlideEnginePath();
  if (!fs.existsSync(enginePath)) {
    throw new Error(`Slide engine script not found at ${enginePath}`);
  }

  const runId = crypto.randomBytes(8).toString("hex");
  const payloadFile = path.join(TMP_DIR, `payload_${runId}.json`);
  const resultFile = path.join(TMP_DIR, `result_${runId}.json`);

  const finalPayload = options?.progressFile
    ? { ...payload, progressFile: options.progressFile }
    : payload;
  fs.writeFileSync(payloadFile, JSON.stringify(finalPayload), "utf-8");

  const cleanupFiles = () => {
    try {
      if (fs.existsSync(payloadFile)) fs.unlinkSync(payloadFile);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(resultFile)) fs.unlinkSync(resultFile);
    } catch {
      // ignore
    }
  };

  return new Promise((resolve, reject) => {
    const child = spawn(
      pythonCmd,
      [enginePath, command, "--payload-file", payloadFile, "--result-file", resultFile],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: "1" },
      }
    );

    if (options?.onSpawn) options.onSpawn(child);

    let stderr = "";
    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    let timer: NodeJS.Timeout | undefined;
    if (options?.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        cleanupFiles();
        reject(new Error(`Slide engine timed out during ${command}.`));
      }, options.timeoutMs);
    }

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      cleanupFiles();
      reject(err);
    });

    child.on("exit", (code, signal) => {
      if (timer) clearTimeout(timer);
      let parsed: any = null;
      try {
        if (fs.existsSync(resultFile)) {
          parsed = JSON.parse(fs.readFileSync(resultFile, "utf-8"));
        }
      } catch {
        // ignore parse failure
      }
      cleanupFiles();

      if (signal) {
        return reject(new Error("Task was cancelled."));
      }
      if (parsed && parsed.ok) {
        return resolve(parsed.data);
      }
      if (parsed && parsed.error) {
        return reject(new Error(parsed.error));
      }
      if (code !== 0) {
        return reject(new Error(stderr.trim() || stdout.trim() || `Slide engine exited with code ${code}`));
      }
      return reject(new Error("Slide engine produced no output."));
    });
  });
}

// --- Persistent Jobs Store ---

const jobsMap = new Map<string, SlideJobServer>();
const tasksMap = new Map<string, SlideTaskRecord>();

function loadPersistedJobs() {
  try {
    if (!fs.existsSync(JOBS_INDEX_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(JOBS_INDEX_PATH, "utf-8"));
    if (!Array.isArray(raw)) return;
    for (const job of raw) {
      if (job?.id && job?.videoPath && fs.existsSync(job.videoPath)) {
        job.slides = (job.slides || []).filter((s: SlideItemServer) => s?.imagePath && fs.existsSync(s.imagePath));
        jobsMap.set(job.id, job);
      }
    }
  } catch (err) {
    console.warn("Failed to load persisted slide jobs:", err);
  }
}

function persistJobs() {
  try {
    const tmp = `${JOBS_INDEX_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(jobsMap.values()), null, 2), "utf-8");
    fs.renameSync(tmp, JOBS_INDEX_PATH);
  } catch (err) {
    console.warn("Failed to persist slide jobs:", err);
  }
}

loadPersistedJobs();

// Periodically sweep completed tasks older than 30 minutes
setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [id, task] of tasksMap.entries()) {
    if (task.status !== "running" && task.createdAt < cutoff) {
      try {
        if (fs.existsSync(task.progressFile)) fs.unlinkSync(task.progressFile);
      } catch {
        // ignore
      }
      tasksMap.delete(id);
    }
  }
}, 5 * 60_000).unref();

function getStudioJobs(): SlideJobServer[] {
  return Array.from(jobsMap.values()).filter(
    (j) => j.sourceType === "youtube" || j.sourceType === "local"
  );
}

function toPublicJob(job: SlideJobServer) {
  return {
    id: job.id,
    label: job.label,
    sourceType: job.sourceType,
    youtubeVideoId: job.youtubeVideoId,
    fps: job.fps,
    frameCount: job.frameCount,
    durationSeconds: job.durationSeconds,
    width: job.width,
    height: job.height,
    useOcrInResults: job.useOcrInResults,
    lastSampledCount: job.lastSampledCount,
    lastCappedNotice: job.lastCappedNotice || null,
    hasPpt: Boolean(job.pptPath && fs.existsSync(job.pptPath) && job.slides.length > 0),
    createdAt: job.createdAt,
    slides: job.slides.map((s, idx) => ({
      id: s.id,
      slideNumber: idx + 1,
      imageUrl: `/api/slides/jobs/${encodeURIComponent(job.id)}/slides/${encodeURIComponent(s.id)}/image`,
      ocrText: s.ocrText,
      timestampSeconds: s.timestampSeconds,
      timestampFormatted: s.timestampFormatted,
      source: s.source,
      note: s.note,
      width: s.width,
      height: s.height,
    })),
  };
}

async function rebuildJobPpt(job: SlideJobServer) {
  if (job.slides.length === 0) {
    if (job.pptPath && fs.existsSync(job.pptPath)) {
      try {
        fs.unlinkSync(job.pptPath);
      } catch {
        // ignore
      }
    }
    job.pptPath = undefined;
    return;
  }
  const jobDir = path.join(JOBS_DIR, job.id);
  fs.mkdirSync(jobDir, { recursive: true });
  const pptPath = job.pptPath || path.join(jobDir, "presentation.pptx");
  const useOcr = job.useOcrInResults || job.slides.some((s) => Boolean(s.ocrText?.trim()));
  await runSlideEngine("build-ppt", {
    slides: job.slides,
    pptPath,
    useOcr,
  });
  job.pptPath = pptPath;
  job.useOcrInResults = useOcr;
}

function isTaskCancelled(task: SlideTaskRecord): boolean {
  return task.status === "cancelled";
}

function readTaskProgress(task: SlideTaskRecord) {
  if (task.status === "running" && fs.existsSync(task.progressFile)) {
    try {
      const p = JSON.parse(fs.readFileSync(task.progressFile, "utf-8"));
      if (typeof p.progress === "number") task.progress = p.progress;
      if (typeof p.message === "string") task.message = p.message;
      if (typeof p.phase === "string") task.phase = p.phase;
    } catch {
      // ignore transient partial reads
    }
  }
  return {
    taskId: task.taskId,
    kind: task.kind,
    status: task.status,
    progress: task.progress,
    message: task.message,
    phase: task.phase,
    job: task.job,
    jobIds: task.jobIds,
    tesseractMissing: task.tesseractMissing,
    cappedNotice: task.cappedNotice,
    error: task.error,
  };
}

export function createSlidesRouter(): express.Router {
  const router = express.Router();

  let cachedCapabilities: { data: any; fetchedAt: number } | null = null;

  // 1. Capabilities check
  router.get("/capabilities", async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === "1";
      if (!forceRefresh && cachedCapabilities && Date.now() - cachedCapabilities.fetchedAt < 60_000) {
        return res.json(cachedCapabilities.data);
      }
      const data = await runSlideEngine("check", {}, { timeoutMs: 15_000 });
      const payload = { ...data, maxStudioJobs: MAX_STUDIO_JOBS };
      cachedCapabilities = { data: payload, fetchedAt: Date.now() };
      return res.json(payload);
    } catch (err: any) {
      return res.json({
        pythonAvailable: false,
        packages: {},
        tesseractAvailable: false,
        hasOcrSpaceEnvKey: false,
        maxStudioJobs: MAX_STUDIO_JOBS,
        error: err?.message || "Python slide engine unavailable",
      });
    }
  });

  // 2. List all jobs
  router.get("/jobs", (_req, res) => {
    const allJobs = Array.from(jobsMap.values()).map(toPublicJob);
    return res.json({
      jobs: allJobs,
      maxStudioJobs: MAX_STUDIO_JOBS,
    });
  });

  // 3. Load YouTube video(s) into studio queue or for a playlist video
  router.post("/jobs/youtube", async (req, res) => {
    try {
      const {
        urls,
        queueMode = "studio",
        labels = {},
      }: { urls?: string[]; queueMode?: "studio" | "playlist"; labels?: Record<string, string> } =
        req.body || {};

      const cleanUrls = (Array.isArray(urls) ? urls : [])
        .map((u) => String(u || "").trim())
        .filter(Boolean);

      if (cleanUrls.length === 0) {
        return res.status(400).json({ error: "Please enter at least one YouTube video URL." });
      }

      const parsedItems: { raw: string; videoId: string }[] = [];
      for (const raw of cleanUrls) {
        const vid = extractYouTubeVideoId(raw);
        if (!vid) {
          return res.status(400).json({
            error: `Invalid YouTube URL or video ID: "${raw}". Enter a complete YouTube URL with an 11-character video ID.`,
          });
        }
        parsedItems.push({ raw, videoId: vid });
      }

      if (queueMode === "studio") {
        const currentStudioCount = getStudioJobs().length;
        const remainingSlots = MAX_STUDIO_JOBS - currentStudioCount;
        if (remainingSlots <= 0) {
          return res.status(400).json({
            error: `You already have ${MAX_STUDIO_JOBS} videos loaded in the Studio queue.`,
          });
        }
      }

      // Fast-path for single playlist video if already loaded
      if (queueMode === "playlist" && parsedItems.length === 1) {
        const vid = parsedItems[0].videoId;
        const existingPlaylistJob = Array.from(jobsMap.values()).find(
          (j) => j.youtubeVideoId === vid && fs.existsSync(j.videoPath)
        );
        if (existingPlaylistJob) {
          return res.json({
            alreadyLoaded: true,
            job: toPublicJob(existingPlaylistJob),
          });
        }
      }

      const taskId = crypto.randomBytes(6).toString("hex");
      const progressFile = path.join(TMP_DIR, `progress_${taskId}.json`);
      const task: SlideTaskRecord = {
        taskId,
        kind: "download-youtube",
        status: "running",
        progress: 0.02,
        message: `Preparing to load ${parsedItems.length} YouTube video(s)...`,
        phase: "downloading",
        progressFile,
        jobIds: [],
        createdAt: Date.now(),
      };
      tasksMap.set(taskId, task);

      // Run async download loop
      (async () => {
        try {
          const sliceLimit =
            queueMode === "studio"
              ? Math.max(0, MAX_STUDIO_JOBS - getStudioJobs().length)
              : parsedItems.length;
          const itemsToProcess = parsedItems.slice(0, sliceLimit);
          let lastJob: SlideJobServer | null = null;

          for (let i = 0; i < itemsToProcess.length; i++) {
            if (isTaskCancelled(task)) return;
            const { raw, videoId } = itemsToProcess[i];

            const cachedVideoPath = path.join(VIDEOS_DIR, `yt_${videoId}.mp4`);
            let videoMeta: any;

            if (fs.existsSync(cachedVideoPath) && fs.statSync(cachedVideoPath).size > 10_000) {
              task.progress = (i + 0.5) / itemsToProcess.length;
              task.message = `Reading cached video ${i + 1}/${itemsToProcess.length} (${videoId})...`;
              videoMeta = await runSlideEngine(
                "metadata",
                { videoPath: cachedVideoPath },
                { onSpawn: (c) => (task.child = c) }
              );
              videoMeta.videoPath = cachedVideoPath;
              const cachedMetaPath = `${cachedVideoPath}.meta.json`;
              if (fs.existsSync(cachedMetaPath)) {
                try {
                  const cachedMeta = JSON.parse(fs.readFileSync(cachedMetaPath, "utf-8"));
                  if (cachedMeta?.title) videoMeta.title = cachedMeta.title;
                  if (cachedMeta?.channelTitle) videoMeta.channelTitle = cachedMeta.channelTitle;
                } catch {
                  // ignore corrupt metadata sidecar
                }
              }
            } else {
              task.message = `Downloading video ${i + 1}/${itemsToProcess.length} (${videoId}) via yt-dlp...`;
              videoMeta = await runSlideEngine(
                "download-youtube",
                { url: raw, outputPath: cachedVideoPath },
                {
                  progressFile,
                  onSpawn: (c) => (task.child = c),
                  timeoutMs: 15 * 60_000,
                }
              );
            }

            if (isTaskCancelled(task)) return;

            const jobId = crypto.randomBytes(4).toString("hex");
            const label =
              labels[videoId] ||
              labels[raw] ||
              videoMeta.title ||
              raw;

            const newJob: SlideJobServer = {
              id: jobId,
              label,
              sourceType: queueMode === "playlist" ? "playlist" : "youtube",
              youtubeVideoId: videoId,
              videoPath: videoMeta.videoPath || cachedVideoPath,
              fps: videoMeta.fps || 0,
              frameCount: videoMeta.frameCount || 0,
              durationSeconds: videoMeta.durationSeconds || 0,
              width: videoMeta.width || 0,
              height: videoMeta.height || 0,
              slides: [],
              useOcrInResults: true,
              createdAt: new Date().toISOString(),
            };

            jobsMap.set(jobId, newJob);
            persistJobs();
            task.jobIds?.push(jobId);
            lastJob = newJob;
          }

          if (isTaskCancelled(task)) return;
          task.status = "done";
          task.progress = 1;
          task.message = `Loaded ${itemsToProcess.length} video(s).`;
          task.phase = "done";
          if (lastJob) {
            task.job = toPublicJob(lastJob);
          }
        } catch (err: any) {
          if (!isTaskCancelled(task)) {
            task.status = "error";
            task.error = err?.message || "Failed to download YouTube video.";
            task.message = task.error;
            task.phase = "error";
          }
        }
      })();

      return res.json({ taskId });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to start YouTube download" });
    }
  });

  // 4. Upload local video file via raw stream (zero extra multer dependency, supports large files)
  router.post("/upload", async (req, res) => {
    try {
      const studioJobs = getStudioJobs();
      if (studioJobs.length >= MAX_STUDIO_JOBS) {
        return res.status(400).json({
          error: `You already have ${MAX_STUDIO_JOBS} videos loaded. Remove one before uploading another.`,
        });
      }

      const rawFilename = String(req.query.filename || "uploaded-video.mp4");
      const baseName = path.basename(rawFilename);
      const ext = path.extname(baseName).toLowerCase() || ".mp4";
      if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
        return res.status(400).json({
          error: `Unsupported video extension "${ext}". Supported: mp4, mov, mkv, avi, webm.`,
        });
      }

      const jobId = crypto.randomBytes(4).toString("hex");
      const destPath = path.join(VIDEOS_DIR, `local_${jobId}_${safeFileLabel(baseName)}`);

      let receivedBytes = 0;
      let aborted = false;

      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(destPath);
        req.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_UPLOAD_BYTES) {
            aborted = true;
            req.destroy();
            ws.destroy();
            try {
              if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
            } catch {
              // ignore
            }
            reject(new Error("Uploaded file exceeds the 2 GB size limit."));
          }
        });
        req.on("error", (err) => {
          if (!aborted) reject(err);
        });
        ws.on("error", (err) => {
          if (!aborted) reject(err);
        });
        ws.on("finish", () => {
          if (!aborted) resolve();
        });
        req.pipe(ws);
      });

      if (receivedBytes === 0) {
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {
          // ignore
        }
        return res.status(400).json({ error: "Uploaded file was empty." });
      }

      const meta = await runSlideEngine("metadata", { videoPath: destPath });
      const newJob: SlideJobServer = {
        id: jobId,
        label: baseName,
        sourceType: "local",
        videoPath: destPath,
        fps: meta.fps || 0,
        frameCount: meta.frameCount || 0,
        durationSeconds: meta.durationSeconds || 0,
        width: meta.width || 0,
        height: meta.height || 0,
        slides: [],
        useOcrInResults: true,
        createdAt: new Date().toISOString(),
      };

      jobsMap.set(jobId, newJob);
      persistJobs();
      return res.json({ job: toPublicJob(newJob) });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to upload video." });
    }
  });

  // 5. Remove job
  router.delete("/jobs/:jobId", (req, res) => {
    const { jobId } = req.params;
    if (!SAFE_ID_RE.test(jobId)) return res.status(400).json({ error: "Invalid jobId" });
    const job = jobsMap.get(jobId);
    if (!job) return res.status(404).json({ error: "Video job not found" });

    jobsMap.delete(jobId);

    // Only delete video file if no remaining job references the same cached video path
    const stillUsed = Array.from(jobsMap.values()).some((j) => j.videoPath === job.videoPath);
    if (!stillUsed && job.videoPath && fs.existsSync(job.videoPath)) {
      try {
        fs.unlinkSync(job.videoPath);
      } catch {
        // ignore
      }
    }

    const jobDir = path.join(JOBS_DIR, jobId);
    if (fs.existsSync(jobDir)) {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    persistJobs();
    return res.json({ ok: true });
  });

  // 6. Get preview or downloadable frame at timestamp
  router.get("/jobs/:jobId/frame", async (req, res) => {
    const { jobId } = req.params;
    if (!SAFE_ID_RE.test(jobId)) return res.status(400).json({ error: "Invalid jobId" });
    const job = jobsMap.get(jobId);
    if (!job || !fs.existsSync(job.videoPath)) {
      return res.status(404).json({ error: "Loaded video not found" });
    }

    const t = Math.max(0, parseFloat(String(req.query.t || "0")) || 0);
    const isDownload = req.query.download === "1";
    const format = req.query.format === "png" || isDownload ? "PNG" : "JPEG";
    const cropEnabled = req.query.enabled === "1" || req.query.enabled === "true";
    const crop = {
      enabled: cropEnabled,
      left: Number(req.query.left ?? 0),
      right: Number(req.query.right ?? 100),
      top: Number(req.query.top ?? 0),
      bottom: Number(req.query.bottom ?? 100),
    };

    const tempOut = path.join(
      TMP_DIR,
      `frame_${crypto.randomBytes(6).toString("hex")}.${format.toLowerCase()}`
    );

    try {
      await runSlideEngine(
        "frame",
        {
          videoPath: job.videoPath,
          timeSeconds: t,
          crop,
          format,
          outputPath: tempOut,
        },
        { timeoutMs: 30_000 }
      );

      res.setHeader("Content-Type", format === "PNG" ? "image/png" : "image/jpeg");
      if (isDownload) {
        const tsFormatted = `${Math.floor(t / 60)}-${String(Math.floor(t % 60)).padStart(2, "0")}`;
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${safeFileLabel(job.label)}_frame_${tsFormatted}.png"`
        );
      } else {
        res.setHeader("Cache-Control", "no-store");
      }

      const stream = fs.createReadStream(tempOut);
      stream.on("close", () => {
        try {
          if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
        } catch {
          // ignore
        }
      });
      stream.pipe(res);
    } catch (err: any) {
      try {
        if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
      } catch {
        // ignore
      }
      return res.status(500).json({ error: err?.message || "Failed to read frame." });
    }
  });

  // 7. Run slide extraction algorithm for a loaded job
  router.post("/jobs/:jobId/extract", (req, res) => {
    const { jobId } = req.params;
    if (!SAFE_ID_RE.test(jobId)) return res.status(400).json({ error: "Invalid jobId" });
    const job = jobsMap.get(jobId);
    if (!job || !fs.existsSync(job.videoPath)) {
      return res.status(404).json({ error: "Loaded video not found" });
    }

    const {
      sampleIntervalSeconds = 30,
      maxSamples = 120,
      maxSlides = 75,
      hashThreshold = 5,
      startTimeSeconds = 0,
      endTimeSeconds = null,
      crop = { enabled: false, left: 0, right: 100, top: 0, bottom: 100 },
      useOcr = true,
      ocrSettings = {},
    } = req.body || {};

    const taskId = crypto.randomBytes(6).toString("hex");
    const progressFile = path.join(TMP_DIR, `progress_${taskId}.json`);
    const task: SlideTaskRecord = {
      taskId,
      kind: "extract",
      status: "running",
      progress: 0.01,
      message: "Starting slide extraction...",
      phase: "starting",
      progressFile,
      createdAt: Date.now(),
    };
    tasksMap.set(taskId, task);

    const jobDir = path.join(JOBS_DIR, job.id);
    const slidesDir = path.join(jobDir, "slides");
    const pptPath = path.join(jobDir, "presentation.pptx");
    fs.mkdirSync(slidesDir, { recursive: true });

    const existingManualSlides = job.slides.filter((s) => s.source === "manual");
    const previousAutoSlides = job.slides.filter((s) => s.source !== "manual");

    (async () => {
      try {
        const result = await runSlideEngine(
          "extract",
          {
            videoPath: job.videoPath,
            slidesDir,
            pptPath,
            sampleIntervalSeconds,
            maxSamples,
            maxSlides,
            hashThreshold,
            startTimeSeconds,
            endTimeSeconds,
            crop,
            useOcr,
            ocrSettings,
            existingManualSlides,
          },
          {
            progressFile,
            onSpawn: (c) => (task.child = c),
            timeoutMs: 30 * 60_000,
          }
        );

        if (isTaskCancelled(task)) return;

        // Remove old auto-extracted slide images now that the new run succeeded
        for (const old of previousAutoSlides) {
          try {
            if (old.imagePath && fs.existsSync(old.imagePath)) fs.unlinkSync(old.imagePath);
          } catch {
            // ignore
          }
        }

        const autoSlides: SlideItemServer[] = result.autoSlides || [];
        job.slides = [...autoSlides, ...existingManualSlides];
        job.pptPath = result.pptPath || pptPath;
        job.useOcrInResults =
          Boolean(useOcr) || job.slides.some((s) => Boolean(s.ocrText?.trim()));
        job.lastSampledCount = result.sampledCount;
        job.lastCappedNotice = result.cappedNotice || null;
        persistJobs();

        task.status = "done";
        task.progress = 1;
        task.message = `Extracted ${autoSlides.length} unique slide(s).`;
        task.phase = "done";
        task.job = toPublicJob(job);
        task.tesseractMissing = Boolean(result.tesseractMissing);
        task.cappedNotice = result.cappedNotice || null;
      } catch (err: any) {
        if (!isTaskCancelled(task)) {
          task.status = "error";
          task.error = err?.message || "Slide extraction failed.";
          task.message = task.error;
          task.phase = "error";
        }
      }
    })();

    return res.json({ taskId });
  });

  // 8. Poll task progress
  router.get("/tasks/:taskId", (req, res) => {
    const { taskId } = req.params;
    const task = tasksMap.get(taskId);
    if (!task) return res.status(404).json({ error: "Task not found" });
    return res.json(readTaskProgress(task));
  });

  // 9. Cancel running task
  router.post("/tasks/:taskId/cancel", (req, res) => {
    const { taskId } = req.params;
    const task = tasksMap.get(taskId);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (task.status === "running") {
      task.status = "cancelled";
      task.message = "Cancelled by user.";
      task.phase = "cancelled";
      if (task.child) {
        try {
          task.child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }
    return res.json(readTaskProgress(task));
  });

  // 10. Manual capture exact frame as a slide
  router.post("/jobs/:jobId/manual-capture", async (req, res) => {
    try {
      const { jobId } = req.params;
      if (!SAFE_ID_RE.test(jobId)) return res.status(400).json({ error: "Invalid jobId" });
      const job = jobsMap.get(jobId);
      if (!job || !fs.existsSync(job.videoPath)) {
        return res.status(404).json({ error: "Loaded video not found" });
      }

      const {
        timeSeconds = 0,
        crop = { enabled: false, left: 0, right: 100, top: 0, bottom: 100 },
        useOcr = true,
        ocrSettings = {},
      } = req.body || {};

      const jobDir = path.join(JOBS_DIR, job.id);
      const slidesDir = path.join(jobDir, "slides");
      fs.mkdirSync(slidesDir, { recursive: true });

      const result = await runSlideEngine("manual-capture", {
        videoPath: job.videoPath,
        timeSeconds,
        crop,
        slidesDir,
        useOcr,
        ocrSettings,
      });

      const newSlide: SlideItemServer = result.slide;
      job.slides.push(newSlide);
      if (useOcr) job.useOcrInResults = true;
      await rebuildJobPpt(job);
      persistJobs();

      const pubJob = toPublicJob(job);
      return res.json({
        slide: pubJob.slides[pubJob.slides.length - 1],
        job: pubJob,
        tesseractMissing: Boolean(result.tesseractMissing),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to capture frame." });
    }
  });

  // 11. Run / Re-run OCR on an individual slide
  router.post("/jobs/:jobId/slides/:slideId/ocr", async (req, res) => {
    try {
      const { jobId, slideId } = req.params;
      if (!SAFE_ID_RE.test(jobId) || !SAFE_ID_RE.test(slideId)) {
        return res.status(400).json({ error: "Invalid ID format" });
      }
      const job = jobsMap.get(jobId);
      if (!job) return res.status(404).json({ error: "Job not found" });
      const slide = job.slides.find((s) => s.id === slideId);
      if (!slide || !fs.existsSync(slide.imagePath)) {
        return res.status(404).json({ error: "Slide image not found" });
      }

      const { ocrSettings = {} } = req.body || {};
      const result = await runSlideEngine("run-ocr", {
        imagePath: slide.imagePath,
        ocrSettings,
      });

      if (result.tesseractMissing) {
        return res.status(400).json({
          error: "Tesseract OCR is not available on this machine. Install Tesseract or switch OCR method to OCR.space cloud.",
        });
      }

      slide.ocrText = result.text || "";
      await rebuildJobPpt(job);
      persistJobs();

      const pubJob = toPublicJob(job);
      const pubSlide = pubJob.slides.find((s) => s.id === slideId);
      return res.json({ slide: pubSlide, job: pubJob });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "OCR failed for slide." });
    }
  });

  // 12. Update slide note or OCR text
  router.patch("/jobs/:jobId/slides/:slideId", async (req, res) => {
    try {
      const { jobId, slideId } = req.params;
      if (!SAFE_ID_RE.test(jobId) || !SAFE_ID_RE.test(slideId)) {
        return res.status(400).json({ error: "Invalid ID format" });
      }
      const job = jobsMap.get(jobId);
      if (!job) return res.status(404).json({ error: "Job not found" });
      const slide = job.slides.find((s) => s.id === slideId);
      if (!slide) return res.status(404).json({ error: "Slide not found" });

      const { note, ocrText } = req.body || {};
      if (typeof note === "string") slide.note = note;
      if (typeof ocrText === "string") slide.ocrText = ocrText;

      await rebuildJobPpt(job);
      persistJobs();

      const pubJob = toPublicJob(job);
      return res.json({
        slide: pubJob.slides.find((s) => s.id === slideId),
        job: pubJob,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to update slide." });
    }
  });

  // 13. Delete an individual slide
  router.delete("/jobs/:jobId/slides/:slideId", async (req, res) => {
    try {
      const { jobId, slideId } = req.params;
      if (!SAFE_ID_RE.test(jobId) || !SAFE_ID_RE.test(slideId)) {
        return res.status(400).json({ error: "Invalid ID format" });
      }
      const job = jobsMap.get(jobId);
      if (!job) return res.status(404).json({ error: "Job not found" });
      const idx = job.slides.findIndex((s) => s.id === slideId);
      if (idx === -1) return res.status(404).json({ error: "Slide not found" });

      const [removed] = job.slides.splice(idx, 1);
      if (removed.imagePath && fs.existsSync(removed.imagePath)) {
        try {
          fs.unlinkSync(removed.imagePath);
        } catch {
          // ignore
        }
      }

      await rebuildJobPpt(job);
      persistJobs();
      return res.json({ job: toPublicJob(job) });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to delete slide." });
    }
  });

  // 14. Serve slide image (inline or download)
  router.get("/jobs/:jobId/slides/:slideId/image", (req, res) => {
    const { jobId, slideId } = req.params;
    if (!SAFE_ID_RE.test(jobId) || !SAFE_ID_RE.test(slideId)) {
      return res.status(400).json({ error: "Invalid ID format" });
    }
    const job = jobsMap.get(jobId);
    if (!job) return res.status(404).json({ error: "Job not found" });
    const slideIdx = job.slides.findIndex((s) => s.id === slideId);
    if (slideIdx === -1) return res.status(404).json({ error: "Slide not found" });
    const slide = job.slides[slideIdx];
    if (!fs.existsSync(slide.imagePath)) {
      return res.status(404).json({ error: "Slide image missing on disk" });
    }

    res.setHeader("Content-Type", "image/png");
    if (req.query.download === "1") {
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeFileLabel(job.label)}_slide_${String(slideIdx + 1).padStart(3, "0")}.png"`
      );
    } else {
      res.setHeader("Cache-Control", "private, max-age=3600");
    }
    return fs.createReadStream(slide.imagePath).pipe(res);
  });

  // 15. Download PowerPoint presentation (.pptx)
  router.get("/jobs/:jobId/ppt", async (req, res) => {
    try {
      const { jobId } = req.params;
      if (!SAFE_ID_RE.test(jobId)) return res.status(400).json({ error: "Invalid jobId" });
      const job = jobsMap.get(jobId);
      if (!job) return res.status(404).json({ error: "Job not found" });
      if (job.slides.length === 0) {
        return res.status(400).json({ error: "No slides available to export." });
      }
      if (!job.pptPath || !fs.existsSync(job.pptPath)) {
        await rebuildJobPpt(job);
      }
      if (!job.pptPath || !fs.existsSync(job.pptPath)) {
        return res.status(500).json({ error: "PowerPoint file could not be generated." });
      }

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeFileLabel(job.label)}_presentation.pptx"`
      );
      return fs.createReadStream(job.pptPath).pipe(res);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to generate PowerPoint." });
    }
  });

  // 16. Download all or selected slide images (+ OCR text & notes) as ZIP
  router.post("/jobs/:jobId/zip", async (req, res) => {
    const { jobId } = req.params;
    if (!SAFE_ID_RE.test(jobId)) return res.status(400).json({ error: "Invalid jobId" });
    const job = jobsMap.get(jobId);
    if (!job) return res.status(404).json({ error: "Job not found" });

    const { selectedSlideIds, videoNotes } = req.body || {};
    const selectedSet = Array.isArray(selectedSlideIds)
      ? new Set(selectedSlideIds.map(String))
      : null;

    const slidesWithNumbers = job.slides.map((s, idx) => ({ ...s, slideNumber: idx + 1 }));
    const slidesToZip = selectedSet
      ? slidesWithNumbers.filter((s) => selectedSet.has(s.id))
      : slidesWithNumbers;

    if (slidesToZip.length === 0) {
      return res.status(400).json({ error: "No slides selected for ZIP export." });
    }

    const zipPath = path.join(TMP_DIR, `slides_${crypto.randomBytes(6).toString("hex")}.zip`);
    try {
      await runSlideEngine("build-zip", {
        slides: slidesToZip,
        zipPath,
        videoNotes: typeof videoNotes === "string" ? videoNotes : "",
      });

      const suffix = selectedSet ? "selected_slide_images" : "all_slide_images";
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeFileLabel(job.label)}_${suffix}.zip"`
      );
      const stream = fs.createReadStream(zipPath);
      stream.on("close", () => {
        try {
          if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
        } catch {
          // ignore
        }
      });
      stream.pipe(res);
    } catch (err: any) {
      try {
        if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
      } catch {
        // ignore
      }
      return res.status(500).json({ error: err?.message || "Failed to build ZIP archive." });
    }
  });

  return router;
}
