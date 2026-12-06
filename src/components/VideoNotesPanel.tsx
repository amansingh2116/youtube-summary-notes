import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Check,
  ClipboardCopy,
  Download,
  Eye,
  FileText,
  ImagePlus,
  NotebookPen,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { ResearchNote, SlideItem } from '../types';
import { formatVideoTimestamp } from '../slidesClient';

interface VideoNotesPanelProps {
  title: string;
  subtitle?: string;
  notes: string;
  onChangeNotes: (value: string) => void;
  slides?: SlideItem[];
  summaryNote?: ResearchNote | null;
  currentTimestampSeconds?: number;
  onDownloadFile: (content: string, filename: string) => void;
  onCopyText: (content: string, key: string) => void;
  copiedKey: string | null;
  fileSlug: string;
}

export const VideoNotesPanel: React.FC<VideoNotesPanelProps> = ({
  title,
  subtitle,
  notes,
  onChangeNotes,
  slides = [],
  summaryNote,
  currentTimestampSeconds,
  onDownloadFile,
  onCopyText,
  copiedKey,
  fileSlug,
}) => {
  const [viewMode, setViewMode] = useState<'split' | 'edit' | 'preview'>('split');
  const [selectedSlideIdToInsert, setSelectedSlideIdToInsert] = useState<string>('');

  const appendBlock = (block: string) => {
    const trimmed = notes.trimEnd();
    const next = trimmed ? `${trimmed}\n\n${block}` : block;
    onChangeNotes(next);
  };

  const handleInsertTimestamp = () => {
    const ts = formatVideoTimestamp(currentTimestampSeconds || 0);
    appendBlock(`### [${ts}] `);
  };

  const handleInsertSlide = (slide: SlideItem) => {
    const parts: string[] = [
      `### Slide ${slide.slideNumber} (${slide.timestampFormatted || 'Captured'})`,
    ];
    if (slide.note?.trim()) {
      parts.push(`**Slide Note:** ${slide.note.trim()}`);
    }
    if (slide.ocrText?.trim()) {
      const quotedOcr = slide.ocrText
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      parts.push(`**Extracted Slide Text (OCR):**\n${quotedOcr}`);
    }
    appendBlock(parts.join('\n\n'));
  };

  const handleInsertAllSlidesOcr = () => {
    if (slides.length === 0) return;
    const blocks = slides.map((s) => {
      const lines = [`### Slide ${s.slideNumber} (${s.timestampFormatted || 'Captured'})`];
      if (s.note?.trim()) lines.push(`**Note:** ${s.note.trim()}`);
      if (s.ocrText?.trim()) lines.push(`\`\`\`text\n${s.ocrText.trim()}\n\`\`\``);
      return lines.join('\n\n');
    });
    appendBlock(`## Slide Captures & OCR\n\n${blocks.join('\n\n')}`);
  };

  const handleInsertSummary = () => {
    if (!summaryNote) return;
    const block = [
      `## AI Summary Reference`,
      `**Core Theme:** ${summaryNote.mainTheme}`,
      summaryNote.summary,
      summaryNote.keyTakeaways?.length
        ? `### Key Takeaways\n${summaryNote.keyTakeaways.map((t) => `- ${t}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    appendBlock(block);
  };

  const buildCompleteStudyPack = () => {
    const sections: string[] = [`# ${title}`];
    if (subtitle) sections.push(`*${subtitle}*`);

    if (notes.trim()) {
      sections.push(`## Personal Notes\n\n${notes.trim()}`);
    }

    if (summaryNote) {
      sections.push(
        `## AI Video Summary\n\n**Core Theme:** ${summaryNote.mainTheme}\n\n${summaryNote.summary}`
      );
      if (summaryNote.keyTakeaways?.length) {
        sections.push(
          `### Key Takeaways\n\n${summaryNote.keyTakeaways.map((t) => `- ${t}`).join('\n')}`
        );
      }
    }

    if (slides.length > 0) {
      const slideSections = slides.map((s) => {
        const lines = [
          `### Slide ${s.slideNumber} (${s.timestampFormatted || 'Captured'} • ${s.source})`,
        ];
        if (s.note?.trim()) {
          lines.push(`**Slide Note:**\n${s.note.trim()}`);
        }
        if (s.ocrText?.trim()) {
          lines.push(`**OCR Text:**\n\`\`\`text\n${s.ocrText.trim()}\n\`\`\``);
        }
        return lines.join('\n\n');
      });
      sections.push(`## Extracted Slides & OCR (${slides.length})\n\n${slideSections.join('\n\n')}`);
    }

    return sections.join('\n\n---\n\n');
  };

  const wordCount = notes.trim() ? notes.trim().split(/\s+/).length : 0;

  return (
    <div className="space-y-4">
      {/* Header + Actions */}
      <div className="bg-black/25 border border-border rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <NotebookPen size={16} className="text-accent shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-white">Video Study Notes</h3>
              <p className="text-[10px] font-mono text-text-dim">
                Auto-saved locally • {wordCount} words
                {slides.length > 0 ? ` • ${slides.length} slide(s) available` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {/* View Mode Toggle */}
            <div className="flex items-center bg-bg border border-border rounded-lg p-0.5 text-[10px] font-mono">
              {(['edit', 'split', 'preview'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setViewMode(mode)}
                  className={`px-2 py-1 rounded capitalize cursor-pointer transition-colors ${
                    viewMode === mode ? 'bg-accent text-bg font-bold' : 'text-text-dim hover:text-white'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={!notes.trim()}
              onClick={() => onCopyText(notes, `notes-${fileSlug}`)}
              className="bg-bg border border-border hover:border-accent/50 text-text-main px-2.5 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
            >
              {copiedKey === `notes-${fileSlug}` ? (
                <Check size={12} className="text-emerald-400" />
              ) : (
                <ClipboardCopy size={12} />
              )}
              {copiedKey === `notes-${fileSlug}` ? 'Copied!' : 'Copy'}
            </button>

            <button
              type="button"
              disabled={!notes.trim()}
              onClick={() => onDownloadFile(`# ${title}\n\n${notes}`, `${fileSlug}-notes.md`)}
              className="bg-bg border border-border hover:border-accent/50 text-text-main px-2.5 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
              title="Download your personal notes as Markdown"
            >
              <Download size={12} />
              Notes .md
            </button>

            <button
              type="button"
              disabled={!notes.trim() && !summaryNote && slides.length === 0}
              onClick={() => onDownloadFile(buildCompleteStudyPack(), `${fileSlug}-study-pack.md`)}
              className="bg-accent text-bg px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
              title="Download Notes + AI Summary + Extracted Slides OCR as one Markdown file"
            >
              <FileText size={12} />
              Full Study Pack .md
            </button>
          </div>
        </div>

        {/* Quick Insert Toolbar */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border/70">
          {typeof currentTimestampSeconds === 'number' && (
            <button
              type="button"
              onClick={handleInsertTimestamp}
              className="bg-white/5 hover:bg-white/10 border border-border text-text-main px-2.5 py-1 rounded-md text-[11px] font-mono flex items-center gap-1 cursor-pointer"
            >
              + Timestamp ({formatVideoTimestamp(currentTimestampSeconds)})
            </button>
          )}

          {summaryNote && (
            <button
              type="button"
              onClick={handleInsertSummary}
              className="bg-white/5 hover:bg-white/10 border border-border text-text-main px-2.5 py-1 rounded-md text-[11px] font-mono flex items-center gap-1 cursor-pointer"
            >
              <Sparkles size={11} className="text-accent" />
              + Insert AI Summary
            </button>
          )}

          {slides.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <select
                value={selectedSlideIdToInsert || slides[0]?.id || ''}
                onChange={(e) => setSelectedSlideIdToInsert(e.target.value)}
                className="bg-bg border border-border rounded-md px-2 py-1 text-[11px] font-mono text-white outline-none focus:border-accent"
              >
                {slides.map((s) => (
                  <option key={s.id} value={s.id}>
                    Slide {s.slideNumber} ({s.timestampFormatted || 'Captured'})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => {
                  const target =
                    slides.find((s) => s.id === (selectedSlideIdToInsert || slides[0]?.id)) ||
                    slides[0];
                  if (target) handleInsertSlide(target);
                }}
                className="bg-accent/15 hover:bg-accent/25 border border-accent/40 text-accent px-2.5 py-1 rounded-md text-[11px] font-mono flex items-center gap-1 cursor-pointer"
              >
                <ImagePlus size={11} />
                Insert Slide & OCR
              </button>
              <button
                type="button"
                onClick={handleInsertAllSlidesOcr}
                className="bg-white/5 hover:bg-white/10 border border-border text-text-main px-2.5 py-1 rounded-md text-[11px] font-mono cursor-pointer"
              >
                + All Slides OCR ({slides.length})
              </button>
            </div>
          )}

          {notes.trim() && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm('Clear all notes for this video?')) onChangeNotes('');
              }}
              className="ml-auto text-[11px] font-mono text-text-dim hover:text-red-300 flex items-center gap-1 cursor-pointer"
            >
              <Trash2 size={11} />
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Editor + Live Preview */}
      <div
        className={`grid gap-4 ${
          viewMode === 'split' ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1'
        }`}
      >
        {(viewMode === 'edit' || viewMode === 'split') && (
          <div className="bg-black/25 border border-border rounded-xl p-3 flex flex-col">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[10px] font-mono uppercase tracking-wider text-text-dim">
                Markdown Editor
              </span>
              <span className="text-[10px] font-mono text-text-dim">
                Supports headings, bullets, code, tables
              </span>
            </div>
            <textarea
              value={notes}
              onChange={(e) => onChangeNotes(e.target.value)}
              rows={16}
              placeholder={`Write structured study notes for "${title}"...\n\nTip: Use "+ Timestamp", "+ Insert Slide & OCR", or "+ Insert AI Summary" above to pull captured slides and OCR text directly into your notes.`}
              className="w-full flex-1 bg-bg border border-border rounded-lg p-3.5 text-xs sm:text-sm text-white placeholder:text-text-dim/70 outline-none focus:border-accent font-mono leading-relaxed resize-y min-h-[320px]"
            />
          </div>
        )}

        {(viewMode === 'preview' || viewMode === 'split') && (
          <div className="bg-black/25 border border-border rounded-xl p-4 flex flex-col min-h-[320px]">
            <div className="flex items-center gap-1.5 mb-2 pb-2 border-b border-border/60">
              <Eye size={12} className="text-accent" />
              <span className="text-[10px] font-mono uppercase tracking-wider text-text-dim">
                Live Preview
              </span>
            </div>
            {notes.trim() ? (
              <div className="markdown-body text-sm overflow-y-auto max-h-[480px] pr-1 custom-scrollbar">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{notes}</ReactMarkdown>
              </div>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-center opacity-45 py-12">
                <NotebookPen size={32} className="mb-2" />
                <p className="text-xs font-mono">Your formatted study notes preview appears here.</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
