import {
  AIEngineMode,
  AIProviderOption,
  ResearchNote,
  RuntimeAIConfig,
  SynthJobState,
  TopicCluster,
  TranscriptPayload,
  VideoMetadata,
} from './types';

export const DEFAULT_VIDEO_SUMMARY_PROMPT = `Produce a well-structured, concise yet COMPLETE and explanatory Markdown summary of this video from start to finish.
- ZERO OMISSION FROM TRANSCRIPT: Walk through every concept, step, workflow, tool, command, configuration, metric, example, analogy, caveat, and conclusion across the entire transcript. Do not skip middle or ending sections.
- CONCISE & HIGH-SIGNAL: Strip conversational filler, greetings, repetition, and sponsor chatter, while packing 100% of the substantive facts into crisp, scannable notes.
- EXPLANATORY DEPTH: Never use vague one-liners. Explain *what* each idea is, *how* it works, and *why* it matters. Preserve exact code snippets, commands, formulas, and numerical examples when spoken.
- CLEAN STRUCTURE: Start with a 2-3 sentence Overview, organize body into clear ### Section Headings following the video's flow, use bold lead-ins for bullets, numbered lists for sequences, and include a Nuances & Caveats section if trade-offs are discussed.`;

export const DEFAULT_MASTER_BLOG_PROMPT = `Perform a cumulative collection, structural rearrangement, and deep editorial rewrite of all selected video summaries (and transcripts) into ONE cohesive, publication-grade Master Blog in Markdown.
- COMPLETE CUMULATIVE RETENTION: Preserve EVERY meaningful concept, explanation, workflow step, comparison, tool, statistic, example, and caveat across all included videos without dropping details.
- STRUCTURAL REARRANGEMENT: Do NOT list "Video 1, Video 2" sequentially. Synthesize across videos by reorganizing all material into logical, progressive thematic chapters (foundations -> architecture/core mechanisms -> workflows/examples -> trade-offs & best practices -> conclusions).
- SEAMLESS REWRITE: Rewrite merged ideas into smooth, unified, deeply explanatory prose with clear # / ## / ### headings, bold key concepts, numbered procedures, comparison breakdowns, and blockquote callouts for core principles.`;

export interface AIConfigResponse {
  hasYouTubeApiKey: boolean;
  providers: AIProviderOption[];
}

