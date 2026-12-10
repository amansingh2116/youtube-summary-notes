import crypto from "crypto";
import express from "express";
import fs from "fs";
import os from "os";
import path from "path";

export interface SynthJobDeps {
  extractTranscriptCore: (videoId: string, durationSeconds?: number) => Promise<any>;
  summarizeVideoCore: (params: any, signal?: AbortSignal) => Promise<any>;
  compileBlogCore: (params: any, signal?: AbortSignal) => Promise<any>;
  readLimiter: express.RequestHandler;
  aiLimiter: express.RequestHandler;
}

export interface SynthJobPublicState {
  id: string;
  status: "running" | "completed" | "stopped" | "error";
  mode: "ai" | "ide-extract";
  playlistKey: string;
  playlistTitle: string;
  phase: "" | "subtitles" | "summarizing" | "compiling-blog" | "done";
  current: number;
  total: number;
  statusText: string;
  activeVideoId: string;
  playlistCue: string;
  errorMsg: string | null;
  infoMsg: string | null;
  compileMasterBlogAfter: boolean;
  stayOnMasterBlog: boolean;
  completedTranscripts: Record<string, any>;
  completedNotes: Record<string, any>;
  enrichedVideos: Record<string, any>;
  ideBundles: any[];
  currentBlog: string;
  blogVideoIds: string[];
  topicClusters: any[];
  videoErrors: Record<string, string>;
  videoCues: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

interface InternalJobEntry {
  state: SynthJobPublicState;
  abortController: AbortController;
}

const JOBS_DIR = path.join(
  process.env.SLIDES_CACHE_DIR || path.join(os.tmpdir(), "chronicle-ai-slides"),
  "synth-jobs"
);
const JOBS_INDEX_PATH = path.join(JOBS_DIR, "jobs.json");
const MAX_PERSISTED_JOBS = 12;

function ensureJobsDir() {
  if (!fs.existsSync(JOBS_DIR)) {
    fs.mkdirSync(JOBS_DIR, { recursive: true });
  }
}

function loadPersistedJobs(): Map<string, InternalJobEntry> {
  const map = new Map<string, InternalJobEntry>();
  try {
    ensureJobsDir();
    if (!fs.existsSync(JOBS_INDEX_PATH)) return map;
    const raw = fs.readFileSync(JOBS_INDEX_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return map;
    const now = Date.now();
    for (const item of parsed) {
      if (!item?.id) continue;
      const state: SynthJobPublicState = { ...item };
      // Any job left in "running" state across a server restart cannot continue in-flight subprocesses
      if (state.status === "running") {
        state.status = "stopped";
        state.phase = "done";
        state.activeVideoId = "";
        state.statusText = "Server restarted — completed progress preserved";
        state.playlistCue = "Server restarted — completed progress preserved";
        state.errorMsg =
          state.errorMsg ||
          "Server restarted during run; completed transcripts and summaries were restored.";
        state.updatedAt = now;
      }
      map.set(state.id, { state, abortController: new AbortController() });
    }
  } catch (err) {
    console.warn("Could not restore synth jobs index:", err);
  }
  return map;
}

function persistJobsToDisk(map: Map<string, InternalJobEntry>) {
  try {
    ensureJobsDir();
    const list = Array.from(map.values())
      .map((entry) => entry.state)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_JOBS);
    const tmpPath = `${JOBS_INDEX_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(list), "utf-8");
    fs.renameSync(tmpPath, JOBS_INDEX_PATH);
  } catch (err) {
    console.warn("Could not persist synth jobs:", err);
  }
}

export function createSynthJobsRouter(deps: SynthJobDeps): express.Router {
  const router = express.Router();
  const jobs = loadPersistedJobs();
  let saveTimer: NodeJS.Timeout | null = null;

  const schedulePersist = (immediate = false) => {
    if (immediate) {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      persistJobsToDisk(jobs);
      return;
    }
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persistJobsToDisk(jobs);
    }, 300);
  };

  router.get("/latest", deps.readLimiter, (req, res) => {
    const playlistKey = typeof req.query.playlistKey === "string" ? req.query.playlistKey.trim() : "";
    const candidates = Array.from(jobs.values())
      .map((e) => e.state)
      .filter((s) => (!playlistKey ? true : s.playlistKey === playlistKey))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (candidates.length === 0) {
      return res.json({ job: null });
    }
    return res.json({ job: candidates[0] });
  });

  router.get("/:jobId", deps.readLimiter, (req, res) => {
    const entry = jobs.get(String(req.params.jobId));
    if (!entry) {
      return res.status(404).json({ error: "Background synthesis job not found." });
    }
    return res.json({ job: entry.state });
  });

  router.post("/:jobId/cancel", deps.readLimiter, (req, res) => {
    const entry = jobs.get(String(req.params.jobId));
    if (!entry) {
      return res.status(404).json({ error: "Background synthesis job not found." });
    }
    if (entry.state.status === "running") {
      entry.abortController.abort();
      entry.state.status = "stopped";
      entry.state.phase = "done";
      entry.state.activeVideoId = "";
      entry.state.statusText = "Stopped by user";
      entry.state.playlistCue = "Stopped by user — completed summaries preserved";
      entry.state.infoMsg = "Engine stopped. All completed summaries remain ready to read.";
      entry.state.updatedAt = Date.now();
      schedulePersist(true);
    }
    return res.json({ job: entry.state });
  });

  router.post("/run", deps.aiLimiter, async (req, res) => {
    try {
      const body = req.body || {};
      const {
        playlistKey = "",
        playlistTitle = "",
        videos = [],
        selectedVideoIds = [],
        provider = "gemini",
        model = "gemini-4-hydrogen",
        detailLevel = "concise",
        blogStrategy = "cumulative-per-video",
        generalPrompt,
        videoCustomPrompts = {},
        masterBlogPrompt,
        customBlogPrompt = "",
        compileMasterBlogAfter = false,
        stayOnMasterBlog = false,
        retryFailedOnly = false,
        forceRebuildBlog = false,
        existingTranscripts = {},
        existingNotes = [],
        existingBlog = "",
        existingBlogVideoIds = [],
        existingVideoErrors = {},
        runtimeConfig,
      } = body;

      if (!Array.isArray(videos) || videos.length === 0) {
        return res.status(400).json({ error: "At least one loaded video is required." });
      }

      const selectedSet = new Set<string>(
        Array.isArray(selectedVideoIds) ? selectedVideoIds.map(String) : []
      );
      const selectedVideos = videos.filter((v: any) => v?.videoId && selectedSet.has(v.videoId));
      if (selectedVideos.length === 0) {
        return res.status(400).json({ error: "Select at least one video first." });
      }

      const jobId = crypto.randomBytes(5).toString("hex");
      const mode: "ai" | "ide-extract" =
        provider === "ide-assistant" ? "ide-extract" : "ai";
      const now = Date.now();

      const completedTranscripts: Record<string, any> = {
        ...(existingTranscripts && typeof existingTranscripts === "object"
          ? existingTranscripts
          : {}),
      };
      const workingNotesMap = new Map<string, any>();
      if (Array.isArray(existingNotes)) {
        for (const n of existingNotes) {
          if (n?.videoId) workingNotesMap.set(n.videoId, n);
        }
      }

      const abortController = new AbortController();
      const jobState: SynthJobPublicState = {
        id: jobId,
        status: "running",
        mode,
        playlistKey: String(playlistKey || ""),
        playlistTitle: String(playlistTitle || ""),
        phase: mode === "ide-extract" ? "subtitles" : "summarizing",
        current: 0,
        total: selectedVideos.length,
        statusText:
          mode === "ide-extract"
            ? `Preparing transcripts for ${selectedVideos.length} video(s)...`
            : `Starting background synthesis (${selectedVideos.length} selected)...`,
        activeVideoId: selectedVideos[0]?.videoId || "",
        playlistCue:
          mode === "ide-extract"
            ? `Extracting transcripts (1/${selectedVideos.length}) for IDE Chat`
            : `Starting synthesis (${selectedVideos.length} selected)...`,
        errorMsg: null,
        infoMsg: null,
        compileMasterBlogAfter: Boolean(compileMasterBlogAfter),
        stayOnMasterBlog: Boolean(stayOnMasterBlog),
        completedTranscripts: {},
        completedNotes: {},
        enrichedVideos: {},
        ideBundles: [],
        currentBlog: "",
        blogVideoIds: Array.isArray(existingBlogVideoIds) ? [...existingBlogVideoIds] : [],
        topicClusters: [],
        videoErrors: {},
        videoCues: {},
        createdAt: now,
        updatedAt: now,
      };

      const entry: InternalJobEntry = { state: jobState, abortController };
      jobs.set(jobId, entry);
      if (jobs.size > MAX_PERSISTED_JOBS) {
        const oldestCompleted = Array.from(jobs.values())
          .filter((e) => e.state.status !== "running")
          .sort((a, b) => a.state.updatedAt - b.state.updatedAt);
        if (oldestCompleted.length > 0) {
          jobs.delete(oldestCompleted[0].state.id);
        }
      }
      schedulePersist(true);

      // Return immediately with jobId so client survives any page reload / tab discard
      res.status(202).json({ jobId, job: jobState });

      // Detach background execution from HTTP response lifecycle
      // Keep runtimeConfig strictly in closure memory (never persist secrets to disk)
      void (async () => {
        const signal = abortController.signal;
        const touch = (immediate = false) => {
          jobState.updatedAt = Date.now();
          schedulePersist(immediate);
        };

        try {
          if (mode === "ide-extract") {
            const bundles: any[] = [];
            for (let i = 0; i < selectedVideos.length; i++) {
              if (signal.aborted) break;
              const video = selectedVideos[i];
              jobState.phase = "subtitles";
              jobState.current = i + 1;
              jobState.total = selectedVideos.length;
              jobState.activeVideoId = video.videoId;
              jobState.playlistCue = `Extracting transcripts (${i + 1}/${selectedVideos.length}) for IDE Chat`;
              jobState.statusText = `Extracting transcript: ${video.title}`;
              jobState.videoCues[video.videoId] = "Extracting transcript for IDE...";
              touch();

              let transcript = completedTranscripts[video.videoId];
              if (!transcript?.hasTranscript) {
                transcript = await deps.extractTranscriptCore(video.videoId, video.durationSeconds);
                completedTranscripts[video.videoId] = transcript;
              }
              jobState.completedTranscripts[video.videoId] = transcript;

              const enrichedVideo = {
                ...video,
                description: video.description || transcript.description,
                chapters: video.chapters?.length ? video.chapters : transcript.chapters,
                tags: video.tags?.length ? video.tags : transcript.tags,
                duration: video.duration || transcript.duration,
              };
              if (transcript.description || transcript.chapters?.length || transcript.duration) {
                jobState.enrichedVideos[video.videoId] = {
                  description: enrichedVideo.description,
                  chapters: enrichedVideo.chapters,
                  tags: enrichedVideo.tags,
                  duration: enrichedVideo.duration,
                };
              }
              jobState.videoCues[video.videoId] = transcript.hasTranscript
                ? `Transcript ready (${transcript.wordCount}w via ${transcript.source})`
                : "Metadata ready (no spoken transcript)";

              bundles.push({ video: enrichedVideo, transcript });
              jobState.ideBundles = [...bundles];
              touch(true);
            }

            if (!signal.aborted && jobState.status === "running") {
              jobState.status = "completed";
              jobState.phase = "done";
              jobState.current = bundles.length;
              jobState.total = selectedVideos.length;
              jobState.activeVideoId = "";
              jobState.statusText = "Ready for IDE AI Assistant";
              jobState.playlistCue = `Extracted ${bundles.length} video(s) for IDE Chat Assistant`;
              jobState.infoMsg = `Extracted transcripts & metadata for ${bundles.length} video(s). Download Prompt 1 (.txt) to attach in AI Studio, Codex, or Antigravity.`;
              touch(true);
            }
            return;
          }

          // AI synthesis pipeline
          let targetRetryIds: Set<string> | null = null;
          if (retryFailedOnly && existingVideoErrors && typeof existingVideoErrors === "object") {
            const failedSelected = selectedVideos.filter(
              (v: any) => Boolean(existingVideoErrors[v.videoId])
            );
            if (failedSelected.length > 0) {
              targetRetryIds = new Set(failedSelected.map((v: any) => v.videoId));
            }
          }

          const canReuseExistingBlog =
            !forceRebuildBlog &&
            typeof existingBlog === "string" &&
            existingBlog.trim().length > 0 &&
            Array.isArray(existingBlogVideoIds) &&
            existingBlogVideoIds.length > 0 &&
            existingBlogVideoIds.every((id: string) => selectedSet.has(id));

          let workingBlog = canReuseExistingBlog ? existingBlog : "";
          let workingBlogIds: string[] = canReuseExistingBlog ? [...existingBlogVideoIds] : [];
          jobState.currentBlog = workingBlog;
          jobState.blogVideoIds = [...workingBlogIds];
          if (forceRebuildBlog) {
            touch(true);
          }

          const useCumulativePerVideo =
            Boolean(compileMasterBlogAfter) && blogStrategy === "cumulative-per-video";

          const attemptedSummaryIds = new Set<string>();
          const attemptedBlogIds = new Set<string>();
          let processedCount = 0;

          while (!signal.aborted && jobState.status === "running") {
            const pendingQueue = selectedVideos.filter((v: any) => {
              const hasNote = workingNotesMap.has(v.videoId);
              const needsSummary = targetRetryIds
                ? targetRetryIds.has(v.videoId) && !attemptedSummaryIds.has(v.videoId)
                : !hasNote && !attemptedSummaryIds.has(v.videoId);
              const needsCumulativeBlog =
                useCumulativePerVideo &&
                !workingBlogIds.includes(v.videoId) &&
                !attemptedBlogIds.has(v.videoId);
              return needsSummary || needsCumulativeBlog;
            });

            if (pendingQueue.length === 0) break;

            const video = pendingQueue[0];
            processedCount += 1;
            const totalPlanned = processedCount + (pendingQueue.length - 1);

            let videoNote = workingNotesMap.get(video.videoId) || null;
            const needsSummary = targetRetryIds
              ? targetRetryIds.has(video.videoId) && !attemptedSummaryIds.has(video.videoId)
              : !videoNote && !attemptedSummaryIds.has(video.videoId);

            if (needsSummary) {
              attemptedSummaryIds.add(video.videoId);
              jobState.phase = "summarizing";
              jobState.current = processedCount;
              jobState.total = totalPlanned;
              jobState.activeVideoId = video.videoId;
              jobState.playlistCue = `Summarizing (${processedCount}/${totalPlanned}): ${video.title}`;
              jobState.statusText = `Transcript & summary (${processedCount}/${totalPlanned}): ${video.title}`;
              jobState.videoCues[video.videoId] = "Extracting transcript...";
              touch();

              try {
                let transcript = completedTranscripts[video.videoId];
                if (!transcript?.hasTranscript) {
                  transcript = await deps.extractTranscriptCore(
                    video.videoId,
                    video.durationSeconds
                  );
                  if (signal.aborted) break;
                  completedTranscripts[video.videoId] = transcript;
                }
                jobState.completedTranscripts[video.videoId] = transcript;

                const enrichedVideo = {
                  ...video,
                  description: video.description || transcript.description,
                  chapters: video.chapters?.length ? video.chapters : transcript.chapters,
                  tags: video.tags?.length ? video.tags : transcript.tags,
                  duration: video.duration || transcript.duration,
                };
                if (transcript.description || transcript.chapters?.length || transcript.duration) {
                  jobState.enrichedVideos[video.videoId] = {
                    description: enrichedVideo.description,
                    chapters: enrichedVideo.chapters,
                    tags: enrichedVideo.tags,
                    duration: enrichedVideo.duration,
                  };
                }

                const videoCustomPrompt =
                  typeof videoCustomPrompts?.[video.videoId] === "string"
                    ? videoCustomPrompts[video.videoId].trim() || undefined
                    : undefined;
                const transcriptCue = transcript.hasTranscript
                  ? `${transcript.wordCount}w via ${transcript.source}`
                  : "metadata/video fallback";
                jobState.videoCues[video.videoId] =
                  `Summarizing with ${model}${videoCustomPrompt ? " + custom prompt" : ""} (${transcriptCue})...`;
                touch();

                const aiNote = await deps.summarizeVideoCore(
                  {
                    video: enrichedVideo,
                    transcript: transcript.text,
                    formattedWithTimestamps: transcript.formattedWithTimestamps,
                    provider,
                    model,
                    detailLevel,
                    generalPrompt,
                    videoCustomPrompt,
                    runtimeConfig,
                  },
                  signal
                );
                if (signal.aborted) break;

                const modelLabel = aiNote.modelUsed || model;
                const promptTag = videoCustomPrompt
                  ? " • Custom Prompt"
                  : generalPrompt
                  ? " • Custom General Prompt"
                  : "";
                const activityCue = `Transcript: ${
                  transcript.hasTranscript
                    ? `${transcript.wordCount}w (${transcript.source})`
                    : "Metadata/Video"
                } • Summary: ${modelLabel}${promptTag}`;

                videoNote = {
                  videoId: video.videoId,
                  title: video.title,
                  channelTitle: video.channelTitle,
                  duration: enrichedVideo.duration,
                  summary: aiNote.summary,
                  mainTheme: aiNote.mainTheme,
                  keyClaims: aiNote.keyClaims || [],
                  keyTakeaways: aiNote.keyTakeaways || [],
                  topicsCovered: aiNote.topicsCovered || [],
                  contribution: aiNote.contribution || "",
                  subtitleSource: transcript.source,
                  subtitleLanguage: transcript.language,
                  isAutoGenerated: transcript.isAutoGenerated,
                  hasTranscript: transcript.hasTranscript,
                  wordCount: transcript.wordCount,
                  modelUsed: modelLabel,
                  activityCue,
                };

                workingNotesMap.set(video.videoId, videoNote);
                jobState.completedNotes[video.videoId] = videoNote;
                jobState.videoCues[video.videoId] = activityCue;
                delete jobState.videoErrors[video.videoId];
                touch(true);
              } catch (videoErr: any) {
                if (signal.aborted || videoErr?.name === "AbortError") break;
                const msg = videoErr?.message || "Summarization failed";
                jobState.videoErrors[video.videoId] = msg;
                jobState.videoCues[video.videoId] = `Error: ${msg}`;
                jobState.errorMsg = `Video "${video.title}" failed: ${msg}`;
                attemptedBlogIds.add(video.videoId);
                touch(true);

                if (
                  msg.includes("API_KEY_INVALID") ||
                  msg.includes("API key not valid") ||
                  msg.includes("GEMINI_API_KEY is not configured") ||
                  msg.includes("OPENAI_API_KEY is not configured") ||
                  msg.includes("ANTHROPIC_API_KEY is not configured")
                ) {
                  break;
                }
                continue;
              }
            }

            if (
              useCumulativePerVideo &&
              videoNote &&
              !workingBlogIds.includes(video.videoId) &&
              !signal.aborted &&
              jobState.status === "running"
            ) {
              const readyUnmergedVideos = selectedVideos.filter(
                (v: any) =>
                  workingNotesMap.has(v.videoId) &&
                  !workingBlogIds.includes(v.videoId) &&
                  !attemptedBlogIds.has(v.videoId)
              );

              // When the cumulative blog is already huge (>25KB) and 3+ summarized videos wait, merge in batches of 4
              if (workingBlog.length > 25_000 && readyUnmergedVideos.length >= 3) {
                const batchVideos = readyUnmergedVideos.slice(0, 4);
                for (const bv of batchVideos) attemptedBlogIds.add(bv.videoId);
                const batchNotes = batchVideos
                  .map((bv: any) => workingNotesMap.get(bv.videoId))
                  .filter(Boolean);
                const nextEndCount = workingBlogIds.length + batchVideos.length;
                jobState.phase = "compiling-blog";
                jobState.current = nextEndCount;
                jobState.total = selectedVideos.length;
                jobState.activeVideoId = batchVideos[0].videoId;
                jobState.playlistCue = `Batch-merging videos ${workingBlogIds.length + 1}-${nextEndCount}/${selectedVideos.length} into Master Blog...`;
                jobState.statusText = `Merging ${batchVideos.length} videos (${workingBlogIds.length + 1}-${nextEndCount}/${selectedVideos.length}) into existing Master Blog...`;
                touch();

                try {
                  const blogRes = await deps.compileBlogCore(
                    {
                      playlistTitle,
                      summaries: batchNotes,
                      provider,
                      model,
                      masterBlogPrompt,
                      customBlogPrompt,
                      existingMasterBlog: workingBlog,
                      runtimeConfig,
                    },
                    signal
                  );
                  if (signal.aborted) break;

                  workingBlog = blogRes.masterBlog;
                  workingBlogIds = [...workingBlogIds, ...batchVideos.map((bv: any) => bv.videoId)];
                  jobState.currentBlog = workingBlog;
                  jobState.blogVideoIds = [...workingBlogIds];
                  if (Array.isArray(blogRes.topicClusters) && blogRes.topicClusters.length > 0) {
                    jobState.topicClusters = blogRes.topicClusters;
                  }
                  for (const bv of batchVideos) {
                    const vn = workingNotesMap.get(bv.videoId);
                    jobState.videoCues[bv.videoId] = `${
                      jobState.videoCues[bv.videoId] || vn?.activityCue || "Summarized"
                    } • Merged into Master Blog`;
                  }
                  touch(true);
                } catch (batchErr: any) {
                  if (signal.aborted || batchErr?.name === "AbortError") break;
                  const msg = batchErr?.message || "Batch Master Blog merge failed";
                  jobState.errorMsg = `Master Blog batch merge failed: ${msg}`;
                  touch(true);
                }
                continue;
              }

              attemptedBlogIds.add(video.videoId);
              const nextBlogIndex = workingBlogIds.length + 1;
              jobState.phase = "compiling-blog";
              jobState.current = nextBlogIndex;
              jobState.total = selectedVideos.length;
              jobState.activeVideoId = video.videoId;
              jobState.playlistCue = `Cumulatively rewriting Master Blog (${nextBlogIndex}/${selectedVideos.length}): ${video.title}`;
              jobState.statusText = `Cumulative Blog rewrite (${nextBlogIndex}/${selectedVideos.length}): merging & rearranging "${video.title}"...`;
              touch();

              try {
                let tPayload = completedTranscripts[video.videoId];
                if (!tPayload) {
                  try {
                    tPayload = await deps.extractTranscriptCore(
                      video.videoId,
                      video.durationSeconds
                    );
                    completedTranscripts[video.videoId] = tPayload;
                    jobState.completedTranscripts[video.videoId] = tPayload;
                  } catch {
                    // non-fatal
                  }
                }
                const rawTranscript =
                  tPayload?.formattedWithTimestamps || tPayload?.text || "";
                const currentNotesForBlog = selectedVideos
                  .map((sv: any) => workingNotesMap.get(sv.videoId))
                  .filter(Boolean);

                let blogRes: any;
                try {
                  blogRes = await deps.compileBlogCore(
                    {
                      playlistTitle,
                      summaries: currentNotesForBlog,
                      provider,
                      model,
                      masterBlogPrompt,
                      customBlogPrompt,
                      existingMasterBlog: workingBlog,
                      incrementalVideo: {
                        video,
                        summary: videoNote,
                        transcript: rawTranscript,
                        videoIndex: nextBlogIndex,
                        totalVideos: selectedVideos.length,
                      },
                      runtimeConfig,
                    },
                    signal
                  );
                } catch (firstMergeErr: any) {
                  if (signal.aborted || firstMergeErr?.name === "AbortError") throw firstMergeErr;
                  // Fallback retry without large raw transcript when cumulative prompt exceeds latency/context limits
                  if (workingBlog.length > 10_000 && rawTranscript) {
                    jobState.statusText = `Retrying compact merge (${nextBlogIndex}/${selectedVideos.length}) for "${video.title}"...`;
                    touch();
                    blogRes = await deps.compileBlogCore(
                      {
                        playlistTitle,
                        summaries: currentNotesForBlog,
                        provider,
                        model,
                        masterBlogPrompt,
                        customBlogPrompt,
                        existingMasterBlog: workingBlog,
                        incrementalVideo: {
                          video,
                          summary: videoNote,
                          transcript: "",
                          videoIndex: nextBlogIndex,
                          totalVideos: selectedVideos.length,
                        },
                        runtimeConfig,
                      },
                      signal
                    );
                  } else {
                    throw firstMergeErr;
                  }
                }

                if (signal.aborted) break;

                workingBlog = blogRes.masterBlog;
                workingBlogIds = [...workingBlogIds, video.videoId];
                jobState.currentBlog = workingBlog;
                jobState.blogVideoIds = [...workingBlogIds];
                if (Array.isArray(blogRes.topicClusters) && blogRes.topicClusters.length > 0) {
                  jobState.topicClusters = blogRes.topicClusters;
                }
                jobState.videoCues[video.videoId] = `${
                  jobState.videoCues[video.videoId] || videoNote.activityCue || "Summarized"
                } • Merged into Master Blog`;
                touch(true);
              } catch (blogErr: any) {
                if (signal.aborted || blogErr?.name === "AbortError") break;
                const msg = blogErr?.message || "Cumulative Master Blog merge failed";
                jobState.errorMsg = `Master Blog cumulative merge failed on "${video.title}": ${msg}`;
                touch(true);
              }
            }
          }

          const finalSelectedNotes = selectedVideos
            .map((v: any) => workingNotesMap.get(v.videoId))
            .filter(Boolean);

          if (!signal.aborted && jobState.status === "running" && compileMasterBlogAfter) {
            if (finalSelectedNotes.length === 0) {
              jobState.errorMsg =
                jobState.errorMsg ||
                "No summarized videos are available in your current selection to compile a Master Blog.";
            } else if (blogStrategy === "single-pass") {
              jobState.phase = "compiling-blog";
              jobState.current = finalSelectedNotes.length;
              jobState.total = finalSelectedNotes.length;
              jobState.activeVideoId = "";
              jobState.playlistCue = `Compiling Master Blog from ${finalSelectedNotes.length} selected video summaries...`;
              jobState.statusText = `Compiling & rearranging Master Blog from ${finalSelectedNotes.length} summaries (1 pass)...`;
              touch();

              const newOnlyNotes = canReuseExistingBlog
                ? finalSelectedNotes.filter((n: any) => !workingBlogIds.includes(n.videoId))
                : finalSelectedNotes;
              const notesToSend = newOnlyNotes.length > 0 ? newOnlyNotes : finalSelectedNotes;
              const blogRes = await deps.compileBlogCore(
                {
                  playlistTitle,
                  summaries: notesToSend,
                  provider,
                  model,
                  masterBlogPrompt,
                  customBlogPrompt,
                  existingMasterBlog:
                    canReuseExistingBlog && newOnlyNotes.length > 0 ? workingBlog : undefined,
                  runtimeConfig,
                },
                signal
              );

              if (!signal.aborted) {
                jobState.currentBlog = blogRes.masterBlog;
                jobState.blogVideoIds = finalSelectedNotes.map((n: any) => n.videoId);
                jobState.topicClusters = blogRes.topicClusters || [];
                jobState.playlistCue = `Master Blog ready (${finalSelectedNotes.length} selected videos • ${
                  blogRes.modelUsed || model
                })`;
              }
            } else {
              jobState.playlistCue = `Cumulative Master Blog complete (${workingBlogIds.length} videos • ${model})`;
            }
          } else if (!signal.aborted && jobState.status === "running") {
            if (processedCount === 0 && finalSelectedNotes.length > 0) {
              jobState.infoMsg = `All ${finalSelectedNotes.length} selected video(s) already have summaries. Click Master Blog to review & compile, or Re-summarize on any video.`;
            } else {
              jobState.playlistCue = `Completed ${finalSelectedNotes.length}/${selectedVideos.length} selected summaries • Click Master Blog to synthesize`;
            }
          }

          if (!signal.aborted && jobState.status === "running") {
            jobState.status = "completed";
            jobState.phase = "done";
            jobState.current = finalSelectedNotes.length;
            jobState.total = selectedVideos.length;
            jobState.activeVideoId = "";
            jobState.statusText = `Ready (${finalSelectedNotes.length}/${selectedVideos.length} selected)`;
            touch(true);
          }
        } catch (err: any) {
          if (signal.aborted || err?.name === "AbortError") {
            if (jobState.status === "running") {
              jobState.status = "stopped";
              jobState.phase = "done";
              jobState.activeVideoId = "";
              jobState.statusText = "Stopped by user";
              touch(true);
            }
            return;
          }
          jobState.status = "error";
          jobState.phase = "done";
          jobState.activeVideoId = "";
          jobState.errorMsg = err?.message || "Error during synthesis pipeline.";
          jobState.statusText = "Error — completed items preserved";
          touch(true);
        }
      })();
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to start background job." });
    }
  });

  return router;
}
