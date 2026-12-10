import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckSquare,
  ChevronRight,
  ClipboardCopy,
  Download,
  ExternalLink,
  FileText,
  Film,
  Images,
  Layers,
  Loader2,
  NotebookPen,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  Sparkles,
  Square,
  StopCircle,
  Terminal,
  Wand2,
  X,
  Youtube,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AIEngineMode,
  AIProviderOption,
  AppMode,
  OutputMode,
  ReaderMode,
  ResearchNote,
  RuntimeAIConfig,
  SlideCapabilities,
  SlideItem,
  SlideJob,
  SlideJobSettings,
  SlideTaskStatus,
  SynthJobState,
  SynthesisState,
  TranscriptPayload,
  VideoMetadata,
  VideoSubTab,
} from './types';
import {
  createDefaultJobSettings,
  fetchSlideCapabilities,
  fetchSlideJobs,
  pollSlideTask,
  startYouTubeDownloadTask,
} from './slidesClient';
import { VideoSlidesWorkbench } from './components/VideoSlidesWorkbench';
import { VideoNotesPanel } from './components/VideoNotesPanel';
import { SlidesStudioMode } from './components/SlidesStudioMode';
import {
  DEFAULT_MASTER_BLOG_PROMPT,
  DEFAULT_VIDEO_SUMMARY_PROMPT,
  ExtractedVideoBundle,
  buildIDEMasterBlogPrompt,
  buildIDESummariesPrompt,
  cancelBackgroundSynthJob,
  discoverModelsViaServer,
  fetchAIConfig,
  fetchBackgroundSynthJob,
  fetchLatestBackgroundSynthJob,
  parseIDEJsonArrayResponse,
  startBackgroundSynthJob,
} from './aiClient';
import {
  PersistedWorkspaceSnapshot,
  clearWorkspaceSnapshot,
  loadWorkspaceSnapshot,
  sanitizeNoteArray,
  saveWorkspaceSnapshot,
} from './workspaceStorage';

type DetailLevel = 'concise' | 'exhaustive';
type VideoPromptMode = 'default' | 'default-plus-custom' | 'custom';
type BlogPromptMode = 'default' | 'custom';
type BlogSynthesisStrategy = 'cumulative-per-video' | 'single-pass';

const SLIDE_SETTINGS_STORAGE_KEY = 'chronicle_slide_settings_v1';
const VIDEO_NOTES_STORAGE_KEY = 'chronicle_video_notes_v1';
const RUNTIME_AI_CONFIG_KEY = 'chronicle_ai_runtime_keys_v1';

