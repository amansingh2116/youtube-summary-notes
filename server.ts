import express from "express";
import fs from "fs";
import path from "path";
import { google } from "googleapis";
import { YoutubeTranscript } from "youtube-transcript";
import { getSubtitles } from "youtube-captions-scraper";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { createSlidesRouter } from "./server/slidesRoutes";

dotenv.config();

const YOUTUBE_PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

function getConfiguredSecret(name: string): string {
  const val = (process.env[name] || "").trim();
  if (!val || /^YOUR_|^MY_|^REPLACE_/i.test(val)) return "";
  return val;
}

function createRateLimiter(options: { windowMs: number; max: number; label: string }) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, options.windowMs);
  sweep.unref();

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const existing = buckets.get(ip);

    if (!existing || existing.resetAt <= now) {
      buckets.set(ip, { count: 1, resetAt: now + options.windowMs });
      return next();
    }

    existing.count += 1;
    if (existing.count > options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: `Too many ${options.label} requests from this IP. Please wait ${retryAfterSec}s and try again.`,
      });
    }

    return next();
  };
}

// --- Helper utilities ---

function decodeHtmlEntities(input: string): string {
  if (!input) return "";
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function parseIsoDuration(iso?: string): { formatted: string; seconds: number } {
  if (!iso) return { formatted: "", seconds: 0 };
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return { formatted: "", seconds: 0 };
  const hours = parseInt(match[1] || "0", 10);
  const minutes = parseInt(match[2] || "0", 10);
  const seconds = parseInt(match[3] || "0", 10);
  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  const formatted =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
      : `${minutes}:${String(seconds).padStart(2, "0")}`;
  return { formatted, seconds: totalSeconds };
}

function formatSeconds(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function parseChaptersFromDescription(description?: string) {
  if (!description) return [];
  const chapters: { time: string; seconds: number; title: string }[] = [];
  const lines = description.split(/\r?\n/);
  const regex = /^(?:[-•*\s]*)?(\d{1,2}:)?(\d{1,2}):(\d{2})\s+[-–—:]?\s*(.+)$/;
  for (const line of lines) {
    const m = line.trim().match(regex);
    if (m) {
      const h = m[1] ? parseInt(m[1].replace(":", ""), 10) : 0;
      const min = parseInt(m[2], 10);
      const s = parseInt(m[3], 10);
      const seconds = h * 3600 + min * 60 + s;
      const time = h > 0 ? `${h}:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${min}:${String(s).padStart(2, "0")}`;
      const title = m[4].trim();
      if (title.length > 0 && title.length < 160) {
        chapters.push({ time, seconds, title });
      }
    }
  }
  return chapters;
}

function extractBalancedJson(source: string, marker: string): any | null {
  const idx = source.indexOf(marker);
  if (idx === -1) return null;
  const braceStart = source.indexOf("{", idx + marker.length);
  if (braceStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const jsonStr = source.slice(braceStart, i + 1);
          try {
            return JSON.parse(jsonStr);
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

interface CaptionSegment {
  start: number;
  text: string;
}

function buildCleanTranscript(segments: CaptionSegment[]) {
  const cleaned: CaptionSegment[] = [];
  let lastText = "";

  for (const seg of segments) {
    const text = decodeHtmlEntities(seg.text).replace(/\s+/g, " ").trim();
    if (!text) continue;
    // Skip exact consecutive duplicates or rolling overlap fragments
    if (text === lastText) continue;
    if (lastText && text.startsWith(lastText) && text.length - lastText.length < 60 && cleaned.length > 0) {
      cleaned[cleaned.length - 1].text = text;
      lastText = text;
      continue;
    }
    cleaned.push({ start: seg.start, text });
    lastText = text;
  }

  const plainText = cleaned.map((c) => c.text).join(" ").replace(/\s+/g, " ").trim();

  // Group timestamps roughly every ~45 seconds for readable timestamped context
  const timestampedChunks: string[] = [];
  let bucketStart = -1;
  let bucketTexts: string[] = [];
  for (const seg of cleaned) {
    if (bucketStart === -1 || seg.start - bucketStart >= 45) {
      if (bucketTexts.length > 0) {
        timestampedChunks.push(`[${formatSeconds(bucketStart)}] ${bucketTexts.join(" ")}`);
      }
      bucketStart = seg.start;
      bucketTexts = [seg.text];
    } else {
      bucketTexts.push(seg.text);
    }
  }
  if (bucketTexts.length > 0) {
    timestampedChunks.push(`[${formatSeconds(bucketStart)}] ${bucketTexts.join(" ")}`);
  }

  return {
    text: plainText,
    formattedWithTimestamps: timestampedChunks.join("\n\n"),
    wordCount: plainText ? plainText.split(/\s+/).length : 0,
  };
}

function pickBestCaptionTrack(tracks: any[]): { track: any; translateToEn: boolean } | null {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;

  // 1. Manual English
  const manualEn = tracks.find(
    (t) => t.languageCode?.toLowerCase().startsWith("en") && t.kind !== "asr"
  );
  if (manualEn) return { track: manualEn, translateToEn: false };

  // 2. Auto-generated English
  const asrEn = tracks.find(
    (t) => t.languageCode?.toLowerCase().startsWith("en") && t.kind === "asr"
  );
  if (asrEn) return { track: asrEn, translateToEn: false };

  // 3. Any manual track (translate to English if translatable)
  const anyManual = tracks.find((t) => t.kind !== "asr");
  if (anyManual) {
    return { track: anyManual, translateToEn: Boolean(anyManual.isTranslatable) };
  }

  // 4. Any ASR track
  const anyTrack = tracks[0];
  return { track: anyTrack, translateToEn: Boolean(anyTrack.isTranslatable) };
}

async function fetchCaptionSegmentsFromUrl(baseUrl: string, translateToEn: boolean): Promise<CaptionSegment[]> {
  const urlObj = new URL(baseUrl);
  if (translateToEn) {
    urlObj.searchParams.set("tlang", "en");
  }

  // Try JSON3 first
  try {
    const jsonUrl = new URL(urlObj.toString());
    jsonUrl.searchParams.set("fmt", "json3");
    const resp = await fetch(jsonUrl.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (resp.ok) {
      const bodyText = await resp.text();
      if (bodyText.trim().startsWith("{")) {
        const data = JSON.parse(bodyText);
        const segments: CaptionSegment[] = [];
        for (const ev of data.events || []) {
          if (!ev.segs) continue;
          const line = ev.segs.map((s: any) => s.utf8 || "").join("").replace(/\n/g, " ").trim();
          if (line) {
            segments.push({ start: (ev.tStartMs || 0) / 1000, text: line });
          }
        }
        if (segments.length > 0) return segments;
      }
    }
  } catch {
    // Fall through to XML parsing
  }

  // Fallback to XML / srv3
  const xmlResp = await fetch(urlObj.toString(), {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!xmlResp.ok) return [];
  const xml = await xmlResp.text();

  const segments: CaptionSegment[] = [];
  const textMatches = xml.matchAll(/<text\s+[^>]*start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g);
  for (const m of textMatches) {
    segments.push({ start: parseFloat(m[1]) || 0, text: m[2] });
  }
  if (segments.length > 0) return segments;

  const pMatches = xml.matchAll(/<p\s+[^>]*t="(\d+)"[^>]*>([\s\S]*?)<\/p>/g);
  for (const m of pMatches) {
    const inner = m[2].replace(/<[^>]+>/g, " ");
    segments.push({ start: (parseInt(m[1], 10) || 0) / 1000, text: inner });
  }
  return segments;
}

async function fetchInnertubePlayer(videoId: string): Promise<any | null> {
  const clients = [
    {
      clientName: "ANDROID",
      clientVersion: "20.10.38",
      androidSdkVersion: 34,
      hl: "en",
      gl: "US",
    },
    {
      clientName: "IOS",
      clientVersion: "20.10.4",
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      hl: "en",
      gl: "US",
    },
  ];

  for (const client of clients) {
    try {
      const resp = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": client.clientName === "ANDROID"
            ? "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip"
            : "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_5 like Mac OS X)",
        },
        body: JSON.stringify({
          videoId,
          context: { client },
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      if (data?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length) {
        return data;
      }
      if (data?.playabilityStatus?.status === "LOGIN_REQUIRED") {
        return { __botBlocked: true };
      }
    } catch {
      // Try next client
    }
  }
  return null;
}

async function fetchWatchPagePlayer(videoId: string): Promise<any | null> {
  try {
    const resp = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
        "Cookie": "CONSENT=YES+cb.20210328-17-p0.en+FX+471;",
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    return extractBalancedJson(html, "ytInitialPlayerResponse =") || extractBalancedJson(html, "var ytInitialPlayerResponse =");
  } catch {
    return null;
  }
}

function parseDurationTextToSeconds(text: string): number {
  const parts = text.trim().split(":").map((p) => parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

async function scrapePlaylistFallback(playlistId: string) {
  const resp = await fetch(`https://www.youtube.com/playlist?list=${playlistId}&hl=en`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Cookie": "CONSENT=YES+cb.20210328-17-p0.en+FX+471;",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch playlist page (status ${resp.status})`);
  }
  const html = await resp.text();
  const initialData = extractBalancedJson(html, "var ytInitialData =") || extractBalancedJson(html, "ytInitialData =");
  if (!initialData) {
    throw new Error("Could not parse YouTube playlist metadata without YouTube API key");
  }

  const playlistTitle =
    initialData?.metadata?.playlistMetadataRenderer?.title ||
    initialData?.header?.playlistHeaderRenderer?.title?.simpleText ||
    "YouTube Playlist";

  const playlistOwner =
    initialData?.header?.playlistHeaderRenderer?.ownerText?.runs?.map((r: any) => r.text).join("").trim() ||
    "";

  const tabs = initialData?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
  const sectionContents = tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];

  const candidateEntries: any[] = [];
  for (const section of sectionContents) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      if (item?.playlistVideoListRenderer?.contents) {
        candidateEntries.push(...item.playlistVideoListRenderer.contents);
      } else {
        candidateEntries.push(item);
      }
    }
  }

  const videos: any[] = [];
  const seenIds = new Set<string>();

  for (const entry of candidateEntries) {
    if (entry?.playlistVideoRenderer) {
      const renderer = entry.playlistVideoRenderer;
      if (!renderer.videoId || seenIds.has(renderer.videoId)) continue;
      seenIds.add(renderer.videoId);

      const title = renderer.title?.runs?.map((r: any) => r.text).join("") || renderer.title?.simpleText || "Untitled Video";
      const channelTitle = renderer.shortBylineText?.runs?.[0]?.text || playlistOwner || "Unknown Channel";
      const thumbnails = renderer.thumbnail?.thumbnails || [];
      const thumbnail = thumbnails[thumbnails.length - 1]?.url || "";
      const duration = renderer.lengthText?.simpleText || "";
      const durationSeconds = parseInt(renderer.lengthSeconds || "0", 10) || parseDurationTextToSeconds(duration);

      videos.push({
        videoId: renderer.videoId,
        title,
        description: "",
        channelTitle,
        thumbnail,
        duration,
        durationSeconds,
        hasCaptions: undefined,
        chapters: [],
      });
    } else if (entry?.lockupViewModel) {
      const lockup = entry.lockupViewModel;
      const videoId = lockup.contentId;
      if (
        !videoId ||
        !YOUTUBE_VIDEO_ID_RE.test(videoId) ||
        (lockup.contentType && lockup.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") ||
        seenIds.has(videoId)
      ) {
        continue;
      }
      seenIds.add(videoId);

      const lm = lockup.metadata?.lockupMetadataViewModel;
      const title = lm?.title?.content || "Untitled Video";
      const avatarA11y: string = lm?.image?.decoratedAvatarViewModel?.a11yLabel || "";
      const channelFromA11y = avatarA11y.replace(/^Go to channel\s+/i, "").trim();
      const channelTitle = channelFromA11y || playlistOwner || "Unknown Channel";

      const thumbnails = lockup.contentImage?.thumbnailViewModel?.image?.sources || [];
      const thumbnail = thumbnails[thumbnails.length - 1]?.url || "";

      let duration = "";
      const overlays = lockup.contentImage?.thumbnailViewModel?.overlays || [];
      for (const ov of overlays) {
        const badges = ov?.thumbnailBottomOverlayViewModel?.badges || [];
        for (const b of badges) {
          const text = b?.thumbnailBadgeViewModel?.text;
          if (text && /^\d+(:\d{2}){1,2}$/.test(text.trim())) {
            duration = text.trim();
            break;
          }
        }
        if (duration) break;
      }
      const durationSeconds = parseDurationTextToSeconds(duration);

      videos.push({
        videoId,
        title,
        description: "",
        channelTitle,
        thumbnail,
        duration,
        durationSeconds,
        hasCaptions: undefined,
        chapters: [],
      });
    }
  }

  return { playlistTitle, source: "html-fallback", videos };
}

// --- AI Client Helpers ---

function getGeminiClient(): GoogleGenAI {
  const apiKey = getConfiguredSecret("GEMINI_API_KEY");
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in server environment (.env or host Secrets).");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
      timeout: 120000,
    },
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function safeParseJson(raw: string): any {
  const trimmed = (raw || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("AI response was not valid JSON.");
  }
}

const modelCooldownUntil: Record<string, number> = {};

async function generateGeminiResilient(
  ai: GoogleGenAI,
  preferredModel: string,
  contents: any,
  config: any,
  timeoutMs: number = 65000
): Promise<{ text: string; modelUsed: string }> {
  const baseOrder =
    preferredModel === "gemini-3.1-flash-lite"
      ? ["gemini-3.1-flash-lite", "gemini-4-hydrogen"]
      : ["gemini-4-hydrogen", "gemini-3.1-flash-lite"];

  const now = Date.now();
  const activeFirst = baseOrder.filter((m) => (modelCooldownUntil[m] || 0) <= now);
  const cooledDown = baseOrder.filter((m) => (modelCooldownUntil[m] || 0) > now);
  const candidates = [...activeFirst, ...cooledDown];

  let lastError: any = null;

  for (const modelName of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await withTimeout(
          ai.models.generateContent({
            model: modelName,
            contents,
            config,
          }),
          timeoutMs,
          `Gemini (${modelName})`
        );
        const text = resp.text || "";
        if (!text.trim()) {
          throw new Error(`Model ${modelName} returned empty output.`);
        }
        return { text, modelUsed: modelName };
      } catch (err: any) {
        lastError = err;
        const status = err?.status || err?.code;
        const msg = String(err?.message || "");
        const isRateLimit = status === 429 || msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
        const isUnavailableOrTimeout =
          status === 503 ||
          msg.includes("503") ||
          msg.includes("UNAVAILABLE") ||
          msg.includes("high demand") ||
          msg.includes("timed out") ||
          msg.includes("timeout") ||
          msg.includes("ETIMEDOUT");

        console.warn(`Gemini call failed (${modelName}, attempt ${attempt + 1}):`, status, msg.slice(0, 180));

        if (isRateLimit && attempt === 0) {
          await new Promise((r) => setTimeout(r, 2200));
          continue;
        }
        if (isUnavailableOrTimeout) {
          modelCooldownUntil[modelName] = Date.now() + 180_000;
          break; // Immediately move to fallback model
        }
        if (!isRateLimit) {
          throw err;
        }
      }
    }
  }

  throw lastError || new Error("All Gemini model attempts failed.");
}

async function transcribeYouTubeRange(
  ai: GoogleGenAI,
  youtubeUrl: string,
  startSec?: number,
  endSec?: number
): Promise<{ text: string; modelUsed: string }> {
  const part: any = {
    fileData: {
      fileUri: youtubeUrl,
    },
  };
  if (typeof startSec === "number" && typeof endSec === "number") {
    part.videoMetadata = {
      startOffset: `${startSec}s`,
      endOffset: `${endSec}s`,
    };
  }

  const rangeLabel =
    typeof startSec === "number" && typeof endSec === "number"
      ? `from ${formatSeconds(startSec)} to ${formatSeconds(endSec)}`
      : "from start to finish";

  return generateGeminiResilient(
    ai,
    "gemini-3.1-flash-lite",
    [
      part,
      {
        text: `Transcribe the spoken content and key on-screen technical/code details of this YouTube video (${rangeLabel}) faithfully in chronological order with [MM:SS] (or [H:MM:SS]) timestamps every ~45-60 seconds.
Do NOT skip sections—capture all spoken explanations, steps, terms, examples, numbers, and conclusions cleanly as a readable transcript.`,
      },
    ],
    {
      systemInstruction:
        "You are an accurate audio/video transcriber. Output clean timestamped transcript paragraphs of everything spoken and demonstrated in the video.",
    },
    95000
  );
}

async function extractTranscriptViaGeminiYouTube(
  videoId: string,
  durationSeconds?: number
): Promise<{
  text: string;
  formattedWithTimestamps: string;
  wordCount: number;
  modelUsed: string;
} | null> {
  if (!getConfiguredSecret("GEMINI_API_KEY")) return null;
  const ai = getGeminiClient();
  const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // If duration <= 30 min (or unknown), try single-shot first
  if (!durationSeconds || durationSeconds <= 1800) {
    try {
      const { text, modelUsed } = await transcribeYouTubeRange(ai, youtubeUrl);
      const cleaned = text.trim();
      if (cleaned && cleaned.length >= 40) {
        return {
          text: cleaned,
          formattedWithTimestamps: cleaned,
          wordCount: cleaned.split(/\s+/).length,
          modelUsed,
        };
      }
    } catch (err: any) {
      const msg = String(err?.message || "");
      console.warn(`Single-shot Gemini transcription failed for ${videoId}:`, msg.slice(0, 180));
      // If duration is unknown or token-limit/timeout hit, fall through to chunked transcription
      if (!durationSeconds) {
        durationSeconds = 3600; // Probe two 30-min chunks if length was unknown
      }
    }
  }

  // Chunked transcription for long videos (>30 min up to 4+ hours)
  try {
    const total = Math.min(durationSeconds || 3600, 18000); // Cap at 5 hours safety
    const chunkSec = total > 5400 ? 1800 : 1500; // 25m or 30m chunks
    const ranges: { start: number; end: number }[] = [];
    for (let s = 0; s < total; s += chunkSec) {
      ranges.push({ start: s, end: Math.min(s + chunkSec, total) });
    }

    const chunkOutputs: string[] = new Array(ranges.length).fill("");
    let lastModelUsed = "gemini-3.1-flash-lite";

    // Process up to 3 chunks concurrently to stay well under HTTP proxy timeouts
    for (let i = 0; i < ranges.length; i += 3) {
      const batch = ranges.slice(i, i + 3);
      const results = await Promise.allSettled(
        batch.map((r) => transcribeYouTubeRange(ai, youtubeUrl, r.start, r.end))
      );
      results.forEach((res, offset) => {
        if (res.status === "fulfilled" && res.value.text.trim()) {
          chunkOutputs[i + offset] = res.value.text.trim();
          lastModelUsed = res.value.modelUsed;
        }
      });
    }

    const combined = chunkOutputs.filter(Boolean).join("\n\n");
    if (!combined || combined.length < 40) return null;
    return {
      text: combined,
      formattedWithTimestamps: combined,
      wordCount: combined.split(/\s+/).length,
      modelUsed: lastModelUsed,
    };
  } catch (err: any) {
    console.warn(`Chunked Gemini YouTube fallback failed for ${videoId}:`, err?.message || err);
    return null;
  }
}

async function callOpenAIJson(model: string, systemInstruction: string, userPrompt: string): Promise<any> {
  const apiKey = getConfiguredSecret("OPENAI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured on the server.");
  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || "gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemInstruction },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(90000),
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error?.message || `OpenAI API error (${resp.status})`);
  }
  return JSON.parse(data.choices?.[0]?.message?.content || "{}");
}

async function callAnthropicJson(model: string, systemInstruction: string, userPrompt: string): Promise<any> {
  const apiKey = getConfiguredSecret("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not configured on the server.");
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: model || "claude-3-5-sonnet-latest",
      max_tokens: 8192,
      system: systemInstruction + "\n\nReturn ONLY raw valid JSON matching the schema without markdown fences.",
      messages: [{ role: "user", content: userPrompt }],
    }),
    signal: AbortSignal.timeout(90000),
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Anthropic API error (${resp.status})`);
  }
  const raw = data.content?.[0]?.text || "{}";
  const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  return JSON.parse(cleaned);
}

// --- Express App ---

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  // Baseline security headers safe for both standalone origins and embedded preview iframes
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  app.use(express.json({ limit: "10mb" }));

  const readApiLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 150,
    label: "YouTube metadata",
  });
  const aiApiLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    label: "AI synthesis",
  });
  const slidesApiLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 600,
    label: "Slide & video processing",
  });

  app.use("/api/slides", slidesApiLimiter, createSlidesRouter());

  // Healthcheck for cloud hosts (Render, Railway, Cloud Run, Fly.io, Docker)
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      status: "healthy",
      uptimeSeconds: Math.floor(process.uptime()),
      aiConfigured: Boolean(
        getConfiguredSecret("GEMINI_API_KEY") ||
          getConfiguredSecret("OPENAI_API_KEY") ||
          getConfiguredSecret("ANTHROPIC_API_KEY")
      ),
      youtubeApiConfigured: Boolean(getConfiguredSecret("YOUTUBE_API_KEY")),
    });
  });

  // 1. API Route: Fetch Playlist + Enriched Video Details
  app.get("/api/playlist/:playlistId", readApiLimiter, async (req, res) => {
    const { playlistId } = req.params;
    if (!YOUTUBE_PLAYLIST_ID_RE.test(playlistId)) {
      return res.status(400).json({ error: "Invalid YouTube playlist ID format." });
    }
    const apiKey = getConfiguredSecret("YOUTUBE_API_KEY");

    if (apiKey) {
      try {
        const youtube = google.youtube({ version: "v3", auth: apiKey });

        // Fetch playlist title
        let playlistTitle = "YouTube Playlist";
        try {
          const plMeta: any = await youtube.playlists.list({
            id: [playlistId],
            part: ["snippet"],
          });
          playlistTitle = plMeta.data.items?.[0]?.snippet?.title || playlistTitle;
        } catch {
          // Non-fatal
        }

        // Fetch playlist items (paginated, cap at 200 items for safety)
        const rawItems: any[] = [];
        let nextPageToken: string | undefined = undefined;
        do {
          const response: any = await youtube.playlistItems.list({
            playlistId,
            part: ["snippet", "contentDetails"],
            maxResults: 50,
            pageToken: nextPageToken,
          });
          rawItems.push(...(response.data.items || []));
          nextPageToken = response.data.nextPageToken || undefined;
        } while (nextPageToken && rawItems.length < 200);

        const validItems = rawItems.filter(
          (item) =>
            item.contentDetails?.videoId &&
            item.snippet?.title !== "Deleted video" &&
            item.snippet?.title !== "Private video"
        );

        // Batch-fetch full video details (duration, full description, tags, captions flag, stats)
        const videoDetailsMap = new Map<string, any>();
        const ids = validItems.map((it) => it.contentDetails.videoId);
        for (let i = 0; i < ids.length; i += 50) {
          const batch = ids.slice(i, i + 50);
          try {
            const vResp: any = await youtube.videos.list({
              id: batch,
              part: ["snippet", "contentDetails", "statistics"],
            });
            for (const v of vResp.data.items || []) {
              videoDetailsMap.set(v.id, v);
            }
          } catch (batchErr) {
            console.warn("youtube.videos.list batch failed:", batchErr);
          }
        }

        const videos = validItems.map((item) => {
          const vid = item.contentDetails.videoId;
          const detail = videoDetailsMap.get(vid);
          const snippet = detail?.snippet || item.snippet;
          const fullDescription = snippet?.description || "";
          const { formatted, seconds } = parseIsoDuration(detail?.contentDetails?.duration);
          const thumbs = snippet?.thumbnails || {};
          const thumbnail =
            thumbs.maxres?.url ||
            thumbs.high?.url ||
            thumbs.medium?.url ||
            thumbs.default?.url ||
            "";

          return {
            videoId: vid,
            title: snippet?.title || item.snippet?.title || "Untitled Video",
            description: fullDescription,
            channelTitle: snippet?.channelTitle || item.snippet?.channelTitle || "Unknown Channel",
            thumbnail,
            publishedAt: snippet?.publishedAt || item.snippet?.publishedAt,
            duration: formatted,
            durationSeconds: seconds,
            hasCaptions: detail?.contentDetails?.caption === "true",
            tags: snippet?.tags || [],
            viewCount: detail?.statistics?.viewCount,
            likeCount: detail?.statistics?.likeCount,
            defaultLanguage: snippet?.defaultAudioLanguage || snippet?.defaultLanguage,
            chapters: parseChaptersFromDescription(fullDescription),
          };
        });

        return res.json({
          playlistTitle,
          source: "youtube-data-api",
          videos,
        });
      } catch (apiError: any) {
        console.warn("YouTube Data API failed, attempting HTML fallback:", apiError?.message || apiError);
        try {
          const fallback = await scrapePlaylistFallback(playlistId);
          return res.json(fallback);
        } catch (fallbackErr: any) {
          return res.status(500).json({
            error: apiError?.message || fallbackErr?.message || "Failed to load playlist",
          });
        }
      }
    }

    // No YOUTUBE_API_KEY configured — use HTML fallback directly
    try {
      const fallback = await scrapePlaylistFallback(playlistId);
      return res.json(fallback);
    } catch (err: any) {
      return res.status(500).json({
        error: err?.message || "Failed to load playlist. Configure YOUTUBE_API_KEY in Secrets for reliable metadata.",
      });
    }
  });

  // 2. API Route: Multi-Tier Subtitle & Video Detail Extractor
  app.get("/api/transcript/:videoId", readApiLimiter, async (req, res) => {
    const { videoId } = req.params;
    if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) {
      return res.status(400).json({ error: "Invalid YouTube video ID format." });
    }
    const queryDuration = parseInt(String(req.query.durationSeconds || "0"), 10) || 0;
    let durationSeconds = queryDuration;
    let enrichedDescription = "";
    let enrichedTags: string[] = [];
    let enrichedDuration = durationSeconds ? formatSeconds(durationSeconds) : "";
    let enrichedChapters: any[] = [];

    const absorbPlayerDetails = (playerData: any) => {
      const vd = playerData?.videoDetails;
      if (vd) {
        if (!enrichedDescription && vd.shortDescription) {
          enrichedDescription = vd.shortDescription;
          enrichedChapters = parseChaptersFromDescription(vd.shortDescription);
        }
        if (enrichedTags.length === 0 && Array.isArray(vd.keywords)) {
          enrichedTags = vd.keywords;
        }
        if (!durationSeconds && vd.lengthSeconds) {
          durationSeconds = parseInt(vd.lengthSeconds, 10) || 0;
        }
        if (!enrichedDuration && vd.lengthSeconds) {
          enrichedDuration = formatSeconds(parseInt(vd.lengthSeconds, 10));
        }
      }
    };

    // If duration not provided and YouTube API key exists, fetch video duration/details quickly
    const ytApiKey = getConfiguredSecret("YOUTUBE_API_KEY");
    if ((!durationSeconds || !enrichedDescription) && ytApiKey) {
      try {
        const youtube = google.youtube({ version: "v3", auth: ytApiKey });
        const vResp: any = await youtube.videos.list({
          id: [videoId],
          part: ["snippet", "contentDetails"],
        });
        const v = vResp.data.items?.[0];
        if (v) {
          const parsedDur = parseIsoDuration(v.contentDetails?.duration);
          if (!durationSeconds && parsedDur.seconds) durationSeconds = parsedDur.seconds;
          if (!enrichedDuration && parsedDur.formatted) enrichedDuration = parsedDur.formatted;
          if (!enrichedDescription && v.snippet?.description) {
            enrichedDescription = v.snippet.description;
            enrichedChapters = parseChaptersFromDescription(v.snippet.description);
          }
          if (enrichedTags.length === 0 && Array.isArray(v.snippet?.tags)) {
            enrichedTags = v.snippet.tags;
          }
        }
      } catch {
        // Non-fatal
      }
    }

    let botBlocked = false;

    // Tier 1: YouTube Innertube Player API
    try {
      const innertube = await fetchInnertubePlayer(videoId);
      if (innertube?.__botBlocked) {
        botBlocked = true;
      } else if (innertube) {
        absorbPlayerDetails(innertube);
        const tracks = innertube?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        const picked = pickBestCaptionTrack(tracks);
        if (picked) {
          const segments = await fetchCaptionSegmentsFromUrl(picked.track.baseUrl, picked.translateToEn);
          if (segments.length > 0) {
            const cleaned = buildCleanTranscript(segments);
            if (cleaned.wordCount > 5) {
              return res.json({
                ...cleaned,
                language: picked.translateToEn ? `${picked.track.languageCode}->en` : picked.track.languageCode || "en",
                isAutoGenerated: picked.track.kind === "asr",
                source: "youtube-innertube",
                hasTranscript: true,
                chapters: enrichedChapters,
                description: enrichedDescription,
                tags: enrichedTags,
                duration: enrichedDuration,
              });
            }
          }
        }
      }
    } catch (e) {
      console.warn(`Innertube tier failed for ${videoId}:`, e);
    }

    if (!botBlocked) {
      // Tier 2: Watch Page ytInitialPlayerResponse
      try {
        const watchPlayer = await fetchWatchPagePlayer(videoId);
        if (watchPlayer) {
          absorbPlayerDetails(watchPlayer);
          const tracks = watchPlayer?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
          const picked = pickBestCaptionTrack(tracks);
          if (picked) {
            const segments = await fetchCaptionSegmentsFromUrl(picked.track.baseUrl, picked.translateToEn);
            if (segments.length > 0) {
              const cleaned = buildCleanTranscript(segments);
              if (cleaned.wordCount > 5) {
                return res.json({
                  ...cleaned,
                  language: picked.translateToEn ? `${picked.track.languageCode}->en` : picked.track.languageCode || "en",
                  isAutoGenerated: picked.track.kind === "asr",
                  source: "watch-page-captions",
                  hasTranscript: true,
                  chapters: enrichedChapters,
                  description: enrichedDescription,
                  tags: enrichedTags,
                  duration: enrichedDuration,
                });
              }
            }
          }
        }
      } catch (e) {
        console.warn(`Watch page tier failed for ${videoId}:`, e);
      }

      // Tier 3: youtube-transcript package
      try {
        const transcript = await YoutubeTranscript.fetchTranscript(videoId);
        if (transcript && transcript.length > 0) {
          const cleaned = buildCleanTranscript(
            transcript.map((t: any) => ({ start: (t.offset || 0) / 1000, text: t.text }))
          );
          if (cleaned.wordCount > 5) {
            return res.json({
              ...cleaned,
              language: "en",
              isAutoGenerated: undefined,
              source: "youtube-transcript",
              hasTranscript: true,
              chapters: enrichedChapters,
              description: enrichedDescription,
              tags: enrichedTags,
              duration: enrichedDuration,
            });
          }
        }
      } catch {
        // Try tier 4
      }

      // Tier 4: youtube-captions-scraper
      for (const lang of ["en", "a.en"]) {
        try {
          const captions = await getSubtitles({ videoID: videoId, lang });
          if (captions && captions.length > 0) {
            const cleaned = buildCleanTranscript(
              captions.map((c: any) => ({ start: parseFloat(c.start) || 0, text: c.text }))
            );
            if (cleaned.wordCount > 5) {
              return res.json({
                ...cleaned,
                language: lang,
                isAutoGenerated: lang === "a.en",
                source: "captions-scraper",
                hasTranscript: true,
                chapters: enrichedChapters,
                description: enrichedDescription,
                tags: enrichedTags,
                duration: enrichedDuration,
              });
            }
          }
        } catch {
          // Continue
        }
      }
    }

    // Tier 5: Gemini Multimodal YouTube URL Transcription Fallback (supports chunking for long videos!)
    const geminiTranscript = await extractTranscriptViaGeminiYouTube(videoId, durationSeconds);
    if (geminiTranscript) {
      return res.json({
        text: geminiTranscript.text,
        formattedWithTimestamps: geminiTranscript.formattedWithTimestamps,
        language: "en",
        isAutoGenerated: false,
        source: `gemini-video-transcribe (${geminiTranscript.modelUsed})`,
        wordCount: geminiTranscript.wordCount,
        hasTranscript: true,
        chapters: enrichedChapters,
        description: enrichedDescription,
        tags: enrichedTags,
        duration: enrichedDuration,
      });
    }

    // Return metadata-only fallback cleanly without 404 crash
    return res.json({
      text: "",
      formattedWithTimestamps: "",
      language: "none",
      isAutoGenerated: false,
      source: "metadata-fallback",
      wordCount: 0,
      hasTranscript: false,
      chapters: enrichedChapters,
      description: enrichedDescription,
      tags: enrichedTags,
      duration: enrichedDuration,
      error: "Subtitles unavailable for this video; using full YouTube description & chapter metadata.",
    });
  });

  // 3. API Route: Available AI Providers & Models (never exposes keys)
  app.get("/api/ai/config", readApiLimiter, (_req, res) => {
    const hasGemini = Boolean(getConfiguredSecret("GEMINI_API_KEY"));
    const hasOpenAI = Boolean(getConfiguredSecret("OPENAI_API_KEY"));
    const hasAnthropic = Boolean(getConfiguredSecret("ANTHROPIC_API_KEY"));

    const providers = [
      {
        id: "gemini",
        label: "Gemini (Built-in Default)",
        description: hasGemini
          ? "Runs via server-configured Gemini API key."
          : "Requires GEMINI_API_KEY set in server environment (.env or host Secrets).",
        available: hasGemini,
        models: [
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen (Recommended)",
            description: "Fast, accurate synthesis & structured summarization.",
          },
          {
            id: "gemini-3.1-flash-lite",
            label: "Gemini 3.1 Flash Lite",
            description: "Ultra-fast, lightweight model for large playlists.",
          },
        ],
      },
      {
        id: "openai",
        label: "OpenAI (Server Configured)",
        description: hasOpenAI
          ? "Uses OPENAI_API_KEY configured on the server."
          : "Requires OPENAI_API_KEY set in server environment.",
        available: hasOpenAI,
        models: [
          { id: "gpt-4o-mini", label: "GPT-4o Mini", description: "Fast & cost-efficient." },
          { id: "gpt-4o", label: "GPT-4o", description: "High-depth synthesis." },
        ],
      },
      {
        id: "anthropic",
        label: "Anthropic Claude (Server Configured)",
        description: hasAnthropic
          ? "Uses ANTHROPIC_API_KEY configured on the server."
          : "Requires ANTHROPIC_API_KEY set in server environment.",
        available: hasAnthropic,
        models: [
          { id: "claude-3-5-sonnet-latest", label: "Claude 3.5 Sonnet", description: "Detailed editorial prose." },
          { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku", description: "Fast summarization." },
        ],
      },
      {
        id: "ide-assistant",
        label: "IDE Chat Assistant (Zero-Token Mode)",
        description: "Copy ready-made prompts for Gemini in AI Studio, Codex, or Antigravity chat and paste back results.",
        available: true,
        models: [
          {
            id: "ide-chat",
            label: "AI Studio / Codex / Antigravity Chat",
            description: "Uses your own IDE AI assistant directly without API calls.",
          },
        ],
      },
    ];

    res.json({
      hasYouTubeApiKey: Boolean(getConfiguredSecret("YOUTUBE_API_KEY")),
      providers,
    });
  });

  // 4. API Route: Single-Video Detailed Summary (Concise yet complete & explanatory)
  app.post("/api/ai/summarize-video", aiApiLimiter, async (req, res) => {
    try {
      const {
        video,
        transcript,
        formattedWithTimestamps,
        provider = "gemini",
        model = "gemini-4-hydrogen",
        detailLevel = "concise",
        generalPrompt,
        videoCustomPrompt,
      } = req.body;
      if (!video || !video.title) {
        return res.status(400).json({ error: "Missing video metadata" });
      }
      if (video.videoId && !YOUTUBE_VIDEO_ID_RE.test(String(video.videoId))) {
        return res.status(400).json({ error: "Invalid videoId format" });
      }

      const rawContext =
        formattedWithTimestamps && formattedWithTimestamps.trim().length > 40
          ? formattedWithTimestamps
          : transcript && transcript.trim().length > 20
          ? transcript
          : "";

      const cappedTranscript = rawContext
        ? rawContext.substring(0, 110000)
        : `[No subtitles available. Synthesize thoroughly from the video metadata, chapters, tags, and full description below.]`;

      const chaptersText =
        Array.isArray(video.chapters) && video.chapters.length > 0
          ? video.chapters.map((c: any) => `- ${c.time} ${c.title}`).join("\n")
          : "None detected";

      const depthRule =
        detailLevel === "exhaustive"
          ? "3. EXHAUSTIVE EXPLANATORY DEPTH: Produce thorough, comprehensive study notes with full step-by-step walkthroughs, verbatim code/commands/formulas, concrete examples, rationale, and edge cases so every detail from the transcript is preserved."
          : "3. CONCISE YET COMPLETE & EXPLANATORY: Eliminate greetings, filler, sponsor chatter, and verbal repetition, while retaining 100% of the substantive facts, concepts, steps, tools, metrics, examples, and caveats. Never write vague one-liners or say 'etc.' — explain *what* each point is, *how* it works, and *why* it matters in crisp, scannable Markdown.";

      const cleanGeneralPrompt = typeof generalPrompt === "string" ? generalPrompt.trim() : "";
      const cleanVideoCustomPrompt = typeof videoCustomPrompt === "string" ? videoCustomPrompt.trim() : "";

      const baseRulesBlock = cleanGeneralPrompt
        ? `GENERAL SUMMARIZATION INSTRUCTIONS (USER CONFIGURED):\n${cleanGeneralPrompt}\n\nQUALITY & STRUCTURE STANDARDS:\n1. COMPLETE TRANSCRIPT COVERAGE: Walk through the entire transcript from beginning to end; do not skip middle or concluding sections.\n2. CLEAN MARKDOWN STRUCTURE: Start with a 2-3 sentence Overview, organize into logical ### section headings, use bold lead-ins (**Term/Step**: explanation), numbered workflows where sequential, and fenced code/formula blocks if spoken.\n${depthRule}\n4. FAITHFULNESS: Only report facts supported by the transcript, chapters, tags, or video description.\n5. Return ONLY valid JSON matching the requested schema.`
        : `STRICT SUMMARIZATION STANDARDS:\n1. ZERO OMISSION FROM TRANSCRIPT: Walk through the entire transcript from start to finish and capture EVERY concept, argument, step, tool, command, parameter, metric, example, analogy, caveat, and conclusion. Never skip middle or ending segments.\n2. CLEAN MARKDOWN STRUCTURE: Start with a crisp 2-3 sentence **Overview**, organize body into clear \`###\` thematic/chronological sections, use bold lead-in bullets (\`- **Concept / Step**: ...\`), numbered lists for sequences, and fenced code/formulas when technical specifics appear. Include a \`### Nuances, Trade-offs & Caveats\` section when applicable.\n${depthRule}\n4. STAY FAITHFUL TO THE SOURCE: Only include information grounded in the transcript, chapters, tags, or video description.\n5. Return ONLY valid JSON matching the requested schema.`;

      const videoOverrideBlock = cleanVideoCustomPrompt
        ? `\n\nSPECIFIC CUSTOM PROMPT FOR THIS VIDEO (PRIORITIZE & APPLY CAREFULLY):\n${cleanVideoCustomPrompt}`
        : "";

      const systemInstruction = `You are an expert technical analyst and precision knowledge distiller.
Your task is to read a single YouTube video's full transcript and metadata, and produce a well-structured, concise yet complete and thoroughly explanatory summary following the rules and JSON schema.

${baseRulesBlock}${videoOverrideBlock}`;

      const userPrompt = `VIDEO METADATA:
- Title: ${video.title}
- Channel: ${video.channelTitle || "Unknown"}
- Duration: ${video.duration || "Unknown"}
- Tags: ${Array.isArray(video.tags) && video.tags.length > 0 ? video.tags.slice(0, 20).join(", ") : "None"}
- Chapters:
${chaptersText}

VIDEO DESCRIPTION:
${(video.description || "N/A").substring(0, 5000)}

FULL SUBTITLES / TRANSCRIPT:
${cappedTranscript}${
        cleanVideoCustomPrompt
          ? `\n\nVIDEO-SPECIFIC CUSTOM REQUEST:\n${cleanVideoCustomPrompt}`
          : ""
      }

Generate the complete, well-structured, concise yet explanatory JSON summary covering everything in this video.`;

      if (provider === "openai") {
        const parsed = await callOpenAIJson(model, systemInstruction, userPrompt);
        return res.json({ ...parsed, modelUsed: model });
      }
      if (provider === "anthropic") {
        const parsed = await callAnthropicJson(model, systemInstruction, userPrompt);
        return res.json({ ...parsed, modelUsed: model });
      }

      // Default: Gemini server-side SDK with resilient retry/fallback
      const ai = getGeminiClient();
      const allowedGeminiModel = ["gemini-4-hydrogen", "gemini-3.1-flash-lite"].includes(model)
        ? model
        : "gemini-4-hydrogen";

      const summarySchemaConfig = {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: {
              type: Type.STRING,
              description:
                "Well-structured Markdown notes starting with a brief Overview, followed by ### headings, bold lead-in bullets, numbered workflows, and caveats. Must be concise (no filler) yet complete and explanatory enough that NO information, step, example, metric, or nuance from the video transcript is left out.",
            },
            mainTheme: {
              type: Type.STRING,
              description: "Concise 1-sentence core thesis or theme of this video.",
            },
            keyClaims: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Specific facts, arguments, mechanisms, or technical claims with brief explanatory context.",
            },
            keyTakeaways: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Actionable, concrete takeaways from the video.",
            },
            topicsCovered: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Short topic labels covered in this video.",
            },
            contribution: {
              type: Type.STRING,
              description: "1-2 sentence synthesis of what unique knowledge this video adds.",
            },
          },
          required: ["summary", "mainTheme", "keyClaims", "keyTakeaways", "topicsCovered", "contribution"],
        },
      };

      let result: { text: string; modelUsed: string };

      if (rawContext) {
        result = await generateGeminiResilient(ai, allowedGeminiModel, userPrompt, summarySchemaConfig, 85000);
      } else {
        const ytPart: any = {
          fileData: { fileUri: `https://www.youtube.com/watch?v=${video.videoId}` },
        };
        if (video.durationSeconds && video.durationSeconds > 1800) {
          ytPart.videoMetadata = { startOffset: "0s", endOffset: "1800s" };
        }
        try {
          result = await generateGeminiResilient(
            ai,
            allowedGeminiModel,
            [ytPart, { text: userPrompt }],
            summarySchemaConfig,
            90000
          );
        } catch (fileErr: any) {
          const errMsg = String(fileErr?.message || "");
          if (errMsg.includes("API_KEY_INVALID") || errMsg.includes("API key not valid")) {
            throw fileErr;
          }
          console.warn(`Direct YouTube fileData failed for ${video.videoId}, falling back to metadata summary:`, errMsg.slice(0, 150));
          result = await generateGeminiResilient(ai, allowedGeminiModel, userPrompt, summarySchemaConfig, 65000);
        }
      }

      const parsed = safeParseJson(result.text);
      if (!parsed.summary) {
        return res.status(502).json({ error: "Model returned an empty video summary." });
      }
      return res.json({ ...parsed, modelUsed: result.modelUsed });
    } catch (error: any) {
      console.error("Summarize Video Error:", error);
      const status = error?.status || error?.code || 500;
      const numericStatus = typeof status === "number" && status >= 400 && status < 600 ? status : 500;
      return res.status(numericStatus).json({
        error: error?.message || "Failed to summarize video",
      });
    }
  });

  // 5. API Route: Cumulative Master Blog Synthesis (Supports both Per-Video Cumulative Rewrite & Single-Pass Compilation)
  app.post("/api/ai/compile-blog", aiApiLimiter, async (req, res) => {
    try {
      const {
        playlistTitle,
        summaries,
        provider = "gemini",
        model = "gemini-4-hydrogen",
        masterBlogPrompt,
        customBlogPrompt,
        existingMasterBlog,
        incrementalVideo,
      } = req.body;

      const isIncremental = Boolean(incrementalVideo && incrementalVideo.summary);
      if (!isIncremental && (!Array.isArray(summaries) || summaries.length === 0)) {
        return res.status(400).json({ error: "At least one video summary is required to compile the Master Blog." });
      }

      const cleanMasterPrompt = typeof masterBlogPrompt === "string" ? masterBlogPrompt.trim() : "";
      const cleanCustomBlogPrompt = typeof customBlogPrompt === "string" ? customBlogPrompt.trim() : "";
      const cleanExistingBlog = typeof existingMasterBlog === "string" ? existingMasterBlog.trim() : "";

      const customBlogAddon = cleanCustomBlogPrompt
        ? `\n\nOPTIONAL CUSTOM MASTER BLOG REQUEST (PRIORITIZE & INCORPORATE CAREFULLY):\n${cleanCustomBlogPrompt}`
        : "";

      let systemInstruction = "";
      let userPrompt = "";

      if (isIncremental) {
        const incVid = incrementalVideo.video || {};
        const incSum = incrementalVideo.summary;
        const incTranscript =
          typeof incrementalVideo.transcript === "string"
            ? incrementalVideo.transcript.trim().substring(0, 55000)
            : "";
        const vidIndex = incrementalVideo.videoIndex || 1;
        const totalVids = incrementalVideo.totalVideos || (Array.isArray(summaries) ? summaries.length : 1);

        const baseCumulativeRules = cleanMasterPrompt
          ? `USER-CONFIGURED MASTER BLOG INSTRUCTIONS:\n${cleanMasterPrompt}\n\nCUMULATIVE MERGE & REWRITE RULES:\n- Preserve EVERY substantive fact, step, example, metric, and explanation already present in the Existing Master Blog.\n- Cumulatively weave in all new insights from the incoming video transcript & summary, rearranging chapters and rewriting transitions so the entire Master Blog stays unified, logically ordered, and deeply explanatory.\n- Return ONLY valid JSON matching the requested schema.`
          : `YOUR MISSION (CUMULATIVE COLLECTION, REARRANGEMENT & REWRITE — VIDEO ${vidIndex} OF ${totalVids}):
You are progressively building ONE comprehensive, publication-grade Master Blog as each video transcript & summary is passed in.

STRICT REQUIREMENTS:
1. ZERO LOSS OF PREVIOUS KNOWLEDGE: If an Existing Master Blog is provided, you MUST retain EVERY important concept, step, example, metric, command, nuance, and explanation from it. Do NOT shrink or delete prior details as new videos arrive.
2. COMPLETE INGESTION OF NEW VIDEO: Carefully extract every important idea, workflow, example, nuance, and detail from the incoming video's transcript and summary.
3. REARRANGE & REWRITE COHESIVELY (NEVER APPEND AWKWARDLY): Do NOT simply tack a "Video ${vidIndex}" section onto the bottom. Merge overlapping concepts, place related ideas from earlier videos and the new video side-by-side inside logical progressive thematic chapters (# Title, ## Chapters, ### Subsections), clarify relationships/contrasts, and rewrite transitions so the entire blog reads as one seamless, deeply detailed master guide.
4. EXPLANATORY & WELL-STRUCTURED PROSE: Use clear headings, explanatory paragraphs, bold key terms, numbered steps for workflows, comparison tables/lists where useful, and blockquote callouts for core principles.
5. Return ONLY valid JSON matching the requested schema.`;

        systemInstruction = `You are a master editorial architect performing cumulative knowledge synthesis.

${baseCumulativeRules}${customBlogAddon}`;

        userPrompt = `PLAYLIST TITLE: ${playlistTitle || "YouTube Research Playlist"}
CUMULATIVE PROGRESS: Integrating Video ${vidIndex} of ${totalVids}

${
  cleanExistingBlog
    ? `=== EXISTING CUMULATIVE MASTER BLOG (MUST PRESERVE ALL DETAILS & REARRANGE/REWRITE WITH NEW VIDEO) ===
${cleanExistingBlog}

======================================================================
`
    : `=== INITIAL FOUNDATION (FIRST VIDEO IN CUMULATIVE BLOG) ===\n`
}
=== INCOMING VIDEO ${vidIndex}: ${incSum.title || incVid.title} (${incSum.videoId || incVid.videoId}) ===
Channel: ${incSum.channelTitle || incVid.channelTitle || "Unknown"} | Duration: ${incSum.duration || incVid.duration || "N/A"}
Main Theme: ${incSum.mainTheme || ""}
Topics: ${(incSum.topicsCovered || []).join(", ")}
Key Claims:
${(incSum.keyClaims || []).map((c: string) => `- ${c}`).join("\n")}
Key Takeaways:
${(incSum.keyTakeaways || []).map((t: string) => `- ${t}`).join("\n")}

DETAILED VIDEO SUMMARY:
${incSum.summary || ""}
${
  incTranscript
    ? `\nRAW TRANSCRIPT EXCERPT / REFERENCE (check for any fine-grained details, commands, examples, or nuances):\n${incTranscript}`
    : ""
}${
          cleanCustomBlogPrompt
            ? `\n\nADDITIONAL CUSTOM MASTER BLOG INSTRUCTIONS:\n${cleanCustomBlogPrompt}`
            : ""
        }

Produce the updated, rearranged, and rewritten cumulative Master Blog now (preserving all details from before and from this video).`;
      } else {
        // Single-Pass Cumulative Compilation (with optional existingMasterBlog if adding a batch)
        const formattedSummaries = summaries
          .map(
            (s: any, idx: number) => `=== VIDEO ${idx + 1}: ${s.title} ===
Video ID: ${s.videoId}
Channel: ${s.channelTitle || "Unknown"} | Duration: ${s.duration || "N/A"}
Main Theme: ${s.mainTheme}
Topics: ${(s.topicsCovered || []).join(", ")}
Key Claims:
${(s.keyClaims || []).map((c: string) => `- ${c}`).join("\n")}
Key Takeaways:
${(s.keyTakeaways || []).map((t: string) => `- ${t}`).join("\n")}
Detailed Video Summary:
${s.summary}
`
          )
          .join("\n----------------------------------------\n\n");

        const baseMission = cleanMasterPrompt
          ? `USER-CONFIGURED MASTER BLOG INSTRUCTIONS:\n${cleanMasterPrompt}\n\nADDITIONAL OUTPUT REQUIREMENTS:\n- Preserve all important details from every video summary (and any Existing Master Blog if provided), rearrange them into unified thematic chapters, and rewrite into cohesive prose.\n- Also output clean thematic topicClusters grouping the processed videoIds by theme.\n- Return ONLY valid JSON matching the requested schema.`
          : `YOUR MISSION:
Perform a cumulative collection, structural rearrangement, and deep editorial rewrite of all selected video summaries into ONE cohesive, well-structured, deeply detailed Master Blog article.

STRICT REQUIREMENTS:
1. COVER EVERYTHING WITHOUT OMISSION: Every meaningful concept, explanation, step, command, comparison, statistic, caveat, and example across all video summaries (and any Existing Master Blog if provided) must be preserved and woven into the Master Blog.
2. REARRANGE & REWRITE LOGICALLY (NOT A LAZY VIDEO-BY-VIDEO LIST): Synthesize across videos! Group related concepts into progressive thematic chapters/sections (foundations -> core mechanisms -> practical workflows & examples -> trade-offs -> takeaways), resolve or highlight contrasting perspectives across videos, and rewrite seamlessly so it reads like a single authoritative reference book/guide.
3. THOROUGH EXPLANATIONS: Write clear, engaging, publication-grade Markdown prose with descriptive headings (#, ##, ###), explanatory paragraphs, numbered procedures, bulleted breakdowns, and callout blockquotes for core principles.
4. TOPIC CLUSTERS: Also output clean thematic clusters grouping the processed videoIds by theme.
5. Return ONLY valid JSON matching the requested schema.`;

        systemInstruction = `You are a master editorial writer and knowledge synthesis engine.
You will receive the COMPLETE collection of AI-generated summaries for all selected videos in a YouTube playlist.

${baseMission}${customBlogAddon}`;

        userPrompt = `PLAYLIST TITLE: ${playlistTitle || "YouTube Research Playlist"}
TOTAL VIDEOS TO SYNTHESIZE: ${summaries.length}
${
  cleanExistingBlog
    ? `\n=== EXISTING MASTER BLOG TO MERGE, PRESERVE & REARRANGE WITH NEW SUMMARIES ===\n${cleanExistingBlog}\n\n======================================================================\n`
    : ""
}
COMPLETE COLLECTION OF VIDEO SUMMARIES:
${formattedSummaries}${
          cleanCustomBlogPrompt
            ? `\n\nADDITIONAL CUSTOM MASTER BLOG INSTRUCTIONS:\n${cleanCustomBlogPrompt}`
            : ""
        }

Compile the comprehensive, rearranged, and rewritten Master Blog and thematic topic clusters now.`;
      }

      if (provider === "openai") {
        const parsed = await callOpenAIJson(model, systemInstruction, userPrompt);
        return res.json({ ...parsed, modelUsed: model });
      }
      if (provider === "anthropic") {
        const parsed = await callAnthropicJson(model, systemInstruction, userPrompt);
        return res.json({ ...parsed, modelUsed: model });
      }

      const ai = getGeminiClient();
      const allowedGeminiModel = ["gemini-4-hydrogen", "gemini-3.1-flash-lite"].includes(model)
        ? model
        : "gemini-4-hydrogen";

      const { text: responseText, modelUsed } = await generateGeminiResilient(
        ai,
        allowedGeminiModel,
        userPrompt,
        {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              masterBlog: {
                type: Type.STRING,
                description:
                  "Complete, deeply detailed, well-structured Markdown Master Blog that cumulatively collects, rearranges into thematic chapters, and rewrites all content without omitting any important information.",
              },
              topicClusters: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    theme: { type: Type.STRING },
                    description: { type: Type.STRING },
                    videoIds: { type: Type.ARRAY, items: { type: Type.STRING } },
                  },
                  required: ["theme", "description", "videoIds"],
                },
              },
              synthesisOverview: {
                type: Type.STRING,
                description: "1-2 sentence summary of how the master blog unified and rearranged the material.",
              },
            },
            required: ["masterBlog", "topicClusters", "synthesisOverview"],
          },
        },
        120000
      );

      const parsed = safeParseJson(responseText);
      if (!parsed.masterBlog) {
        return res.status(502).json({ error: "Model returned an empty Master Blog." });
      }
      return res.json({ ...parsed, modelUsed });
    } catch (error: any) {
      console.error("Compile Blog Error:", error);
      const status = error?.status || error?.code || 500;
      const numericStatus = typeof status === "number" && status >= 400 && status < 600 ? status : 500;
      return res.status(numericStatus).json({
        error: error?.message || "Failed to compile Master Blog",
      });
    }
  });

  // Vite dev middleware vs. production static bundle serving
  const isCompiledBundle =
    typeof __filename === "string" && path.basename(__filename) === "server.cjs";
  const isProduction = process.env.NODE_ENV === "production" || isCompiledBundle;

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    const indexHtmlPath = path.join(distPath, "index.html");
    if (!fs.existsSync(indexHtmlPath)) {
      console.warn("dist/index.html not found. Run `npm run build` before starting in production mode.");
    }
    app.use(express.static(distPath, { maxAge: "1d" }));
    app.get("*", (req, res) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ error: "API route not found." });
      }
      return res.sendFile(indexHtmlPath);
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(
      `ChronicleAI server listening on http://0.0.0.0:${PORT} (${isProduction ? "production" : "development"})`
    );
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

startServer();
