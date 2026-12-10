import {
  AppMode,
  ReaderMode,
  ResearchNote,
  SlideJobSettings,
  SynthesisState,
  TranscriptPayload,
  VideoMetadata,
  VideoSubTab,
} from './types';

export interface PersistedWorkspaceSnapshot {
  version: number;
  updatedAt: number;
  playlistUrl: string;
  playlistKey: string;
  playlistTitle: string;
  playlistSource: string;
  playlistCue: string;
  isSingleVideo: boolean;
  videos: VideoMetadata[];
  selectedIds: string[];
  activeVideoId: string | null;
  appMode: AppMode;
  readerMode: ReaderMode;
  videoSubTab: VideoSubTab;
  transcriptMap: Record<string, TranscriptPayload>;
  state: SynthesisState;
  blogVideoIds: string[];
  videoCustomPrompts: Record<string, string>;
  customBlogPrompt: string;
  videoErrors: Record<string, string>;
  videoCues: Record<string, string>;
  ideBundles: { video: VideoMetadata; transcript: TranscriptPayload }[];
  ideSummariesInput: string;
  ideBlogInput: string;
  activeStudioJobId: string | null;
  activeBgRunId: string | null;
  videoNotesMap?: Record<string, string>;
  jobSettingsMap?: Record<string, SlideJobSettings>;
}

const DB_NAME = 'chronicle_ai_workspace_db';
const DB_VERSION = 1;
const STORE_NAME = 'workspace';
const SESSION_KEY = 'active_workspace_v1';
const FALLBACK_LS_KEY = 'chronicle_ai_workspace_fallback_v1';

function openWorkspaceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export async function loadWorkspaceSnapshot(): Promise<PersistedWorkspaceSnapshot | null> {
  let idbSnap: PersistedWorkspaceSnapshot | null = null;
  try {
    const db = await openWorkspaceDb();
    idbSnap = await new Promise<PersistedWorkspaceSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(SESSION_KEY);
      req.onsuccess = () => resolve((req.result as PersistedWorkspaceSnapshot) || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch {
    idbSnap = null;
  }

  let lsSnap: PersistedWorkspaceSnapshot | null = null;
  try {
    const raw = localStorage.getItem(FALLBACK_LS_KEY);
    if (raw) {
      lsSnap = JSON.parse(raw) as PersistedWorkspaceSnapshot;
    }
  } catch {
    lsSnap = null;
  }

  if (idbSnap && lsSnap) {
    return (lsSnap.updatedAt || 0) > (idbSnap.updatedAt || 0) ? lsSnap : idbSnap;
  }
  return idbSnap || lsSnap || null;
}

export async function saveWorkspaceSnapshot(snapshot: PersistedWorkspaceSnapshot): Promise<void> {
  // Always try IndexedDB (supports large transcripts/summaries/blogs without 5MB quota crash)
  try {
    const db = await openWorkspaceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(snapshot, SESSION_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // Fallback below if IDB fails
  }

  // Also attempt lightweight mirror in localStorage when small enough (instant recovery on hard kills)
  try {
    const serialized = JSON.stringify(snapshot);
    if (serialized.length < 3_000_000) {
      localStorage.setItem(FALLBACK_LS_KEY, serialized);
    }
  } catch {
    // Ignore localStorage quota exceeded — IndexedDB still keeps the full snapshot
  }
}

export async function clearWorkspaceSnapshot(): Promise<void> {
  try {
    localStorage.removeItem(FALLBACK_LS_KEY);
  } catch {
    // ignore
  }
  try {
    const db = await openWorkspaceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(SESSION_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // ignore
  }
}

export function sanitizeNoteArray(raw: any): ResearchNote[] {
  return Array.isArray(raw) ? raw.filter((item) => item && typeof item.videoId === 'string') : [];
}
