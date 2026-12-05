import { AIInterviewResponse } from '../../core/models/interview.models';
import { QuestionDetectorService } from '../../core/services/question-detector.service';

/**
 * Manual answer mode (web): interviewer speech is grouped into SPEAKER
 * SECTIONS — one per question, however long (a 50–90+ line case study read
 * out over minutes stays one section). Nothing is answered automatically; the
 * user clicks "Generate answer" on the section they want.
 *
 * A section grows while the interviewer keeps talking and closes once they
 * have been QUIET for the configured pause (default 2.5 s, user-adjustable).
 * A sentence left hanging ("…and then you") waits twice as long. With Auto
 * on, a closed section that reads like a question is answered by itself.
 */
export type SectionStatus = 'open' | 'ready' | 'generating' | 'answered' | 'failed';

export interface SpeakerSection {
  id: number;
  /** Final transcript segments, in order (one per audio clip). */
  segments: string[];
  /** Whole section text — what is sent to the AI. */
  text: string;
  startedAt: number;
  updatedAt: number;
  /** Reads like a question (cue words / "?"): highlighted in the UI. */
  isQuestion: boolean;
  status: SectionStatus;
  /** The answer generated for this section (re-shown on "View answer"). */
  guidance?: AIInterviewResponse;
  /** An answer was already requested (Auto never asks again on its own). */
  autoTried?: boolean;
}

/** Default interviewer pause that ends a question section. */
export const DEFAULT_SECTION_PAUSE_MS = 2_500;
/** Pause choices offered in the Transcript panel. */
export const SECTION_PAUSE_OPTIONS_MS = [
  250, 500, 750, 1_000, 1_500, 2_000, 2_500, 3_000, 4_000, 5_000, 7_000, 10_000,
];
export const MIN_SECTION_PAUSE_MS = 250;
export const MAX_SECTION_PAUSE_MS = 10_000;
/** Safety net: a section that got no new text for this long never grows again. */
export const STALE_SECTION_MS = 30_000;
/** Auto mode also answers non-question sections this long (e.g. "Design a parking lot …"). */
export const AUTO_MIN_WORDS = 12;
/** Matches the backend's MAX_QUESTION_CHARS: a longer run starts a new section. */
export const MAX_SECTION_CHARS = 12_000;
/** Question history kept on screen (oldest dropped; never the one being answered). */
export const MAX_SECTIONS = 7;

/** Trailing words that mean the speaker is mid-sentence. */
const HANGING_END =
  /(?:[,;:\-–—]|\b(?:and|or|but|so|because|like|the|a|an|of|to|for|with|in|on|is|are|was|then|which|that|if|when|aur|ya|ki|ka|ke|se|mein|jo|toh|to)|\.\.\.|…)\s*$/i;

