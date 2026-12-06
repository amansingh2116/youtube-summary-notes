import {
  SlideCapabilities,
  SlideCropSettings,
  SlideItem,
  SlideJob,
  SlideJobSettings,
  SlideOcrSettings,
  SlideTaskStatus,
} from './types';

export const DEFAULT_OCR_SETTINGS: SlideOcrSettings = {
  method: 'local',
  engine: '3',
  language: 'auto',
  isTable: false,
  apiKey: '',
  cropMode: 'auto',
};

export function createDefaultJobSettings(durationSeconds: number): SlideJobSettings {
  const safeDur = Math.max(0, durationSeconds || 0);
  return {
    sampleIntervalSeconds: 30,
    maxSamples: 120,
    maxSlides: 75,
    hashThreshold: 5,
    useOcr: true,
    ocrSettings: { ...DEFAULT_OCR_SETTINGS },
    crop: {
      enabled: false,
      left: 0,
      right: 100,
      top: 0,
      bottom: 100,
    },
    startTimeSeconds: 0,
    endTimeSeconds: safeDur,
    previewSeconds: 0,
    manualSeconds: 0,
  };
}

export function formatVideoTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, Math.round(totalSeconds || 0));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

async function safeJson(resp: Response): Promise<any> {
  const raw = await resp.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Invalid server response (${resp.status}): ${raw.slice(0, 140)}`);
  }
}

export async function fetchSlideCapabilities(): Promise<SlideCapabilities> {
  const resp = await fetch('/api/slides/capabilities');
  return safeJson(resp);
}

export async function fetchSlideJobs(): Promise<{ jobs: SlideJob[]; maxStudioJobs: number }> {
  const resp = await fetch('/api/slides/jobs');
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to load video queue');
  return data;
}

export async function startYouTubeDownloadTask(params: {
  urls: string[];
  queueMode?: 'studio' | 'playlist';
  labels?: Record<string, string>;
}): Promise<{ taskId?: string; alreadyLoaded?: boolean; job?: SlideJob }> {
  const resp = await fetch('/api/slides/jobs/youtube', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to start YouTube video download');
  return data;
}

export async function uploadLocalVideoFile(file: File): Promise<SlideJob> {
  const resp = await fetch(`/api/slides/upload?filename=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || `Failed to upload ${file.name}`);
  return data.job;
}

export async function removeSlideJob(jobId: string): Promise<void> {
  const resp = await fetch(`/api/slides/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to remove video');
}

export function buildFramePreviewUrl(
  jobId: string,
  timeSeconds: number,
  crop?: SlideCropSettings,
  options?: { download?: boolean; format?: 'jpeg' | 'png' }
): string {
  const params = new URLSearchParams({
    t: String(Math.max(0, timeSeconds)),
    format: options?.format || (options?.download ? 'png' : 'jpeg'),
    download: options?.download ? '1' : '0',
  });
  if (crop?.enabled) {
    params.set('enabled', '1');
    params.set('left', String(crop.left));
    params.set('right', String(crop.right));
    params.set('top', String(crop.top));
    params.set('bottom', String(crop.bottom));
  }
  return `/api/slides/jobs/${encodeURIComponent(jobId)}/frame?${params.toString()}`;
}

export async function startSlideExtractionTask(
  jobId: string,
  settings: SlideJobSettings
): Promise<string> {
  const resp = await fetch(`/api/slides/jobs/${encodeURIComponent(jobId)}/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sampleIntervalSeconds: settings.sampleIntervalSeconds,
      maxSamples: settings.maxSamples,
      maxSlides: settings.maxSlides,
      hashThreshold: settings.hashThreshold,
      startTimeSeconds: settings.startTimeSeconds,
      endTimeSeconds: settings.endTimeSeconds,
      crop: settings.crop,
      useOcr: settings.useOcr,
      ocrSettings: settings.ocrSettings,
    }),
  });
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to start slide extraction');
  return data.taskId;
}

export async function fetchSlideTask(taskId: string): Promise<SlideTaskStatus> {
  const resp = await fetch(`/api/slides/tasks/${encodeURIComponent(taskId)}`);
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to check task status');
  return data;
}

export async function cancelSlideTask(taskId: string): Promise<void> {
  await fetch(`/api/slides/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
  });
}

export async function pollSlideTask(
  taskId: string,
  onProgress: (status: SlideTaskStatus) => void,
  signal?: AbortSignal
): Promise<SlideTaskStatus> {
  while (true) {
    if (signal?.aborted) {
      await cancelSlideTask(taskId);
      throw new Error('Cancelled');
    }
    const status = await fetchSlideTask(taskId);
    onProgress(status);
    if (status.status === 'done') return status;
    if (status.status === 'error') throw new Error(status.error || status.message || 'Task failed');
    if (status.status === 'cancelled') throw new Error('Task cancelled');
    await new Promise((r) => setTimeout(r, 550));
  }
}

export async function manualCaptureSlide(params: {
  jobId: string;
  timeSeconds: number;
  crop: SlideCropSettings;
  useOcr: boolean;
  ocrSettings: SlideOcrSettings;
}): Promise<{ slide: SlideItem; job: SlideJob; tesseractMissing: boolean }> {
  const resp = await fetch(`/api/slides/jobs/${encodeURIComponent(params.jobId)}/manual-capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      timeSeconds: params.timeSeconds,
      crop: params.crop,
      useOcr: params.useOcr,
      ocrSettings: params.ocrSettings,
    }),
  });
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to capture slide');
  return data;
}

export async function runSlideOcr(params: {
  jobId: string;
  slideId: string;
  ocrSettings: SlideOcrSettings;
}): Promise<{ slide: SlideItem; job: SlideJob }> {
  const resp = await fetch(
    `/api/slides/jobs/${encodeURIComponent(params.jobId)}/slides/${encodeURIComponent(params.slideId)}/ocr`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ocrSettings: params.ocrSettings }),
    }
  );
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to run OCR for slide');
  return data;
}

export async function updateSlideItem(params: {
  jobId: string;
  slideId: string;
  note?: string;
  ocrText?: string;
}): Promise<{ slide: SlideItem; job: SlideJob }> {
  const resp = await fetch(
    `/api/slides/jobs/${encodeURIComponent(params.jobId)}/slides/${encodeURIComponent(params.slideId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(params.note !== undefined ? { note: params.note } : {}),
        ...(params.ocrText !== undefined ? { ocrText: params.ocrText } : {}),
      }),
    }
  );
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to update slide');
  return data;
}

export async function deleteSlideItem(jobId: string, slideId: string): Promise<SlideJob> {
  const resp = await fetch(
    `/api/slides/jobs/${encodeURIComponent(jobId)}/slides/${encodeURIComponent(slideId)}`,
    {
      method: 'DELETE',
    }
  );
  const data = await safeJson(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to delete slide');
  return data.job;
}

export async function downloadSlidesZip(params: {
  jobId: string;
  label: string;
  selectedSlideIds?: string[];
  videoNotes?: string;
}): Promise<void> {
  const resp = await fetch(`/api/slides/jobs/${encodeURIComponent(params.jobId)}/zip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      selectedSlideIds: params.selectedSlideIds,
      videoNotes: params.videoNotes,
    }),
  });
  if (!resp.ok) {
    const data = await safeJson(resp).catch(() => ({}));
    throw new Error(data.error || 'Failed to build ZIP archive');
  }
  const blob = await resp.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = (params.label || 'video').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 60);
  const suffix = params.selectedSlideIds ? 'selected_slide_images' : 'all_slide_images';
  a.href = objectUrl;
  a.download = `${safeName}_${suffix}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
