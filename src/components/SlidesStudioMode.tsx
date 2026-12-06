import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  Film,
  Images,
  Loader2,
  NotebookPen,
  Plus,
  Trash2,
  Upload,
  Youtube,
  X,
} from 'lucide-react';
import {
  SlideCapabilities,
  SlideItem,
  SlideJob,
  SlideJobSettings,
  SlideTaskStatus,
  VideoMetadata,
} from '../types';
import {
  formatVideoTimestamp,
  pollSlideTask,
  removeSlideJob,
  startYouTubeDownloadTask,
  uploadLocalVideoFile,
} from '../slidesClient';
import { VideoSlidesWorkbench } from './VideoSlidesWorkbench';
import { VideoNotesPanel } from './VideoNotesPanel';

interface SlidesStudioModeProps {
  studioJobs: SlideJob[];
  activeStudioJobId: string | null;
  onSelectStudioJob: (jobId: string) => void;
  onJobsChanged: () => Promise<void>;
  onJobUpdated: (job: SlideJob) => void;
  getJobSettings: (job: SlideJob) => SlideJobSettings;
  onChangeJobSettings: (jobId: string, next: SlideJobSettings) => void;
  capabilities: SlideCapabilities | null;
  maxStudioJobs: number;
  playlistVideos: VideoMetadata[];
  getNotesForJob: (job: SlideJob) => string;
  onChangeNotesForJob: (job: SlideJob, value: string) => void;
  onDownloadFile: (content: string, filename: string) => void;
  onCopyText: (text: string, key: string) => void;
  copiedKey: string | null;
}