async function safeFetchJson(resp: Response): Promise<any> {
  const raw = await resp.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Server returned invalid response (${resp.status}): ${raw.slice(0, 120)}`);
  }
}

export async function fetchAIConfig(refresh = false): Promise<AIConfigResponse> {
  const resp = await fetch(`/api/ai/config${refresh ? '?refresh=1' : ''}`);
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || 'Failed to load AI configuration');
  }
  return data;
}

export async function discoverModelsViaServer(
  runtimeConfig?: RuntimeAIConfig,
  refresh = true
): Promise<AIConfigResponse> {
  const resp = await fetch('/api/ai/discover-models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runtimeConfig, refresh }),
  });
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || 'Failed to discover AI models');
  }
  return data;
}

export async function summarizeVideoViaServer(params: {
  video: VideoMetadata;
  transcript: TranscriptPayload;
  provider: AIEngineMode;
  model: string;
  detailLevel?: 'concise' | 'exhaustive';
  generalPrompt?: string;
  videoCustomPrompt?: string;
  runtimeConfig?: RuntimeAIConfig;
  signal?: AbortSignal;
}): Promise<{
  summary: string;
  mainTheme: string;
  keyClaims: string[];
  keyTakeaways: string[];
  topicsCovered: string[];
  contribution: string;
  modelUsed?: string;
}> {
  const resp = await fetch('/api/ai/summarize-video', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      video: params.video,
      transcript: params.transcript.text,
      formattedWithTimestamps: params.transcript.formattedWithTimestamps,
      provider: params.provider,
      model: params.model,
      detailLevel: params.detailLevel || 'concise',
      generalPrompt: params.generalPrompt?.trim() || undefined,
      videoCustomPrompt: params.videoCustomPrompt?.trim() || undefined,
      runtimeConfig: params.runtimeConfig,
    }),
  });
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || `Server error (${resp.status})`);
  }
  return data;
}

export async function compileMasterBlogViaServer(params: {
  playlistTitle: string;
  summaries: ResearchNote[];
  provider: AIEngineMode;
  model: string;
  masterBlogPrompt?: string;
  customBlogPrompt?: string;
  existingMasterBlog?: string;
  incrementalVideo?: {
    video: VideoMetadata;
    summary: ResearchNote;
    transcript?: string;
    videoIndex: number;
    totalVideos: number;
  };
  runtimeConfig?: RuntimeAIConfig;
  signal?: AbortSignal;
}): Promise<{
  masterBlog: string;
  topicClusters: TopicCluster[];
  synthesisOverview: string;
  modelUsed?: string;
}> {
  const resp = await fetch('/api/ai/compile-blog', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      playlistTitle: params.playlistTitle,
      summaries: params.summaries,
      provider: params.provider,
      model: params.model,
      masterBlogPrompt: params.masterBlogPrompt?.trim() || undefined,
      customBlogPrompt: params.customBlogPrompt?.trim() || undefined,
      existingMasterBlog: params.existingMasterBlog?.trim() || undefined,
      incrementalVideo: params.incrementalVideo,
      runtimeConfig: params.runtimeConfig,
    }),
  });
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || `Server error (${resp.status})`);
  }
  return data;
}

// --- Background Synthesis Jobs (survive browser tab reload / discarding) ---

export async function startBackgroundSynthJob(params: {
  playlistKey: string;
  playlistTitle: string;
  videos: VideoMetadata[];
  selectedVideoIds: string[];
  provider: AIEngineMode;
  model: string;
  detailLevel: 'concise' | 'exhaustive';
  blogStrategy: 'cumulative-per-video' | 'single-pass';
  generalPrompt?: string;
  videoCustomPrompts?: Record<string, string>;
  masterBlogPrompt?: string;
  customBlogPrompt?: string;
  compileMasterBlogAfter: boolean;
  stayOnMasterBlog: boolean;
  retryFailedOnly?: boolean;
  forceRebuildBlog?: boolean;
  existingTranscripts?: Record<string, TranscriptPayload>;
  existingNotes?: ResearchNote[];
  existingBlog?: string;
  existingBlogVideoIds?: string[];
  existingVideoErrors?: Record<string, string>;
  runtimeConfig?: RuntimeAIConfig;
}): Promise<{ jobId: string; job: SynthJobState }> {
  const resp = await fetch('/api/jobs/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || `Failed to start synthesis job (${resp.status})`);
  }
  return data;
}

export async function fetchBackgroundSynthJob(jobId: string): Promise<SynthJobState> {
  const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || `Failed to fetch job status (${resp.status})`);
  }
  return data.job;
}

export async function fetchLatestBackgroundSynthJob(
  playlistKey?: string
): Promise<SynthJobState | null> {
  const q = playlistKey ? `?playlistKey=${encodeURIComponent(playlistKey)}` : '';
  const resp = await fetch(`/api/jobs/latest${q}`);
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    return null;
  }
  return data.job || null;
}

export async function cancelBackgroundSynthJob(jobId: string): Promise<SynthJobState> {
  const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  const data = await safeFetchJson(resp);
  if (!resp.ok) {
    throw new Error(data.error || `Failed to stop synthesis job (${resp.status})`);
  }
  return data.job;
}

// --- IDE Chat Assistant Prompt Generators & Parsers (Zero-Token / Codex / Antigravity / AI Studio Chat) ---

export interface ExtractedVideoBundle {
  video: VideoMetadata;
  transcript: TranscriptPayload;
}

export function buildIDESummariesPrompt(
  playlistTitle: string,
  bundles: ExtractedVideoBundle[],
  options?: {
    generalPrompt?: string;
    videoCustomPrompts?: Record<string, string>;
  }
): string {
  const videoBlocks = bundles
    .map(({ video, transcript }, idx) => {
      const chapters =
        video.chapters && video.chapters.length > 0
          ? video.chapters.map((c) => `  - ${c.time} ${c.title}`).join('\n')
          : '  None';
      const content =
        transcript.formattedWithTimestamps && transcript.formattedWithTimestamps.trim().length > 20
          ? transcript.formattedWithTimestamps.substring(0, 35000)
          : transcript.text
          ? transcript.text.substring(0, 35000)
          : `[No subtitles available. Use description & chapters below.]`;

      const specificPrompt = options?.videoCustomPrompts?.[video.videoId]?.trim();
      const customLine = specificPrompt
        ? `\n- CUSTOM INSTRUCTIONS FOR THIS SPECIFIC VIDEO:\n  ${specificPrompt}`
        : '';

      return `### VIDEO ${idx + 1}
- videoId: ${video.videoId}
- title: ${video.title}
- channelTitle: ${video.channelTitle}
- duration: ${video.duration || 'Unknown'}${customLine}
- chapters:
${chapters}
- description: ${(video.description || 'N/A').substring(0, 1800)}
- transcript:
${content}`;
    })
    .join('\n\n========================================\n\n');

  const generalInstructions = options?.generalPrompt?.trim() || DEFAULT_VIDEO_SUMMARY_PROMPT;

  return `You are an expert technical analyst and research summarizer.
Read the following ${bundles.length} YouTube video transcript(s) from the playlist "${playlistTitle}".

GENERAL SUMMARIZATION INSTRUCTIONS:
${generalInstructions}

(If any video above includes "CUSTOM INSTRUCTIONS FOR THIS SPECIFIC VIDEO", prioritize and incorporate those instructions for that video.)

Return ONLY valid JSON (no commentary outside JSON) matching this exact array schema:
[
  {
    "videoId": "exact videoId from above",
    "title": "exact title",
    "mainTheme": "1-sentence core thesis",
    "summary": "Well-structured, concise yet complete and explanatory Markdown notes covering every detail in the video transcript",
    "keyClaims": ["Detailed claim or fact 1", "Detailed claim or fact 2"],
    "keyTakeaways": ["Key takeaway 1", "Key takeaway 2"],
    "topicsCovered": ["Topic A", "Topic B"],
    "contribution": "1-2 sentence synthesis of unique value added by this video"
  }
]

PLAYLIST VIDEOS:
${videoBlocks}`;
}

export function buildIDEMasterBlogPrompt(
  playlistTitle: string,
  notes: ResearchNote[],
  options?: {
    masterBlogPrompt?: string;
    customBlogPrompt?: string;
  }
): string {
  const summariesBlock = notes
    .map(
      (n, idx) => `=== VIDEO ${idx + 1}: ${n.title} (${n.videoId}) ===
Main Theme: ${n.mainTheme}
Topics: ${(n.topicsCovered || []).join(', ')}
Key Claims:
${(n.keyClaims || []).map((c) => `- ${c}`).join('\n')}
Detailed Summary:
${n.summary}`
    )
    .join('\n\n----------------------------------------\n\n');

  const baseInstructions = options?.masterBlogPrompt?.trim() || DEFAULT_MASTER_BLOG_PROMPT;
  const customBlock = options?.customBlogPrompt?.trim()
    ? `\n\nOPTIONAL CUSTOM MASTER BLOG REQUEST (FOLLOW CAREFULLY):\n${options.customBlogPrompt.trim()}`
    : '';

  return `You are a master editorial writer. Below is the complete collection of ${notes.length} detailed video summaries from the playlist "${playlistTitle}".

BASE INSTRUCTIONS:
${baseInstructions}${customBlock}

Return the complete Master Blog in clean Markdown (starting with an H1 title).

VIDEO SUMMARIES:
${summariesBlock}`;
}

export function parseIDEJsonArrayResponse(
  rawText: string,
  bundles: ExtractedVideoBundle[]
): ResearchNote[] {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned);
  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.summaries) ? parsed.summaries : null;
  if (!arr || arr.length === 0) {
    throw new Error('Expected a JSON array of video summary objects.');
  }

  return arr.map((item: any, idx: number) => {
    const fallbackBundle = bundles[idx];
    const matchedBundle =
      bundles.find((b) => b.video.videoId === item.videoId) || fallbackBundle;

    return {
      videoId: item.videoId || matchedBundle?.video.videoId || `video-${idx + 1}`,
      title: item.title || matchedBundle?.video.title || `Video ${idx + 1}`,
      channelTitle: matchedBundle?.video.channelTitle,
      duration: matchedBundle?.video.duration,
      summary: item.summary || '',
      mainTheme: item.mainTheme || 'Synthesized via IDE Assistant',
      keyClaims: Array.isArray(item.keyClaims) ? item.keyClaims : [],
      keyTakeaways: Array.isArray(item.keyTakeaways) ? item.keyTakeaways : [],
      topicsCovered: Array.isArray(item.topicsCovered) ? item.topicsCovered : [],
      contribution: item.contribution || 'Imported from IDE Chat Assistant',
      subtitleSource: matchedBundle?.transcript.source,
      subtitleLanguage: matchedBundle?.transcript.language,
      isAutoGenerated: matchedBundle?.transcript.isAutoGenerated,
      hasTranscript: matchedBundle?.transcript.hasTranscript,
      wordCount: matchedBundle?.transcript.wordCount,
    };
  });
}