function loadSavedRuntimeConfig(): RuntimeAIConfig {
  try {
    const raw = localStorage.getItem(RUNTIME_AI_CONFIG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function loadSavedRecord<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

interface UserSettings {
  defaultOutputMode: OutputMode;
  provider: AIEngineMode;
  model: string;
  detailLevel: DetailLevel;
  blogStrategy: BlogSynthesisStrategy;
  videoPromptMode: VideoPromptMode;
  videoPromptAddon: string;
  customVideoPrompt: string;
  masterBlogPromptMode: BlogPromptMode;
  customMasterBlogPrompt: string;
}

const SETTINGS_STORAGE_KEY = 'chronicle_ai_settings_v1';

const DEFAULT_SETTINGS: UserSettings = {
  defaultOutputMode: 'summaries-only',
  provider: 'gemini',
  model: 'gemini-4-hydrogen',
  detailLevel: 'concise',
  blogStrategy: 'cumulative-per-video',
  videoPromptMode: 'default',
  videoPromptAddon: '',
  customVideoPrompt: DEFAULT_VIDEO_SUMMARY_PROMPT,
  masterBlogPromptMode: 'default',
  customMasterBlogPrompt: DEFAULT_MASTER_BLOG_PROMPT,
};

function loadSavedSettings(): UserSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    const vMode: VideoPromptMode =
      parsed.videoPromptMode === 'default-plus-custom' || parsed.videoPromptMode === 'custom'
        ? parsed.videoPromptMode
        : 'default';
    const bMode: BlogPromptMode = parsed.masterBlogPromptMode === 'custom' ? 'custom' : 'default';
    const bStrat: BlogSynthesisStrategy =
      parsed.blogStrategy === 'single-pass' ? 'single-pass' : 'cumulative-per-video';
    return {
      defaultOutputMode:
        parsed.defaultOutputMode === 'summaries-and-blog' ? 'summaries-and-blog' : 'summaries-only',
      provider: parsed.provider || 'gemini',
      model: parsed.model || 'gemini-4-hydrogen',
      detailLevel: parsed.detailLevel === 'exhaustive' ? 'exhaustive' : 'concise',
      blogStrategy: bStrat,
      videoPromptMode: vMode,
      videoPromptAddon: typeof parsed.videoPromptAddon === 'string' ? parsed.videoPromptAddon : '',
      customVideoPrompt:
        typeof parsed.customVideoPrompt === 'string' && parsed.customVideoPrompt.trim()
          ? parsed.customVideoPrompt
          : DEFAULT_VIDEO_SUMMARY_PROMPT,
      masterBlogPromptMode: bMode,
      customMasterBlogPrompt:
        typeof parsed.customMasterBlogPrompt === 'string' && parsed.customMasterBlogPrompt.trim()
          ? parsed.customMasterBlogPrompt
          : DEFAULT_MASTER_BLOG_PROMPT,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function resolveGeneralVideoPrompt(s: UserSettings): string | undefined {
  if (s.videoPromptMode === 'custom') {
    return s.customVideoPrompt.trim() || undefined;
  }
  if (s.videoPromptMode === 'default-plus-custom') {
    const addon = s.videoPromptAddon.trim();
    if (!addon) return undefined;
    return `${DEFAULT_VIDEO_SUMMARY_PROMPT}\n\nADDITIONAL GENERAL CUSTOM INSTRUCTIONS:\n${addon}`;
  }
  return undefined;
}

function resolveMasterBlogPrompt(s: UserSettings): string | undefined {
  if (s.masterBlogPromptMode === 'custom') {
    return s.customMasterBlogPrompt.trim() || undefined;
  }
  return undefined;
}

export default function App() {
  const initialSettings = useMemo(() => loadSavedSettings(), []);

  // Playlist / Single Video & selection state
  const [playlistUrl, setPlaylistUrl] = useState('');
  const [playlistKey, setPlaylistKey] = useState('');
  const playlistKeyRef = useRef('');
  const [isSingleVideo, setIsSingleVideo] = useState(false);
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [playlistSource, setPlaylistSource] = useState('');
  const [playlistCue, setPlaylistCue] = useState('');
  const [videos, setVideos] = useState<VideoMetadata[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeVideoId, setActiveVideoId] = useState<string | null>(null);
  const [activeBgRunId, setActiveBgRunId] = useState<string | null>(null);
  const activeBgRunIdRef = useRef<string | null>(null);
  const hasHydratedWorkspaceRef = useRef(false);
  const activePollTimerRef = useRef<number | null>(null);
  const pollRunTokenRef = useRef(0);

  // Navigation & responsive layout state
  const [appMode, setAppMode] = useState<AppMode>('playlist');
  const [readerMode, setReaderMode] = useState<ReaderMode>('video');
  const [videoSubTab, setVideoSubTab] = useState<VideoSubTab>('summary');
  const [mobilePane, setMobilePane] = useState<'sidebar' | 'reader'>('sidebar');

  // Slide Extractor & Notes Workbench state
  const [slideCapabilities, setSlideCapabilities] = useState<SlideCapabilities | null>(null);
  const [slideJobs, setSlideJobs] = useState<SlideJob[]>([]);
  const [maxStudioJobs, setMaxStudioJobs] = useState<number>(5);
  const [activeStudioJobId, setActiveStudioJobId] = useState<string | null>(null);
  const [jobSettingsMap, setJobSettingsMap] = useState<Record<string, SlideJobSettings>>(() =>
    loadSavedRecord<SlideJobSettings>(SLIDE_SETTINGS_STORAGE_KEY)
  );
  const [videoNotesMap, setVideoNotesMap] = useState<Record<string, string>>(() =>
    loadSavedRecord<string>(VIDEO_NOTES_STORAGE_KEY)
  );
  const [playlistSlideLoadVideoId, setPlaylistSlideLoadVideoId] = useState<string | null>(null);
  const [playlistSlideLoadTask, setPlaylistSlideLoadTask] = useState<SlideTaskStatus | null>(null);
  const [playlistSlideLoadError, setPlaylistSlideLoadError] = useState<string | null>(null);
  const [playlistCurrentTsMap, setPlaylistCurrentTsMap] = useState<Record<string, number>>({});

  // Settings modal & persistent dynamic preferences
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<UserSettings>(initialSettings);
  const [draftSettings, setDraftSettings] = useState<UserSettings>(initialSettings);
  const liveSettingsRef = useRef<UserSettings>(initialSettings);

  const outputMode = settings.defaultOutputMode;
  const selectedProvider = settings.provider;
  const selectedModel = settings.model;

  // Optional per-video and per-Master-Blog custom prompts
  const [videoCustomPrompts, setVideoCustomPrompts] = useState<Record<string, string>>({});
  const videoCustomPromptsRef = useRef<Record<string, string>>({});
  const [isVideoPromptOpen, setIsVideoPromptOpen] = useState(false);
  const [customBlogPrompt, setCustomBlogPrompt] = useState('');
  const customBlogPromptRef = useRef<string>('');

  // Available AI engines from server + optional browser-local runtime keys
  const [providers, setProviders] = useState<AIProviderOption[]>([]);
  const [hasYouTubeApiKey, setHasYouTubeApiKey] = useState<boolean>(true);
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeAIConfig>(() => loadSavedRuntimeConfig());
  const [draftRuntimeConfig, setDraftRuntimeConfig] = useState<RuntimeAIConfig>(() =>
    loadSavedRuntimeConfig()
  );
  const runtimeConfigRef = useRef<RuntimeAIConfig>(runtimeConfig);
  const [isDiscoveringModels, setIsDiscoveringModels] = useState(false);
  const [showRuntimeKeys, setShowRuntimeKeys] = useState(false);
  const [customModelInput, setCustomModelInput] = useState('');

  // Processing & status state
  const [isLoadingPlaylist, setIsLoadingPlaylist] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isCompilingBlog, setIsCompilingBlog] = useState(false);
  const [singleVideoBusyId, setSingleVideoBusyId] = useState<string | null>(null);
  const [isFetchingSingleTranscript, setIsFetchingSingleTranscript] = useState(false);
  const [progress, setProgress] = useState({
    phase: '' as '' | 'subtitles' | 'summarizing' | 'compiling-blog' | 'done',
    current: 0,
    total: 0,
    status: '',
    activeVideoId: '',
  });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Per-video caches & cues
  const [transcriptMap, setTranscriptMap] = useState<Record<string, TranscriptPayload>>({});
  const transcriptMapRef = useRef<Record<string, TranscriptPayload>>({});
  const [videoErrors, setVideoErrors] = useState<Record<string, string>>({});
  const [videoCues, setVideoCues] = useState<Record<string, string>>({});

  const selectedIdsRef = useRef<Set<string>>(selectedIds);

  // IDE Assistant Workbench state
  const [ideBundles, setIdeBundles] = useState<ExtractedVideoBundle[]>([]);
  const [ideSummariesInput, setIdeSummariesInput] = useState('');
  const [ideBlogInput, setIdeBlogInput] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Synthesis results
  const [blogVideoIds, setBlogVideoIds] = useState<string[]>([]);
  const blogVideoIdsRef = useRef<string[]>([]);
  const [state, setState] = useState<SynthesisState>({
    currentBlog: '',
    researchNotes: [],
    topicClusters: [],
    changeLog: [],
  });
  const notesRef = useRef<ResearchNote[]>(state.researchNotes);
  const stateBlogRef = useRef<string>(state.currentBlog);

  useEffect(() => {
    selectedIdsRef.current = selectedIds;
  }, [selectedIds]);

  useEffect(() => {
    notesRef.current = state.researchNotes;
    stateBlogRef.current = state.currentBlog;
  }, [state.researchNotes, state.currentBlog]);

  useEffect(() => {
    transcriptMapRef.current = transcriptMap;
  }, [transcriptMap]);

  useEffect(() => {
    blogVideoIdsRef.current = blogVideoIds;
  }, [blogVideoIds]);

  useEffect(() => {
    playlistKeyRef.current = playlistKey;
  }, [playlistKey]);

  useEffect(() => {
    activeBgRunIdRef.current = activeBgRunId;
  }, [activeBgRunId]);

  const latestSnapshotRef = useRef<PersistedWorkspaceSnapshot | null>(null);
  latestSnapshotRef.current = {
    version: 1,
    updatedAt: Date.now(),
    playlistUrl,
    playlistKey,
    playlistTitle,
    playlistSource,
    playlistCue,
    isSingleVideo,
    videos,
    selectedIds: Array.from(selectedIds),
    activeVideoId,
    appMode,
    readerMode,
    videoSubTab,
    transcriptMap,
    state,
    blogVideoIds,
    videoCustomPrompts,
    customBlogPrompt,
    videoErrors,
    videoCues,
    ideBundles,
    ideSummariesInput,
    ideBlogInput,
    activeStudioJobId,
    activeBgRunId,
    videoNotesMap,
    jobSettingsMap,
  };

  useEffect(() => {
    if (!hasHydratedWorkspaceRef.current || !latestSnapshotRef.current) return;
    const snap = latestSnapshotRef.current;
    const timer = window.setTimeout(() => {
      void saveWorkspaceSnapshot(snap);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [
    playlistUrl,
    playlistKey,
    playlistTitle,
    playlistSource,
    playlistCue,
    isSingleVideo,
    videos,
    selectedIds,
    activeVideoId,
    appMode,
    readerMode,
    videoSubTab,
    transcriptMap,
    state,
    blogVideoIds,
    videoCustomPrompts,
    customBlogPrompt,
    videoErrors,
    videoCues,
    ideBundles,
    ideSummariesInput,
    ideBlogInput,
    activeStudioJobId,
    activeBgRunId,
    videoNotesMap,
    jobSettingsMap,
  ]);

  useEffect(() => {
    const flushWorkspace = () => {
      if (hasHydratedWorkspaceRef.current && latestSnapshotRef.current) {
        void saveWorkspaceSnapshot({ ...latestSnapshotRef.current, updatedAt: Date.now() });
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushWorkspace();
    };
    window.addEventListener('pagehide', flushWorkspace);
    window.addEventListener('beforeunload', flushWorkspace);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushWorkspace);
      window.removeEventListener('beforeunload', flushWorkspace);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  useEffect(() => {
    liveSettingsRef.current = settings;
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Ignore storage failures
    }
  }, [settings]);

  useEffect(() => {
    videoCustomPromptsRef.current = videoCustomPrompts;
  }, [videoCustomPrompts]);

  useEffect(() => {
    customBlogPromptRef.current = customBlogPrompt;
  }, [customBlogPrompt]);

  useEffect(() => {
    runtimeConfigRef.current = runtimeConfig;
    try {
      localStorage.setItem(RUNTIME_AI_CONFIG_KEY, JSON.stringify(runtimeConfig));
    } catch {
      // Ignore storage failures
    }
  }, [runtimeConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(SLIDE_SETTINGS_STORAGE_KEY, JSON.stringify(jobSettingsMap));
    } catch {
      // Ignore storage failures
    }
  }, [jobSettingsMap]);

  useEffect(() => {
    try {
      localStorage.setItem(VIDEO_NOTES_STORAGE_KEY, JSON.stringify(videoNotesMap));
    } catch {
      // Ignore storage failures
    }
  }, [videoNotesMap]);

  const refreshSlideJobs = async () => {
    try {
      const data = await fetchSlideJobs();
      setSlideJobs(data.jobs || []);
      setMaxStudioJobs(data.maxStudioJobs || 5);
    } catch (err) {
      console.warn('Could not load slide jobs:', err);
    }
  };

  const applyDiscoveredConfig = (cfg: { hasYouTubeApiKey: boolean; providers: AIProviderOption[] }) => {
    setProviders(cfg.providers);
    setHasYouTubeApiKey(cfg.hasYouTubeApiKey);
    const currentProv = cfg.providers.find((p) => p.id === liveSettingsRef.current.provider);
    if (currentProv && !currentProv.available) {
      const preferredOrder: AIEngineMode[] = ['gemini', 'openai', 'anthropic', 'local-cli', 'ide-assistant'];
      const fallbackProv =
        preferredOrder
          .map((id) => cfg.providers.find((p) => p.id === id && p.available))
          .find(Boolean) || cfg.providers.find((p) => p.available);
      if (fallbackProv) {
        const nextSettings: UserSettings = {
          ...liveSettingsRef.current,
          provider: fallbackProv.id,
          model: fallbackProv.models[0]?.id || '',
        };
        liveSettingsRef.current = nextSettings;
        setSettings(nextSettings);
        setDraftSettings(nextSettings);
      }
    }
  };

  const stopPollingSynthJob = () => {
    pollRunTokenRef.current += 1;
    if (activePollTimerRef.current !== null) {
      window.clearTimeout(activePollTimerRef.current);
      activePollTimerRef.current = null;
    }
  };

  const applySynthJobSnapshot = (job: SynthJobState) => {
    const incomingTranscripts = job.completedTranscripts || {};
    if (Object.keys(incomingTranscripts).length > 0) {
      transcriptMapRef.current = { ...transcriptMapRef.current, ...incomingTranscripts };
      setTranscriptMap((prev) => ({ ...prev, ...incomingTranscripts }));
    }

    const incomingEnriched = job.enrichedVideos || {};
    if (Object.keys(incomingEnriched).length > 0) {
      setVideos((prev) =>
        prev.map((v) =>
          incomingEnriched[v.videoId] ? { ...v, ...incomingEnriched[v.videoId] } : v
        )
      );
    }

    const incomingNotesMap = job.completedNotes || {};
    const incomingNotes = Object.values(incomingNotesMap);
    if (incomingNotes.length > 0 || job.currentBlog || job.topicClusters?.length) {
      setState((prev) => {
        const mergedNotes =
          incomingNotes.length > 0
            ? [
                ...prev.researchNotes.filter((n) => !incomingNotesMap[n.videoId]),
                ...incomingNotes,
              ]
            : prev.researchNotes;
        notesRef.current = mergedNotes;
      const nextBlog =
        job.currentBlog !== undefined
          ? job.currentBlog || (job.blogVideoIds?.length === 0 ? '' : prev.currentBlog)
          : prev.currentBlog;
      stateBlogRef.current = nextBlog;
        return {
          ...prev,
          researchNotes: mergedNotes,
          currentBlog: nextBlog,
          topicClusters:
            job.topicClusters && job.topicClusters.length > 0
              ? job.topicClusters
              : prev.topicClusters,
        };
      });
    }

    if (job.blogVideoIds && (job.blogVideoIds.length > 0 || job.currentBlog)) {
      blogVideoIdsRef.current = job.blogVideoIds;
      setBlogVideoIds(job.blogVideoIds);
    }

    if (job.mode === 'ide-extract' && Array.isArray(job.ideBundles) && job.ideBundles.length > 0) {
      setIdeBundles(job.ideBundles);
    }

    if (job.videoCues && Object.keys(job.videoCues).length > 0) {
      setVideoCues((prev) => ({ ...prev, ...job.videoCues }));
    }

    setVideoErrors((prev) => {
      const next = { ...prev, ...(job.videoErrors || {}) };
      for (const vid of Object.keys(incomingNotesMap)) {
        delete next[vid];
      }
      return next;
    });

    if (job.playlistCue) {
      setPlaylistCue(job.playlistCue);
    }

    setProgress({
      phase: job.phase || 'done',
      current: job.current || 0,
      total: job.total || 0,
      status: job.statusText || '',
      activeVideoId: job.activeVideoId || '',
    });

    const stillRunning = job.status === 'running';
    setIsProcessing(stillRunning);
    setIsCompilingBlog(stillRunning && job.phase === 'compiling-blog');

    if (!stillRunning) {
      activeBgRunIdRef.current = null;
      setActiveBgRunId(null);
      setSingleVideoBusyId(null);
      if (job.errorMsg) setErrorMsg(job.errorMsg);
      if (job.infoMsg) setInfoMsg(job.infoMsg);
      if (job.status === 'completed' && job.mode === 'ai' && job.compileMasterBlogAfter && job.currentBlog) {
        setReaderMode('master-blog');
        setMobilePane('reader');
      }
    }
  };

  const startPollingSynthJob = (jobId: string) => {
    stopPollingSynthJob();
    const myToken = pollRunTokenRef.current;

    const tick = async () => {
      if (pollRunTokenRef.current !== myToken) return;
      try {
        const job = await fetchBackgroundSynthJob(jobId);
        if (pollRunTokenRef.current !== myToken) return;
        applySynthJobSnapshot(job);
        if (job.status === 'running') {
          activePollTimerRef.current = window.setTimeout(tick, 900);
        } else {
          stopPollingSynthJob();
        }
      } catch {
        if (pollRunTokenRef.current !== myToken) return;
        // Tolerate brief hiccup when waking from sleep / backgrounding
        activePollTimerRef.current = window.setTimeout(tick, 2000);
      }
    };

    activePollTimerRef.current = window.setTimeout(tick, 750);
  };

  useEffect(() => {
    let cancelled = false;

    const init = async () => {
      try {
        const snap = await loadWorkspaceSnapshot();
        if (cancelled) return;
        if (snap) {
          setPlaylistUrl(snap.playlistUrl || '');
          playlistKeyRef.current = snap.playlistKey || '';
          setPlaylistKey(snap.playlistKey || '');
          setPlaylistTitle(snap.playlistTitle || '');
          setPlaylistSource(snap.playlistSource || '');
          setIsSingleVideo(Boolean(snap.isSingleVideo));

          const restoredVideos = Array.isArray(snap.videos) ? snap.videos : [];
          setVideos(restoredVideos);

          const restoredSel = new Set(Array.isArray(snap.selectedIds) ? snap.selectedIds : []);
          selectedIdsRef.current = restoredSel;
          setSelectedIds(restoredSel);
          setActiveVideoId(snap.activeVideoId || restoredVideos[0]?.videoId || null);

          if (snap.appMode) setAppMode(snap.appMode);
          if (snap.readerMode) setReaderMode(snap.readerMode);
          if (snap.videoSubTab) setVideoSubTab(snap.videoSubTab);

          const restoredTranscripts = snap.transcriptMap || {};
          transcriptMapRef.current = restoredTranscripts;
          setTranscriptMap(restoredTranscripts);

          const restoredNotes = sanitizeNoteArray(snap.state?.researchNotes);
          const restoredBlog = snap.state?.currentBlog || '';
          notesRef.current = restoredNotes;
          stateBlogRef.current = restoredBlog;
          setState({
            currentBlog: restoredBlog,
            researchNotes: restoredNotes,
            topicClusters: Array.isArray(snap.state?.topicClusters) ? snap.state.topicClusters : [],
            changeLog: Array.isArray(snap.state?.changeLog) ? snap.state.changeLog : [],
          });

          const restoredBlogIds = Array.isArray(snap.blogVideoIds) ? snap.blogVideoIds : [];
          blogVideoIdsRef.current = restoredBlogIds;
          setBlogVideoIds(restoredBlogIds);

          const restoredPrompts = snap.videoCustomPrompts || {};
          videoCustomPromptsRef.current = restoredPrompts;
          setVideoCustomPrompts(restoredPrompts);

          const restoredBlogPrompt = snap.customBlogPrompt || '';
          customBlogPromptRef.current = restoredBlogPrompt;
          setCustomBlogPrompt(restoredBlogPrompt);

          setVideoErrors(snap.videoErrors || {});
          const cleanedCues: Record<string, string> = {};
          for (const [k, v] of Object.entries(snap.videoCues || {})) {
            cleanedCues[k] =
              !snap.activeBgRunId && /^(Extracting|Summarizing)/i.test(v)
                ? 'Paused before completion — ready to resume'
                : v;
          }
          setVideoCues(cleanedCues);
          setPlaylistCue(snap.playlistCue || '');
          setIdeBundles(Array.isArray(snap.ideBundles) ? snap.ideBundles : []);
          setIdeSummariesInput(snap.ideSummariesInput || '');
          setIdeBlogInput(snap.ideBlogInput || '');
          if (snap.activeStudioJobId) setActiveStudioJobId(snap.activeStudioJobId);

          if (snap.videoNotesMap) {
            setVideoNotesMap((prev) => ({ ...snap.videoNotesMap, ...prev }));
          }
          if (snap.jobSettingsMap) {
            setJobSettingsMap((prev) => ({ ...snap.jobSettingsMap, ...prev }));
          }

          activeBgRunIdRef.current = snap.activeBgRunId || null;
          setActiveBgRunId(snap.activeBgRunId || null);

          hasHydratedWorkspaceRef.current = true;

          // Reconnect to active or recently completed background job on backend
          let recoveredJob: SynthJobState | null = null;
          if (snap.activeBgRunId) {
            try {
              recoveredJob = await fetchBackgroundSynthJob(snap.activeBgRunId);
            } catch {
              recoveredJob = null;
            }
          }
          if (!recoveredJob && snap.playlistKey) {
            try {
              const latest = await fetchLatestBackgroundSynthJob(snap.playlistKey);
              if (latest && (latest.status === 'running' || latest.updatedAt > (snap.updatedAt || 0))) {
                recoveredJob = latest;
              }
            } catch {
              // ignore
            }
          }

          if (!cancelled && recoveredJob) {
            applySynthJobSnapshot(recoveredJob);
            if (recoveredJob.status === 'running') {
              activeBgRunIdRef.current = recoveredJob.id;
              setActiveBgRunId(recoveredJob.id);
              startPollingSynthJob(recoveredJob.id);
              setInfoMsg('Reconnected to your background synthesis job seamlessly.');
            } else if (snap.activeBgRunId) {
              setInfoMsg(
                recoveredJob.infoMsg ||
                  'Restored your saved session and synced completed background progress.'
              );
            }
          } else if (!cancelled && snap.activeBgRunId) {
            activeBgRunIdRef.current = null;
            setActiveBgRunId(null);
            if (restoredVideos.length > 0) {
              setInfoMsg('Restored your saved videos, transcripts, summaries, prompts, and settings.');
            }
          } else if (!cancelled && restoredVideos.length > 0) {
            setInfoMsg('Restored your saved session automatically.');
          }
        }
      } finally {
        hasHydratedWorkspaceRef.current = true;
      }
    };

    void init();

    fetchSlideCapabilities()
      .then((cap) => !cancelled && setSlideCapabilities(cap))
      .catch(() => {});
    refreshSlideJobs();

    const rc = runtimeConfigRef.current;
    const hasRuntime = Boolean(
      rc.geminiApiKey?.trim() ||
        rc.openaiApiKey?.trim() ||
        rc.openaiBaseUrl?.trim() ||
        rc.anthropicApiKey?.trim()
    );

    const loader = hasRuntime ? discoverModelsViaServer(rc, false) : fetchAIConfig();
    loader
      .then((cfg) => !cancelled && applyDiscoveredConfig(cfg))
      .catch((err) => {
        console.warn('Could not load AI config:', err);
      });

    return () => {
      cancelled = true;
      stopPollingSynthJob();
    };
  }, []);

  const handleOpenSettings = () => {
    setDraftSettings(settings);
    setDraftRuntimeConfig(runtimeConfig);
    setCustomModelInput(settings.model || '');
    setIsSettingsOpen(true);
  };

  const handleDiscoverModels = async (overrideRuntime?: RuntimeAIConfig) => {
    setIsDiscoveringModels(true);
    setErrorMsg(null);
    try {
      const cfgToUse = overrideRuntime ?? draftRuntimeConfig;
      const res = await discoverModelsViaServer(cfgToUse, true);
      setProviders(res.providers);
      setHasYouTubeApiKey(res.hasYouTubeApiKey);
      if (overrideRuntime) {
        runtimeConfigRef.current = overrideRuntime;
        setRuntimeConfig(overrideRuntime);
      }
      const activeProv = res.providers.find((p) => p.id === draftSettings.provider);
      if (activeProv && activeProv.available && activeProv.models.length > 0) {
        const modelKnown = activeProv.models.some((m) => m.id === draftSettings.model);
        if (!modelKnown && !customModelInput.trim()) {
          setDraftSettings((prev) => ({ ...prev, model: activeProv.models[0].id }));
          setCustomModelInput(activeProv.models[0].id);
        }
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to discover models.');
    } finally {
      setIsDiscoveringModels(false);
    }
  };

  const handleQuickSwitchModel = (prov: AIEngineMode, mod: string) => {
    const nextSettings: UserSettings = {
      ...liveSettingsRef.current,
      provider: prov,
      model: mod,
    };
    liveSettingsRef.current = nextSettings;
    setSettings(nextSettings);
    setDraftSettings(nextSettings);
    if (prov === 'ide-assistant') {
      setPlaylistCue('Switched to IDE Chat Assistant (Zero-Token Prompt Mode)');
    } else {
      setPlaylistCue(`Active AI Engine: ${prov} • ${mod}`);
    }
  };

  const handleSaveSettings = () => {
    const resolvedModel = customModelInput.trim() || draftSettings.model;
    const normalized: UserSettings = {
      ...draftSettings,
      model: resolvedModel,
      customVideoPrompt: draftSettings.customVideoPrompt.trim()
        ? draftSettings.customVideoPrompt
        : DEFAULT_VIDEO_SUMMARY_PROMPT,
      customMasterBlogPrompt: draftSettings.customMasterBlogPrompt.trim()
        ? draftSettings.customMasterBlogPrompt
        : DEFAULT_MASTER_BLOG_PROMPT,
    };

    const cleanedRuntime: RuntimeAIConfig = {
      geminiApiKey: draftRuntimeConfig.geminiApiKey?.trim() || '',
      openaiApiKey: draftRuntimeConfig.openaiApiKey?.trim() || '',
      openaiBaseUrl: draftRuntimeConfig.openaiBaseUrl?.trim() || '',
      anthropicApiKey: draftRuntimeConfig.anthropicApiKey?.trim() || '',
    };

    runtimeConfigRef.current = cleanedRuntime;
    setRuntimeConfig(cleanedRuntime);
    liveSettingsRef.current = normalized;
    setSettings(normalized);
    discoverModelsViaServer(cleanedRuntime, false)
      .then((res) => {
        setProviders(res.providers);
        setHasYouTubeApiKey(res.hasYouTubeApiKey);
      })
      .catch(() => {});
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage failures
    }

    if (normalized.provider === 'ide-assistant') {
      setReaderMode('ide-workbench');
    } else if (readerMode === 'ide-workbench') {
      setReaderMode('video');
    }

    const activeModelLabel = normalized.model || normalized.provider;
    setIsSettingsOpen(false);
    setInfoMsg(
      `Settings saved and applied in real time (${normalized.defaultOutputMode === 'summaries-only' ? 'Summarize Only' : 'Summaries + Master Blog'} • ${activeModelLabel}).`
    );
  };

  const extractPlaylistId = (input: string) => {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const match = trimmed.match(/[&?]list=([^&]+)/);
    if (match) return match[1];
    if (/^(PL|UU|LL|FL|OLAK5uy_)[A-Za-z0-9_-]{8,}$/.test(trimmed)) {
      return trimmed;
    }
    return null;
  };

  const extractVideoId = (input: string): string | null => {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
    try {
      const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(normalized);
      const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
      if (host === 'youtu.be') {
        const seg = parsed.pathname.split('/').filter(Boolean)[0];
        if (seg && /^[A-Za-z0-9_-]{11}$/.test(seg)) return seg;
      }
      if (host.endsWith('youtube.com') || host === 'youtube-nocookie.com') {
        const vParam = parsed.searchParams.get('v');
        if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (['shorts', 'live', 'embed', 'v'].includes(parts[0]) && parts[1] && /^[A-Za-z0-9_-]{11}$/.test(parts[1])) {
          return parts[1];
        }
      }
    } catch {
      const m = trimmed.match(/(?:[?&]v=|youtu\.be\/|\/(?:shorts|live|embed)\/)([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
    }
    return null;
  };

  const detectedUrlPlaylistId = useMemo(() => extractPlaylistId(playlistUrl), [playlistUrl]);
  const detectedUrlVideoId = useMemo(() => extractVideoId(playlistUrl), [playlistUrl]);

  const handleClearWorkspace = async () => {
    if (isProcessing || isCompilingBlog) return;
    stopPollingSynthJob();
    activeBgRunIdRef.current = null;
    setActiveBgRunId(null);
    setPlaylistUrl('');
    playlistKeyRef.current = '';
    setPlaylistKey('');
    setPlaylistTitle('');
    setPlaylistSource('');
    setPlaylistCue('');
    setIsSingleVideo(false);
    setVideos([]);
    selectedIdsRef.current = new Set();
    setSelectedIds(new Set());
    setActiveVideoId(null);
    transcriptMapRef.current = {};
    setTranscriptMap({});
    setVideoErrors({});
    setVideoCues({});
    setIdeBundles([]);
    setIdeSummariesInput('');
    setIdeBlogInput('');
    blogVideoIdsRef.current = [];
    setBlogVideoIds([]);
    notesRef.current = [];
    stateBlogRef.current = '';
    setState({
      currentBlog: '',
      researchNotes: [],
      topicClusters: [],
      changeLog: [],
    });
    setReaderMode('video');
    setVideoSubTab('summary');
    setProgress({ phase: '', current: 0, total: 0, status: '', activeVideoId: '' });
    setErrorMsg(null);
    setInfoMsg('Cleared current queue. Settings and personal study notes remain preserved.');
    await clearWorkspaceSnapshot();
  };

  const handleLoadPlaylist = async (
    e?: React.FormEvent,
    overrideTarget?: { mode: 'playlist' | 'video'; id: string }
  ) => {
    if (e) e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);

    const parsedPlaylistId = extractPlaylistId(playlistUrl);
    const parsedVideoId = extractVideoId(playlistUrl);

    let loadMode: 'playlist' | 'video' | null = overrideTarget?.mode || null;
    let targetId: string | null = overrideTarget?.id || null;

    if (!loadMode || !targetId) {
      if (parsedPlaylistId && (!/^RD[A-Za-z0-9_-]+$/.test(parsedPlaylistId) || !parsedVideoId)) {
        loadMode = 'playlist';
        targetId = parsedPlaylistId;
      } else if (parsedVideoId) {
        loadMode = 'video';
        targetId = parsedVideoId;
      } else if (parsedPlaylistId) {
        loadMode = 'playlist';
        targetId = parsedPlaylistId;
      }
    }

    if (!loadMode || !targetId) {
      setErrorMsg(
        'Please enter a valid YouTube Playlist URL (?list=...), Single Video URL (watch?v=... / youtu.be/...), or ID.'
      );
      return;
    }

    setIsLoadingPlaylist(true);
    try {
      const endpoint =
        loadMode === 'video'
          ? `/api/video/${encodeURIComponent(targetId)}`
          : `/api/playlist/${encodeURIComponent(targetId)}`;
      const resp = await fetch(endpoint);
      const raw = await resp.text();
      let data: any = {};
      try {
        data = raw ? JSON.parse(raw) : {};
      } catch {
        throw new Error(`Request failed (${resp.status}): ${raw.slice(0, 120)}`);
      }
      if (!resp.ok) {
        throw new Error(data.error || `Failed to load (${resp.status})`);
      }

      const fetchedVideos: VideoMetadata[] = data.videos || [];
      if (fetchedVideos.length === 0) {
        throw new Error(
          loadMode === 'video'
            ? 'Could not load metadata for this YouTube video.'
            : 'No accessible videos were found in this playlist.'
        );
      }

      const singleFlag = loadMode === 'video' || Boolean(data.isSingleVideo);
      const nextKey = `${loadMode}:${targetId}`;
      const srcLabel = data.source === 'youtube-data-api' ? 'YouTube Data API v3' : 'Web Extractor';

      stopPollingSynthJob();
      activeBgRunIdRef.current = null;
      setActiveBgRunId(null);

      playlistKeyRef.current = nextKey;
      setPlaylistKey(nextKey);
      setIsSingleVideo(singleFlag);
      setPlaylistTitle(data.playlistTitle || (singleFlag ? fetchedVideos[0].title : 'YouTube Playlist'));
      setPlaylistSource(data.source || '');
      setPlaylistCue(
        singleFlag
          ? `Loaded 1 video via ${srcLabel}`
          : `Loaded ${fetchedVideos.length} videos via ${srcLabel}`
      );
      setVideos(fetchedVideos);
      const initialSel = new Set(fetchedVideos.map((v) => v.videoId));
      selectedIdsRef.current = initialSel;
      setSelectedIds(initialSel);
      setActiveVideoId(fetchedVideos[0].videoId);
      transcriptMapRef.current = {};
      setTranscriptMap({});
      setVideoErrors({});
      setVideoCues({});
      setIdeBundles([]);
      setIdeSummariesInput('');
      setIdeBlogInput('');
      blogVideoIdsRef.current = [];
      setBlogVideoIds([]);
      notesRef.current = [];
      stateBlogRef.current = '';
      setState({
        currentBlog: '',
        researchNotes: [],
        topicClusters: [],
        changeLog: [],
      });
      setReaderMode(selectedProvider === 'ide-assistant' ? 'ide-workbench' : 'video');
      setVideoSubTab('summary');
      setMobilePane('sidebar');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error fetching YouTube details.');
    } finally {
      setIsLoadingPlaylist(false);
    }
  };

  const handleSelectAll = () => {
    const next = new Set(videos.map((v) => v.videoId));
    selectedIdsRef.current = next;
    setSelectedIds(next);
  };

  const handleSelectNone = () => {
    const next = new Set<string>();
    selectedIdsRef.current = next;
    setSelectedIds(next);
  };

  const toggleVideoSelection = (videoId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(videoId)) next.delete(videoId);
      else next.add(videoId);
      selectedIdsRef.current = next;
      return next;
    });
  };

  const handleSelectVideoCard = (videoId: string) => {
    setActiveVideoId(videoId);
    setReaderMode('video');
    setMobilePane('reader');
  };

  const fetchTranscriptForVideo = async (
    video: VideoMetadata,
    signal?: AbortSignal
  ): Promise<TranscriptPayload> => {
    if (transcriptMapRef.current[video.videoId]?.hasTranscript) {
      return transcriptMapRef.current[video.videoId];
    }
    const durParam = video.durationSeconds ? `?durationSeconds=${video.durationSeconds}` : '';
    const tResp = await fetch(`/api/transcript/${encodeURIComponent(video.videoId)}${durParam}`, { signal });
    const raw = await tResp.text();
    let tData: TranscriptPayload;
    try {
      tData = raw ? JSON.parse(raw) : { text: '', source: 'error', wordCount: 0, hasTranscript: false };
    } catch {
      throw new Error(`Transcript endpoint returned invalid response (${tResp.status})`);
    }
    transcriptMapRef.current = { ...transcriptMapRef.current, [video.videoId]: tData };
    setTranscriptMap((prev) => ({ ...prev, [video.videoId]: tData }));

    if (tData.description || tData.chapters?.length || tData.duration) {
      setVideos((prev) =>
        prev.map((v) =>
          v.videoId === video.videoId
            ? {
                ...v,
                description: v.description || tData.description,
                chapters: v.chapters?.length ? v.chapters : tData.chapters,
                tags: v.tags?.length ? v.tags : tData.tags,
                duration: v.duration || tData.duration,
              }
            : v
        )
      );
    }
    return tData;
  };

  const handleFetchSingleTranscript = async (video: VideoMetadata) => {
    setErrorMsg(null);
    setInfoMsg(null);
    setIsFetchingSingleTranscript(true);
    setVideoCues((prev) => ({ ...prev, [video.videoId]: 'Extracting transcript...' }));
    try {
      const tData = await fetchTranscriptForVideo(video);
      if (tData.hasTranscript) {
        setVideoCues((prev) => ({
          ...prev,
          [video.videoId]: `Transcript ready (${tData.wordCount} words via ${tData.source})`,
        }));
        setInfoMsg(`Transcript generated (${tData.wordCount} words via ${tData.source}).`);
      } else {
        setVideoCues((prev) => ({
          ...prev,
          [video.videoId]: 'No transcript available — metadata fallback ready',
        }));
        setErrorMsg(tData.error || 'Could not extract transcript for this video.');
      }
    } catch (err: any) {
      setVideoCues((prev) => ({ ...prev, [video.videoId]: `Transcript error: ${err?.message}` }));
      setErrorMsg(err?.message || 'Transcript fetch failed.');
    } finally {
      setIsFetchingSingleTranscript(false);
    }
  };

  const handleSummarizeOneVideo = async (video: VideoMetadata) => {
    if (isProcessing || singleVideoBusyId) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setSingleVideoBusyId(video.videoId);

    const cfg = liveSettingsRef.current;
    if (cfg.provider === 'ide-assistant') {
      try {
        setPlaylistCue(`Extracting transcript for IDE Chat: ${video.title}`);
        const transcript = await fetchTranscriptForVideo(video);
        setIdeBundles([{ video, transcript }]);
        setReaderMode('ide-workbench');
        setMobilePane('reader');
        setPlaylistCue(`Extracted 1 video for IDE Chat Assistant`);
        setInfoMsg(
          `Extracted transcript & metadata for "${video.title}". Download Prompt 1 (.txt) to attach in AI Studio, Codex, or Antigravity.`
        );
      } catch (err: any) {
        const msg = err?.message || 'Failed to extract transcript for IDE prompt';
        setVideoErrors((prev) => ({ ...prev, [video.videoId]: msg }));
        setVideoCues((prev) => ({ ...prev, [video.videoId]: `Error: ${msg}` }));
        setErrorMsg(`Video "${video.title}" failed: ${msg}`);
      } finally {
        setSingleVideoBusyId(null);
      }
      return;
    }

    try {
      setActiveVideoId(video.videoId);
      setReaderMode('video');
      setVideoSubTab('summary');
      setIsProcessing(true);

      // Exclude this video's previous note so Re-summarize runs fresh in background
      const notesExceptThis = notesRef.current.filter((n) => n.videoId !== video.videoId);
      const { jobId, job } = await startBackgroundSynthJob({
        playlistKey: playlistKeyRef.current || `video:${video.videoId}`,
        playlistTitle: playlistTitle || video.title,
        videos: [video],
        selectedVideoIds: [video.videoId],
        provider: cfg.provider,
        model: cfg.model,
        detailLevel: cfg.detailLevel,
        blogStrategy: cfg.blogStrategy,
        generalPrompt: resolveGeneralVideoPrompt(cfg),
        videoCustomPrompts: videoCustomPromptsRef.current,
        compileMasterBlogAfter: false,
        stayOnMasterBlog: false,
        existingTranscripts: transcriptMapRef.current,
        existingNotes: notesExceptThis,
        runtimeConfig: runtimeConfigRef.current,
      });

      activeBgRunIdRef.current = jobId;
      setActiveBgRunId(jobId);
      applySynthJobSnapshot(job);
      if (job.status === 'running') {
        startPollingSynthJob(jobId);
      }
    } catch (err: any) {
      setIsProcessing(false);
      setSingleVideoBusyId(null);
      const msg = err?.message || 'Failed to summarize video';
      setVideoErrors((prev) => ({ ...prev, [video.videoId]: msg }));
      setVideoCues((prev) => ({ ...prev, [video.videoId]: `Error: ${msg}` }));
      setErrorMsg(`Video "${video.title}" failed: ${msg}`);
    }
  };

  const handleStopEngine = async () => {
    stopPollingSynthJob();
    const jobId = activeBgRunIdRef.current;
    activeBgRunIdRef.current = null;
    setActiveBgRunId(null);
    setIsProcessing(false);
    setIsCompilingBlog(false);
    setSingleVideoBusyId(null);
    setPlaylistCue('Stopped by user — completed summaries preserved');
    setProgress((prev) => ({
      ...prev,
      phase: 'done',
      status: 'Stopped by user',
      activeVideoId: '',
    }));
    setInfoMsg('Engine stopped. All completed summaries remain ready to read.');
    if (jobId) {
      try {
        const finalJob = await cancelBackgroundSynthJob(jobId);
        applySynthJobSnapshot(finalJob);
      } catch {
        // Ignore cancel failures if already finished
      }
    }
  };

  const runSelectedPipeline = async (options: {
    compileMasterBlogAfter: boolean;
    stayOnMasterBlog?: boolean;
    retryFailedOnly?: boolean;
    forceRebuildBlog?: boolean;
  }) => {
    const {
      compileMasterBlogAfter,
      stayOnMasterBlog = false,
      retryFailedOnly = false,
      forceRebuildBlog = false,
    } = options;
    setErrorMsg(null);
    setInfoMsg(null);

    const currentSelectedVideos = videos.filter((v) => selectedIdsRef.current.has(v.videoId));
    if (currentSelectedVideos.length === 0) {
      setErrorMsg('Select at least one video from the sidebar first.');
      return;
    }

    let nextVideoErrors = { ...videoErrors };
    if (retryFailedOnly) {
      const failedSelected = currentSelectedVideos.filter((v) => videoErrors[v.videoId]);
      if (failedSelected.length === 0) {
        setErrorMsg('No failed videos in your current selection to retry.');
        return;
      }
      for (const v of failedSelected) delete nextVideoErrors[v.videoId];
      setVideoErrors(nextVideoErrors);
    }

    const activeCfg = liveSettingsRef.current;

    if (activeCfg.provider === 'ide-assistant') {
      setReaderMode('ide-workbench');
      setMobilePane('reader');
    } else if (stayOnMasterBlog) {
      setReaderMode('master-blog');
    } else if (readerMode === 'ide-workbench') {
      setReaderMode('video');
      setVideoSubTab('summary');
    }

    if (
      activeCfg.provider !== 'ide-assistant' &&
      compileMasterBlogAfter &&
      forceRebuildBlog
    ) {
      blogVideoIdsRef.current = [];
      setBlogVideoIds([]);
      stateBlogRef.current = '';
      setState((prev) => ({ ...prev, currentBlog: '' }));
    }

    setIsProcessing(true);
    try {
      const { jobId, job } = await startBackgroundSynthJob({
        playlistKey: playlistKeyRef.current || playlistTitle || 'active-session',
        playlistTitle: playlistTitle || currentSelectedVideos[0]?.title || 'YouTube Study Session',
        videos,
        selectedVideoIds: Array.from(selectedIdsRef.current),
        provider: activeCfg.provider,
        model: activeCfg.model,
        detailLevel: activeCfg.detailLevel,
        blogStrategy: activeCfg.blogStrategy,
        generalPrompt: resolveGeneralVideoPrompt(activeCfg),
        videoCustomPrompts: videoCustomPromptsRef.current,
        masterBlogPrompt: resolveMasterBlogPrompt(activeCfg),
        customBlogPrompt: customBlogPromptRef.current,
        compileMasterBlogAfter,
        stayOnMasterBlog,
        retryFailedOnly,
        forceRebuildBlog,
        existingTranscripts: transcriptMapRef.current,
        existingNotes: notesRef.current,
        existingBlog: forceRebuildBlog ? '' : stateBlogRef.current,
        existingBlogVideoIds: forceRebuildBlog ? [] : blogVideoIdsRef.current,
        existingVideoErrors: nextVideoErrors,
        runtimeConfig: runtimeConfigRef.current,
      });

      activeBgRunIdRef.current = jobId;
      setActiveBgRunId(jobId);
      applySynthJobSnapshot(job);
      if (job.status === 'running') {
        startPollingSynthJob(jobId);
      }
    } catch (err: any) {
      setIsCompilingBlog(false);
      setIsProcessing(false);
      setErrorMsg(err?.message || 'Error starting synthesis pipeline.');
    }
  };

  const handleRunSynthesis = async (retryFailedOnly: boolean = false) => {
    await runSelectedPipeline({
      compileMasterBlogAfter: outputMode === 'summaries-and-blog',
      stayOnMasterBlog: readerMode === 'master-blog',
      retryFailedOnly,
    });
  };

  // Master Blog Box Button: opens dynamic Master Blog selection & confirmation view
  const handleMasterBlogBoxClick = () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setReaderMode('master-blog');
    setMobilePane('reader');
  };

  const handleConfirmMasterBlog = async (
    compileMasterBlogAfter: boolean = true,
    forceRebuildBlog: boolean = false
  ) => {
    if (isProcessing || isCompilingBlog) return;
    if (liveSettingsRef.current.provider === 'ide-assistant') {
      const allSelectedReady =
        selectedVideos.length > 0 && missingSelectedVideos.length === 0;
      if (allSelectedReady) {
        setReaderMode('ide-workbench');
        setMobilePane('reader');
        return;
      }
    }
    await runSelectedPipeline({
      compileMasterBlogAfter,
      stayOnMasterBlog: true,
      retryFailedOnly: false,
      forceRebuildBlog,
    });
  };

  const handleImportIDESummaries = () => {
    setErrorMsg(null);
    try {
      const notes = parseIDEJsonArrayResponse(ideSummariesInput, ideBundles).map((n) => ({
        ...n,
        modelUsed: 'IDE Chat AI',
        activityCue: 'Summarized via IDE Chat Assistant',
      }));
      setState((prev) => {
        const incomingIds = new Set(notes.map((n) => n.videoId));
        const kept = prev.researchNotes.filter((n) => !incomingIds.has(n.videoId));
        return { ...prev, researchNotes: [...kept, ...notes] };
      });
      const cues: Record<string, string> = {};
      for (const n of notes) cues[n.videoId] = 'Imported summary from IDE Chat AI';
      setVideoCues((prev) => ({ ...prev, ...cues }));
      setPlaylistCue(`Imported ${notes.length} summaries from IDE Chat Assistant`);
      setInfoMsg(`Imported ${notes.length} video summaries!`);
      if (outputMode === 'summaries-only' && notes[0]) {
        setActiveVideoId(notes[0].videoId);
        setReaderMode('video');
      }
    } catch (err: any) {
      setErrorMsg(`Could not parse IDE summaries JSON: ${err?.message || 'Invalid JSON format'}`);
    }
  };

  const handleImportIDEBlog = () => {
    const trimmed = ideBlogInput.trim();
    if (!trimmed) {
      setErrorMsg('Paste the Markdown Master Blog generated by your IDE assistant first.');
      return;
    }
    setErrorMsg(null);
    setBlogVideoIds(selectedNotes.map((n) => n.videoId));
    setState((prev) => ({ ...prev, currentBlog: trimmed }));
    setPlaylistCue('Master Blog imported from IDE Chat Assistant');
    setReaderMode('master-blog');
  };

  const copyToClipboard = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setErrorMsg('Clipboard copy failed. You can select and copy the text manually.');
    }
  };

  const downloadFile = (content: string, filename: string) => {
    const mimeType = filename.toLowerCase().endsWith('.txt')
      ? 'text/plain;charset=utf-8'
      : 'text/markdown;charset=utf-8';
    const element = document.createElement('a');
    const file = new Blob([content], { type: mimeType });
    const objectUrl = URL.createObjectURL(file);
    element.href = objectUrl;
    element.download = filename;
    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  };

  const playlistFileSlug = useMemo(() => {
    const slug = (playlistTitle || 'youtube-playlist')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    return slug || 'youtube-playlist';
  }, [playlistTitle]);

  const activeVideo = useMemo(
    () => videos.find((v) => v.videoId === activeVideoId) || videos[0] || null,
    [videos, activeVideoId]
  );

  const activePlaylistSlideJob = useMemo(() => {
    if (!activeVideo) return null;
    return slideJobs.find((j) => j.youtubeVideoId === activeVideo.videoId) || null;
  }, [activeVideo, slideJobs]);

  const studioJobs = useMemo(
    () => slideJobs.filter((j) => j.sourceType === 'youtube' || j.sourceType === 'local'),
    [slideJobs]
  );

  const getJobSettings = (job: SlideJob): SlideJobSettings => {
    const existing = jobSettingsMap[job.id];
    if (existing) return existing;
    return createDefaultJobSettings(job.durationSeconds);
  };

  const handleChangeJobSettings = (jobId: string, next: SlideJobSettings) => {
    setJobSettingsMap((prev) => ({ ...prev, [jobId]: next }));
  };

  const handleJobUpdated = (updatedJob: SlideJob) => {
    setSlideJobs((prev) => {
      const exists = prev.some((j) => j.id === updatedJob.id);
      if (exists) return prev.map((j) => (j.id === updatedJob.id ? updatedJob : j));
      return [...prev, updatedJob];
    });
  };

  const getNotesKeyForJob = (job: SlideJob): string => {
    return job.youtubeVideoId || `studio:${job.id}`;
  };

  const handleLoadPlaylistVideoForSlides = async (
    video: VideoMetadata,
    openStudioAfter = false
  ) => {
    setPlaylistSlideLoadError(null);
    setPlaylistSlideLoadVideoId(video.videoId);
    setPlaylistSlideLoadTask(null);
    try {
      const url = `https://www.youtube.com/watch?v=${video.videoId}`;
      const res = await startYouTubeDownloadTask({
        urls: [url],
        queueMode: openStudioAfter ? 'studio' : 'playlist',
        labels: { [video.videoId]: video.title, [url]: video.title },
      });

      let loadedJob = res.job || null;
      if (res.taskId) {
        const finalStatus = await pollSlideTask(res.taskId, (s) => setPlaylistSlideLoadTask(s));
        loadedJob = finalStatus.job || null;
      }
      await refreshSlideJobs();
      if (openStudioAfter && loadedJob) {
        setActiveStudioJobId(loadedJob.id);
        setAppMode('slides-studio');
      }
    } catch (err: any) {
      setPlaylistSlideLoadError(
        err?.message || 'Failed to download YouTube video for slide extraction.'
      );
    } finally {
      setPlaylistSlideLoadVideoId(null);
      setPlaylistSlideLoadTask(null);
    }
  };

  const handleInsertPlaylistSlideIntoNotes = (videoId: string, slide: SlideItem) => {
    const prev = videoNotesMap[videoId] || '';
    const lines = [
      `### Slide ${slide.slideNumber} (${slide.timestampFormatted || 'Captured'})`,
    ];
    if (slide.note?.trim()) lines.push(`**Slide Note:** ${slide.note.trim()}`);
    if (slide.ocrText?.trim()) {
      lines.push(
        `**OCR Text:**\n${slide.ocrText
          .trim()
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n')}`
      );
    }
    const next = prev.trimEnd() ? `${prev.trimEnd()}\n\n${lines.join('\n\n')}` : lines.join('\n\n');
    setVideoNotesMap((curr) => ({ ...curr, [videoId]: next }));
    setInfoMsg(`Inserted Slide ${slide.slideNumber} into "${activeVideo?.title || 'Video'}" Notes.`);
  };

  const activeNote = useMemo(
    () => (activeVideo ? state.researchNotes.find((n) => n.videoId === activeVideo.videoId) || null : null),
    [activeVideo, state.researchNotes]
  );

  const activeTranscript = activeVideo ? transcriptMap[activeVideo.videoId] : undefined;
  const activeError = activeVideo ? videoErrors[activeVideo.videoId] : undefined;

  const selectedVideos = useMemo(
    () => videos.filter((v) => selectedIds.has(v.videoId)),
    [videos, selectedIds]
  );

  const notesByVideoId = useMemo(
    () => new Map(state.researchNotes.map((n) => [n.videoId, n])),
    [state.researchNotes]
  );

  const selectedNotes = useMemo(
    () =>
      selectedVideos
        .map((v) => notesByVideoId.get(v.videoId))
        .filter((n): n is ResearchNote => Boolean(n)),
    [selectedVideos, notesByVideoId]
  );

  const missingSelectedVideos = useMemo(
    () => selectedVideos.filter((v) => !notesByVideoId.has(v.videoId)),
    [selectedVideos, notesByVideoId]
  );

  const blogIdSet = useMemo(() => new Set(blogVideoIds), [blogVideoIds]);

  const unmergedSelectedNotes = useMemo(
    () => selectedNotes.filter((n) => !blogIdSet.has(n.videoId)),
    [selectedNotes, blogIdSet]
  );

  const removedFromSelectionCount = useMemo(() => {
    const selSet = new Set(selectedVideos.map((v) => v.videoId));
    return blogVideoIds.filter((id) => !selSet.has(id)).length;
  }, [selectedVideos, blogVideoIds]);

  const isBlogOutOfSync = useMemo(() => {
    if (!state.currentBlog) return false;
    return (
      removedFromSelectionCount > 0 ||
      unmergedSelectedNotes.length > 0 ||
      missingSelectedVideos.length > 0
    );
  }, [state.currentBlog, removedFromSelectionCount, unmergedSelectedNotes.length, missingSelectedVideos.length]);

  const ideSummariesPrompt = useMemo(
    () =>
      ideBundles.length > 0
        ? buildIDESummariesPrompt(playlistTitle, ideBundles, {
            generalPrompt: resolveGeneralVideoPrompt(settings),
            videoCustomPrompts,
          })
        : '',
    [ideBundles, playlistTitle, settings, videoCustomPrompts]
  );

  const ideBlogPrompt = useMemo(() => {
    const notesForBlog = selectedNotes.length > 0 ? selectedNotes : state.researchNotes;
    if (notesForBlog.length === 0) return '';
    return buildIDEMasterBlogPrompt(playlistTitle, notesForBlog, {
      masterBlogPrompt: resolveMasterBlogPrompt(settings),
      customBlogPrompt,
    });
  }, [selectedNotes, state.researchNotes, playlistTitle, settings, customBlogPrompt]);

  const hasCustomPromptSettings =
    settings.videoPromptMode !== 'default' || settings.masterBlogPromptMode !== 'default';

  const failedCount = Object.keys(videoErrors).length;

  return (
    <div className="h-screen w-full bg-bg flex flex-col overflow-hidden selection:bg-accent selection:text-bg">
      {/* Top Heading & Control Bar */}
      <header className="border-b border-border bg-panel/70 backdrop-blur px-4 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="bg-accent p-1.5 rounded shrink-0">
              <ScrollText size={18} className="text-bg" />
            </div>
            <div className="min-w-0">
              <h1 className="text-base font-bold tracking-tighter text-white leading-none">
                CHRONICLE<span className="text-accent underline decoration-2 underline-offset-4 ml-1">AI</span>
              </h1>
              <p className="text-[11px] font-mono text-text-dim truncate mt-0.5 max-w-[200px] sm:max-w-[260px]">
                {appMode === 'slides-studio'
                  ? 'Slide Extractor & Notes Studio'
                  : playlistTitle || 'YouTube Playlist Synthesis Workbench'}
              </p>
            </div>
          </div>

          {/* App Mode Switcher */}
          <div className="flex items-center bg-bg border border-border rounded-lg p-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setAppMode('playlist')}
              className={`px-2.5 py-1.5 rounded-md text-[11px] font-mono flex items-center gap-1.5 cursor-pointer transition-colors ${
                appMode === 'playlist'
                  ? 'bg-accent text-bg font-bold'
                  : 'text-text-dim hover:text-white'
              }`}
            >
              <Youtube size={12} />
              <span className="hidden md:inline">Playlist / Video & Blog</span>
              <span className="md:hidden">Videos</span>
            </button>
            <button
              type="button"
              onClick={() => setAppMode('slides-studio')}
              className={`px-2.5 py-1.5 rounded-md text-[11px] font-mono flex items-center gap-1.5 cursor-pointer transition-colors ${
                appMode === 'slides-studio'
                  ? 'bg-accent text-bg font-bold'
                  : 'text-text-dim hover:text-white'
              }`}
            >
              <Film size={12} />
              <span className="hidden md:inline">Slide & Note Studio</span>
              <span className="md:hidden">Slides</span>
              {studioJobs.length > 0 && (
                <span
                  className={`text-[9px] px-1.5 py-0.2 rounded-full ${
                    appMode === 'slides-studio' ? 'bg-bg/20 text-bg' : 'bg-accent/15 text-accent'
                  }`}
                >
                  {studioJobs.length}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Playlist URL Input + Load (shown in Playlist Mode) */}
        {appMode === 'playlist' && (
          <form onSubmit={handleLoadPlaylist} className="flex items-center gap-2 flex-1 min-w-[240px] max-w-xl">
            <div className="flex items-center gap-2 bg-bg border border-border focus-within:border-accent/60 rounded-lg pl-3 pr-2 py-1.5 flex-1 transition-colors">
              <Search size={14} className="text-text-dim shrink-0" />
              <input
                type="text"
                placeholder="Paste YouTube Playlist or Single Video URL / ID..."
                value={playlistUrl}
                onChange={(e) => setPlaylistUrl(e.target.value)}
                className="flex-1 bg-transparent text-xs outline-none text-white placeholder:text-text-dim"
                disabled={isLoadingPlaylist || isProcessing}
              />
            </div>
            <button
              type="submit"
              disabled={isLoadingPlaylist || isProcessing}
              className="bg-panel border border-border hover:border-accent/60 text-white px-3.5 py-2 rounded-lg text-xs font-mono uppercase tracking-wider transition-colors disabled:opacity-50 flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              {isLoadingPlaylist ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Youtube size={13} className="text-accent" />
              )}
              {isLoadingPlaylist ? 'Loading...' : 'Load'}
            </button>
          </form>
        )}

        {/* Action Controls + Settings */}
        <div className="flex items-center gap-2 flex-wrap">
          {appMode === 'playlist' && (
            <>
              {isProcessing || isCompilingBlog ? (
                <button
                  type="button"
                  onClick={handleStopEngine}
                  className="bg-red-500 hover:bg-red-600 text-white px-3.5 py-2 rounded-lg text-xs font-bold font-mono tracking-wider transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <StopCircle size={14} />
                  STOP ENGINE
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => handleRunSynthesis(false)}
                    disabled={isLoadingPlaylist || selectedIds.size === 0}
                    className="bg-accent text-bg px-3.5 py-2 rounded-lg text-xs font-bold font-mono tracking-wider hover:opacity-90 transition-opacity disabled:opacity-40 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Play size={13} />
                    {selectedProvider === 'ide-assistant'
                      ? `PREPARE IDE (${selectedIds.size})`
                      : `SUMMARIZE (${selectedIds.size})`}
                  </button>

                  {failedCount > 0 && selectedProvider !== 'ide-assistant' && (
                    <button
                      type="button"
                      onClick={() => handleRunSynthesis(true)}
                      className="bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-200 px-3 py-2 rounded-lg text-xs font-mono font-bold tracking-wider transition-colors flex items-center gap-1.5 cursor-pointer"
                    >
                      <RefreshCw size={12} />
                      RETRY FAILED ({failedCount})
                    </button>
                  )}
                </>
              )}

              {selectedProvider === 'ide-assistant' && (
                <button
                  type="button"
                  onClick={() => {
                    setReaderMode('ide-workbench');
                    setMobilePane('reader');
                  }}
                  className={`px-3 py-2 rounded-lg text-xs font-mono border transition-colors flex items-center gap-1.5 cursor-pointer ${
                    readerMode === 'ide-workbench'
                      ? 'bg-accent/15 border-accent/50 text-accent'
                      : 'bg-panel border-border text-text-main hover:border-accent/40'
                  }`}
                >
                  <Terminal size={13} />
                  IDE Prompts
                </button>
              )}
            </>
          )}

          {appMode === 'playlist' && providers.length > 0 && (
            <select
              value={`${settings.provider}::${settings.model}`}
              onChange={(e) => {
                const idx = e.target.value.indexOf('::');
                if (idx === -1) return;
                const prov = e.target.value.slice(0, idx) as AIEngineMode;
                const mod = e.target.value.slice(idx + 2);
                handleQuickSwitchModel(prov, mod);
              }}
              disabled={isProcessing || isCompilingBlog}
              title="Switch active AI engine or model"
              className="bg-panel border border-border hover:border-accent/60 text-white px-2.5 py-2 rounded-lg text-[11px] font-mono outline-none focus:border-accent max-w-[220px] cursor-pointer disabled:opacity-50"
            >
              {providers.map((prov) => (
                <optgroup key={prov.id} label={prov.label} className="bg-panel text-text-dim">
                  {prov.models.map((mod) => (
                    <option
                      key={`${prov.id}::${mod.id}`}
                      value={`${prov.id}::${mod.id}`}
                      disabled={!prov.available}
                      className="bg-panel text-white"
                    >
                      {mod.label}
                      {!prov.available ? ' (Configure in Settings)' : ''}
                    </option>
                  ))}
                  {prov.id === settings.provider &&
                    settings.model &&
                    !prov.models.some((m) => m.id === settings.model) && (
                      <option value={`${prov.id}::${settings.model}`} className="bg-panel text-white">
                        {settings.model} (Custom)
                      </option>
                    )}
                </optgroup>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={handleOpenSettings}
            className="bg-panel border border-border hover:border-accent/60 text-text-main hover:text-white px-3 py-2 rounded-lg text-xs font-mono flex items-center gap-1.5 transition-colors cursor-pointer"
            title="Configure defaults, AI model, detail level, and custom prompts"
          >
            <Settings size={14} className="text-accent" />
            <span className="hidden sm:inline">Settings</span>
            {hasCustomPromptSettings && (
              <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" title="Custom prompts active" />
            )}
          </button>
        </div>
      </header>

      {/* Inline Feedback Banners */}
      {(errorMsg || infoMsg) && (
        <div className="px-4 pt-2.5 flex flex-col gap-2 shrink-0">
          {errorMsg && (
            <div className="bg-red-500/10 border border-red-500/40 text-red-200 px-3.5 py-2 rounded-lg text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle size={14} className="text-red-400 shrink-0" />
                <span className="break-words">{errorMsg}</span>
              </div>
              <button onClick={() => setErrorMsg(null)} className="text-red-300 hover:text-white shrink-0">
                <X size={14} />
              </button>
            </div>
          )}
          {infoMsg && (
            <div className="bg-accent/10 border border-accent/40 text-text-main px-3.5 py-2 rounded-lg text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles size={14} className="text-accent shrink-0" />
                <span className="break-words">{infoMsg}</span>
              </div>
              <button onClick={() => setInfoMsg(null)} className="text-text-dim hover:text-white shrink-0">
                <X size={14} />
              </button>
            </div>
          )}
        </div>
      )}

      {appMode === 'slides-studio' ? (
        <SlidesStudioMode
          studioJobs={studioJobs}
          activeStudioJobId={activeStudioJobId}
          onSelectStudioJob={setActiveStudioJobId}
          onJobsChanged={refreshSlideJobs}
          onJobUpdated={handleJobUpdated}
          getJobSettings={getJobSettings}
          onChangeJobSettings={handleChangeJobSettings}
          capabilities={slideCapabilities}
          maxStudioJobs={maxStudioJobs}
          playlistVideos={videos}
          getNotesForJob={(job) => videoNotesMap[getNotesKeyForJob(job)] || ''}
          onChangeNotesForJob={(job, val) =>
            setVideoNotesMap((prev) => ({ ...prev, [getNotesKeyForJob(job)]: val }))
          }
          onDownloadFile={downloadFile}
          onCopyText={copyToClipboard}
          copiedKey={copiedKey}
        />
      ) : (
      <>
      {/* Mobile Pane Switcher (< lg) */}
      <div className="lg:hidden flex border-b border-border bg-panel/60 px-3 pt-2 gap-2 shrink-0">
        <button
          type="button"
          onClick={() => setMobilePane('sidebar')}
          className={`flex-1 py-2 text-xs font-mono uppercase tracking-wider border-b-2 transition-colors ${
            mobilePane === 'sidebar' ? 'border-accent text-accent font-bold' : 'border-transparent text-text-dim'
          }`}
        >
          Playlist ({selectedIds.size}/{videos.length})
        </button>
        <button
          type="button"
          onClick={() => setMobilePane('reader')}
          className={`flex-1 py-2 text-xs font-mono uppercase tracking-wider border-b-2 transition-colors ${
            mobilePane === 'reader' ? 'border-accent text-accent font-bold' : 'border-transparent text-text-dim'
          }`}
        >
          {readerMode === 'master-blog' ? 'Master Blog' : readerMode === 'ide-workbench' ? 'IDE Prompts' : 'Reader'}
        </button>
      </div>

      {/* Main 2-Panel Workspace */}
      <div className="flex-1 flex flex-col lg:flex-row gap-3.5 p-3.5 overflow-hidden min-h-0">
        {/* LEFT SIDEBAR: Playlist Videos, Selection, Cues/Tags & Master Blog Box Button */}
        <aside
          className={`${
            mobilePane === 'sidebar' ? 'flex' : 'hidden'
          } lg:flex w-full lg:w-[380px] xl:w-[410px] shrink-0 flex-col bg-panel border border-border rounded-xl overflow-hidden min-h-0`}
        >
          {/* Sidebar Header + Playlist Cues + Select All / None */}
          <div className="px-4 py-3 border-b border-border bg-white/[0.03] space-y-2.5 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-bold uppercase tracking-widest text-white">
                  {isSingleVideo ? 'Video Queue (Single)' : 'Playlist Queue'}
                </h2>
                <p className="text-[10px] font-mono text-text-dim mt-0.5">
                  {selectedIds.size}/{videos.length} selected • {state.researchNotes.length} summarized
                </p>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap justify-end">
                {playlistSource && (
                  <span className="text-[9px] font-mono uppercase px-2 py-0.5 rounded bg-accent/10 border border-accent/25 text-accent">
                    {playlistSource === 'youtube-data-api'
                      ? 'YT API v3'
                      : isSingleVideo
                      ? 'Single Video'
                      : 'Web Fallback'}
                  </span>
                )}
                {videos.length > 0 && !isProcessing && !isCompilingBlog && (
                  <button
                    type="button"
                    onClick={handleClearWorkspace}
                    className="text-[9px] font-mono uppercase px-2 py-0.5 rounded bg-white/5 border border-border text-text-dim hover:text-white hover:border-red-400/50 cursor-pointer"
                    title="Clear current loaded video/playlist (settings and saved personal notes stay safe)"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {/* One-click switch when pasted URL has both v= and list= */}
            {detectedUrlPlaylistId && detectedUrlVideoId && !isProcessing && !isLoadingPlaylist && (
              <div className="flex items-center justify-between gap-2 bg-accent/10 border border-accent/25 rounded-lg px-2.5 py-1.5 text-[10px] font-mono">
                <span className="text-text-main truncate">
                  {isSingleVideo ? 'Loaded single video only.' : 'URL contains a specific video too.'}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    handleLoadPlaylist(undefined, {
                      mode: isSingleVideo ? 'playlist' : 'video',
                      id: isSingleVideo ? detectedUrlPlaylistId : detectedUrlVideoId,
                    })
                  }
                  className="text-accent hover:underline shrink-0 font-bold cursor-pointer"
                >
                  {isSingleVideo ? 'Load full playlist' : 'Just this video'}
                </button>
              </div>
            )}

            {/* Integrated Playlist Activity Cue */}
            <div className="bg-bg/70 border border-border rounded-lg px-2.5 py-1.5 text-[10px] font-mono text-text-dim flex items-center justify-between gap-2">
              <span className="truncate">
                {isProcessing && progress.status
                  ? progress.status
                  : playlistCue || `Mode: ${outputMode === 'summaries-only' ? 'Summaries Only' : 'Summaries + Blog'} • ${selectedModel}`}
              </span>
              {isProcessing && progress.total > 0 && (
                <span className="text-accent shrink-0 font-bold">
                  {progress.current}/{progress.total}
                </span>
              )}
            </div>

            {/* Explicit Select All / Select None Buttons */}
            {videos.length > 0 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  disabled={isCompilingBlog || selectedIds.size === videos.length}
                  className="flex-1 py-1.5 px-2.5 rounded-md border border-border bg-bg/60 hover:border-accent/50 text-[10px] font-mono uppercase tracking-wider text-text-main disabled:opacity-40 transition-colors cursor-pointer"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={handleSelectNone}
                  disabled={isCompilingBlog || selectedIds.size === 0}
                  className="flex-1 py-1.5 px-2.5 rounded-md border border-border bg-bg/60 hover:border-accent/50 text-[10px] font-mono uppercase tracking-wider text-text-main disabled:opacity-40 transition-colors cursor-pointer"
                >
                  Select None
                </button>
              </div>
            )}
          </div>

          {/* MASTER BLOG BOX BUTTON */}
          <div className="p-3 border-b border-border bg-black/15 shrink-0">
            <button
              type="button"
              onClick={handleMasterBlogBoxClick}
              className={`w-full text-left rounded-xl p-3 border transition-all cursor-pointer flex items-center justify-between gap-3 ${
                readerMode === 'master-blog'
                  ? 'bg-accent/15 border-accent text-white shadow-[0_0_0_1px_rgba(88,166,255,0.25)]'
                  : 'bg-bg/80 border-border hover:border-accent/50 text-text-main'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`p-2 rounded-lg shrink-0 ${
                    readerMode === 'master-blog' || (state.currentBlog && !isBlogOutOfSync)
                      ? 'bg-accent text-bg'
                      : 'bg-white/5 text-accent'
                  }`}
                >
                  {isCompilingBlog ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <BookOpen size={16} />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-bold tracking-wide text-white flex items-center gap-2">
                    Master Blog
                    {state.currentBlog && isBlogOutOfSync ? (
                      <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300">
                        Update
                      </span>
                    ) : state.currentBlog ? (
                      <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
                        Ready
                      </span>
                    ) : selectedVideos.length > 0 ? (
                      <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-accent/15 border border-accent/35 text-accent">
                        {selectedVideos.length} sel
                      </span>
                    ) : null}
                  </div>
                  <p className="text-[10px] font-mono text-text-dim truncate mt-0.5">
                    {isCompilingBlog
                      ? settings.blogStrategy === 'cumulative-per-video'
                        ? `Merging blog (${progress.current || blogVideoIds.length}/${progress.total || selectedVideos.length})...`
                        : `Synthesizing ${selectedNotes.length} summaries in 1 pass...`
                      : isProcessing
                      ? `Summarizing ${progress.current}/${progress.total}...`
                      : state.currentBlog && isBlogOutOfSync
                      ? `${blogVideoIds.length}/${selectedVideos.length} merged • Click to update`
                      : state.currentBlog
                      ? `${state.currentBlog.split(/\s+/).length} words • ${blogVideoIds.length || selectedNotes.length} videos`
                      : selectedVideos.length > 0
                      ? `${selectedNotes.length}/${selectedVideos.length} summarized • Click to confirm`
                      : 'Select videos below, then click to confirm'}
                  </p>
                </div>
              </div>
              <ChevronRight size={15} className="text-text-dim shrink-0" />
            </button>
          </div>

          {/* Scrollable Video Cards with Integrated Details, Tags & Cues */}
          <div className="flex-1 overflow-y-auto custom-scrollbar divide-y divide-border">
            {videos.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center opacity-35 p-8 text-center">
                <Youtube size={40} className="mb-3" />
                <p className="text-xs font-mono leading-relaxed">
                  Load a YouTube playlist or single video URL above to extract transcripts, summarize, take notes, and extract slides.
                </p>
                {!hasYouTubeApiKey && (
                  <p className="text-[10px] text-text-dim mt-2">
                    Running with web fallback extractor.
                  </p>
                )}
              </div>
            ) : (
              videos.map((video, idx) => {
                const isSelected = selectedIds.has(video.videoId);
                const note = state.researchNotes.find((n) => n.videoId === video.videoId);
                const tInfo = transcriptMap[video.videoId];
                const errText = videoErrors[video.videoId];
                const cue = videoCues[video.videoId];
                const isProcessingThis =
                  (isProcessing && progress.activeVideoId === video.videoId) ||
                  singleVideoBusyId === video.videoId;
                const isActive = readerMode === 'video' && activeVideo?.videoId === video.videoId;
                const videoSlideJob = slideJobs.find((j) => j.youtubeVideoId === video.videoId);
                const hasPersonalNote = Boolean(videoNotesMap[video.videoId]?.trim());

                return (
                  <div
                    key={video.videoId}
                    onClick={() => handleSelectVideoCard(video.videoId)}
                    className={`p-3 flex gap-2.5 cursor-pointer transition-colors ${
                      isProcessingThis
                        ? 'bg-accent/15 border-l-2 border-l-accent'
                        : isActive
                        ? 'bg-white/[0.06] border-l-2 border-l-accent'
                        : errText
                        ? 'bg-red-500/[0.06] border-l-2 border-l-red-400 hover:bg-red-500/10'
                        : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isCompilingBlog) toggleVideoSelection(video.videoId);
                      }}
                      disabled={isCompilingBlog}
                      className="mt-0.5 text-accent shrink-0 disabled:opacity-50 cursor-pointer"
                      aria-label={`Select ${video.title}`}
                    >
                      {isSelected ? (
                        <CheckSquare size={16} />
                      ) : (
                        <Square size={16} className="text-text-dim" />
                      )}
                    </button>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <p
                            className={`text-xs font-semibold leading-snug line-clamp-2 ${
                              !isSelected ? 'text-text-dim' : 'text-white'
                            }`}
                          >
                            <span className="font-mono text-accent mr-1.5">
                              {(idx + 1).toString().padStart(2, '0')}
                            </span>
                            {video.title}
                          </p>
                          <p className="text-[10px] font-mono text-text-dim truncate mt-0.5">
                            {video.channelTitle}
                            {video.duration ? ` • ${video.duration}` : ''}
                            {video.chapters && video.chapters.length > 0
                              ? ` • ${video.chapters.length} ch`
                              : ''}
                          </p>
                        </div>
                        {video.thumbnail && (
                          <img
                            src={video.thumbnail}
                            alt=""
                            className="w-14 h-9 object-cover rounded border border-border shrink-0 opacity-85"
                          />
                        )}
                      </div>

                      {/* Integrated Status Tags (Selection, Transcript Yes/No, Summary Yes/No) */}
                      <div className="flex items-center flex-wrap gap-1">
                        <span
                          className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                            isSelected
                              ? 'bg-accent/10 border-accent/30 text-accent'
                              : 'bg-white/5 border-border text-text-dim'
                          }`}
                        >
                          {isSelected ? 'Selected' : 'Deselected'}
                        </span>

                        <span
                          className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                            tInfo?.hasTranscript
                              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                              : tInfo
                              ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                              : 'bg-white/5 border-border text-text-dim'
                          }`}
                        >
                          Transcript:{' '}
                          {tInfo?.hasTranscript
                            ? `Yes (${tInfo.wordCount}w)`
                            : tInfo
                            ? 'No'
                            : 'Pending'}
                        </span>

                        <span
                          className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                            note
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : errText
                              ? 'bg-red-500/15 border-red-500/40 text-red-300'
                              : isProcessingThis
                              ? 'bg-accent/15 border-accent/40 text-accent animate-pulse'
                              : 'bg-white/5 border-border text-text-dim'
                          }`}
                        >
                          {isProcessingThis
                            ? 'Working...'
                            : errText
                            ? 'Error'
                            : note
                            ? 'Summary: Yes'
                            : 'Summary: No'}
                        </span>

                        {Boolean(videoCustomPrompts[video.videoId]?.trim()) && (
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded border bg-accent/10 border-accent/35 text-accent">
                            Custom Prompt
                          </span>
                        )}

                        {videoSlideJob && videoSlideJob.slides.length > 0 && (
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded border bg-accent/10 border-accent/35 text-accent">
                            Slides: {videoSlideJob.slides.length}
                          </span>
                        )}

                        {hasPersonalNote && (
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded border bg-emerald-500/10 border-emerald-500/35 text-emerald-300">
                            Notes ✓
                          </span>
                        )}
                      </div>

                      {/* Integrated Activity Cue */}
                      {(cue || errText) && (
                        <p
                          className={`text-[10px] font-mono leading-tight truncate ${
                            errText ? 'text-red-300' : 'text-text-dim'
                          }`}
                          title={errText || cue}
                        >
                          {errText ? `Failed: ${errText}` : cue}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* RIGHT / BIG MAIN READER PANEL */}
        <main
          className={`${
            mobilePane === 'reader' ? 'flex' : 'hidden'
          } lg:flex flex-1 min-w-0 flex-col bg-panel border border-border rounded-xl overflow-hidden min-h-0`}
        >
          <AnimatePresence mode="wait">
            {readerMode === 'ide-workbench' ? (
              <motion.div
                key="ide-workbench"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="flex-1 flex flex-col overflow-hidden"
              >
                <div className="px-6 py-3.5 border-b border-border bg-white/[0.03] flex items-center justify-between gap-3 shrink-0">
                  <div className="flex items-center gap-2">
                    <Terminal size={16} className="text-accent" />
                    <h2 className="text-xs font-bold uppercase tracking-widest text-white">
                      IDE Chat Assistant Mode (AI Studio / Codex / Antigravity)
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReaderMode('video')}
                    className="text-xs font-mono text-text-dim hover:text-white cursor-pointer"
                  >
                    Back to Reader
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-6 lg:p-8 custom-scrollbar">
                  <div className="max-w-3xl mx-auto space-y-6">
                    <div className="border border-border rounded-xl p-5 bg-black/20 space-y-4">
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div>
                          <span className="text-[10px] font-mono uppercase text-accent">
                            Step 1 • Per-Video Summaries
                          </span>
                          <h3 className="text-sm font-semibold text-white mt-0.5">
                            Video Transcripts Prompt ({ideBundles.length} videos extracted)
                          </h3>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={!ideSummariesPrompt}
                            onClick={() =>
                              downloadFile(ideSummariesPrompt, `${playlistFileSlug}-prompt-1-summaries.txt`)
                            }
                            className="bg-accent text-bg px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                          >
                            <Download size={13} />
                            Download Prompt 1 (.txt)
                          </button>
                          <button
                            type="button"
                            disabled={!ideSummariesPrompt}
                            onClick={() => copyToClipboard(ideSummariesPrompt, 'sum-prompt')}
                            className="bg-white/10 hover:bg-white/15 border border-border text-white px-2.5 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                            title="Copy prompt to clipboard"
                          >
                            {copiedKey === 'sum-prompt' ? <Check size={13} /> : <ClipboardCopy size={13} />}
                            {copiedKey === 'sum-prompt' ? 'Copied!' : 'Copy'}
                          </button>
                        </div>
                      </div>

                      <textarea
                        readOnly
                        value={
                          ideSummariesPrompt ||
                          'Click "Prepare IDE" in the top bar after selecting videos to bundle their transcripts.'
                        }
                        rows={5}
                        className="w-full bg-bg border border-border rounded-lg p-3 text-[11px] font-mono text-text-dim outline-none resize-none"
                      />

                      <div className="space-y-2 pt-2 border-t border-border">
                        <label className="text-[11px] font-mono text-text-main block">
                          Paste JSON array returned by your IDE AI assistant:
                        </label>
                        <textarea
                          value={ideSummariesInput}
                          onChange={(e) => setIdeSummariesInput(e.target.value)}
                          placeholder='[{"videoId": "...", "title": "...", "mainTheme": "...", "summary": "..."}]'
                          rows={5}
                          className="w-full bg-bg border border-border rounded-lg p-3 text-xs font-mono text-white outline-none focus:border-accent"
                        />
                        <button
                          type="button"
                          onClick={handleImportIDESummaries}
                          disabled={!ideSummariesInput.trim()}
                          className="bg-white/10 hover:bg-white/15 border border-border text-white px-4 py-2 rounded-lg text-xs font-mono uppercase tracking-wider disabled:opacity-40 cursor-pointer"
                        >
                          Import Video Summaries
                        </button>
                      </div>
                    </div>

                    <div className="border border-border rounded-xl p-5 bg-black/20 space-y-4">
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div>
                          <span className="text-[10px] font-mono uppercase text-accent">
                            Step 2 • Single-Pass Master Blog
                          </span>
                          <h3 className="text-sm font-semibold text-white mt-0.5">
                            Master Blog Prompt ({state.researchNotes.length} summaries ready)
                          </h3>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={!ideBlogPrompt}
                            onClick={() =>
                              downloadFile(ideBlogPrompt, `${playlistFileSlug}-prompt-2-master-blog.txt`)
                            }
                            className="bg-accent text-bg px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                          >
                            <Download size={13} />
                            Download Prompt 2 (.txt)
                          </button>
                          <button
                            type="button"
                            disabled={!ideBlogPrompt}
                            onClick={() => copyToClipboard(ideBlogPrompt, 'blog-prompt')}
                            className="bg-white/10 hover:bg-white/15 border border-border text-white px-2.5 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                            title="Copy prompt to clipboard"
                          >
                            {copiedKey === 'blog-prompt' ? <Check size={13} /> : <ClipboardCopy size={13} />}
                            {copiedKey === 'blog-prompt' ? 'Copied!' : 'Copy'}
                          </button>
                        </div>
                      </div>

                      <textarea
                        readOnly
                        value={
                          ideBlogPrompt ||
                          'Import Step 1 video summaries first to build the Master Blog prompt.'
                        }
                        rows={4}
                        className="w-full bg-bg border border-border rounded-lg p-3 text-[11px] font-mono text-text-dim outline-none resize-none"
                      />

                      <div className="space-y-2 pt-2 border-t border-border">
                        <label className="text-[11px] font-mono text-text-main block">
                          Paste the Markdown Master Blog returned by your IDE AI assistant:
                        </label>
                        <textarea
                          value={ideBlogInput}
                          onChange={(e) => setIdeBlogInput(e.target.value)}
                          placeholder="# Master Guide Title..."
                          rows={5}
                          className="w-full bg-bg border border-border rounded-lg p-3 text-xs font-mono text-white outline-none focus:border-accent"
                        />
                        <button
                          type="button"
                          onClick={handleImportIDEBlog}
                          disabled={!ideBlogInput.trim()}
                          className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold uppercase tracking-wider disabled:opacity-40 cursor-pointer"
                        >
                          Render Master Blog
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </motion.div>
            ) : readerMode === 'master-blog' ? (
              <motion.div
                key="master-blog"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="flex-1 flex flex-col overflow-hidden"
              >
                {/* Master Blog Reader Header */}
                <div className="px-6 py-3.5 border-b border-border bg-white/[0.03] flex flex-wrap items-center justify-between gap-3 shrink-0">
                  <div>
                    <div className="flex items-center gap-2">
                      <BookOpen size={15} className="text-accent" />
                      <h2 className="text-sm font-bold text-white">
                        {playlistTitle ? `${playlistTitle} — Master Blog` : 'Master Blog'}
                      </h2>
                    </div>
                    <p className="text-[11px] font-mono text-text-dim mt-0.5">
                      {selectedVideos.length} selected • {selectedNotes.length} summarized •{' '}
                      {missingSelectedVideos.length} pending
                      {state.currentBlog
                        ? ` • Blog: ${state.currentBlog.split(/\s+/).length} words`
                        : ''}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    {state.currentBlog && (
                      <>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(state.currentBlog, 'master-blog')}
                          className="bg-bg border border-border hover:border-accent/50 text-text-main px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                        >
                          {copiedKey === 'master-blog' ? (
                            <Check size={12} className="text-emerald-400" />
                          ) : (
                            <ClipboardCopy size={12} />
                          )}
                          {copiedKey === 'master-blog' ? 'Copied!' : 'Copy Blog'}
                        </button>
                        <button
                          type="button"
                          onClick={() => downloadFile(state.currentBlog, 'master-blog.md')}
                          className="bg-accent text-bg px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
                        >
                          <Download size={12} />
                          Download .md
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Master Blog Scrollable Content with Dynamic Selected-Videos Confirmation */}
                <div className="flex-1 overflow-y-auto p-5 sm:p-8 custom-scrollbar bg-gradient-to-b from-transparent to-black/20">
                  <div className="max-w-4xl mx-auto space-y-6">
                    {/* Dynamic Selected Videos & Confirmation Card */}
                    <div
                      className={`rounded-xl border p-4 sm:p-5 space-y-4 ${
                        isBlogOutOfSync || (!state.currentBlog && selectedVideos.length > 0)
                          ? 'bg-accent/[0.06] border-accent/35'
                          : 'bg-black/25 border-border'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-bold uppercase tracking-wider text-white">
                              Selected Videos for Master Blog ({selectedVideos.length})
                            </span>
                            {selectedVideos.length === 0 ? (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 border border-border text-text-dim">
                                None Selected
                              </span>
                            ) : isBlogOutOfSync ? (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300">
                                Selection Updated • Confirmation Needed
                              </span>
                            ) : state.currentBlog ? (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
                                Synced with Selection
                              </span>
                            ) : missingSelectedVideos.length > 0 ? (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-accent/15 border border-accent/35 text-accent">
                                {missingSelectedVideos.length} Need Transcript & Summary
                              </span>
                            ) : (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
                                All Summaries Ready
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-text-dim leading-relaxed">
                            {selectedVideos.length === 0
                              ? 'Use the checkboxes or Select All in the left sidebar to choose which videos belong in your Master Blog.'
                              : missingSelectedVideos.length > 0
                              ? `Confirm below to extract transcripts & summarize ${missingSelectedVideos.length} pending video(s) and merge into your Master Blog across all ${selectedVideos.length} selected videos.`
                              : isBlogOutOfSync && removedFromSelectionCount === 0
                              ? `${blogVideoIds.length}/${selectedVideos.length} videos are already in your Master Blog. Confirm below to resume and merge the ${unmergedSelectedNotes.length} remaining summarized video(s).`
                              : isBlogOutOfSync
                              ? `Your selection removed ${removedFromSelectionCount} video(s) from the previous blog. Confirm below to rebuild for the current selection (${selectedVideos.length} videos).`
                              : state.currentBlog
                              ? `Showing the Master Blog generated from your ${selectedVideos.length} selected videos. You can toggle videos in the sidebar anytime to update it.`
                              : `All ${selectedVideos.length} selected videos are summarized. Confirm below to compile the Master Blog.`}
                          </p>
                        </div>
                      </div>

                      {/* Live Pipeline Progress Indicator inside Master Blog view */}
                      {(isProcessing || isCompilingBlog) && (
                        <div className="bg-bg/80 border border-accent/40 rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <Loader2 size={14} className="text-accent animate-spin shrink-0" />
                            <span className="text-xs font-mono text-white truncate">
                              {progress.status ||
                                (isCompilingBlog
                                  ? `Compiling Master Blog from ${selectedNotes.length} summaries...`
                                  : 'Processing selected videos...')}
                            </span>
                          </div>
                          {progress.total > 0 && (
                            <span className="text-xs font-mono font-bold text-accent shrink-0">
                              {progress.current}/{progress.total}
                            </span>
                          )}
                        </div>
                      )}

                      {/* Live List of Currently Selected Videos */}
                      {selectedVideos.length > 0 && (
                        <div className="max-h-56 overflow-y-auto custom-scrollbar divide-y divide-border/70 border border-border rounded-lg bg-bg/60">
                          {selectedVideos.map((v) => {
                            const playlistIdx = videos.findIndex((pv) => pv.videoId === v.videoId);
                            const vNote = notesByVideoId.get(v.videoId);
                            const vTranscript = transcriptMap[v.videoId];
                            const vErr = videoErrors[v.videoId];
                            const vBusy =
                              (isProcessing && progress.activeVideoId === v.videoId) ||
                              singleVideoBusyId === v.videoId;

                            return (
                              <div
                                key={v.videoId}
                                className="px-3 py-2 flex items-center justify-between gap-3 text-xs hover:bg-white/[0.03]"
                              >
                                <div className="min-w-0 flex-1 flex items-center gap-2">
                                  <span className="font-mono text-[10px] text-accent shrink-0">
                                    {((playlistIdx >= 0 ? playlistIdx : 0) + 1)
                                      .toString()
                                      .padStart(2, '0')}
                                  </span>
                                  <span className="text-white truncate font-medium">{v.title}</span>
                                </div>

                                <div className="flex items-center gap-1.5 shrink-0">
                                  <span
                                    className={`text-[9px] font-mono px-1.5 py-0.5 rounded border hidden sm:inline-block ${
                                      vTranscript?.hasTranscript
                                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                                        : vTranscript
                                        ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                                        : 'bg-white/5 border-border text-text-dim'
                                    }`}
                                  >
                                    {vTranscript?.hasTranscript
                                      ? `T: ${vTranscript.wordCount}w`
                                      : vTranscript
                                      ? 'T: Meta'
                                      : 'T: Pending'}
                                  </span>

                                  <span
                                    className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                                      vBusy
                                        ? 'bg-accent/15 border-accent/40 text-accent animate-pulse'
                                        : vNote
                                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                        : vErr
                                        ? 'bg-red-500/15 border-red-500/40 text-red-300'
                                        : 'bg-white/5 border-border text-text-dim'
                                    }`}
                                  >
                                    {vBusy
                                      ? 'Working...'
                                      : vNote
                                      ? 'Summary Ready'
                                      : vErr
                                      ? 'Error'
                                      : 'Needs Summary'}
                                  </span>

                                  <button
                                    type="button"
                                    onClick={() => handleSelectVideoCard(v.videoId)}
                                    className="text-[10px] font-mono text-accent hover:underline px-1.5 py-0.5 cursor-pointer"
                                    title="Open this video's summary & transcript"
                                  >
                                    View
                                  </button>

                                  {!isCompilingBlog && (
                                    <button
                                      type="button"
                                      onClick={() => toggleVideoSelection(v.videoId)}
                                      className="text-text-dim hover:text-red-300 p-0.5 cursor-pointer"
                                      title="Deselect from Master Blog"
                                    >
                                      <X size={13} />
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Optional Custom Master Blog Prompt */}
                      <div className="bg-bg/70 border border-border rounded-lg p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <label className="text-[11px] font-mono uppercase tracking-wider text-accent flex items-center gap-1.5">
                            <Wand2 size={12} />
                            Optional Custom Master Blog Prompt
                          </label>
                          <div className="flex items-center gap-2">
                            <span className="text-[10px] font-mono text-text-dim">
                              Base:{' '}
                              <span className="text-white">
                                {settings.masterBlogPromptMode === 'custom'
                                  ? 'Custom (Settings)'
                                  : 'Default'}
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={handleOpenSettings}
                              className="text-[10px] font-mono text-accent hover:underline cursor-pointer"
                            >
                              Edit Base
                            </button>
                            {customBlogPrompt.trim() && (
                              <button
                                type="button"
                                onClick={() => setCustomBlogPrompt('')}
                                className="text-[10px] font-mono text-text-dim hover:text-red-300 cursor-pointer"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                        </div>
                        <textarea
                          value={customBlogPrompt}
                          onChange={(e) => setCustomBlogPrompt(e.target.value)}
                          rows={2}
                          placeholder="Optional instructions for this Master Blog (e.g., write as an architecture playbook, emphasize practical trade-offs, target beginners)..."
                          className="w-full bg-panel border border-border rounded-lg px-3 py-2 text-xs text-white placeholder:text-text-dim outline-none focus:border-accent resize-y"
                        />
                      </div>

                      {/* Confirmation Buttons */}
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <span className="text-[11px] font-mono text-text-dim">
                          Sidebar checkboxes stay active — update selection anytime to refresh this list.
                        </span>

                        <div className="flex items-center gap-2 flex-wrap">
                          {missingSelectedVideos.length > 0 &&
                            selectedProvider !== 'ide-assistant' && (
                              <button
                                type="button"
                                onClick={() => handleConfirmMasterBlog(false)}
                                disabled={selectedVideos.length === 0 || isProcessing || isCompilingBlog}
                                className="bg-bg border border-border hover:border-accent/50 text-text-main px-3.5 py-2 rounded-lg text-xs font-mono disabled:opacity-40 cursor-pointer flex items-center gap-1.5"
                              >
                                <Play size={12} />
                                Summarize Missing Only ({missingSelectedVideos.length})
                              </button>
                            )}

                          <button
                            type="button"
                            onClick={() =>
                              handleConfirmMasterBlog(
                                true,
                                Boolean(state.currentBlog && (!isBlogOutOfSync || removedFromSelectionCount > 0))
                              )
                            }
                            disabled={selectedVideos.length === 0 || isProcessing || isCompilingBlog}
                            className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold tracking-wide disabled:opacity-40 cursor-pointer flex items-center gap-1.5 hover:opacity-90 transition-opacity"
                          >
                            {isCompilingBlog || isProcessing ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : (
                              <Sparkles size={13} />
                            )}
                            {isCompilingBlog
                              ? 'Rewriting Cumulative Blog...'
                              : isProcessing
                              ? 'Summarizing Selected...'
                              : missingSelectedVideos.length > 0 && state.currentBlog && removedFromSelectionCount === 0
                              ? `Summarize ${missingSelectedVideos.length} & Merge into Blog`
                              : missingSelectedVideos.length > 0
                              ? `Confirm: Summarize ${missingSelectedVideos.length} & Generate Master Blog`
                              : isBlogOutOfSync && removedFromSelectionCount === 0
                              ? `Resume & Merge Remaining (${unmergedSelectedNotes.length})`
                              : isBlogOutOfSync
                              ? `Rebuild Master Blog (${selectedNotes.length})`
                              : state.currentBlog
                              ? `Rebuild Master Blog from Scratch (${selectedNotes.length})`
                              : `Confirm & Generate Master Blog (${selectedNotes.length})`}
                          </button>

                          {state.currentBlog &&
                            isBlogOutOfSync &&
                            removedFromSelectionCount === 0 &&
                            !isProcessing &&
                            !isCompilingBlog && (
                              <button
                                type="button"
                                onClick={() => handleConfirmMasterBlog(true, true)}
                                disabled={selectedVideos.length === 0}
                                className="bg-bg border border-border hover:border-red-400/50 text-text-dim hover:text-white px-3 py-2 rounded-lg text-xs font-mono cursor-pointer transition-colors"
                                title="Discard current blog progress and rebuild from video 1"
                              >
                                Rebuild from Scratch
                              </button>
                            )}
                        </div>
                      </div>
                    </div>

                    {/* Rendered Master Blog Article */}
                    {isCompilingBlog && !state.currentBlog ? (
                      <div className="flex flex-col items-center justify-center text-center py-16">
                        <Loader2 size={42} className="text-accent animate-spin mb-4" />
                        <p className="font-serif italic text-2xl text-white">
                          Compiling Master Blog...
                        </p>
                        <p className="text-xs font-mono text-text-dim mt-2">
                          Synthesizing {selectedNotes.length} selected video summaries
                        </p>
                      </div>
                    ) : state.currentBlog ? (
                      <div className="space-y-4">
                        {isBlogOutOfSync && (
                          <div
                            className={`px-4 py-2.5 rounded-lg text-xs flex items-center justify-between gap-3 border ${
                              isCompilingBlog || isProcessing
                                ? 'bg-accent/10 border-accent/40 text-accent'
                                : 'bg-amber-500/10 border-amber-500/35 text-amber-200'
                            }`}
                          >
                            <span>
                              {isCompilingBlog || isProcessing
                                ? `Live Update in Progress: Master Blog currently covers ${blogVideoIds.length}/${selectedVideos.length} selected videos (${state.currentBlog.split(/\s+/).length} words) and updates as each step finishes.`
                                : `Showing Master Blog covering ${blogVideoIds.length}/${selectedVideos.length} video${
                                    blogVideoIds.length === 1 ? '' : 's'
                                  }. ${
                                    unmergedSelectedNotes.length + missingSelectedVideos.length > 0
                                      ? `${unmergedSelectedNotes.length + missingSelectedVideos.length} selected video(s) still pending merge.`
                                      : ''
                                  }`}
                            </span>
                          </div>
                        )}
                        <div className="markdown-body max-w-3xl mx-auto pt-2">
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{state.currentBlog}</ReactMarkdown>
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>
              </motion.div>
            ) : (
              /* SINGLE VIDEO READER VIEW */
              <motion.div
                key={activeVideo ? `video-${activeVideo.videoId}` : 'empty-video'}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="flex-1 flex flex-col overflow-hidden"
              >
                {activeVideo ? (
                  <>
                    {/* Sticky Single-Video Reader Header */}
                    <div className="px-6 py-3.5 border-b border-border bg-white/[0.03] space-y-3 shrink-0">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h2 className="text-base sm:text-lg font-serif italic text-white leading-snug">
                              {activeVideo.title}
                            </h2>
                            <a
                              href={`https://www.youtube.com/watch?v=${encodeURIComponent(activeVideo.videoId)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-text-dim hover:text-accent transition-colors shrink-0"
                              title="Open video on YouTube"
                            >
                              <ExternalLink size={14} />
                            </a>
                          </div>
                          <p className="text-[11px] font-mono text-text-dim mt-1">
                            {activeVideo.channelTitle}
                            {activeVideo.duration ? ` • ${activeVideo.duration}` : ''}
                            {activeNote?.modelUsed ? ` • Model: ${activeNote.modelUsed}` : ''}
                            {activeTranscript?.hasTranscript
                              ? ` • Transcript: ${activeTranscript.wordCount} words (${activeTranscript.source})`
                              : ''}
                          </p>
                        </div>

                        {/* Single-Video Actions (Copy, Download, Summarize/Retry) */}
                        <div className="flex items-center gap-2 flex-wrap shrink-0">
                          {activeNote && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  const fullText = `# ${activeNote.title}\n\n**Core Theme:** ${activeNote.mainTheme}\n\n${activeNote.summary}\n\n## Key Claims\n${activeNote.keyClaims.map((c) => `- ${c}`).join('\n')}\n\n## Key Takeaways\n${(activeNote.keyTakeaways || []).map((t) => `- ${t}`).join('\n')}`;
                                  copyToClipboard(fullText, `sum-${activeVideo.videoId}`);
                                }}
                                className="bg-bg border border-border hover:border-accent/50 text-text-main px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                              >
                                {copiedKey === `sum-${activeVideo.videoId}` ? (
                                  <Check size={12} className="text-emerald-400" />
                                ) : (
                                  <ClipboardCopy size={12} />
                                )}
                                {copiedKey === `sum-${activeVideo.videoId}` ? 'Copied!' : 'Copy Summary'}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const fullText = `# ${activeNote.title}\n\n**Core Theme:** ${activeNote.mainTheme}\n\n${activeNote.summary}\n\n## Key Claims\n${activeNote.keyClaims.map((c) => `- ${c}`).join('\n')}\n\n## Key Takeaways\n${(activeNote.keyTakeaways || []).map((t) => `- ${t}`).join('\n')}`;
                                  downloadFile(fullText, `${activeVideo.videoId}-summary.md`);
                                }}
                                className="bg-bg border border-border hover:border-accent/50 text-text-main px-2.5 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1 cursor-pointer"
                                title="Download summary as Markdown"
                              >
                                <Download size={12} />
                              </button>
                            </>
                          )}

                          <button
                            type="button"
                            onClick={() => handleSummarizeOneVideo(activeVideo)}
                            disabled={isProcessing || singleVideoBusyId === activeVideo.videoId}
                            className="bg-accent text-bg px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                          >
                            {singleVideoBusyId === activeVideo.videoId ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <RefreshCw size={12} />
                            )}
                            {singleVideoBusyId === activeVideo.videoId
                              ? 'Working...'
                              : selectedProvider === 'ide-assistant'
                              ? 'Prepare IDE Prompt'
                              : activeError
                              ? 'Retry Video'
                              : activeNote
                              ? 'Re-summarize'
                              : 'Summarize Video'}
                          </button>
                        </div>
                      </div>

                      {/* Reader Sub-Tabs for this Video */}
                      <div className="flex items-center flex-wrap gap-4 border-t border-border/60 pt-2">
                        <button
                          type="button"
                          onClick={() => setVideoSubTab('summary')}
                          className={`text-[11px] font-mono uppercase tracking-wider transition-colors cursor-pointer ${
                            videoSubTab === 'summary'
                              ? 'text-accent font-bold'
                              : 'text-text-dim hover:text-white'
                          }`}
                        >
                          Summary {activeNote ? '✓' : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setVideoSubTab('transcript')}
                          className={`text-[11px] font-mono uppercase tracking-wider transition-colors cursor-pointer ${
                            videoSubTab === 'transcript'
                              ? 'text-accent font-bold'
                              : 'text-text-dim hover:text-white'
                          }`}
                        >
                          Transcript {activeTranscript?.hasTranscript ? `(${activeTranscript.wordCount}w)` : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setVideoSubTab('slides')}
                          className={`text-[11px] font-mono uppercase tracking-wider transition-colors cursor-pointer flex items-center gap-1 ${
                            videoSubTab === 'slides'
                              ? 'text-accent font-bold'
                              : 'text-text-dim hover:text-white'
                          }`}
                        >
                          <Images size={12} />
                          Slides & OCR
                          {activePlaylistSlideJob && activePlaylistSlideJob.slides.length > 0
                            ? ` (${activePlaylistSlideJob.slides.length})`
                            : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setVideoSubTab('notes')}
                          className={`text-[11px] font-mono uppercase tracking-wider transition-colors cursor-pointer flex items-center gap-1 ${
                            videoSubTab === 'notes'
                              ? 'text-accent font-bold'
                              : 'text-text-dim hover:text-white'
                          }`}
                        >
                          <NotebookPen size={12} />
                          Notes {videoNotesMap[activeVideo.videoId]?.trim() ? '✓' : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setVideoSubTab('details')}
                          className={`text-[11px] font-mono uppercase tracking-wider transition-colors cursor-pointer ${
                            videoSubTab === 'details'
                              ? 'text-accent font-bold'
                              : 'text-text-dim hover:text-white'
                          }`}
                        >
                          Video Details & Chapters
                        </button>
                      </div>
                    </div>

                    {/* Scrollable Single-Video Body */}
                    <div className="flex-1 overflow-y-auto p-6 sm:p-8 lg:p-10 custom-scrollbar bg-gradient-to-b from-transparent to-black/20">
                      <div
                        className={`${
                          videoSubTab === 'slides' || videoSubTab === 'notes'
                            ? 'max-w-5xl'
                            : 'max-w-3xl'
                        } mx-auto space-y-6`}
                      >
                        {/* Optional Per-Video Custom Prompt Card */}
                        <div className="bg-black/25 border border-border rounded-xl overflow-hidden">
                          <div
                            onClick={() => setIsVideoPromptOpen((prev) => !prev)}
                            className="px-4 py-2.5 flex items-center justify-between gap-3 cursor-pointer hover:bg-white/[0.02]"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <Wand2 size={13} className="text-accent shrink-0" />
                              <span className="text-[11px] font-mono uppercase tracking-wider text-white">
                                Optional Custom Prompt for This Video
                              </span>
                              {videoCustomPrompts[activeVideo.videoId]?.trim() && (
                                <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-accent/15 border border-accent/35 text-accent">
                                  Active
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] font-mono text-text-dim shrink-0">
                              {isVideoPromptOpen ? 'Hide' : 'Edit'}
                            </span>
                          </div>

                          {(isVideoPromptOpen || Boolean(videoCustomPrompts[activeVideo.videoId]?.trim())) && (
                            <div className="px-4 pb-3.5 pt-2 border-t border-border/70 space-y-2.5 bg-bg/40">
                              <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-text-dim">
                                <span>
                                  General Prompt:{' '}
                                  <span className="text-white">
                                    {settings.videoPromptMode === 'custom'
                                      ? 'Custom (Settings)'
                                      : settings.videoPromptMode === 'default-plus-custom'
                                      ? 'Default + Custom (Settings)'
                                      : 'Default'}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={handleOpenSettings}
                                  className="text-accent hover:underline cursor-pointer"
                                >
                                  Settings
                                </button>
                              </div>
                              <textarea
                                value={videoCustomPrompts[activeVideo.videoId] || ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setVideoCustomPrompts((prev) => ({
                                    ...prev,
                                    [activeVideo.videoId]: val,
                                  }));
                                }}
                                rows={2}
                                placeholder={`Optional custom instructions only for "${activeVideo.title}" (e.g., focus on benchmark metrics, extract step-by-step commands)...`}
                                className="w-full bg-panel border border-border rounded-lg px-3 py-2 text-xs text-white placeholder:text-text-dim outline-none focus:border-accent resize-y"
                              />
                              <div className="flex items-center justify-end gap-2">
                                {videoCustomPrompts[activeVideo.videoId]?.trim() && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setVideoCustomPrompts((prev) => {
                                        const next = { ...prev };
                                        delete next[activeVideo.videoId];
                                        return next;
                                      })
                                    }
                                    className="px-2.5 py-1 rounded border border-border text-[11px] font-mono text-text-dim hover:text-red-300 cursor-pointer"
                                  >
                                    Clear Prompt
                                  </button>
                                )}
                                {selectedProvider !== 'ide-assistant' && (
                                  <button
                                    type="button"
                                    onClick={() => handleSummarizeOneVideo(activeVideo)}
                                    disabled={isProcessing || singleVideoBusyId === activeVideo.videoId}
                                    className="bg-accent text-bg px-3 py-1 rounded text-[11px] font-mono font-bold cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
                                  >
                                    {singleVideoBusyId === activeVideo.videoId && (
                                      <Loader2 size={11} className="animate-spin" />
                                    )}
                                    {activeNote ? 'Apply & Re-summarize' : 'Apply & Summarize'}
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>

                        {/* Detailed Error Card if this video failed */}
                        {activeError && (
                          <div className="bg-red-500/10 border border-red-500/40 rounded-xl p-5 space-y-3">
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-center gap-2 text-red-300 font-semibold text-sm">
                                <AlertCircle size={16} className="shrink-0" />
                                Video Processing Error
                              </div>
                              <button
                                type="button"
                                onClick={() => handleSummarizeOneVideo(activeVideo)}
                                disabled={isProcessing || singleVideoBusyId === activeVideo.videoId}
                                className="bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-100 px-3 py-1 rounded-md text-xs font-mono cursor-pointer"
                              >
                                Retry This Video
                              </button>
                            </div>
                            <pre className="text-xs font-mono text-red-200/90 whitespace-pre-wrap break-words bg-black/30 p-3 rounded-lg border border-red-500/20">
                              {activeError}
                            </pre>
                            <p className="text-[11px] text-text-dim">
                              Cue: {videoCues[activeVideo.videoId] || 'Error encountered during extraction or summarization.'}
                            </p>
                          </div>
                        )}

                        {videoSubTab === 'summary' ? (
                          activeNote ? (
                            <div className="space-y-6">
                              <div className="bg-accent/5 border border-accent/25 rounded-xl px-4 py-3">
                                <span className="text-[10px] font-mono uppercase text-accent tracking-wider">
                                  Core Theme:{' '}
                                </span>
                                <span className="text-sm text-white">{activeNote.mainTheme}</span>
                              </div>

                              <div className="markdown-body text-sm leading-relaxed">
                                <ReactMarkdown remarkPlugins={[remarkGfm]}>
                                  {activeNote.summary}
                                </ReactMarkdown>
                              </div>

                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-4 border-t border-border">
                                <div className="bg-black/25 border border-border rounded-xl p-4">
                                  <p className="text-[10px] font-mono uppercase text-accent mb-2.5 tracking-widest">
                                    Key Claims & Details
                                  </p>
                                  <ul className="space-y-2">
                                    {activeNote.keyClaims.map((claim, i) => (
                                      <li key={i} className="text-xs text-text-main flex gap-2">
                                        <ChevronRight size={13} className="text-accent mt-0.5 shrink-0" />
                                        <span>{claim}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>

                                <div className="bg-black/25 border border-border rounded-xl p-4">
                                  <p className="text-[10px] font-mono uppercase text-emerald-400 mb-2.5 tracking-widest">
                                    Key Takeaways
                                  </p>
                                  <ul className="space-y-2">
                                    {(activeNote.keyTakeaways || []).map((takeaway, i) => (
                                      <li key={i} className="text-xs text-text-main flex gap-2">
                                        <Check size={13} className="text-emerald-400 mt-0.5 shrink-0" />
                                        <span>{takeaway}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="py-16 text-center space-y-4">
                              <FileText size={48} strokeWidth={1} className="mx-auto text-accent/40" />
                              <h3 className="font-serif italic text-2xl text-white">
                                No Summary Generated Yet
                              </h3>
                              <p className="text-xs text-text-dim max-w-md mx-auto leading-relaxed">
                                Click <strong className="text-white">Summarize Video</strong> above to summarize just this video, or use <strong className="text-white">Summarize ({selectedIds.size})</strong> in the header to process all selected videos.
                              </p>
                              <div className="flex items-center justify-center gap-3 pt-2">
                                <button
                                  type="button"
                                  onClick={() => handleSummarizeOneVideo(activeVideo)}
                                  disabled={isProcessing || singleVideoBusyId === activeVideo.videoId}
                                  className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold uppercase tracking-wider cursor-pointer disabled:opacity-40 flex items-center gap-2"
                                >
                                  {singleVideoBusyId === activeVideo.videoId && (
                                    <Loader2 size={13} className="animate-spin" />
                                  )}
                                  {singleVideoBusyId === activeVideo.videoId
                                    ? 'Extracting...'
                                    : selectedProvider === 'ide-assistant'
                                    ? 'Prepare IDE Prompt'
                                    : 'Summarize This Video'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleFetchSingleTranscript(activeVideo)}
                                  disabled={isFetchingSingleTranscript || isProcessing}
                                  className="bg-bg border border-border hover:border-accent/50 text-text-main px-4 py-2 rounded-lg text-xs font-mono uppercase tracking-wider cursor-pointer disabled:opacity-40"
                                >
                                  {isFetchingSingleTranscript ? 'Extracting...' : 'Fetch Transcript Only'}
                                </button>
                              </div>
                            </div>
                          )
                        ) : videoSubTab === 'transcript' ? (
                          <div className="space-y-4">
                            <div className="flex items-center justify-between gap-3 flex-wrap bg-black/25 border border-border rounded-xl p-4">
                              <div>
                                <p className="text-xs font-semibold text-white">
                                  {activeTranscript?.hasTranscript
                                    ? `Extracted Transcript (${activeTranscript.wordCount} words)`
                                    : 'Transcript Not Yet Extracted'}
                                </p>
                                <p className="text-[11px] font-mono text-text-dim mt-0.5">
                                  {activeTranscript
                                    ? `Source: ${activeTranscript.source} • Language: ${activeTranscript.language || 'en'}`
                                    : 'Click Fetch Transcript to extract captions or transcribe via Gemini'}
                                </p>
                              </div>
                              <div className="flex items-center gap-2">
                                {activeTranscript?.hasTranscript && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      copyToClipboard(
                                        activeTranscript.formattedWithTimestamps || activeTranscript.text,
                                        `tr-${activeVideo.videoId}`
                                      )
                                    }
                                    className="bg-bg border border-border hover:border-accent/50 text-text-main px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                                  >
                                    {copiedKey === `tr-${activeVideo.videoId}` ? (
                                      <Check size={12} className="text-emerald-400" />
                                    ) : (
                                      <ClipboardCopy size={12} />
                                    )}
                                    {copiedKey === `tr-${activeVideo.videoId}` ? 'Copied!' : 'Copy Transcript'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleFetchSingleTranscript(activeVideo)}
                                  disabled={isFetchingSingleTranscript || isProcessing}
                                  className="bg-accent text-bg px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                                >
                                  {isFetchingSingleTranscript && <Loader2 size={12} className="animate-spin" />}
                                  {activeTranscript?.hasTranscript ? 'Refresh' : 'Fetch Transcript'}
                                </button>
                              </div>
                            </div>

                            {activeTranscript?.hasTranscript ? (
                              <div className="bg-black/25 border border-border rounded-xl p-5 text-xs sm:text-sm text-text-main leading-relaxed whitespace-pre-wrap font-sans">
                                {activeTranscript.formattedWithTimestamps || activeTranscript.text}
                              </div>
                            ) : (
                              <p className="text-xs text-text-dim text-center py-10">
                                {activeTranscript?.error ||
                                  'Click Fetch Transcript above to generate and inspect the video transcript.'}
                              </p>
                            )}
                          </div>
                        ) : videoSubTab === 'slides' ? (
                          <div className="space-y-5">
                            {slideCapabilities && !slideCapabilities.pythonAvailable && (
                              <div className="bg-amber-500/10 border border-amber-500/40 text-amber-200 px-4 py-3 rounded-xl text-xs">
                                <strong className="text-white">Slide Engine Unavailable:</strong>{' '}
                                {slideCapabilities.error ||
                                  'Python 3 with opencv-python, Pillow, imagehash, pytesseract, yt-dlp, and python-pptx is required on the server.'}
                              </div>
                            )}

                            {playlistSlideLoadError && (
                              <div className="bg-red-500/10 border border-red-500/40 text-red-200 px-4 py-3 rounded-xl text-xs flex items-center justify-between gap-2">
                                <span>{playlistSlideLoadError}</span>
                                <button
                                  type="button"
                                  onClick={() => setPlaylistSlideLoadError(null)}
                                  className="cursor-pointer"
                                >
                                  <X size={14} />
                                </button>
                              </div>
                            )}

                            {activePlaylistSlideJob ? (
                              <VideoSlidesWorkbench
                                job={activePlaylistSlideJob}
                                settings={getJobSettings(activePlaylistSlideJob)}
                                onChangeSettings={(next) =>
                                  handleChangeJobSettings(activePlaylistSlideJob.id, next)
                                }
                                onJobUpdated={handleJobUpdated}
                                capabilities={slideCapabilities}
                                videoNotes={videoNotesMap[activeVideo.videoId] || ''}
                                onInsertSlideIntoNotes={(slide) =>
                                  handleInsertPlaylistSlideIntoNotes(activeVideo.videoId, slide)
                                }
                                onCurrentTimestampChange={(sec) =>
                                  setPlaylistCurrentTsMap((prev) => ({
                                    ...prev,
                                    [activeVideo.videoId]: sec,
                                  }))
                                }
                                onCopyText={copyToClipboard}
                                copiedKey={copiedKey}
                              />
                            ) : (
                              <div className="bg-black/25 border border-border rounded-xl p-8 text-center space-y-4">
                                <Images size={44} strokeWidth={1.1} className="mx-auto text-accent/55" />
                                <div className="space-y-1.5 max-w-lg mx-auto">
                                  <h3 className="font-serif italic text-2xl text-white">
                                    Extract Presentation Slides & OCR
                                  </h3>
                                  <p className="text-xs text-text-dim leading-relaxed">
                                    Download this playlist video locally on the server via <code className="font-mono text-white">yt-dlp</code> to configure visual crop bounds, select a video time range, extract unique slides with perceptual hashing, capture exact frames manually, run local Tesseract or OCR.space OCR, and export PNG/ZIP/PowerPoint.
                                  </p>
                                </div>

                                {playlistSlideLoadVideoId === activeVideo.videoId ? (
                                  <div className="max-w-md mx-auto bg-bg/80 border border-accent/35 rounded-xl p-4 space-y-2 text-left">
                                    <div className="flex items-center justify-between text-xs font-mono">
                                      <span className="text-white flex items-center gap-2">
                                        <Loader2 size={13} className="animate-spin text-accent" />
                                        {playlistSlideLoadTask?.message || 'Downloading video...'}
                                      </span>
                                      <span className="text-accent font-bold">
                                        {Math.round((playlistSlideLoadTask?.progress || 0) * 100)}%
                                      </span>
                                    </div>
                                    <div className="w-full h-1.5 bg-panel rounded-full overflow-hidden">
                                      <div
                                        className="h-full bg-accent transition-all duration-300"
                                        style={{
                                          width: `${Math.round(
                                            (playlistSlideLoadTask?.progress || 0) * 100
                                          )}%`,
                                        }}
                                      />
                                    </div>
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-center gap-3 flex-wrap pt-2">
                                    <button
                                      type="button"
                                      disabled={
                                        playlistSlideLoadVideoId !== null ||
                                        (slideCapabilities !== null && !slideCapabilities.pythonAvailable)
                                      }
                                      onClick={() => handleLoadPlaylistVideoForSlides(activeVideo, false)}
                                      className="bg-accent text-bg px-4 py-2.5 rounded-lg text-xs font-mono font-bold uppercase tracking-wider flex items-center gap-2 disabled:opacity-40 cursor-pointer"
                                    >
                                      <Images size={14} />
                                      Load Video for Slide Extraction
                                    </button>
                                    {studioJobs.length < maxStudioJobs && (
                                      <button
                                        type="button"
                                        disabled={
                                          playlistSlideLoadVideoId !== null ||
                                          (slideCapabilities !== null &&
                                            !slideCapabilities.pythonAvailable)
                                        }
                                        onClick={() =>
                                          handleLoadPlaylistVideoForSlides(activeVideo, true)
                                        }
                                        className="bg-bg border border-border hover:border-accent/50 text-text-main px-4 py-2.5 rounded-lg text-xs font-mono uppercase tracking-wider flex items-center gap-2 disabled:opacity-40 cursor-pointer"
                                      >
                                        <Film size={14} className="text-accent" />
                                        Open in Slide Studio
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        ) : videoSubTab === 'notes' ? (
                          <VideoNotesPanel
                            title={activeVideo.title}
                            subtitle={`${activeVideo.channelTitle}${activeVideo.duration ? ` • ${activeVideo.duration}` : ''}`}
                            notes={videoNotesMap[activeVideo.videoId] || ''}
                            onChangeNotes={(val) =>
                              setVideoNotesMap((prev) => ({ ...prev, [activeVideo.videoId]: val }))
                            }
                            slides={activePlaylistSlideJob?.slides || []}
                            summaryNote={activeNote}
                            currentTimestampSeconds={playlistCurrentTsMap[activeVideo.videoId] || 0}
                            onDownloadFile={downloadFile}
                            onCopyText={copyToClipboard}
                            copiedKey={copiedKey}
                            fileSlug={activeVideo.videoId}
                          />
                        ) : (
                          /* Video Details & Chapters Tab */
                          <div className="space-y-5">
                            {activeVideo.thumbnail && (
                              <img
                                src={activeVideo.thumbnail}
                                alt={activeVideo.title}
                                className="w-full max-h-64 object-cover rounded-xl border border-border"
                              />
                            )}
                            {activeVideo.chapters && activeVideo.chapters.length > 0 && (
                              <div className="bg-black/25 border border-border rounded-xl p-4 space-y-2">
                                <p className="text-[10px] font-mono uppercase text-accent tracking-widest">
                                  Chapters ({activeVideo.chapters.length})
                                </p>
                                <div className="space-y-1.5">
                                  {activeVideo.chapters.map((ch, i) => (
                                    <div key={i} className="text-xs flex gap-3 text-text-main">
                                      <span className="font-mono text-accent shrink-0">{ch.time}</span>
                                      <span>{ch.title}</span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                            {activeVideo.tags && activeVideo.tags.length > 0 && (
                              <div className="space-y-2">
                                <p className="text-[10px] font-mono uppercase text-text-dim tracking-widest">
                                  Video Tags
                                </p>
                                <div className="flex flex-wrap gap-1.5">
                                  {activeVideo.tags.slice(0, 20).map((tag) => (
                                    <span
                                      key={tag}
                                      className="text-[10px] font-mono bg-white/5 border border-border px-2 py-0.5 rounded text-text-dim"
                                    >
                                      {tag}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                            <div className="bg-black/25 border border-border rounded-xl p-4 space-y-2">
                              <p className="text-[10px] font-mono uppercase text-text-dim tracking-widest">
                                Description
                              </p>
                              <p className="text-xs text-text-main whitespace-pre-wrap leading-relaxed">
                                {activeVideo.description || 'No description provided.'}
                              </p>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex-1 flex flex-col items-center justify-center opacity-30 p-10 text-center">
                    <Layers size={64} strokeWidth={0.8} />
                    <p className="mt-5 font-serif italic text-2xl max-w-md text-white">
                      Load a playlist and touch any video in the sidebar to read its summary, transcript, and details.
                    </p>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </main>
      </div>
      </>
      )}

      {/* Settings Modal */}
      {isSettingsOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setIsSettingsOpen(false)}
        >
          <div
            className="bg-panel border border-border rounded-2xl w-full max-w-2xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-border flex items-center justify-between bg-white/[0.03]">
              <div className="flex items-center gap-2">
                <Settings size={16} className="text-accent" />
                <h2 className="text-sm font-bold uppercase tracking-wider text-white">
                  Workbench Settings
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setIsSettingsOpen(false)}
                className="text-text-dim hover:text-white cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-6 space-y-6 max-h-[78vh] overflow-y-auto custom-scrollbar">
              {/* Default Output Mode */}
              <div className="space-y-2">
                <label className="text-xs font-mono uppercase tracking-wider text-accent block">
                  Default Run Behavior
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({ ...prev, defaultOutputMode: 'summaries-only' }))
                    }
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      draftSettings.defaultOutputMode === 'summaries-only'
                        ? 'bg-accent/15 border-accent text-white'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    <div className="text-xs font-bold">Summarize Only (Default)</div>
                    <p className="text-[11px] opacity-80 mt-1">
                      Generates each video summary only. Click Master Blog box anytime afterward to compile.
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({
                        ...prev,
                        defaultOutputMode: 'summaries-and-blog',
                      }))
                    }
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      draftSettings.defaultOutputMode === 'summaries-and-blog'
                        ? 'bg-accent/15 border-accent text-white'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    <div className="text-xs font-bold">Summaries + Master Blog</div>
                    <p className="text-[11px] opacity-80 mt-1">
                      Automatically compiles the Master Blog in 1 pass after all video summaries finish.
                    </p>
                  </button>
                </div>
              </div>

              {/* AI Engine & Model */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-xs font-mono uppercase tracking-wider text-accent">
                    AI Engine & Model
                  </label>
                  <button
                    type="button"
                    disabled={isDiscoveringModels}
                    onClick={() => handleDiscoverModels()}
                    className="text-[11px] font-mono text-accent hover:underline flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw size={11} className={isDiscoveringModels ? 'animate-spin' : ''} />
                    {isDiscoveringModels ? 'Discovering Models...' : 'Refresh / Discover Models'}
                  </button>
                </div>

                <select
                  value={`${draftSettings.provider}::${draftSettings.model}`}
                  onChange={(e) => {
                    const idx = e.target.value.indexOf('::');
                    if (idx === -1) return;
                    const prov = e.target.value.slice(0, idx) as AIEngineMode;
                    const mod = e.target.value.slice(idx + 2);
                    setDraftSettings((prev) => ({ ...prev, provider: prov, model: mod }));
                    setCustomModelInput(mod);
                  }}
                  className="w-full bg-bg border border-border rounded-xl px-3.5 py-2.5 text-xs font-mono text-white outline-none focus:border-accent"
                >
                  {providers.map((prov) => (
                    <optgroup key={prov.id} label={prov.label} className="bg-panel text-text-dim">
                      {prov.models.map((mod) => (
                        <option
                          key={`${prov.id}::${mod.id}`}
                          value={`${prov.id}::${mod.id}`}
                          disabled={!prov.available}
                          className="bg-panel text-white"
                        >
                          {mod.label}
                          {!prov.available ? ' (Not Configured)' : ''}
                        </option>
                      ))}
                      {prov.id === draftSettings.provider &&
                        draftSettings.model &&
                        !prov.models.some((m) => m.id === draftSettings.model) && (
                          <option
                            value={`${prov.id}::${draftSettings.model}`}
                            className="bg-panel text-white"
                          >
                            {draftSettings.model} (Custom)
                          </option>
                        )}
                    </optgroup>
                  ))}
                </select>

                {/* Custom Model ID Override */}
                {draftSettings.provider !== 'ide-assistant' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-center">
                    <label className="text-[11px] font-mono text-text-dim">
                      Active Model ID (editable):
                    </label>
                    <input
                      type="text"
                      value={customModelInput}
                      onChange={(e) => setCustomModelInput(e.target.value)}
                      placeholder="e.g. gemini-2.5-pro, gpt-4.1, llama3.2, claude-sonnet-4-20250514"
                      className="sm:col-span-2 bg-bg border border-border rounded-lg px-3 py-1.5 text-xs font-mono text-white outline-none focus:border-accent"
                    />
                  </div>
                )}

                <p className="text-[11px] text-text-dim leading-relaxed">
                  Switch smoothly between <strong className="text-white">Google Gemini / AI Studio</strong>,{' '}
                  <strong className="text-white">OpenAI / OpenRouter / Ollama</strong>,{' '}
                  <strong className="text-white">Anthropic Claude</strong>,{' '}
                  <strong className="text-white">Local IDE CLIs</strong> (Antigravity, Codex, Claude Code, Gemini CLI), or zero-token{' '}
                  <strong className="text-white">IDE Chat Assistant</strong> prompts.
                </p>

                {/* Collapsible Runtime API Keys & Custom OpenAI-Compatible Endpoint */}
                <div className="border border-border rounded-xl bg-bg/60 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowRuntimeKeys((prev) => !prev)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-mono text-text-main hover:bg-white/[0.03] cursor-pointer"
                  >
                    <span>
                      Optional Runtime API Keys & Custom Endpoint (Browser-Local • Google AI Studio / Ollama / BYOK)
                    </span>
                    <span className="text-accent text-[10px]">
                      {showRuntimeKeys ? 'Hide' : 'Configure'}
                    </span>
                  </button>

                  {showRuntimeKeys && (
                    <div className="p-3.5 pt-2 border-t border-border/70 space-y-3">
                      <p className="text-[10px] text-text-dim leading-relaxed">
                        Leave blank to use server <code className="text-white">.env</code> / Secrets. Values entered here stay in your browser&apos;s <code className="text-white">localStorage</code> and are only used for your requests.
                      </p>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <label className="text-[10px] font-mono uppercase text-text-dim block">
                            Gemini / Google AI Studio Key
                          </label>
                          <input
                            type="password"
                            value={draftRuntimeConfig.geminiApiKey || ''}
                            onChange={(e) =>
                              setDraftRuntimeConfig((prev) => ({
                                ...prev,
                                geminiApiKey: e.target.value,
                              }))
                            }
                            placeholder="AIza..."
                            className="w-full bg-panel border border-border rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-accent"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[10px] font-mono uppercase text-text-dim block">
                            Anthropic API Key
                          </label>
                          <input
                            type="password"
                            value={draftRuntimeConfig.anthropicApiKey || ''}
                            onChange={(e) =>
                              setDraftRuntimeConfig((prev) => ({
                                ...prev,
                                anthropicApiKey: e.target.value,
                              }))
                            }
                            placeholder="sk-ant-..."
                            className="w-full bg-panel border border-border rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-accent"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[10px] font-mono uppercase text-text-dim block">
                            OpenAI / Compatible API Key
                          </label>
                          <input
                            type="password"
                            value={draftRuntimeConfig.openaiApiKey || ''}
                            onChange={(e) =>
                              setDraftRuntimeConfig((prev) => ({
                                ...prev,
                                openaiApiKey: e.target.value,
                              }))
                            }
                            placeholder="sk-... (optional for local Ollama)"
                            className="w-full bg-panel border border-border rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-accent"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[10px] font-mono uppercase text-text-dim block">
                            OpenAI-Compatible Base URL
                          </label>
                          <input
                            type="text"
                            value={draftRuntimeConfig.openaiBaseUrl || ''}
                            onChange={(e) =>
                              setDraftRuntimeConfig((prev) => ({
                                ...prev,
                                openaiBaseUrl: e.target.value,
                              }))
                            }
                            placeholder="http://127.0.0.1:11434/v1 or https://openrouter.ai/api/v1"
                            className="w-full bg-panel border border-border rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-accent"
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const cleared = {};
                            setDraftRuntimeConfig(cleared);
                            handleDiscoverModels(cleared);
                          }}
                          className="text-[11px] font-mono text-text-dim hover:text-red-300 cursor-pointer"
                        >
                          Clear Keys
                        </button>
                        <button
                          type="button"
                          disabled={isDiscoveringModels}
                          onClick={() => handleDiscoverModels(draftRuntimeConfig)}
                          className="bg-accent/15 hover:bg-accent/25 border border-accent/40 text-accent px-3 py-1.5 rounded-lg text-[11px] font-mono font-bold cursor-pointer disabled:opacity-40"
                        >
                          {isDiscoveringModels ? 'Probing...' : 'Apply & Discover Models'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Summary Detail Level */}
              <div className="space-y-2">
                <label className="text-xs font-mono uppercase tracking-wider text-accent block">
                  Per-Video Summary Depth
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setDraftSettings((prev) => ({ ...prev, detailLevel: 'concise' }))}
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      draftSettings.detailLevel === 'concise'
                        ? 'bg-accent/15 border-accent text-white'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    <div className="text-xs font-bold">Detailed & Concise</div>
                    <p className="text-[11px] opacity-80 mt-1">
                      Crisp, explanatory notes covering every point without token bloat.
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({ ...prev, detailLevel: 'exhaustive' }))
                    }
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      draftSettings.detailLevel === 'exhaustive'
                        ? 'bg-accent/15 border-accent text-white'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    <div className="text-xs font-bold">Exhaustive Deep-Dive</div>
                    <p className="text-[11px] opacity-80 mt-1">
                      Long-form study notes with full walkthroughs, examples, and edge cases.
                    </p>
                  </button>
                </div>
              </div>

              {/* Master Blog Synthesis Strategy */}
              <div className="space-y-2">
                <label className="text-xs font-mono uppercase tracking-wider text-accent block">
                  Master Blog Synthesis Method
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({ ...prev, blogStrategy: 'cumulative-per-video' }))
                    }
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      draftSettings.blogStrategy === 'cumulative-per-video'
                        ? 'bg-accent/15 border-accent text-white'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    <div className="text-xs font-bold">Cumulative Rewrite (Per Video)</div>
                    <p className="text-[11px] opacity-80 mt-1">
                      Cumulatively collects, rearranges, and rewrites the blog as each video passes so nothing is lost.
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({ ...prev, blogStrategy: 'single-pass' }))
                    }
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      draftSettings.blogStrategy === 'single-pass'
                        ? 'bg-accent/15 border-accent text-white'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    <div className="text-xs font-bold">Single-Pass Synthesis (Low Token)</div>
                    <p className="text-[11px] opacity-80 mt-1">
                      Generates all video summaries first, then rearranges and rewrites them in 1 final pass.
                    </p>
                  </button>
                </div>
              </div>

              {/* General Video Summarization Prompt */}
              <div className="space-y-2.5 pt-2 border-t border-border">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-xs font-mono uppercase tracking-wider text-accent">
                    General Video Summary Prompt
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({
                        ...prev,
                        videoPromptMode: 'default',
                        videoPromptAddon: '',
                        customVideoPrompt: DEFAULT_VIDEO_SUMMARY_PROMPT,
                      }))
                    }
                    className="text-[10px] font-mono text-text-dim hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw size={11} />
                    Reset to Default
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'default', label: 'Default' },
                      { id: 'default-plus-custom', label: 'Default + Custom' },
                      { id: 'custom', label: 'Custom Prompt' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        setDraftSettings((prev) => ({ ...prev, videoPromptMode: opt.id }))
                      }
                      className={`py-2 px-2.5 rounded-lg border text-[11px] font-mono transition-colors cursor-pointer ${
                        draftSettings.videoPromptMode === opt.id
                          ? 'bg-accent/15 border-accent text-white font-bold'
                          : 'bg-bg border-border text-text-dim hover:border-accent/40'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {draftSettings.videoPromptMode === 'default' && (
                  <pre className="bg-bg/80 border border-border rounded-xl p-3 text-[11px] font-mono text-text-dim whitespace-pre-wrap leading-relaxed">
                    {DEFAULT_VIDEO_SUMMARY_PROMPT}
                  </pre>
                )}

                {draftSettings.videoPromptMode === 'default-plus-custom' && (
                  <div className="space-y-2">
                    <p className="text-[11px] text-text-dim">
                      Keeps the built-in default instructions and appends your general custom guidelines for every video:
                    </p>
                    <textarea
                      value={draftSettings.videoPromptAddon}
                      onChange={(e) =>
                        setDraftSettings((prev) => ({
                          ...prev,
                          videoPromptAddon: e.target.value,
                        }))
                      }
                      rows={3}
                      placeholder="e.g., Highlight practical code commands, tools mentioned, and key timestamps..."
                      className="w-full bg-bg border border-border rounded-xl p-3 text-xs text-white placeholder:text-text-dim outline-none focus:border-accent resize-y"
                    />
                  </div>
                )}

                {draftSettings.videoPromptMode === 'custom' && (
                  <textarea
                    value={draftSettings.customVideoPrompt}
                    onChange={(e) =>
                      setDraftSettings((prev) => ({
                        ...prev,
                        customVideoPrompt: e.target.value,
                      }))
                    }
                    rows={5}
                    placeholder="Write your full general summarization prompt..."
                    className="w-full bg-bg border border-border rounded-xl p-3 text-xs font-mono text-white placeholder:text-text-dim outline-none focus:border-accent resize-y"
                  />
                )}
              </div>

              {/* Master Blog Prompt (Editable) */}
              <div className="space-y-2.5 pt-2 border-t border-border">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-xs font-mono uppercase tracking-wider text-accent">
                    Master Blog Prompt
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({
                        ...prev,
                        masterBlogPromptMode: 'default',
                        customMasterBlogPrompt: DEFAULT_MASTER_BLOG_PROMPT,
                      }))
                    }
                    className="text-[10px] font-mono text-text-dim hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw size={11} />
                    Reset to Default
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({ ...prev, masterBlogPromptMode: 'default' }))
                    }
                    className={`py-2 px-3 rounded-lg border text-[11px] font-mono transition-colors cursor-pointer ${
                      draftSettings.masterBlogPromptMode === 'default'
                        ? 'bg-accent/15 border-accent text-white font-bold'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    Default Master Blog Prompt
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftSettings((prev) => ({ ...prev, masterBlogPromptMode: 'custom' }))
                    }
                    className={`py-2 px-3 rounded-lg border text-[11px] font-mono transition-colors cursor-pointer ${
                      draftSettings.masterBlogPromptMode === 'custom'
                        ? 'bg-accent/15 border-accent text-white font-bold'
                        : 'bg-bg border-border text-text-dim hover:border-accent/40'
                    }`}
                  >
                    Custom Editable Prompt
                  </button>
                </div>

                {draftSettings.masterBlogPromptMode === 'default' ? (
                  <pre className="bg-bg/80 border border-border rounded-xl p-3 text-[11px] font-mono text-text-dim whitespace-pre-wrap leading-relaxed">
                    {DEFAULT_MASTER_BLOG_PROMPT}
                  </pre>
                ) : (
                  <textarea
                    value={draftSettings.customMasterBlogPrompt}
                    onChange={(e) =>
                      setDraftSettings((prev) => ({
                        ...prev,
                        customMasterBlogPrompt: e.target.value,
                      }))
                    }
                    rows={5}
                    placeholder="Edit how the Master Blog synthesizes all selected video summaries..."
                    className="w-full bg-bg border border-border rounded-xl p-3 text-xs font-mono text-white placeholder:text-text-dim outline-none focus:border-accent resize-y"
                  />
                )}
              </div>
            </div>

            <div className="px-6 py-3.5 border-t border-border bg-white/[0.02] flex items-center justify-between gap-3 flex-wrap">
              <button
                type="button"
                onClick={() => setDraftSettings(DEFAULT_SETTINGS)}
                className="text-xs font-mono text-text-dim hover:text-white cursor-pointer"
              >
                Restore All Defaults
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsSettingsOpen(false)}
                  className="bg-bg border border-border hover:border-accent/40 text-text-main px-4 py-2 rounded-lg text-xs font-mono cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveSettings}
                  className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold uppercase tracking-wider cursor-pointer"
                >
                  Save Settings
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
