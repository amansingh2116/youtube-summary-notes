import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardCopy,
  Crop,
  Download,
  FileArchive,
  FileSpreadsheet,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  NotebookPen,
  Play,
  RefreshCw,
  ScanText,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  SlideCapabilities,
  SlideCropSettings,
  SlideItem,
  SlideJob,
  SlideJobSettings,
  SlideTaskStatus,
} from '../types';
import {
  buildFramePreviewUrl,
  cancelSlideTask,
  deleteSlideItem,
  downloadSlidesZip,
  formatVideoTimestamp,
  manualCaptureSlide,
  pollSlideTask,
  runSlideOcr,
  startSlideExtractionTask,
  updateSlideItem,
} from '../slidesClient';
import { DualRangeSlider } from './DualRangeSlider';

interface VideoSlidesWorkbenchProps {
  job: SlideJob;
  settings: SlideJobSettings;
  onChangeSettings: (next: SlideJobSettings) => void;
  onJobUpdated: (job: SlideJob) => void;
  capabilities: SlideCapabilities | null;
  videoNotes?: string;
  onInsertSlideIntoNotes?: (slide: SlideItem) => void;
  onCurrentTimestampChange?: (seconds: number) => void;
  onCopyText: (text: string, key: string) => void;
  copiedKey: string | null;
}