export const SlidesStudioMode: React.FC<SlidesStudioModeProps> = ({
  studioJobs,
  activeStudioJobId,
  onSelectStudioJob,
  onJobsChanged,
  onJobUpdated,
  getJobSettings,
  onChangeJobSettings,
  capabilities,
  maxStudioJobs,
  playlistVideos,
  getNotesForJob,
  onChangeNotesForJob,
  onDownloadFile,
  onCopyText,
  copiedKey,
}) => {
  const [inputTab, setInputTab] = useState<'youtube' | 'local'>('youtube');
  const [youtubeUrlsText, setYoutubeUrlsText] = useState('');
  const [selectedLocalFiles, setSelectedLocalFiles] = useState<File[]>([]);
  const [studioTab, setStudioTab] = useState<'slides' | 'notes'>('slides');

  const [isLoadingVideos, setIsLoadingVideos] = useState(false);
  const [downloadTask, setDownloadTask] = useState<SlideTaskStatus | null>(null);
  const [studioError, setStudioError] = useState<string | null>(null);
  const [studioWarning, setStudioWarning] = useState<string | null>(null);
  const [currentTsByJob, setCurrentTsByJob] = useState<Record<string, number>>({});

  const activeJob = useMemo(
    () => studioJobs.find((j) => j.id === activeStudioJobId) || studioJobs[0] || null,
    [studioJobs, activeStudioJobId]
  );

  const handleLoadYouTubeUrls = async () => {
    setStudioError(null);
    setStudioWarning(null);
    const urls = youtubeUrlsText
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);

    if (urls.length === 0) {
      setStudioError('Please enter at least one YouTube video URL.');
      return;
    }

    const remainingSlots = maxStudioJobs - studioJobs.length;
    if (remainingSlots <= 0) {
      setStudioError(`You already have ${maxStudioJobs} videos loaded.`);
      return;
    }

    if (urls.length > remainingSlots) {
      setStudioWarning(
        `Only loading the first ${remainingSlots} URL(s); the queue limit is ${maxStudioJobs}.`
      );
    }

    setIsLoadingVideos(true);
    try {
      const res = await startYouTubeDownloadTask({
        urls: urls.slice(0, remainingSlots),
        queueMode: 'studio',
      });
      if (res.taskId) {
        const finalStatus = await pollSlideTask(res.taskId, (s) => setDownloadTask(s));
        await onJobsChanged();
        if (finalStatus.job) {
          onSelectStudioJob(finalStatus.job.id);
        }
      }
      setYoutubeUrlsText('');
    } catch (err: any) {
      setStudioError(err?.message || 'Failed to download YouTube video(s).');
    } finally {
      setIsLoadingVideos(false);
      setDownloadTask(null);
    }
  };

  const handleUploadLocalFiles = async () => {
    setStudioError(null);
    setStudioWarning(null);
    if (selectedLocalFiles.length === 0) {
      setStudioError('Please choose at least one local video file first.');
      return;
    }

    const remainingSlots = maxStudioJobs - studioJobs.length;
    if (remainingSlots <= 0) {
      setStudioError(`You already have ${maxStudioJobs} videos loaded.`);
      return;
    }

    if (selectedLocalFiles.length > remainingSlots) {
      setStudioWarning(
        `Only loading the first ${remainingSlots} file(s); the queue limit is ${maxStudioJobs}.`
      );
    }

    setIsLoadingVideos(true);
    try {
      let lastLoaded: SlideJob | null = null;
      for (const file of selectedLocalFiles.slice(0, remainingSlots)) {
        lastLoaded = await uploadLocalVideoFile(file);
      }
      await onJobsChanged();
      if (lastLoaded) {
        onSelectStudioJob(lastLoaded.id);
      }
      setSelectedLocalFiles([]);
    } catch (err: any) {
      setStudioError(err?.message || 'Failed to upload local video(s).');
    } finally {
      setIsLoadingVideos(false);
    }
  };

  const handleRemoveActiveJob = async () => {
    if (!activeJob) return;
    setStudioError(null);
    try {
      await removeSlideJob(activeJob.id);
      await onJobsChanged();
    } catch (err: any) {
      setStudioError(err?.message || 'Failed to remove video from queue.');
    }
  };

  const handleInsertSlideIntoNotes = (slide: SlideItem) => {
    if (!activeJob) return;
    const prev = getNotesForJob(activeJob);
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
    onChangeNotesForJob(activeJob, next);
    setStudioTab('notes');
  };

  const activeNotes = activeJob ? getNotesForJob(activeJob) : '';
  const activeFileSlug = activeJob
    ? (activeJob.label || 'video')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'video'
    : 'video';

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 custom-scrollbar">
      <div className="max-w-5xl mx-auto space-y-6">
        {/* Intro Header */}
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h2 className="text-xl sm:text-2xl font-serif italic text-white">
              YouTube & Local Video Slide Extractor + Note Studio
            </h2>
            <p className="text-xs text-text-dim mt-1">
              Load up to {maxStudioJobs} YouTube or local videos, configure visual crop & time range, capture slides automatically or manually, run OCR, take study notes, and export PNG/ZIP/PowerPoint.
            </p>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono">
            <span className="px-2.5 py-1 rounded-lg bg-panel border border-border text-text-main">
              {studioJobs.length} / {maxStudioJobs} videos loaded
            </span>
          </div>
        </div>

        {/* Python Dependency Warning if missing */}
        {capabilities && !capabilities.pythonAvailable && (
          <div className="bg-amber-500/10 border border-amber-500/40 text-amber-200 px-4 py-3 rounded-xl text-xs">
            <strong className="text-white">Slide Engine Unavailable:</strong>{' '}
            {capabilities.error ||
              'Python 3 with opencv-python, Pillow, imagehash, pytesseract, yt-dlp, and python-pptx is required on the server.'}
          </div>
        )}

        {/* Alerts */}
        {studioError && (
          <div className="bg-red-500/10 border border-red-500/40 text-red-200 px-4 py-2.5 rounded-xl text-xs flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertCircle size={14} className="text-red-400 shrink-0" />
              <span>{studioError}</span>
            </div>
            <button onClick={() => setStudioError(null)} className="cursor-pointer">
              <X size={14} />
            </button>
          </div>
        )}

        {studioWarning && (
          <div className="bg-amber-500/10 border border-amber-500/40 text-amber-200 px-4 py-2.5 rounded-xl text-xs flex items-center justify-between gap-3">
            <span>{studioWarning}</span>
            <button onClick={() => setStudioWarning(null)} className="cursor-pointer">
              <X size={14} />
            </button>
          </div>
        )}

        {/* Input Panel: YouTube URL vs Local Video Upload */}
        <div className="bg-panel border border-border rounded-xl overflow-hidden">
          <div className="flex border-b border-border bg-white/[0.02]">
            <button
              type="button"
              onClick={() => setInputTab('youtube')}
              className={`flex-1 py-2.5 px-4 text-xs font-mono uppercase tracking-wider flex items-center justify-center gap-2 border-b-2 transition-colors cursor-pointer ${
                inputTab === 'youtube'
                  ? 'border-accent text-accent font-bold bg-accent/5'
                  : 'border-transparent text-text-dim hover:text-white'
              }`}
            >
              <Youtube size={14} />
              YouTube URL
            </button>
            <button
              type="button"
              onClick={() => setInputTab('local')}
              className={`flex-1 py-2.5 px-4 text-xs font-mono uppercase tracking-wider flex items-center justify-center gap-2 border-b-2 transition-colors cursor-pointer ${
                inputTab === 'local'
                  ? 'border-accent text-accent font-bold bg-accent/5'
                  : 'border-transparent text-text-dim hover:text-white'
              }`}
            >
              <Upload size={14} />
              Local video upload
            </button>
          </div>

          <div className="p-4 sm:p-5 space-y-4">
            {inputTab === 'youtube' ? (
              <>
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label className="text-xs font-mono text-text-main">
                      YouTube Video URLs (one per line, up to {maxStudioJobs} videos total)
                    </label>
                    {playlistVideos.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (!e.target.value) return;
                          const url = `https://www.youtube.com/watch?v=${e.target.value}`;
                          setYoutubeUrlsText((prev) => (prev.trim() ? `${prev.trim()}\n${url}` : url));
                        }}
                        className="bg-bg border border-border rounded-md px-2 py-1 text-[11px] font-mono text-accent outline-none"
                      >
                        <option value="">+ Add from loaded playlist...</option>
                        {playlistVideos.map((v) => (
                          <option key={v.videoId} value={v.videoId}>
                            {v.title.slice(0, 60)}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <textarea
                    value={youtubeUrlsText}
                    onChange={(e) => setYoutubeUrlsText(e.target.value)}
                    rows={3}
                    placeholder={'https://www.youtube.com/watch?v=...\nhttps://youtu.be/...'}
                    disabled={isLoadingVideos}
                    className="w-full bg-bg border border-border rounded-lg p-3 text-xs font-mono text-white placeholder:text-text-dim outline-none focus:border-accent"
                  />
                </div>

                <button
                  type="button"
                  disabled={isLoadingVideos || studioJobs.length >= maxStudioJobs}
                  onClick={handleLoadYouTubeUrls}
                  className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold uppercase tracking-wider flex items-center gap-2 disabled:opacity-40 cursor-pointer"
                >
                  {isLoadingVideos ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Plus size={14} />
                  )}
                  Download YouTube video(s)
                </button>
              </>
            ) : (
              <>
                <div className="space-y-2">
                  <label className="text-xs font-mono text-text-main block">
                    Choose video files from your computer (.mp4, .mov, .mkv, .avi, .webm)
                  </label>
                  <input
                    type="file"
                    multiple
                    accept=".mp4,.mov,.mkv,.avi,.webm,video/*"
                    disabled={isLoadingVideos}
                    onChange={(e) =>
                      setSelectedLocalFiles(e.target.files ? Array.from(e.target.files) : [])
                    }
                    className="block w-full text-xs text-text-main file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border file:border-border file:text-xs file:font-mono file:bg-bg file:text-white hover:file:border-accent/60 cursor-pointer"
                  />
                  {selectedLocalFiles.length > 0 && (
                    <p className="text-[11px] font-mono text-accent">
                      Selected: {selectedLocalFiles.map((f) => f.name).join(', ')}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  disabled={
                    isLoadingVideos ||
                    selectedLocalFiles.length === 0 ||
                    studioJobs.length >= maxStudioJobs
                  }
                  onClick={handleUploadLocalFiles}
                  className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold uppercase tracking-wider flex items-center gap-2 disabled:opacity-40 cursor-pointer"
                >
                  {isLoadingVideos ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Upload size={14} />
                  )}
                  Load uploaded video(s)
                </button>
              </>
            )}

            {/* Download Progress */}
            {isLoadingVideos && downloadTask && (
              <div className="bg-bg/80 border border-accent/35 rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between text-xs font-mono">
                  <span className="text-white flex items-center gap-2">
                    <Loader2 size={13} className="animate-spin text-accent" />
                    {downloadTask.message}
                  </span>
                  <span className="text-accent font-bold">
                    {Math.round((downloadTask.progress || 0) * 100)}%
                  </span>
                </div>
                <div className="w-full h-1.5 bg-panel rounded-full overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all duration-300"
                    style={{ width: `${Math.round((downloadTask.progress || 0) * 100)}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Loaded Videos Queue */}
        {studioJobs.length === 0 ? (
          <div className="bg-panel/60 border border-border rounded-xl p-12 text-center space-y-2">
            <Film size={36} className="mx-auto text-accent/40" />
            <p className="text-sm font-serif italic text-white">No Videos Loaded Yet</p>
            <p className="text-xs text-text-dim">
              Load one or more YouTube URLs or local video files above to start extracting slides, running OCR, and taking notes.
            </p>
          </div>
        ) : (
          <div className="space-y-5">
            {/* Queue Selector Card */}
            <div className="bg-panel border border-border rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex-1 min-w-[240px] space-y-1">
                  <label className="text-[10px] font-mono uppercase tracking-wider text-accent block">
                    Loaded Videos ({studioJobs.length} of {maxStudioJobs} slots used)
                  </label>
                  <select
                    value={activeJob?.id || ''}
                    onChange={(e) => onSelectStudioJob(e.target.value)}
                    className="w-full bg-bg border border-border rounded-lg px-3 py-2 text-xs font-mono text-white outline-none focus:border-accent"
                  >
                    {studioJobs.map((job, idx) => (
                      <option key={job.id} value={job.id}>
                        {idx + 1}. [{job.sourceType === 'local' ? 'Local' : 'YouTube'}] {job.label} (
                        {formatVideoTimestamp(job.durationSeconds)})
                        {job.slides.length > 0 ? ` • ${job.slides.length} slides` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex items-end gap-2 pt-4">
                  <button
                    type="button"
                    onClick={handleRemoveActiveJob}
                    disabled={!activeJob}
                    className="bg-bg border border-border hover:border-red-500/50 text-text-main hover:text-red-300 px-3 py-2 rounded-lg text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                  >
                    <Trash2 size={13} />
                    Remove selected video
                  </button>
                </div>
              </div>

              {/* Studio Sub-View Switcher: Slides & OCR vs Study Notes */}
              {activeJob && (
                <div className="flex items-center gap-3 pt-2 border-t border-border/70">
                  <button
                    type="button"
                    onClick={() => setStudioTab('slides')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 cursor-pointer transition-colors ${
                      studioTab === 'slides'
                        ? 'bg-accent text-bg font-bold'
                        : 'bg-bg border border-border text-text-main hover:border-accent/40'
                    }`}
                  >
                    <Images size={13} />
                    Slides & OCR ({activeJob.slides.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setStudioTab('notes')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 cursor-pointer transition-colors ${
                      studioTab === 'notes'
                        ? 'bg-accent text-bg font-bold'
                        : 'bg-bg border border-border text-text-main hover:border-accent/40'
                    }`}
                  >
                    <NotebookPen size={13} />
                    Video Study Notes {activeNotes.trim() ? '✓' : ''}
                  </button>
                </div>
              )}
            </div>

            {/* Active Studio Job Workbench or Notes */}
            {activeJob && (
              studioTab === 'slides' ? (
                <VideoSlidesWorkbench
                  job={activeJob}
                  settings={getJobSettings(activeJob)}
                  onChangeSettings={(next) => onChangeJobSettings(activeJob.id, next)}
                  onJobUpdated={onJobUpdated}
                  capabilities={capabilities}
                  videoNotes={activeNotes}
                  onInsertSlideIntoNotes={handleInsertSlideIntoNotes}
                  onCurrentTimestampChange={(sec) =>
                    setCurrentTsByJob((prev) => ({ ...prev, [activeJob.id]: sec }))
                  }
                  onCopyText={onCopyText}
                  copiedKey={copiedKey}
                />
              ) : (
                <VideoNotesPanel
                  title={activeJob.label}
                  subtitle={`${activeJob.sourceType === 'local' ? 'Local Video' : 'YouTube'} • ${formatVideoTimestamp(activeJob.durationSeconds)}`}
                  notes={activeNotes}
                  onChangeNotes={(val) => onChangeNotesForJob(activeJob, val)}
                  slides={activeJob.slides}
                  currentTimestampSeconds={currentTsByJob[activeJob.id] || 0}
                  onDownloadFile={onDownloadFile}
                  onCopyText={onCopyText}
                  copiedKey={copiedKey}
                  fileSlug={activeFileSlug}
                />
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
};