export function awaitsContinuation(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (HANGING_END.test(t)) return true;
  return !/[.?!।॥"')\]]$/.test(t);
}

/** Clamp a stored / chosen pause into the allowed range. */
export function clampPauseMs(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SECTION_PAUSE_MS;
  return Math.min(MAX_SECTION_PAUSE_MS, Math.max(MIN_SECTION_PAUSE_MS, Math.round(n)));
}

/** Quiet needed after this text before the section closes. */
export function pauseFor(lastSegment: string, pauseMs: number): number {
  return awaitsContinuation(lastSegment) ? pauseMs * 2 : pauseMs;
}

/** Should Auto mode answer this section? (Skips "okay", "thank you", small talk.) */
export function worthAutoAnswer(s: SpeakerSection): boolean {
  return s.isQuestion || (s.text ? s.text.split(/\s+/).length : 0) >= AUTO_MIN_WORDS;
}

export class SectionTracker {
  sections: SpeakerSection[] = [];
  private nextId = 1;

  get current(): SpeakerSection | undefined {
    const last = this.sections[this.sections.length - 1];
    return last?.status === 'open' ? last : undefined;
  }

  get generating(): SpeakerSection | undefined {
    return this.sections.find((s) => s.status === 'generating');
  }

  byId(id: number): SpeakerSection | undefined {
    return this.sections.find((s) => s.id === id);
  }

  /** Add one final transcript segment; returns the section it landed in. */
  add(text: string, now: number): SpeakerSection | null {
    const seg = text.trim();
    if (!seg) return null;
    let open = this.current;
    if (open && now - open.updatedAt >= STALE_SECTION_MS) {
      open.status = 'ready';
      open = undefined;
    }
    if (open && open.text.length + seg.length + 1 <= MAX_SECTION_CHARS) {
      // The same clip text twice in a row (provider retry) is not new speech.
      if (open.segments[open.segments.length - 1] !== seg) open.segments.push(seg);
      open.updatedAt = now;
      this.refresh(open);
      return open;
    }
    if (open) open.status = 'ready';
    const section: SpeakerSection = {
      id: this.nextId++,
      segments: [seg],
      text: seg,
      startedAt: now,
      updatedAt: now,
      isQuestion: false,
      status: 'open',
    };
    this.refresh(section);
    this.sections.push(section);
    this.trim();
    return section;
  }

  /**
   * Close the open section once the interviewer has been quiet for the pause.
   * Returns the section it closed (null when it stays open).
   */
  closeIfQuiet(quietMs: number, pauseMs: number): SpeakerSection | null {
    const open = this.current;
    if (!open) return null;
    if (quietMs < pauseFor(open.segments[open.segments.length - 1], pauseMs)) return null;
    open.status = 'ready';
    return open;
  }

  /** "New question": the next speech starts a fresh section. */
  closeCurrent(): SpeakerSection | null {
    const open = this.current;
    if (!open) return null;
    open.status = 'ready';
    return open;
  }

  /** Merge a section into the one before it (a question split by a long pause). */
  mergeWithPrevious(id: number): SpeakerSection | null {
    const idx = this.sections.findIndex((s) => s.id === id);
    if (idx <= 0) return null;
    const prev = this.sections[idx - 1];
    const cur = this.sections[idx];
    if (prev.status === 'generating' || cur.status === 'generating') return null;
    prev.segments.push(...cur.segments);
    prev.updatedAt = cur.updatedAt;
    // The merged text is a new question: any old answer no longer matches it.
    prev.status = cur.status === 'open' ? 'open' : 'ready';
    prev.guidance = undefined;
    prev.autoTried = undefined;
    this.refresh(prev);
    this.sections.splice(idx, 1);
    return prev;
  }

  remove(id: number): void {
    const s = this.byId(id);
    if (!s || s.status === 'generating') return;
    this.sections = this.sections.filter((x) => x.id !== id);
  }

  /**
   * One answer at a time: the backend lets a newer question supersede the
   * answer in progress, so a previously generating section goes back to ready.
   */
  markGenerating(id: number): SpeakerSection | null {
    const s = this.byId(id);
    if (!s) return null;
    const prev = this.generating;
    if (prev && prev !== s) prev.status = prev.guidance ? 'answered' : 'ready';
    s.status = 'generating';
    s.autoTried = true;
    return s;
  }

  /** The answer for the generating section arrived. */
  markAnswered(guidance?: AIInterviewResponse): SpeakerSection | null {
    const s = this.generating;
    if (!s) return null;
    s.status = 'answered';
    if (guidance) s.guidance = guidance;
    return s;
  }

  markFailed(): SpeakerSection | null {
    const s = this.generating;
    if (!s) return null;
    s.status = 'failed';
    return s;
  }

  /** Add an already-typed question (manual box) as its own section. */
  addTyped(text: string, now: number): SpeakerSection | null {
    this.closeCurrent();
    const s = this.add(text, now);
    if (s) s.status = 'ready';
    return s;
  }

  clear(): void {
    this.sections = [];
  }

  private refresh(s: SpeakerSection): void {
    s.text = s.segments.join(' ').replace(/\s+/g, ' ').trim();
    s.isQuestion = QuestionDetectorService.detect(s.text);
  }

  private trim(): void {
    while (this.sections.length > MAX_SECTIONS) {
      const idx = this.sections.findIndex((s) => s.status !== 'generating' && s.status !== 'open');
      if (idx < 0) break;
      this.sections.splice(idx, 1);
    }
  }
}