export const VideoSlidesWorkbench: React.FC<VideoSlidesWorkbenchProps> = ({
  job,
  settings,
  onChangeSettings,
  onJobUpdated,
  capabilities,
  videoNotes,
  onInsertSlideIntoNotes,
  onCurrentTimestampChange,
  onCopyText,
  copiedKey,
}) => {
  const duration = Math.max(1, job.durationSeconds || 1);
  const startTime = Math.max(0, Math.min(settings.startTimeSeconds, duration));
  const endTime =
    settings.endTimeSeconds > startTime
      ? Math.min(settings.endTimeSeconds, duration)
      : duration;

  const previewMin = endTime > startTime ? startTime : 0;
  const previewMax = endTime > startTime ? endTime : duration;
  const previewSeconds = Math.max(previewMin, Math.min(settings.previewSeconds, previewMax));
  const manualSeconds = Math.max(previewMin, Math.min(settings.manualSeconds, previewMax));
  const stepSeconds = duration >= 60 ? 1 : 0.25;
  const timeRangeStep = duration >= 60 ? 15 : 1;

  // Live preview image + canvases
  const [previewImgEl, setPreviewImgEl] = useState<HTMLImageElement | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const croppedCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Manual extractor state
  const [manualOpen, setManualOpen] = useState(false);
  const [manualImgEl, setManualImgEl] = useState<HTMLImageElement | null>(null);
  const [manualPreviewLoading, setManualPreviewLoading] = useState(false);
  const manualCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [manualCapturing, setManualCapturing] = useState(false);

  // Extraction task & error state
  const [extractTask, setExtractTask] = useState<SlideTaskStatus | null>(null);
  const [isExtracting, setIsExtracting] = useState(false);
  const [workbenchError, setWorkbenchError] = useState<string | null>(null);
  const [workbenchInfo, setWorkbenchInfo] = useState<string | null>(null);
  const abortExtractRef = useRef<AbortController | null>(null);

  // Results gallery state
  const [selectedSlideIds, setSelectedSlideIds] = useState<Set<string>>(new Set());
  const [ocrBusySlideId, setOcrBusySlideId] = useState<string | null>(null);
  const [expandedOcrIds, setExpandedOcrIds] = useState<Set<string>>(new Set());
  const [editingNoteSlideId, setEditingNoteSlideId] = useState<string | null>(null);
  const [draftSlideNote, setDraftSlideNote] = useState('');
  const [savingNoteSlideId, setSavingNoteSlideId] = useState<string | null>(null);
  const [zipBusy, setZipBusy] = useState<'all' | 'selected' | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  // Keep slide selection clean if slides change
  useEffect(() => {
    const validIds = new Set(job.slides.map((s) => s.id));
    setSelectedSlideIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
      }
      return next;
    });
  }, [job.slides]);

  // Fetch debounced uncropped preview frame whenever job.id or previewSeconds changes
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      setPreviewLoading(true);
      setPreviewError(null);
      const url = buildFramePreviewUrl(job.id, previewSeconds, undefined, { format: 'jpeg' });
      const img = new Image();
      img.onload = () => {
        if (!cancelled) {
          setPreviewImgEl(img);
          setPreviewLoading(false);
        }
      };
      img.onerror = () => {
        if (!cancelled) {
          setPreviewLoading(false);
          setPreviewError('Could not load frame preview at this timestamp.');
        }
      };
      img.src = url;
    }, 140);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [job.id, previewSeconds]);

  // Redraw preview + crop box canvases smoothly at 60fps whenever image or crop sliders move
  useEffect(() => {
    const img = previewImgEl;
    const overlayCanvas = overlayCanvasRef.current;
    const croppedCanvas = croppedCanvasRef.current;
    if (!img || !overlayCanvas || !croppedCanvas) return;

    const w = img.naturalWidth || 640;
    const h = img.naturalHeight || 360;
    const cropValid =
      settings.crop.enabled &&
      settings.crop.left < settings.crop.right &&
      settings.crop.top < settings.crop.bottom;

    const leftPx = cropValid ? Math.round((w * settings.crop.left) / 100) : 0;
    const rightPx = cropValid ? Math.round((w * settings.crop.right) / 100) : w;
    const topPx = cropValid ? Math.round((h * settings.crop.top) / 100) : 0;
    const bottomPx = cropValid ? Math.round((h * settings.crop.bottom) / 100) : h;
    const cropW = Math.max(1, rightPx - leftPx);
    const cropH = Math.max(1, bottomPx - topPx);

    // 1. Overlay canvas (matches draw_crop_overlay in app.py)
    overlayCanvas.width = w;
    overlayCanvas.height = h;
    const oCtx = overlayCanvas.getContext('2d');
    if (oCtx) {
      oCtx.clearRect(0, 0, w, h);
      oCtx.drawImage(img, 0, 0, w, h);
      if (cropValid) {
        oCtx.fillStyle = 'rgba(18, 18, 18, 0.55)';
        oCtx.fillRect(0, 0, w, topPx);
        oCtx.fillRect(0, bottomPx, w, h - bottomPx);
        oCtx.fillRect(0, topPx, leftPx, cropH);
        oCtx.fillRect(rightPx, topPx, w - rightPx, cropH);

        oCtx.strokeStyle = '#ff4c00';
        oCtx.lineWidth = Math.max(3, Math.round(w / 240));
        oCtx.strokeRect(leftPx, topPx, cropW, cropH);
      }
    }

    // 2. Cropped canvas
    croppedCanvas.width = cropW;
    croppedCanvas.height = cropH;
    const cCtx = croppedCanvas.getContext('2d');
    if (cCtx) {
      cCtx.clearRect(0, 0, cropW, cropH);
      cCtx.drawImage(img, leftPx, topPx, cropW, cropH, 0, 0, cropW, cropH);
    }
  }, [previewImgEl, settings.crop]);

  // Fetch debounced manual capture frame when manualOpen & manualSeconds changes
  useEffect(() => {
    if (!manualOpen) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setManualPreviewLoading(true);
      const url = buildFramePreviewUrl(job.id, manualSeconds, undefined, { format: 'jpeg' });
      const img = new Image();
      img.onload = () => {
        if (!cancelled) {
          setManualImgEl(img);
          setManualPreviewLoading(false);
        }
      };
      img.onerror = () => {
        if (!cancelled) setManualPreviewLoading(false);
      };
      img.src = url;
    }, 140);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [job.id, manualOpen, manualSeconds]);

  // Render cropped manual capture canvas
  useEffect(() => {
    if (!manualOpen || !manualImgEl || !manualCanvasRef.current) return;
    const img = manualImgEl;
    const canvas = manualCanvasRef.current;
    const w = img.naturalWidth || 640;
    const h = img.naturalHeight || 360;
    const cropValid =
      settings.crop.enabled &&
      settings.crop.left < settings.crop.right &&
      settings.crop.top < settings.crop.bottom;

    const leftPx = cropValid ? Math.round((w * settings.crop.left) / 100) : 0;
    const rightPx = cropValid ? Math.round((w * settings.crop.right) / 100) : w;
    const topPx = cropValid ? Math.round((h * settings.crop.top) / 100) : 0;
    const bottomPx = cropValid ? Math.round((h * settings.crop.bottom) / 100) : h;
    const cropW = Math.max(1, rightPx - leftPx);
    const cropH = Math.max(1, bottomPx - topPx);

    canvas.width = cropW;
    canvas.height = cropH;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, cropW, cropH);
      ctx.drawImage(img, leftPx, topPx, cropW, cropH, 0, 0, cropW, cropH);
    }
  }, [manualOpen, manualImgEl, settings.crop]);

  const effectiveCrop: SlideCropSettings = useMemo(() => {
    const valid =
      settings.crop.enabled &&
      settings.crop.left < settings.crop.right &&
      settings.crop.top < settings.crop.bottom;
    return { ...settings.crop, enabled: valid };
  }, [settings.crop]);

  const cropBoundsInvalid =
    settings.crop.enabled &&
    (settings.crop.left >= settings.crop.right || settings.crop.top >= settings.crop.bottom);

  const timeRangeInvalid = endTime <= startTime;

  const updateSettings = (patch: Partial<SlideJobSettings>) => {
    onChangeSettings({ ...settings, ...patch });
  };

  const handleExtractSlides = async () => {
    if (timeRangeInvalid) {
      setWorkbenchError('Move the end time handle after the start time handle before extracting.');
      return;
    }
    if (cropBoundsInvalid) {
      setWorkbenchError('Crop bounds must leave a visible frame area.');
      return;
    }

    setWorkbenchError(null);
    setWorkbenchInfo(null);
    setIsExtracting(true);
    const controller = new AbortController();
    abortExtractRef.current = controller;

    try {
      const taskId = await startSlideExtractionTask(job.id, {
        ...settings,
        crop: effectiveCrop,
        startTimeSeconds: startTime,
        endTimeSeconds: endTime,
      });

      const finalStatus = await pollSlideTask(
        taskId,
        (status) => setExtractTask(status),
        controller.signal
      );

      if (finalStatus.job) {
        onJobUpdated(finalStatus.job);
      }

      const notices: string[] = [];
      if (finalStatus.cappedNotice) notices.push(finalStatus.cappedNotice);
      if (finalStatus.tesseractMissing && settings.useOcr && settings.ocrSettings.method === 'local') {
        notices.push('Tesseract OCR was not found on this machine, so slides were saved without OCR text.');
      }
      setWorkbenchInfo(
        notices.length > 0
          ? notices.join(' ')
          : `Extraction complete — ${finalStatus.job?.slides.length || 0} slide(s) ready.`
      );
    } catch (err: any) {
      if (err?.message !== 'Cancelled' && err?.message !== 'Task cancelled') {
        setWorkbenchError(err?.message || 'Slide extraction failed.');
      }
    } finally {
      setIsExtracting(false);
      abortExtractRef.current = null;
    }
  };

  const handleCancelExtraction = async () => {
    if (extractTask?.taskId) {
      await cancelSlideTask(extractTask.taskId).catch(() => {});
    }
    abortExtractRef.current?.abort();
    setIsExtracting(false);
    setWorkbenchInfo('Slide extraction cancelled.');
  };

  const handleManualAddSlide = async () => {
    setWorkbenchError(null);
    setWorkbenchInfo(null);
    setManualCapturing(true);
    try {
      const res = await manualCaptureSlide({
        jobId: job.id,
        timeSeconds: manualSeconds,
        crop: effectiveCrop,
        useOcr: settings.useOcr,
        ocrSettings: settings.ocrSettings,
      });
      onJobUpdated(res.job);
      setWorkbenchInfo(
        `Captured Slide ${res.slide.slideNumber} at ${formatVideoTimestamp(manualSeconds)}.`
      );
    } catch (err: any) {
      setWorkbenchError(err?.message || 'Manual slide capture failed.');
    } finally {
      setManualCapturing(false);
    }
  };

  const handleRunSingleOcr = async (slide: SlideItem) => {
    setWorkbenchError(null);
    setOcrBusySlideId(slide.id);
    try {
      const res = await runSlideOcr({
        jobId: job.id,
        slideId: slide.id,
        ocrSettings: settings.ocrSettings,
      });
      onJobUpdated(res.job);
      setExpandedOcrIds((prev) => new Set(prev).add(slide.id));
    } catch (err: any) {
      setWorkbenchError(err?.message || `OCR failed for Slide ${slide.slideNumber}`);
    } finally {
      setOcrBusySlideId(null);
    }
  };

  const handleSaveSlideNote = async (slide: SlideItem) => {
    setSavingNoteSlideId(slide.id);
    try {
      const res = await updateSlideItem({
        jobId: job.id,
        slideId: slide.id,
        note: draftSlideNote,
      });
      onJobUpdated(res.job);
      setEditingNoteSlideId(null);
    } catch (err: any) {
      setWorkbenchError(err?.message || 'Failed to save slide note.');
    } finally {
      setSavingNoteSlideId(null);
    }
  };

  const handleDeleteSlide = async (slide: SlideItem) => {
    try {
      const updated = await deleteSlideItem(job.id, slide.id);
      onJobUpdated(updated);
    } catch (err: any) {
      setWorkbenchError(err?.message || 'Failed to delete slide.');
    }
  };

  const handleDownloadZip = async (onlySelected: boolean) => {
    setWorkbenchError(null);
    setZipBusy(onlySelected ? 'selected' : 'all');
    try {
      await downloadSlidesZip({
        jobId: job.id,
        label: job.label,
        selectedSlideIds: onlySelected ? Array.from(selectedSlideIds) : undefined,
        videoNotes,
      });
    } catch (err: any) {
      setWorkbenchError(err?.message || 'ZIP export failed.');
    } finally {
      setZipBusy(null);
    }
  };

  const totalSlides = job.slides.length;
  const slidesWithOcr = job.slides.filter((s) => Boolean(s.ocrText?.trim())).length;
  const lightboxSlide =
    lightboxIndex !== null && job.slides[lightboxIndex] ? job.slides[lightboxIndex] : null;

  return (
    <div className="space-y-5">
      {/* Inline Alerts */}
      {workbenchError && (
        <div className="bg-red-500/10 border border-red-500/40 text-red-200 px-3.5 py-2.5 rounded-xl text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertCircle size={14} className="text-red-400 shrink-0" />
            <span>{workbenchError}</span>
          </div>
          <button
            type="button"
            onClick={() => setWorkbenchError(null)}
            className="text-red-300 hover:text-white cursor-pointer"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {workbenchInfo && (
        <div className="bg-accent/10 border border-accent/40 text-text-main px-3.5 py-2.5 rounded-xl text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Sparkles size={14} className="text-accent shrink-0" />
            <span>{workbenchInfo}</span>
          </div>
          <button
            type="button"
            onClick={() => setWorkbenchInfo(null)}
            className="text-text-dim hover:text-white cursor-pointer"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 1. Processing & OCR Settings */}
      <div className="bg-black/25 border border-border rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <SlidersHorizontal size={15} className="text-accent" />
            <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-white">
              Processing Settings
            </h3>
          </div>
          <span className="text-[11px] font-mono text-text-dim">
            {(duration / 60).toFixed(1)} min • {job.frameCount.toLocaleString()} frames •{' '}
            {job.fps.toFixed(2)} fps
            {job.width && job.height ? ` • ${job.width}×${job.height}` : ''}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px] font-mono">
              <span className="text-text-main">Sample every N sec</span>
              <span className="text-accent font-bold">{settings.sampleIntervalSeconds}s</span>
            </div>
            <input
              type="range"
              min={5}
              max={60}
              step={5}
              value={settings.sampleIntervalSeconds}
              onChange={(e) => updateSettings({ sampleIntervalSeconds: Number(e.target.value) })}
              className="w-full accent-accent cursor-pointer"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px] font-mono">
              <span className="text-text-main">Max frames to check</span>
              <span className="text-accent font-bold">{settings.maxSamples}</span>
            </div>
            <input
              type="range"
              min={25}
              max={500}
              step={25}
              value={settings.maxSamples}
              onChange={(e) => updateSettings({ maxSamples: Number(e.target.value) })}
              className="w-full accent-accent cursor-pointer"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px] font-mono">
              <span className="text-text-main">Max slides to export</span>
              <span className="text-accent font-bold">{settings.maxSlides}</span>
            </div>
            <input
              type="range"
              min={25}
              max={300}
              step={25}
              value={settings.maxSlides}
              onChange={(e) => updateSettings({ maxSlides: Number(e.target.value) })}
              className="w-full accent-accent cursor-pointer"
            />
          </div>

          <div className="flex flex-col justify-center">
            <label className="flex items-center gap-2.5 cursor-pointer bg-bg/70 border border-border rounded-lg px-3 py-2.5">
              <input
                type="checkbox"
                checked={settings.useOcr}
                onChange={(e) => updateSettings({ useOcr: e.target.checked })}
                className="accent-accent w-4 h-4 cursor-pointer"
              />
              <div>
                <div className="text-xs font-semibold text-white">Run OCR during processing</div>
                <div className="text-[10px] text-text-dim">Skip to extract faster; OCR per slide later</div>
              </div>
            </label>
          </div>
        </div>

        {/* OCR Method & Options */}
        <div className="pt-3 border-t border-border/70 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="space-y-1">
              <label className="text-[10px] font-mono uppercase text-text-dim block">OCR Method</label>
              <select
                value={settings.ocrSettings.method}
                onChange={(e) =>
                  updateSettings({
                    ocrSettings: {
                      ...settings.ocrSettings,
                      method: e.target.value === 'ocr_space' ? 'ocr_space' : 'local',
                    },
                  })
                }
                className="w-full bg-bg border border-border rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:border-accent"
              >
                <option value="local">Enhanced local Tesseract</option>
                <option value="ocr_space">OCR.space cloud</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-mono uppercase text-text-dim block">
                OCR Crop Behavior
              </label>
              <select
                value={settings.ocrSettings.cropMode}
                onChange={(e) =>
                  updateSettings({
                    ocrSettings: {
                      ...settings.ocrSettings,
                      cropMode: e.target.value === 'manual' ? 'manual' : 'auto',
                    },
                  })
                }
                className="w-full bg-bg border border-border rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:border-accent"
              >
                <option value="auto">Auto-detect slide canvas</option>
                <option value="manual">Use generated slide as-is</option>
              </select>
            </div>

            {settings.ocrSettings.method === 'ocr_space' ? (
              <>
                <div className="space-y-1">
                  <label className="text-[10px] font-mono uppercase text-text-dim block">
                    OCR.space Engine
                  </label>
                  <select
                    value={settings.ocrSettings.engine}
                    onChange={(e) =>
                      updateSettings({
                        ocrSettings: {
                          ...settings.ocrSettings,
                          engine: (e.target.value as '3' | '2' | '1') || '3',
                        },
                      })
                    }
                    className="w-full bg-bg border border-border rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:border-accent"
                  >
                    <option value="3">Engine 3 - best accuracy</option>
                    <option value="2">Engine 2 - balanced</option>
                    <option value="1">Engine 1 - fastest</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-mono uppercase text-text-dim block">
                    Language & Table
                  </label>
                  <div className="flex items-center gap-2">
                    <select
                      value={settings.ocrSettings.language}
                      onChange={(e) =>
                        updateSettings({
                          ocrSettings: {
                            ...settings.ocrSettings,
                            language: e.target.value === 'eng' ? 'eng' : 'auto',
                          },
                        })
                      }
                      className="flex-1 bg-bg border border-border rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:border-accent"
                    >
                      <option value="auto">auto</option>
                      <option value="eng">eng</option>
                    </select>
                    <label className="flex items-center gap-1.5 text-[11px] font-mono text-text-main cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        checked={settings.ocrSettings.isTable}
                        onChange={(e) =>
                          updateSettings({
                            ocrSettings: { ...settings.ocrSettings, isTable: e.target.checked },
                          })
                        }
                        className="accent-accent"
                      />
                      Table
                    </label>
                  </div>
                </div>
              </>
            ) : (
              <div className="sm:col-span-2 flex items-end">
                <div className="w-full bg-bg/60 border border-border rounded-lg px-3 py-2 text-[11px] font-mono text-text-dim">
                  {capabilities && !capabilities.tesseractAvailable ? (
                    <span className="text-amber-300">
                      Local Tesseract not detected — switch to OCR.space cloud or install Tesseract.
                    </span>
                  ) : (
                    <span>
                      Local Tesseract ready (white-canvas auto-crop + upscale + denoise + multi-PSM scoring).
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {settings.ocrSettings.method === 'ocr_space' && (
            <div className="space-y-1">
              <label className="text-[10px] font-mono uppercase text-text-dim block">
                OCR.space API Key (optional — leave blank to use server env or limited demo key)
              </label>
              <input
                type="password"
                value={settings.ocrSettings.apiKey}
                onChange={(e) =>
                  updateSettings({
                    ocrSettings: { ...settings.ocrSettings, apiKey: e.target.value },
                  })
                }
                placeholder={
                  capabilities?.hasOcrSpaceEnvKey
                    ? 'Server OCR_SPACE_API_KEY configured (override optional)...'
                    : 'Enter personal OCR.space API key or leave blank for demo key...'
                }
                className="w-full bg-bg border border-border rounded-lg px-3 py-2 text-xs text-white placeholder:text-text-dim outline-none focus:border-accent"
              />
            </div>
          )}
        </div>
      </div>

      {/* 2. Visual Crop and Time Range */}
      <div className="bg-black/25 border border-border rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Crop size={15} className="text-accent" />
            <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-white">
              Visual Crop & Time Range
            </h3>
          </div>
          <span className="text-[11px] font-mono text-accent">
            Range: {formatVideoTimestamp(startTime)} – {formatVideoTimestamp(endTime)}
          </span>
        </div>

        {/* Preview Timestamp Slider */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-mono">
            <span className="text-text-main">Preview and capture time</span>
            <span className="text-accent font-bold">
              {formatVideoTimestamp(previewSeconds)} ({previewSeconds.toFixed(1)}s)
            </span>
          </div>
          <input
            type="range"
            min={previewMin}
            max={previewMax}
            step={stepSeconds}
            value={previewSeconds}
            onChange={(e) => {
              const sec = Number(e.target.value);
              updateSettings({ previewSeconds: sec });
              onCurrentTimestampChange?.(sec);
            }}
            className="w-full accent-accent cursor-pointer"
          />
        </div>

        {/* Crop Enable Toggle & Dual-Handle Sliders */}
        <div className="space-y-3 pt-2 border-t border-border/70">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <label className="flex items-center gap-2 cursor-pointer text-xs text-white font-medium">
              <input
                type="checkbox"
                checked={settings.crop.enabled}
                onChange={(e) =>
                  updateSettings({
                    crop: { ...settings.crop, enabled: e.target.checked },
                  })
                }
                className="accent-accent w-4 h-4 cursor-pointer"
              />
              Crop frame area before slide detection and OCR
            </label>
            <span className="text-[10px] font-mono text-text-dim">
              Bounds: L {settings.crop.left}% • R {settings.crop.right}% • T {settings.crop.top}% • B{' '}
              {settings.crop.bottom}%
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <DualRangeSlider
              label="Horizontal crop range"
              min={0}
              max={100}
              step={1}
              disabled={!settings.crop.enabled}
              value={[settings.crop.left, settings.crop.right]}
              onChange={([left, right]) =>
                updateSettings({ crop: { ...settings.crop, left, right } })
              }
              formatValue={(v) => `${v}%`}
              helpText="Drag handles inward to trim sidebars, presenter camera, or borders."
            />
            <DualRangeSlider
              label="Vertical crop range"
              min={0}
              max={100}
              step={1}
              disabled={!settings.crop.enabled}
              value={[settings.crop.top, settings.crop.bottom]}
              onChange={([top, bottom]) =>
                updateSettings({ crop: { ...settings.crop, top, bottom } })
              }
              formatValue={(v) => `${v}%`}
              helpText="Drag handles inward to trim browser toolbars or OS taskbars."
            />
          </div>

          {cropBoundsInvalid && (
            <p className="text-xs text-amber-300 font-mono">
              Crop bounds must leave a visible frame area (left &lt; right and top &lt; bottom).
            </p>
          )}
        </div>

        {/* Live Side-by-Side Frame Previews */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[10px] font-mono text-text-dim">
              <span>Preview frame with crop box</span>
              {previewLoading && <Loader2 size={11} className="animate-spin text-accent" />}
            </div>
            <div className="bg-bg border border-border rounded-lg overflow-hidden aspect-video flex items-center justify-center">
              {previewError ? (
                <span className="text-xs font-mono text-red-300 px-3 text-center">{previewError}</span>
              ) : (
                <canvas ref={overlayCanvasRef} className="max-w-full max-h-full object-contain" />
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[10px] font-mono text-text-dim">
              <span>Frame used for slide detection and OCR</span>
              <span>{effectiveCrop.enabled ? 'Cropped' : 'Full Frame'}</span>
            </div>
            <div className="bg-bg border border-border rounded-lg overflow-hidden aspect-video flex items-center justify-center">
              <canvas ref={croppedCanvasRef} className="max-w-full max-h-full object-contain" />
            </div>
          </div>
        </div>

        {/* Video Time Range Bar */}
        <div className="pt-2 border-t border-border/70">
          <DualRangeSlider
            label="Video time range to extract"
            min={0}
            max={duration}
            step={timeRangeStep}
            value={[startTime, endTime]}
            onChange={([nextStart, nextEnd]) => {
              const clampedPreview = Math.max(nextStart, Math.min(previewSeconds, nextEnd));
              const clampedManual = Math.max(nextStart, Math.min(manualSeconds, nextEnd));
              updateSettings({
                startTimeSeconds: nextStart,
                endTimeSeconds: nextEnd,
                previewSeconds: clampedPreview,
                manualSeconds: clampedManual,
              });
            }}
            formatValue={formatVideoTimestamp}
            helpText="Only sample, detect, OCR, and export slides within this selected video range."
          />
          {timeRangeInvalid && (
            <p className="text-xs text-amber-300 font-mono mt-1">
              Move the end handle after the start handle before extracting slides.
            </p>
          )}
        </div>
      </div>

      {/* 3. Manual Slide Extractor + Extract Slides Action */}
      <div className="bg-black/25 border border-border rounded-xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => setManualOpen((prev) => !prev)}
            className="bg-bg border border-border hover:border-accent/50 text-white px-3.5 py-2 rounded-lg text-xs font-mono flex items-center gap-2 cursor-pointer"
          >
            <Camera size={14} className="text-accent" />
            Manual slide extractor
            {manualOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>

          <div className="flex items-center gap-2">
            {isExtracting ? (
              <button
                type="button"
                onClick={handleCancelExtraction}
                className="bg-red-500 hover:bg-red-600 text-white px-4 py-2 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <X size={14} />
                Cancel Extraction
              </button>
            ) : (
              <button
                type="button"
                onClick={handleExtractSlides}
                disabled={timeRangeInvalid || cropBoundsInvalid}
                className="bg-accent text-bg px-4 py-2 rounded-lg text-xs font-mono font-bold uppercase tracking-wider hover:opacity-90 disabled:opacity-40 flex items-center gap-2 cursor-pointer"
              >
                <Play size={13} />
                Extract slides from video
              </button>
            )}
          </div>
        </div>

        {/* Live Extraction Progress */}
        {isExtracting && extractTask && (
          <div className="bg-bg/80 border border-accent/35 rounded-lg p-3 space-y-2">
            <div className="flex items-center justify-between text-xs font-mono">
              <span className="text-white flex items-center gap-2">
                <Loader2 size={13} className="animate-spin text-accent" />
                {extractTask.message}
              </span>
              <span className="text-accent font-bold">
                {Math.round((extractTask.progress || 0) * 100)}%
              </span>
            </div>
            <div className="w-full h-1.5 bg-panel rounded-full overflow-hidden">
              <div
                className="h-full bg-accent transition-all duration-300"
                style={{ width: `${Math.round((extractTask.progress || 0) * 100)}%` }}
              />
            </div>
          </div>
        )}

        {/* Expandable Manual Slide Extractor Panel */}
        {manualOpen && (
          <div className="border-t border-border pt-4 space-y-3">
            <p className="text-xs text-text-dim">
              Scrub through the selected video range, preview the cropped frame, then add that exact frame to your slide deck or download it as a PNG.
            </p>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-mono">
                <span className="text-text-main">Video position</span>
                <span className="text-accent font-bold">
                  {formatVideoTimestamp(manualSeconds)} ({manualSeconds.toFixed(1)}s)
                </span>
              </div>
              <input
                type="range"
                min={previewMin}
                max={previewMax}
                step={stepSeconds}
                value={manualSeconds}
                onChange={(e) => {
                  const sec = Number(e.target.value);
                  updateSettings({ manualSeconds: sec });
                  onCurrentTimestampChange?.(sec);
                }}
                className="w-full accent-accent cursor-pointer"
              />
            </div>

            <div className="bg-bg border border-border rounded-lg overflow-hidden max-h-[340px] flex items-center justify-center relative">
              {manualPreviewLoading && (
                <div className="absolute top-2 right-2 bg-black/70 px-2 py-1 rounded text-[10px] font-mono text-accent flex items-center gap-1">
                  <Loader2 size={10} className="animate-spin" /> Loading
                </div>
              )}
              <canvas ref={manualCanvasRef} className="max-w-full max-h-[340px] object-contain" />
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handleManualAddSlide}
                disabled={manualCapturing || cropBoundsInvalid}
                className="bg-accent text-bg px-3.5 py-2 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
              >
                {manualCapturing ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Camera size={13} />
                )}
                Add frame to slides
              </button>

              <a
                href={buildFramePreviewUrl(job.id, manualSeconds, effectiveCrop, {
                  download: true,
                  format: 'png',
                })}
                download
                className="bg-bg border border-border hover:border-accent/50 text-text-main px-3.5 py-2 rounded-lg text-xs font-mono flex items-center gap-1.5"
              >
                <Download size={13} />
                Download frame image (.png)
              </a>
            </div>
          </div>
        )}
      </div>

      {/* 4. Generated Slides Gallery & Export Controls */}
      {totalSlides > 0 && (
        <div className="bg-black/25 border border-border rounded-xl p-4 sm:p-5 space-y-5">
          {/* Metrics + PowerPoint Download */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
            <div className="bg-bg/70 border border-border rounded-lg p-3">
              <div className="text-[10px] font-mono uppercase text-text-dim">Slides Generated</div>
              <div className="text-xl font-bold text-white mt-0.5">{totalSlides}</div>
            </div>
            <div className="bg-bg/70 border border-border rounded-lg p-3">
              <div className="text-[10px] font-mono uppercase text-text-dim">OCR Status</div>
              <div className="text-xl font-bold text-white mt-0.5">
                {slidesWithOcr > 0
                  ? `${slidesWithOcr}/${totalSlides} with text`
                  : job.useOcrInResults
                  ? '0 text found'
                  : 'Skipped'}
              </div>
            </div>
            <a
              href={`/api/slides/jobs/${encodeURIComponent(job.id)}/ppt`}
              download
              className="bg-accent text-bg px-4 py-3 rounded-lg text-xs font-mono font-bold uppercase tracking-wider flex items-center justify-center gap-2 hover:opacity-90 transition-opacity"
            >
              <FileSpreadsheet size={15} />
              Download PowerPoint (.pptx)
            </a>
          </div>

          {/* Selection & ZIP Export Toolbar */}
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border/70">
            <button
              type="button"
              onClick={() => setSelectedSlideIds(new Set(job.slides.map((s) => s.id)))}
              className="bg-bg border border-border hover:border-accent/50 text-text-main px-3 py-1.5 rounded-lg text-xs font-mono cursor-pointer"
            >
              Select all slides
            </button>
            <button
              type="button"
              onClick={() => setSelectedSlideIds(new Set())}
              disabled={selectedSlideIds.size === 0}
              className="bg-bg border border-border hover:border-accent/50 text-text-main px-3 py-1.5 rounded-lg text-xs font-mono disabled:opacity-40 cursor-pointer"
            >
              Clear selection
            </button>

            <button
              type="button"
              disabled={zipBusy !== null}
              onClick={() => handleDownloadZip(false)}
              className="bg-white/10 hover:bg-white/15 border border-border text-white px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 disabled:opacity-40 cursor-pointer ml-auto"
            >
              {zipBusy === 'all' ? <Loader2 size={13} className="animate-spin" /> : <FileArchive size={13} />}
              Download all slide images (.zip)
            </button>

            <button
              type="button"
              disabled={selectedSlideIds.size === 0 || zipBusy !== null}
              onClick={() => handleDownloadZip(true)}
              className="bg-accent/15 hover:bg-accent/25 border border-accent/40 text-accent px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
            >
              {zipBusy === 'selected' ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <FileArchive size={13} />
              )}
              Download selected ({selectedSlideIds.size})
            </button>
          </div>

          {/* 2-Column Numbered Slide Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {job.slides.map((slide, idx) => {
              const isSelected = selectedSlideIds.has(slide.id);
              const isOcrBusy = ocrBusySlideId === slide.id;
              const isExpanded = expandedOcrIds.has(slide.id);
              const isEditingNote = editingNoteSlideId === slide.id;
              const hasText = Boolean(slide.ocrText?.trim());

              return (
                <div
                  key={slide.id}
                  className={`border rounded-xl p-3.5 bg-bg/80 space-y-3 transition-colors ${
                    isSelected ? 'border-accent' : 'border-border'
                  }`}
                >
                  {/* Card Header */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSlideIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(slide.id)) next.delete(slide.id);
                            else next.add(slide.id);
                            return next;
                          });
                        }}
                        className="text-accent cursor-pointer shrink-0"
                        title={`Select Slide ${slide.slideNumber}`}
                      >
                        {isSelected ? (
                          <CheckSquare size={16} />
                        ) : (
                          <Square size={16} className="text-text-dim" />
                        )}
                      </button>
                      <span className="text-xs font-bold text-white">Slide {slide.slideNumber}</span>
                      {slide.timestampFormatted && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/5 border border-border text-text-dim">
                          {slide.timestampFormatted}
                        </span>
                      )}
                      {slide.source === 'manual' && (
                        <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-accent/15 border border-accent/35 text-accent">
                          Manual
                        </span>
                      )}
                    </div>

                    <span
                      className={`text-[10px] font-mono ${
                        hasText ? 'text-emerald-300' : 'text-text-dim'
                      }`}
                    >
                      {hasText ? 'OCR text found' : job.useOcrInResults ? 'No OCR text' : 'OCR skipped'}
                    </span>
                  </div>

                  {/* Slide Image */}
                  <div className="relative group rounded-lg overflow-hidden border border-border bg-black">
                    <img
                      src={slide.imageUrl}
                      alt={`Slide ${slide.slideNumber}`}
                      onClick={() => setLightboxIndex(idx)}
                      className="w-full h-auto max-h-[260px] object-contain cursor-zoom-in"
                    />
                    <button
                      type="button"
                      onClick={() => setLightboxIndex(idx)}
                      className="absolute top-2 right-2 bg-black/75 text-white p-1.5 rounded-md opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                      title="Inspect full resolution"
                    >
                      <Maximize2 size={13} />
                    </button>
                  </div>

                  {/* Card Actions */}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isOcrBusy}
                      onClick={() => handleRunSingleOcr(slide)}
                      className="flex-1 bg-white/5 hover:bg-white/10 border border-border text-white px-2.5 py-1.5 rounded-lg text-[11px] font-mono flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
                    >
                      {isOcrBusy ? (
                        <Loader2 size={12} className="animate-spin text-accent" />
                      ) : (
                        <RefreshCw size={12} className="text-accent" />
                      )}
                      {hasText
                        ? `Re-run OCR for Slide ${slide.slideNumber}`
                        : `Run OCR for Slide ${slide.slideNumber}`}
                    </button>

                    <a
                      href={`${slide.imageUrl}?download=1`}
                      download
                      className="bg-bg border border-border hover:border-accent/50 text-text-main p-1.5 rounded-lg"
                      title="Download slide PNG"
                    >
                      <Download size={13} />
                    </a>

                    {onInsertSlideIntoNotes && (
                      <button
                        type="button"
                        onClick={() => onInsertSlideIntoNotes(slide)}
                        className="bg-bg border border-border hover:border-accent/50 text-accent p-1.5 rounded-lg cursor-pointer"
                        title="Insert this slide & OCR into Video Notes"
                      >
                        <MessageSquarePlus size={13} />
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleDeleteSlide(slide)}
                      className="bg-bg border border-border hover:border-red-500/50 text-text-dim hover:text-red-300 p-1.5 rounded-lg cursor-pointer"
                      title="Delete slide"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>

                  {/* Expandable OCR Output */}
                  {(hasText || isExpanded) && (
                    <div className="border-t border-border/70 pt-2.5 space-y-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedOcrIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(slide.id)) next.delete(slide.id);
                            else next.add(slide.id);
                            return next;
                          })
                        }
                        className="w-full flex items-center justify-between text-[11px] font-mono text-text-main hover:text-white cursor-pointer"
                      >
                        <span className="flex items-center gap-1.5">
                          <ScanText size={12} className="text-accent" />
                          View OCR text for Slide {slide.slideNumber}
                        </span>
                        {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </button>

                      {isExpanded && (
                        <div className="space-y-2">
                          {hasText ? (
                            <>
                              <pre className="bg-panel border border-border rounded-lg p-2.5 text-[11px] font-mono text-text-main whitespace-pre-wrap break-words max-h-48 overflow-y-auto custom-scrollbar">
                                {slide.ocrText}
                              </pre>
                              <button
                                type="button"
                                onClick={() => onCopyText(slide.ocrText, `ocr-${slide.id}`)}
                                className="w-full bg-bg border border-border hover:border-accent/50 text-text-main py-1.5 rounded-lg text-[11px] font-mono flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                {copiedKey === `ocr-${slide.id}` ? (
                                  <Check size={12} className="text-emerald-400" />
                                ) : (
                                  <ClipboardCopy size={12} />
                                )}
                                {copiedKey === `ocr-${slide.id}`
                                  ? 'Copied'
                                  : `Copy text from Slide ${slide.slideNumber}`}
                              </button>
                            </>
                          ) : (
                            <p className="text-[11px] text-text-dim italic">
                              No readable text was detected for this slide.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Per-Slide Note */}
                  <div className="border-t border-border/70 pt-2.5 space-y-1.5">
                    {isEditingNote ? (
                      <div className="space-y-2">
                        <textarea
                          value={draftSlideNote}
                          onChange={(e) => setDraftSlideNote(e.target.value)}
                          rows={2}
                          placeholder={`Add a note for Slide ${slide.slideNumber}...`}
                          className="w-full bg-panel border border-border rounded-lg p-2 text-xs text-white outline-none focus:border-accent"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingNoteSlideId(null)}
                            className="text-[11px] font-mono text-text-dim hover:text-white cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={savingNoteSlideId === slide.id}
                            onClick={() => handleSaveSlideNote(slide)}
                            className="bg-accent text-bg px-2.5 py-1 rounded text-[11px] font-mono font-bold cursor-pointer disabled:opacity-40"
                          >
                            {savingNoteSlideId === slide.id ? 'Saving...' : 'Save Note'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-2">
                        <div className="text-[11px] text-text-dim min-w-0 flex-1">
                          {slide.note?.trim() ? (
                            <span className="text-text-main break-words">
                              <strong className="text-accent font-mono">Note:</strong> {slide.note}
                            </span>
                          ) : (
                            <span className="italic">No slide note yet</span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingNoteSlideId(slide.id);
                            setDraftSlideNote(slide.note || '');
                          }}
                          className="text-[11px] font-mono text-accent hover:underline shrink-0 flex items-center gap-1 cursor-pointer"
                        >
                          <NotebookPen size={11} />
                          {slide.note?.trim() ? 'Edit Note' : 'Add Note'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Lightbox Modal for Slide Inspection */}
      {lightboxSlide && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setLightboxIndex(null)}
        >
          <div
            className="max-w-5xl w-full bg-panel border border-border rounded-2xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-border flex items-center justify-between">
              <span className="text-xs font-mono font-bold text-white">
                Slide {lightboxSlide.slideNumber} of {totalSlides}
                {lightboxSlide.timestampFormatted ? ` • ${lightboxSlide.timestampFormatted}` : ''}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={lightboxIndex === 0}
                  onClick={() => setLightboxIndex((i) => (i !== null && i > 0 ? i - 1 : i))}
                  className="p-1.5 rounded border border-border text-text-main hover:text-white disabled:opacity-30 cursor-pointer"
                >
                  <ChevronLeft size={15} />
                </button>
                <button
                  type="button"
                  disabled={lightboxIndex === totalSlides - 1}
                  onClick={() =>
                    setLightboxIndex((i) => (i !== null && i < totalSlides - 1 ? i + 1 : i))
                  }
                  className="p-1.5 rounded border border-border text-text-main hover:text-white disabled:opacity-30 cursor-pointer"
                >
                  <ChevronRight size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => setLightboxIndex(null)}
                  className="p-1.5 rounded border border-border text-text-main hover:text-white cursor-pointer"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <div className="p-4 bg-black flex items-center justify-center max-h-[75vh]">
              <img
                src={lightboxSlide.imageUrl}
                alt={`Slide ${lightboxSlide.slideNumber}`}
                className="max-w-full max-h-[70vh] object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
