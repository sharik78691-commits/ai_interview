import { Component, ElementRef, NgZone, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  AIInterviewResponse,
  ComparisonTable,
  FollowUpItem,
  HistoryItem,
  InterviewStatus,
  RESPONSE_LENGTH_LABELS,
  ResponseLength,
  TranscriptEntry,
} from '../../core/models/interview.models';
import { FONT_SIZE_OPTIONS, MAX_FONT_SIZE, MIN_FONT_SIZE } from '../../core/services/settings.service';
import { DemoService } from '../../core/services/demo.service';
import {
  InterviewerAudioService,
  InterviewerClip,
  SharedView,
} from '../../core/services/interviewer-audio.service';
import { InterviewWsService, LiveAccess } from '../../core/services/interview-ws.service';
import { QuestionDetectorService } from '../../core/services/question-detector.service';
import { ResumeService } from '../../core/services/resume.service';
import { SettingsService } from '../../core/services/settings.service';
import { TranscriptionService } from '../../core/services/transcription.service';
import { ErrorBannerComponent } from '../../shared/components/error-banner/error-banner.component';
import { TimeFormatPipe } from '../../shared/pipes/time-format.pipe';
import { RichTextPipe } from '../../shared/pipes/rich-text.pipe';
import { SmoothText } from './smooth-text';
import {
  SECTION_PAUSE_OPTIONS_MS,
  SectionTracker,
  SpeakerSection,
  clampPauseMs,
  pauseFor,
  worthAutoAnswer,
} from './question-sections';

/** View model for the adaptive Interview Answer Card. */
export interface AnswerCard {
  typeLabel: string;
  isCoding: boolean;
  /** Best Answer sentences grouped into short, speakable paragraphs. */
  bestAnswer: string[];
  /**
   * List-style Best Answer (e.g. the four OOP concepts): intro paragraphs,
   * one numbered item per "**Term:** ..." point, then closing paragraphs.
   * `bestItems` is empty for ordinary answers, which use `bestAnswer`.
   */
  bestIntro: string[];
  bestItems: string[];
  bestOutro: string[];
  keyDetails: string[];
  /** Quick-reference table (multi-part / compare questions), or null. */
  table: ComparisonTable | null;
  followUps: FollowUpItem[];
}

const EMPTY_CARD: AnswerCard = {
  typeLabel: '',
  isCoding: false,
  bestAnswer: [],
  bestIntro: [],
  bestItems: [],
  bestOutro: [],
  keyDetails: [],
  table: null,
  followUps: [],
};

/** A point that opens with a bold label: "**Term:** ..." or "**Term**: ...". */
const LABELLED_POINT = /^\s*\*\*[^*\n]{1,80}?(?::\*\*|\*\*\s*[:—-])/;

/**
 * Split a Best Answer into intro / numbered items / outro when it is a
 * list-style answer (2+ labelled points); otherwise everything stays in intro.
 */
export function splitLabelled(points: string[]): { intro: string[]; items: string[]; outro: string[] } {
  const labelled = points.filter((p) => LABELLED_POINT.test(p));
  if (labelled.length < 2) return { intro: points, items: [], outro: [] };
  const first = points.findIndex((p) => LABELLED_POINT.test(p));
  return {
    intro: points.slice(0, first),
    items: labelled,
    outro: points.slice(first).filter((p) => !LABELLED_POINT.test(p)),
  };
}

/** Usable table: has headers and at least one row. */
function tableOf(t: ComparisonTable | null | undefined): ComparisonTable | null {
  return t && t.headers?.length && t.rows?.length ? t : null;
}

/**
 * Group spoken sentences into paragraphs of at most two, so the Best Answer
 * reads like natural speech without becoming a wall of text.
 */
export function groupSentences(sentences: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < sentences.length; i += 2) {
    out.push(sentences.slice(i, i + 2).join(' '));
  }
  return out;
}

/** "Earlier this session" in AI Guidance shows at most this many past answers. */
export const MAX_PAST_HISTORY = 4;
/** How long a finished streamed utterance waits for its final transcript. */
const STREAM_HOLD_MS = 2_500;
/**
 * Clips waiting while one is being transcribed. Every clip can hold part of a
 * question, so they are kept in order; only past this backlog (a very slow
 * provider) does the oldest give way.
 */
export const MAX_QUEUED_CLIPS = 4;
/** Frees the clip slot if the backend never answers for a clip (old backend / lost frame). */
export const CLIP_SLOT_TIMEOUT_MS = 10_000;
/** How long a sent question's transcript echo is recognised (and dropped). */
const ASKED_ECHO_TTL_MS = 15_000;
/** One interview session is capped at 1h 15m; interviewer audio stops automatically. */
export const MAX_SESSION_SECONDS = 75 * 60;
/** Remembers whether the user collapsed the shared-tab preview. */
export const SHARE_PREVIEW_HIDDEN_KEY = 'oye.sharePreviewHidden';
/** Sidebar caption for each kind of shared source. */
export const SHARE_SURFACE_LABELS: Record<SharedView['surface'], string> = {
  browser: 'Browser tab',
  window: 'Application window',
  monitor: 'Entire screen',
  unknown: 'Shared source',
};

@Component({
  selector: 'app-interview',
  standalone: true,
  imports: [FormsModule, RouterLink, ErrorBannerComponent, TimeFormatPipe, RichTextPipe],
  templateUrl: './interview.component.html',
  // The shared-tab preview has its own sheet to keep each under the style budget.
  styleUrls: ['./interview.component.css', './share-preview.css', './speaker-sections.css'],
})
export class InterviewComponent implements OnInit, OnDestroy {
  private transcription = inject(TranscriptionService);
  private detector = inject(QuestionDetectorService);
  private ws = inject(InterviewWsService);
  private resumeService = inject(ResumeService);
  /** True when the backend has a speech-to-text provider for meeting audio. */
  sttReady = false;
  private demo = inject(DemoService);
  private settings = inject(SettingsService);
  private route = inject(ActivatedRoute);
  /** True in the packaged desktop build (Auto Select + transparency slider). */
  readonly isDesktop = environment.electron;

  // ------------------------------------------------------ manual answer mode
  /**
   * Web AND desktop: interviewer speech is NOT answered automatically
   * (unless "Auto" is on). It is grouped into speaker sections (one per
   * question, however long) and the user clicks "Generate answer".
   */
  readonly manualAnswers = true;
  readonly sectionTracker = new SectionTracker();
  /** Sections the user expanded to full height. */
  expandedSections = new Set<number>();
  /** Section whose text was just copied (-1 = none). */
  copiedSectionId = -1;
  private sectionListEl: HTMLElement | null = null;
  /** Auto: a closed section that reads like a question is answered by itself. */
  autoGenerate = false;
  /** Interviewer pause (ms) that ends a question section (user-adjustable). */
  sectionPauseMs = 2_500;
  readonly pauseOptions = SECTION_PAUSE_OPTIONS_MS;
  private sectionQuietTimer: ReturnType<typeof setInterval> | null = null;

  toggleAutoGenerate(): void {
    this.autoGenerate = !this.autoGenerate;
    this.settings.save({ autoGenerate: this.autoGenerate });
    // Turning Auto ON also answers the question that just ended unanswered.
    if (this.autoGenerate) this.autoAnswerPending();
  }

  /**
   * The newest section, if Auto should answer it now: it ended (ready),
   * was never answered, reads like a question, and nothing is generating.
   * Only the newest one — older questions are never answered in a burst.
   */
  private pendingAutoSection(): SpeakerSection | undefined {
    if (!this.autoGenerate || this.sectionTracker.generating) return undefined;
    const list = this.sectionTracker.sections;
    const last = list[list.length - 1];
    if (!last || last.status !== 'ready' || last.guidance || last.autoTried) return undefined;
    return worthAutoAnswer(last) ? last : undefined;
  }

  /** Auto safety net: answer the newest ended question however it closed. */
  autoAnswerPending(): void {
    const s = this.pendingAutoSection();
    if (s) this.generateForSection(s.id);
  }

  onPauseChange(ms: number): void {
    this.sectionPauseMs = clampPauseMs(ms);
    this.settings.save({ sectionPauseMs: this.sectionPauseMs });
  }

  /** "2.5 s" label for a pause option. */
  pauseLabel(ms: number): string {
    return `${ms / 1000} s`;
  }

  /**
   * Close the open section once the interviewer has been quiet for the pause.
   * Quiet is measured from the last VOICED audio (not transcript arrival,
   * which lags speech by the clip cut + STT), and only once every cut clip is
   * transcribed — the end of the question may still be on its way.
   * Returns the section it closed.
   */
  checkSectionQuiet(now = Date.now()): SpeakerSection | null {
    const quiet = this.sectionQuietMs(now);
    if (quiet === null) return null;
    const closed = this.sectionTracker.closeIfQuiet(quiet, this.sectionPauseMs);
    if (closed) this.onSectionClosed(closed);
    return closed;
  }

  /** How long the interviewer has been quiet for the open section (null = keep it open). */
  private sectionQuietMs(now: number): number | null {
    const open = this.sectionTracker.current;
    if (!open) return null;
    if (this.audioBusy || this.clipQueue?.length) return null;
    const voiceAt = this.capturingInterviewer ? this.interviewerAudio?.lastVoiceAt || 0 : 0;
    return now - (voiceAt || open.updatedAt);
  }

  /** A section just closed: with Auto on, answer it if it is worth answering. */
  private onSectionClosed(s: SpeakerSection): void {
    if (this.autoGenerate && worthAutoAnswer(s)) this.generateForSection(s.id);
  }

  private startSectionQuietTimer(): void {
    if (this.sectionQuietTimer) return;
    // Outside Angular: the 4 Hz check only re-renders when a section closes.
    this.zone.runOutsideAngular(() => {
      this.sectionQuietTimer = setInterval(() => {
        // A question that ended without being answered (e.g. it split off
        // when new speech began) still gets its Auto answer.
        if (this.pendingAutoSection()) {
          this.zone.run(() => this.autoAnswerPending());
          return;
        }
        const open = this.sectionTracker.current;
        const quiet = this.sectionQuietMs(Date.now());
        if (!open || quiet === null) return;
        if (quiet < pauseFor(open.segments[open.segments.length - 1], this.sectionPauseMs)) return;
        this.zone.run(() => this.checkSectionQuiet());
      }, 250);
    });
  }

  @ViewChild('sectionList') set sectionListRef(ref: ElementRef<HTMLElement> | undefined) {
    this.sectionListEl = ref?.nativeElement ?? null;
  }

  get sections(): SpeakerSection[] {
    return this.sectionTracker.sections;
  }

  /** Sections newest-first for display (the tracker keeps them oldest-first). */
  get sectionsNewestFirst(): SpeakerSection[] {
    return this.sectionTracker.sections.slice().reverse();
  }

  /** The older section a section would merge into (shown below it), if any. */
  olderSection(s: SpeakerSection): SpeakerSection | undefined {
    const list = this.sectionTracker.sections;
    const idx = list.indexOf(s);
    return idx > 0 ? list[idx - 1] : undefined;
  }

  /** The open section still receiving speech (for the "New question" button). */
  get openSection(): SpeakerSection | undefined {
    return this.sectionTracker.current;
  }

  /** Long sections start collapsed (scrollable) so the list stays usable. */
  isLongSection(s: SpeakerSection): boolean {
    return s.segments.length > 5 || s.text.length > 450;
  }

  wordCount(s: SpeakerSection): number {
    return s.text ? s.text.split(/\s+/).length : 0;
  }

  toggleSection(id: number): void {
    if (this.expandedSections.has(id)) this.expandedSections.delete(id);
    else this.expandedSections.add(id);
  }

  /** "Generate answer" on a speaker section: the whole section goes to the AI. */
  generateForSection(id: number): void {
    const s = this.sectionTracker.byId(id);
    if (!s || s.status === 'generating' || !s.text) return;
    this.sectionTracker.markGenerating(id);
    this.askAI(s.text);
  }

  /** Re-show the answer generated earlier for this section. */
  viewSectionAnswer(id: number): void {
    const g = this.sectionTracker.byId(id)?.guidance;
    if (!g) return;
    this.guidance = g;
    this.flash = false;
    requestAnimationFrame(() => (this.flash = true));
  }

  mergeSection(id: number): void {
    this.sectionTracker.mergeWithPrevious(id);
    this.expandedSections.delete(id);
  }

  removeSection(id: number): void {
    this.sectionTracker.remove(id);
    this.expandedSections.delete(id);
  }

  /** "New question": the next speech starts its own section. */
  startNewSection(): void {
    const closed = this.sectionTracker.closeCurrent();
    if (closed) this.onSectionClosed(closed);
  }

  clearSections(): void {
    const busy = this.sectionTracker.generating;
    this.sectionTracker.sections = busy ? [busy] : [];
    this.expandedSections.clear();
  }

  async copySection(s: SpeakerSection): Promise<void> {
    try {
      await navigator.clipboard.writeText(s.text);
      this.copiedSectionId = s.id;
      setTimeout(() => {
        if (this.copiedSectionId === s.id) this.copiedSectionId = -1;
      }, 2000);
    } catch {
      this.copiedSectionId = -1;
    }
  }

  /** Final interviewer text -> its speaker section (manual mode only). */
  private addSectionText(text: string): void {
    const el = this.sectionListEl;
    const atTop = !el || el.scrollTop < 80;
    this.sectionTracker.add(text, Date.now());
    if (atTop) this.scrollSections();
  }

  private scrollSections(): void {
    setTimeout(() => {
      const el = this.sectionListEl;
      if (el) el.scrollTop = 0;
      // A collapsed open section shows its newest lines.
      el?.querySelectorAll<HTMLElement>('.sec-body.collapsed').forEach((b) => (b.scrollTop = b.scrollHeight));
    });
  }

  /** Announce capture to the server (manual mode asks it not to auto-answer). */
  private announceCapture(): void {
    if (this.manualAnswers) this.ws.sendInterviewerAudioStart('audio/wav', { autoAnswer: false });
    else this.ws.sendInterviewerAudioStart('audio/wav');
  }

  /** Questions just sent to the AI, to drop an older server's transcript echo. */
  private askedEchoes: { text: string; at: number }[] = [];

  private static echoKey(text: string): string {
    return text.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  private rememberAsked(question: string): void {
    const now = Date.now();
    this.askedEchoes = (this.askedEchoes ?? []).filter((e) => now - e.at < ASKED_ECHO_TTL_MS);
    this.askedEchoes.push({ text: InterviewComponent.echoKey(question), at: now });
  }

  /**
   * True (and forgotten) when this final transcript is the echo of a question
   * we just sent. Without this, an older backend's echo became a new section
   * that Auto answered again, echoing again — a loop that flooded the
   * 7-question history with one question and froze the Transcript.
   */
  private consumeAskedEcho(text: string): boolean {
    const now = Date.now();
    const key = InterviewComponent.echoKey(text);
    const list = this.askedEchoes ?? [];
    const idx = list.findIndex((e) => e.text === key && now - e.at < ASKED_ECHO_TTL_MS);
    if (idx < 0) return false;
    list.splice(idx, 1);
    return true;
  }

  entries: TranscriptEntry[] = [];
  interim = '';
  status: InterviewStatus = 'idle';
  guidance: AIInterviewResponse | null = null;
  history: HistoryItem[] = [];
  notice = '';
  flash = false;
  error = '';
  micSupported = true;
  /** Answer depth the user picked for the next question. */
  responseLength: ResponseLength = 'default';
  readonly lengthOptions = Object.entries(RESPONSE_LENGTH_LABELS) as Array<[
    ResponseLength,
    string,
  ]>;

  /** Provisional streamed bullets (preview only — final card replaces them). */
  provisionalPoints: string[] = [];
  /** True while a streamed answer is in flight. */
  isStreaming = false;
  /** Loading indicator while the AI composes a long answer. */
  thinking = false;

  // ------------------------------------------------------- guidance text size
  /** AI Guidance body text size in px (user-adjustable, persisted). */
  guidanceFontSize = 15;
  readonly fontSizeOptions = FONT_SIZE_OPTIONS;
  readonly minFontSize = MIN_FONT_SIZE;
  readonly maxFontSize = MAX_FONT_SIZE;

  // ---------------------------------------------------------------- interviewer audio
  interviewerAudio = inject(InterviewerAudioService);
  /** Latest status message for the interviewer-audio feature. */
  audioStatus = '';
  /** True while tab/meeting audio is being captured. */
  capturingInterviewer = false;
  /** Meeting audio is open but paused: nothing reaches STT or the AI. */
  audioPaused = false;
  /** Text typed or pasted by the user (manual fallback). */
  manualQuestion = '';
  /** Copy the interviewer transcript to the clipboard. */
  copiedTranscript = false;
  /** Last interviewer question recognised from meeting/tab audio. */
  lastInterviewerText = '';
  /**
   * PROVISIONAL meeting-audio text while the interviewer is still talking
   * (live transcript). Display only: it never triggers an answer, and the
   * final transcript of the same clip replaces it.
   */
  interviewerInterim = '';
  /** Clip seq the interim text belongs to (-1 = none). */
  private interimSeq = -1;
  /** Word-by-word streamed text of the current utterance (display only). */
  private streamText = '';
  /** True while the streamed utterance is still being spoken. */
  private streamOpen = false;
  private streamHold: ReturnType<typeof setTimeout> | null = null;
  /** Typewriter-smoothed live line actually rendered. */
  private readonly liveTyped = new SmoothText();
  /** Scope of the current notice: AI fallback vs. speech-to-text problem. */
  noticeScope: 'ai' | 'stt' = 'ai';
  /** One transcription request is in flight; extra clips wait their turn. */
  audioBusy = false;
  private clipQueue: InterviewerClip[] = [];
  private clipSlotTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Audio-input labels the browser can see, set when "Auto Select" needs the
   * user to enable a system-audio device. `null` means no setup is required.
   */
  systemAudioDevices: string[] | null = null;
  /** Info popup shown before "Auto Select Meeting Audio" starts capturing. */
  autoSelectInfoOpen = false;

  // ------------------------------------------------------ shared-tab preview
  private zone = inject(NgZone);
  /** The tab / window picked in "Select meeting audio" (null when none). */
  sharedView: SharedView | null = null;
  /** User collapsed the preview (audio keeps flowing; persisted per browser). */
  sharePreviewHidden = readSharePreviewHidden();
  readonly pipSupported =
    typeof document !== 'undefined' && !!(document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled;
  private meetingVideoEl: HTMLVideoElement | null = null;
  private levelMeterEl: HTMLElement | null = null;
  private levelRaf = 0;
  private levelValue = 0;

  @ViewChild('meetingVideo') set meetingVideoRef(ref: ElementRef<HTMLVideoElement> | undefined) {
    this.meetingVideoEl = ref?.nativeElement ?? null;
    this.attachMeetingVideo();
  }

  @ViewChild('levelMeter') set levelMeterRef(ref: ElementRef<HTMLElement> | undefined) {
    this.levelMeterEl = ref?.nativeElement ?? null;
    this.syncLevelMeter();
  }

  /** "Browser tab · 1920×1080" caption under the preview title. */
  get shareCaption(): string {
    const v = this.sharedView;
    if (!v) return '';
    const label = SHARE_SURFACE_LABELS[v.surface];
    if (!v.stream) return `${label} · audio only`;
    return v.width && v.height ? `${label} · ${v.width}×${v.height}` : label;
  }

  toggleSharePreview(): void {
    this.sharePreviewHidden = !this.sharePreviewHidden;
    try {
      localStorage.setItem(SHARE_PREVIEW_HIDDEN_KEY, this.sharePreviewHidden ? '1' : '0');
    } catch {
      /* storage blocked: the choice just isn't remembered */
    }
  }

  /** Float the meeting in a Picture-in-Picture window. */
  async openSharePip(): Promise<void> {
    const el = this.meetingVideoEl as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
    if (!el?.requestPictureInPicture) return;
    try {
      await el.requestPictureInPicture();
    } catch {
      /* the browser refused (no frame yet / policy) — nothing to undo */
    }
  }

  /** Show the shared tab full screen (Esc returns). */
  openShareFullscreen(stage: HTMLElement): void {
    void stage.requestFullscreen?.().catch(() => undefined);
  }

  private attachMeetingVideo(): void {
    const el = this.meetingVideoEl;
    const stream = this.sharedView?.stream ?? null;
    if (!el || el.srcObject === stream) return;
    el.muted = true;
    el.srcObject = stream;
    if (stream) void el.play?.()?.catch(() => undefined);
  }

  /**
   * Level meter: a rAF loop outside Angular writes one CSS variable, so the
   * meter moves at frame rate without running change detection.
   */
  private syncLevelMeter(): void {
    const run = !!this.levelMeterEl && !!this.sharedView;
    if (!run) {
      if (this.levelRaf) cancelAnimationFrame(this.levelRaf);
      this.levelRaf = 0;
      this.levelValue = 0;
      return;
    }
    if (this.levelRaf) return;
    this.zone.runOutsideAngular(() => {
      const tick = () => {
        const target = this.interviewerAudio.getLevel();
        // Fast attack, slow release — reads like a real VU meter.
        this.levelValue += (target - this.levelValue) * (target > this.levelValue ? 0.6 : 0.15);
        this.levelMeterEl?.style.setProperty('--lvl', this.levelValue.toFixed(3));
        this.levelRaf = requestAnimationFrame(tick);
      };
      this.levelRaf = requestAnimationFrame(tick);
    });
  }

  /** On-demand "If they ask further": loading flag + last error for the current card. */
  followUpsLoading = false;
  followUpsError = '';

  /** "Show follow-ups": ask the backend for this answer's likely next questions. */
  showFollowUps(): void {
    const q = this.guidance?.question?.trim();
    if (!q || this.followUpsLoading) return;
    this.followUpsError = '';
    if (!this.ws.sendRequestFollowUps(q)) {
      this.followUpsError = 'Not connected. Try again in a moment.';
      return;
    }
    this.followUpsLoading = true;
  }

  /** Merge an ai_followups reply into the current card (late replies ignored). */
  applyFollowUps({ question, followUps, error }: { question: string; followUps: FollowUpItem[]; error?: string }): void {
    const g = this.guidance;
    // Ignore a late reply for an answer that is no longer on screen.
    if (!g || norm(question) !== norm(g.question)) return;
    this.followUpsLoading = false;
    if (followUps.length) {
      // New object so the memoized card is rebuilt with the follow-ups.
      this.guidance = { ...g, followUps };
      this.followUpsError = '';
    } else {
      this.followUpsError = error || 'No follow-ups were suggested. Try again.';
    }
  }

  /** Display labels for the backend's question types. */
  private static readonly TYPE_LABELS: Record<string, string> = {
    technical: 'Theory',
    behavioral: 'Scenario',
    coding: 'Coding',
    general: 'HR',
  };

  private cardFor: AIInterviewResponse | null = null;
  private cardCache: AnswerCard = EMPTY_CARD;

  /**
   * View model for the adaptive Interview Answer Card, memoized per answer so
   * change detection does not rebuild arrays. Falls back to the legacy
   * `keyTakeaways` / `followUpQuestions` fields for older payloads.
   */
  get card(): AnswerCard {
    const g = this.guidance;
    if (!g) return EMPTY_CARD;
    if (g === this.cardFor) return this.cardCache;
    const followUps: FollowUpItem[] = g.followUps?.length
      ? g.followUps.filter((f) => f?.question)
      : (g.followUpQuestions ?? []).map((f) => {
          const [question, ...rest] = f.split(' - ');
          return { question: question.trim(), answer: rest.join(' - ').trim() };
        });
    const isCoding = g.questionType === 'coding' && !!(g.codeHint || g.approach);
    this.cardFor = g;
    const split = splitLabelled(g.answerPoints);
    this.cardCache = {
      typeLabel: InterviewComponent.TYPE_LABELS[g.questionType] ?? g.questionType,
      isCoding,
      bestAnswer: groupSentences(g.answerPoints),
      bestIntro: groupSentences(split.intro),
      bestItems: split.items,
      bestOutro: groupSentences(split.outro),
      keyDetails: g.keyDetails?.length ? g.keyDetails : (g.keyTakeaways ?? []),
      table: isCoding ? null : tableOf(g.comparison),
      followUps,
    };
    return this.cardCache;
  }

  /** Provisional (streamed) Best Answer, grouped the same way as the final card. */
  get draftParagraphs(): string[] {
    return groupSentences(this.provisionalPoints);
  }
  elapsed = 0;
  live = false;
  /**
   * True while an interview session is in progress — demo running or meeting
   * audio being captured. Single source of truth for the topbar status pill
   * and session clock (previously the bar could show "Idle 00:00" mid-interview).
   */
  get sessionActive(): boolean {
    return this.live || this.capturingInterviewer;
  }
  private timer: ReturnType<typeof setInterval> | null = null;
  private subs: Subscription[] = [];
  /** Free-trial / plan state of the live session (null until the handshake). */
  liveAccess: LiveAccess | null = null;

  /** Whole minutes left in the free trial (rounded up, so 1s left shows 1). */
  get trialMinutesLeft(): number {
    return Math.ceil((this.liveAccess?.remainingSeconds ?? 0) / 60);
  }

  ngOnInit(): void {
    if (this.route.snapshot.queryParamMap.get('auto') === '1') {
      this.autoSelectInfoOpen = true;
    }
    this.responseLength = this.settings.value.responseLength;
    this.guidanceFontSize = this.settings.value.guidanceFontSize;
    if (this.manualAnswers) {
      this.autoGenerate = this.settings.value.autoGenerate === true;
      this.sectionPauseMs = clampPauseMs(this.settings.value.sectionPauseMs);
      this.startSectionQuietTimer();
    }
    this.ws.connect();
    this.transcription.connect();
    this.micSupported = this.transcription.isSupported();
    // Never START the Web Speech recognizer here: it can only hear the
    // CANDIDATE'S microphone, so the user's own spoken answers were being
    // transcribed, detected as questions and answered by the AI. Questions
    // come only from interviewer (meeting/system) audio via backend STT, plus
    // typed/demo text pushed through transcript$.
    // Meeting audio needs server-side transcription; show the state up front.
    this.resumeService.checkHealth().subscribe({
      next: (h) => (this.sttReady = h.stt_configured !== false),
      error: () => (this.sttReady = false),
    });

    this.subs.push(
      this.transcription.transcript$.subscribe((t) => this.onTranscript(t.text, t.isFinal)),
      this.transcription.interim$.subscribe((s) => (this.interim = s)),
      this.detector.completeQuestions$.subscribe((q) => this.onQuestion(q)),
      this.ws.guidance$.subscribe((g) => {
        if (g) {
          // A new answer: forget the previous card's follow-up request state.
          if (g.question !== this.guidance?.question) {
            this.followUpsLoading = false;
            this.followUpsError = '';
          }
          this.guidance = g;
          this.thinking = false;
          this.flash = false;
          // Manual mode: the answer belongs to the section being generated.
          if (this.manualAnswers) this.sectionTracker.markAnswered(g);
          requestAnimationFrame(() => (this.flash = true));
        }
      }),
      this.ws.followUps$.subscribe((r) => this.applyFollowUps(r)),
      this.ws.status$.subscribe((s) => (this.status = s)),
      this.ws.access$.subscribe((a) => {
        this.liveAccess = a;
        // Trial used up mid-session: stop sending audio the server will not take.
        if (a?.mode === 'denied' && this.capturingInterviewer) void this.stopInterviewerAudio();
      }),
      this.ws.history$.subscribe((h) => (this.history = h)),
      this.ws.notice$.subscribe(({ message, scope }) => {
        this.notice = message;
        this.noticeScope = scope;
        // A speech-to-text failure means no answer is coming — clear the spinner.
        if (scope === 'stt') {
          this.thinking = false;
          this.releaseClipSlot();
        }
        // Auto-dismiss so a transient limit doesn't stick around forever.
        setTimeout(() => (this.notice = ''), 12000);
      }),

      // --- Interviewer (meeting/tab) audio: clips -> backend STT -> existing AI flow ---
      // "Audio permission was denied" already appears in the top error banner
      // (set by startInterviewerAudio), so it is not repeated inside this block.
      this.interviewerAudio.status$.subscribe((s) => {
        if (s === 'Audio permission was denied') return;
        this.audioStatus = s;
      }),
      this.interviewerAudio.state$.subscribe((s) => {
        this.capturingInterviewer = s === 'capturing';
        if (s === 'idle') {
          this.clipQueue = [];
          this.audioBusy = false;
          this.clearInterviewerInterim();
          this.dropStreamText();
        }
      }),
      this.interviewerAudio.paused$.subscribe((p) => (this.audioPaused = p)),
      this.interviewerAudio.sharedView$.subscribe((v) => {
        this.sharedView = v;
        this.attachMeetingVideo();
        this.syncLevelMeter();
      }),
      // One clip in flight at a time. Sending every clip immediately used to
      // hit the transcription rate limit during a fast interview.
      this.interviewerAudio.clip$.subscribe((clip) => this.enqueueClip(clip)),
      // Live transcript: snapshots bypass the clip queue (the backend keeps
      // only the newest one) and are sent only when the backend supports them.
      // Word-by-word stream when the backend has it; snapshots otherwise.
      this.ws.livePreview$.subscribe(() => this.syncLiveFlags()),
      this.ws.liveStream$.subscribe(() => this.syncLiveFlags()),
      this.ws.liveAnswers$.subscribe(() => this.syncLiveFlags()),
      this.interviewerAudio.preview$.subscribe((p) => this.ws.sendAudioPreview(p.data, p.mimeType)),
      this.interviewerAudio.livePcm$.subscribe((frame) => this.ws.sendLivePcm(frame)),
      // A short pause lets the backend answer a finished live sentence now.
      this.interviewerAudio.pause$.subscribe(() => this.ws.sendSpeechPause(this.responseLength)),
      // The interviewer is talking again: a just-cut clip is not the whole question.
      this.interviewerAudio.speechStart$.subscribe((clip) => this.ws.sendSpeechStart(clip)),
      this.ws.liveText$.subscribe((t) => this.onLiveText(t)),
      this.ws.handshake$.subscribe(() => this.resumeCaptureOnServer()),
      // When Auto Select needs a system-audio device, surface the setup helper
      // (with the list of devices the browser currently sees).
      this.interviewerAudio.systemAudioSetup$.subscribe(
        (devices) => (this.systemAudioDevices = devices),
      ),
      // Server-side STT result: show it, and let the backend's own question
      // detection decide when to call the AI (no extra AI call here).
      this.ws.interviewerTranscript$.subscribe((t) => this.onInterviewerTranscript(t)),
      this.ws.messages$.subscribe((m) => {
        if (m['type'] === 'status') {
          const msg = String(m['message'] ?? '');
          if (/Question detected/i.test(msg)) {
            // Backend accepted the utterance and started the AI.
            this.audioStatus = 'Generating answer…';
            this.thinking = true;
          } else if (/no speech|waiting for a complete/i.test(msg)) {
            // Backchannel or silence — back to listening, spinner off.
            this.audioStatus = 'Listening for the next question…';
            this.thinking = false;
          } else if (/Already answered/i.test(msg)) {
            // Duplicate suppressed server-side: no new answer is coming, so
            // clear the "composing" spinner and stay on the existing answer.
            this.audioStatus = 'Answer ready';
            this.thinking = false;
            if (this.manualAnswers) {
              const s = this.sectionTracker.markAnswered();
              if (s?.guidance) this.guidance = s.guidance;
            }
          } else if (/Generating|processing/i.test(msg)) {
            this.audioStatus = 'Generating answer…';
          } else if (/listening|connected|reset/i.test(msg)) {
            this.audioStatus = 'Listening for the next question…';
          }
        }
        if (m['type'] === 'ai_guidance') {
          this.audioStatus = 'Answer ready';
          this.thinking = false;
        }
        // A clip that produced no transcript (silence, a cough, an STT error)
        // ends with clip_done: free the slot now instead of after the timeout.
        if (m['type'] === 'clip_done') this.releaseClipSlot();
        if (m['type'] === 'error') {
          this.thinking = false;
          // Only an AI failure fails the section (STT errors also arrive as "error").
          if (this.manualAnswers && /AI response|server error/i.test(String(m['message'] ?? ''))) {
            this.sectionTracker.markFailed();
          }
        }
      }),
      // Provisional streamed bullets (preview only, never the final answer).
      this.ws.streamPoints$.subscribe((pts) => (this.provisionalPoints = pts)),
      this.ws.streaming$.subscribe((s) => (this.isStreaming = s)),
    );
  }

  /**
   * Queue one interviewer clip, in order. Replacing the queued clip with the
   * newest one used to drop the middle of a question whenever a clip was
   * still in flight ("Can you explain the difference between" vanished and
   * only "a process and a thread" reached the AI).
   */
  private enqueueClip(clip: InterviewerClip): void {
    this.clipQueue.push(clip);
    if (this.clipQueue.length > MAX_QUEUED_CLIPS) this.clipQueue.shift();
    this.pumpClipQueue();
  }

  private pumpClipQueue(): void {
    if (this.audioBusy || !this.clipQueue.length) return;
    if (!this.ws.isConnected()) return; // keep it queued until the socket is back
    const clip = this.clipQueue.shift()!;
    this.audioBusy = true;
    // Transcription first, AI second — do not claim "Question detected" yet.
    // The live transcript may already have started the answer for this very
    // speech; keep saying so instead of stepping back to "Transcribing".
    const answering = this.thinking && this.audioStatus === 'Generating answer…';
    if (!answering) this.audioStatus = 'Transcribing shared audio…';
    // Manual mode: a clip never starts an answer, so no "composing" spinner.
    if (!this.manualAnswers) this.thinking = true;
    this.ws.sendAudioClip(clip.data, clip.mimeType, this.responseLength, undefined, {
      clip: clip.clip,
      cutAt: clip.cutAt,
    });
    // Safety valve: never stall the queue if the backend stays silent.
    if (this.clipSlotTimer) clearTimeout(this.clipSlotTimer);
    this.clipSlotTimer = setTimeout(() => this.releaseClipSlot(), CLIP_SLOT_TIMEOUT_MS);
  }

  /**
   * A (re)connected socket starts with capture OFF on the server, which then
   * drops every audio frame: after a backend restart or network blip the
   * Transcript froze on "Listening…" for the rest of the call. Re-announce
   * the running capture, then free the clip slot whose clip died with the
   * old socket so queued clips go out.
   */
  private resumeCaptureOnServer(): void {
    if (!this.capturingInterviewer) return;
    this.announceCapture();
    this.dropStreamText();
    this.releaseClipSlot();
  }

  private releaseClipSlot(): void {
    // A stale timer from an earlier clip must not free the slot of the next one.
    if (this.clipSlotTimer) clearTimeout(this.clipSlotTimer);
    this.clipSlotTimer = null;
    this.audioBusy = false;
    this.pumpClipQueue();
  }

  /**
   * Server-side STT result for meeting audio. A provisional (final:false)
   * transcript only updates the live line; it neither frees the clip slot nor
   * reaches question detection, so it can never start an answer.
   */
  onInterviewerTranscript(t: { text: string; final: boolean; seq?: number }): void {
    if (!t.final) {
      if (!t.text) return;
      // A preview of an older clip than the one shown is out of date.
      if (t.seq !== undefined && t.seq < this.interimSeq) return;
      // Batch STT closes every snapshot with "." / "?" ("Explain the Java.")
      // that the next, longer snapshot drops again, so the line's end kept
      // flickering and the typewriter had to back up. Provisional text shows
      // no closing punctuation; the final transcript brings it.
      this.interviewerInterim = t.text.replace(/[\s.,;:!?…।॥]+$/u, '');
      this.interimSeq = t.seq ?? this.interimSeq;
      this.syncLive();
      return;
    }
    // Meeting audio has its own dedicated card ("Interviewer (meeting audio)")
    // above the transcript list, so it is NOT duplicated into entries —
    // the list stays for microphone / demo speech only.
    this.lastInterviewerText = t.text;
    if (this.manualAnswers && !this.consumeAskedEcho(t.text)) this.addSectionText(t.text);
    // The final replaces its own clip's live text; a newer clip's stays.
    if (t.seq === undefined || t.seq >= this.interimSeq) {
      if (this.liveTyped.shown && this.interviewerInterim && !this.streamText && t.seq !== undefined) {
        // Mid-typing: glide the live line into the final words (corrections
        // swap in place) instead of jumping, then hand over to the final line.
        const text = t.text;
        this.interviewerInterim = text;
        this.syncLive();
        this.liveTyped.finish(() => {
          if (this.interviewerInterim === text) this.clearInterviewerInterim();
        });
      } else {
        this.clearInterviewerInterim();
      }
    }
    // A finished streamed utterance yields to the final transcript; one still
    // being spoken (the interviewer only paused) keeps growing on screen.
    if (!this.streamOpen) this.dropStreamText();
    this.releaseClipSlot();
  }

  /**
   * Word-by-word streamed text (cumulative per utterance). Display only: it
   * never reaches question detection, so it can never start an answer.
   */
  onLiveText(t: { text: string; final: boolean }): void {
    if (this.streamHold) clearTimeout(this.streamHold);
    this.streamHold = null;
    if (!t.text) return;
    this.streamText = t.text;
    this.streamOpen = !t.final;
    // A closed turn stays up until the clip's final transcript replaces it
    // (normally well under a second); the timer only covers a final that
    // never comes, so the line cannot get stuck on old words.
    if (t.final) this.streamHold = setTimeout(() => this.dropStreamText(), STREAM_HOLD_MS);
    this.syncLive();
  }

  private dropStreamText(): void {
    if (this.streamHold) clearTimeout(this.streamHold);
    this.streamHold = null;
    this.streamText = '';
    this.streamOpen = false;
    this.syncLive();
  }

  private clearInterviewerInterim(): void {
    this.interviewerInterim = '';
    this.interimSeq = -1;
    this.syncLive();
  }

  private syncLive(): void {
    this.liveTyped.set(this.streamText || this.interviewerInterim);
  }

  private syncLiveFlags(): void {
    const stream = this.ws.liveStream$.value;
    this.interviewerAudio.liveStream = stream;
    this.interviewerAudio.liveAnswers = stream && this.ws.liveAnswers$.value;
    // The stream supersedes snapshots: never pay for both.
    this.interviewerAudio.livePreview = this.ws.livePreview$.value && !stream;
  }

  /** Live (provisional) text for the Transcript line: mic first, then meeting audio. */
  get liveTranscript(): string {
    return this.interim || this.liveTyped.shown;
  }

  /**
   * Past Q&As excluding the one shown in the current-guidance card — newest
   * first, at most MAX_PAST_HISTORY ("Earlier this session").
   */
  get pastHistory(): HistoryItem[] {
    if (this.history.length <= 1) return [];
    return this.history.slice(0, -1).reverse().slice(0, MAX_PAST_HISTORY);
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    this.liveTyped.stop();
    if (this.levelRaf) cancelAnimationFrame(this.levelRaf);
    this.levelRaf = 0;
    if (this.streamHold) clearTimeout(this.streamHold);
    if (this.sectionQuietTimer) clearInterval(this.sectionQuietTimer);
    this.sectionQuietTimer = null;
    this.stopTimer();
    this.transcription.stop();
    void this.interviewerAudio.stop();
    this.ws.disconnect();
  }

  get statusLabel(): string {
    if (this.thinking || this.audioStatus === 'Generating answer…') return 'AI Thinking';
    switch (this.status) {
      case 'listening': return 'Listening';
      case 'processing': return 'Processing';
      case 'thinking': return 'AI Thinking';
      case 'ready': return 'Ready';
      case 'paused': return 'Paused';
      case 'error': return 'Connection issue';
      default: return this.sessionActive ? 'Live' : 'Idle';
    }
  }

  /** Rough word budget shown next to the depth selector. */
  get lengthHint(): string {
    switch (this.responseLength) {
      case 'short': return '3–4 quick bullets';
      default: return 'Complete answer + full checklist';
    }
  }

  runDemo(): void {
    this.error = '';
    this.live = true;
    this.ws.setStatus('listening');
    this.startTimer();
    this.demo.runDemoSequence({
      onTranscript: (t) => this.onTranscript(t, true),
      onGuidance: (g) => this.ws.pushLocalGuidance(g),
      onDone: () => {
        this.ws.setStatus('ready');
        this.live = false;
      },
    });
  }

  // ------------------------------------------------ interviewer audio controls

  /**
   * Web build: capture the interviewer through the browser's "share a tab /
   * meeting" picker. The desktop build uses `startSystemAudio()` (Auto Select)
   * instead, so the website path stays exactly as it was.
   */
  async startInterviewerAudio(): Promise<void> {
    this.error = '';
    if (this.liveAccess?.mode === 'denied') return; // the upgrade banner explains why
    try {
      await this.interviewerAudio.start();
      this.announceCapture();
      // A live session starts here too: the clock runs and the pill leaves Idle.
      this.startTimer();
    } catch {
      // Status + user-facing error already set by the service.
      this.error = this.interviewerAudio.status$.value;
    }
  }

  /** Exact reason tab/meeting audio cannot be used (null when supported). */
  get captureBlockReason(): string | null {
    return this.interviewerAudio.getBlockReason();
  }

  /** Open the info popup for "Auto Select Meeting Audio". */
  openAutoSelectInfo(): void {
    this.autoSelectInfoOpen = true;
  }

  /** Close the info popup without capturing. */
  closeAutoSelectInfo(): void {
    this.autoSelectInfoOpen = false;
  }

  /** User confirmed the popup: close it and start system-audio capture. */
  confirmAutoSelect(): void {
    this.autoSelectInfoOpen = false;
    // Desktop keeps its loopback-only path; the web build adds the screen-audio fallback.
    void (this.isDesktop ? this.startSystemAudio() : this.autoSelectMeetingAudio());
  }

  /**
   * "Auto Select": start capturing the computer's own sound (system output)
   * through a loopback device, with no browser "share a tab" picker. The AI
   * then hears the interviewer automatically and answers in real time.
   */
  async startSystemAudio(): Promise<void> {
    this.error = '';
    try {
      // Desktop: Windows loopback straight from the Electron main process — no
      // picker, no Stereo Mix. Falls back to a loopback input device below.
      const started =
        (this.isDesktop && (await this.interviewerAudio.startDesktopLoopbackAudio())) ||
        (await this.interviewerAudio.startSystemAudio());
      // `started === false` means no loopback device exists yet; the service
      // has already flagged setup and the inline helper takes over.
      if (started) {
        this.announceCapture();
        // A live session starts here too: the clock runs and the pill leaves Idle.
        this.startTimer();
      }
    } catch {
      // The service already put a specific reason in status$.
      this.error = this.interviewerAudio.status$.value;
    }
  }

  /**
   * Web "Auto Select Meeting Audio": one click captures the COMPUTER'S SOUND
   * through a system-audio loopback input (Stereo Mix / VB-Cable / BlackHole)
   * — never the share picker. Picking a tab/screen is what "Select meeting
   * audio" is for; Auto Select must not duplicate it. When no loopback device
   * is enabled, the service flags setup and the inline helper explains how to
   * turn one on, instead of silently falling back to the picker.
   */
  async autoSelectMeetingAudio(): Promise<void> {
    if (this.capturingInterviewer) return;
    await this.startSystemAudio();
  }

  /**
   * Download a tiny .cmd file that, when double-clicked, runs
   * `control mmsys.cpl,,1` — opening the Sound panel straight on the Recording
   * tab (where "Stereo Mix" is enabled). Generated on the client so there is no
   * static asset to host and no copy-paste step for the user.
   */
  downloadSoundPanelCmd(): void {
    const content = '@echo off\r\ncontrol mmsys.cpl,,1\r\n';
    const blob = new Blob([content], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'open-sound-panel.cmd';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * Pause / resume meeting audio from the Transcript panel. While paused the
   * stream stays open but no audio reaches STT, so no new question is
   * transcribed or answered; Resume picks up from fresh audio.
   */
  toggleAudioPause(): void {
    if (!this.capturingInterviewer) return;
    const pause = !this.audioPaused;
    this.interviewerAudio.setPaused(pause);
    if (pause) {
      this.clipQueue = [];
      this.clearInterviewerInterim();
      this.dropStreamText();
      this.ws.setStatus('paused');
      this.audioStatus = 'Paused — the AI is not listening.';
    } else {
      this.ws.setStatus('listening');
      this.audioStatus = 'Listening for the next question…';
    }
  }

  /** Stop capturing interviewer audio. */
  async stopInterviewerAudio(): Promise<void> {
    await this.interviewerAudio.stop();
    this.ws.sendInterviewerAudioStop();
    // Meeting session ended: the session clock goes back to 00:00.
    // (Left running when a demo is playing so the demo clock is not disturbed.)
    if (!this.live) {
      this.stopTimer();
      this.elapsed = 0;
    }
  }

  // ------------------------------------------------------- manual fallback

  /**
   * Send the typed / pasted interviewer question to the EXISTING AI answer
   * feature (same WebSocket message, same answer card).
   */
  generateAnswer(): void {
    const question = this.manualQuestion.trim();
    if (!question) {
      this.audioStatus = 'Browser audio capture is unavailable. Please paste the question manually.';
      return;
    }
    if (this.manualAnswers) {
      // A typed question becomes its own section, answered right away.
      const s = this.sectionTracker.addTyped(question, Date.now());
      if (s) this.sectionTracker.markGenerating(s.id);
      this.scrollSections();
    }
    this.askAI(question);
  }

  /** Send one question to the AI (WebSocket first, HTTP fallback). */
  private askAI(question: string): void {
    this.audioStatus = 'Generating answer…';
    this.thinking = true;
    this.lastInterviewerText = question;
    this.lastQuestion = question;
    if (this.ws.isConnected()) {
      if (this.manualAnswers) {
        // The section already shows the text: no transcript echo. An older
        // server ignores echo:false, so remember the text to drop its echo.
        this.rememberAsked(question);
        this.ws.sendInterviewerQuestion(question, this.responseLength, undefined, false);
      } else {
        this.ws.sendInterviewerQuestion(question, this.responseLength);
      }
    } else {
      this.resumeService.analyzeQuestion(question, this.responseLength).subscribe({
        next: (g) => {
          this.thinking = false;
          this.audioStatus = 'Answer ready';
          this.ws.pushLocalGuidance({ ...g, question });
        },
        error: () => {
          this.audioStatus = 'Answer ready';
          this.ws.pushLocalGuidance(this.demo.guidanceFor(question));
        },
      });
    }
  }

  /**
   * Submit the manual question on Enter, but allow Shift+Enter to insert a
   * newline so the two-line box can hold multi-line questions.
   */
  onManualEnter(event: Event): void {
    const ke = event as KeyboardEvent;
    if (ke.shiftKey) {
      return;
    }
    ke.preventDefault();
    this.generateAnswer();
  }

  /** Clear the manual question box. */
  clearManual(): void {
    this.manualQuestion = '';
    this.audioStatus = '';
  }

  /** Copy the interviewer transcript (meeting audio) to the clipboard. */
  async copyTranscript(): Promise<void> {
    const text = this.lastInterviewerText.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this.copiedTranscript = true;
      setTimeout(() => (this.copiedTranscript = false), 2000);
    } catch {
      this.copiedTranscript = false;
    }
  }

  /** Last question asked (enables the Retry button after failures). */
  lastQuestion = '';

  /** Changing depth persists it and refreshes the current answer immediately. */
  onLengthChange(level: ResponseLength): void {    const previous = this.responseLength;
    this.responseLength = level;
    this.settings.save({ responseLength: level });
    if (previous !== level && this.guidance) {
      // Re-ask the current question at the new depth so the user sees a diff.
      this.onQuestion(this.guidance.question);
    }
  }

  /** Re-ask the last question (e.g. after a rate-limit error) with the current model. */
  retryGuidance(): void {
    const q = (this.lastQuestion || this.guidance?.question || '').trim();
    if (!q) return;
    this.error = '';
    this.onQuestion(q);
  }

  // ------------------------------------------------------- guidance text size

  /** Apply and persist a new AI Guidance text size (px). */
  onFontSizeChange(size: number): void {
    const next = Math.min(this.maxFontSize, Math.max(this.minFontSize, Math.round(Number(size) || 15)));
    this.guidanceFontSize = next;
    this.settings.save({ guidanceFontSize: next });
  }

  /** Step the text size down by 1px (clamped). */
  decreaseFont(): void {
    this.onFontSizeChange(this.guidanceFontSize - 1);
  }

  /** Step the text size up by 1px (clamped). */
  increaseFont(): void {
    this.onFontSizeChange(this.guidanceFontSize + 1);
  }

  /** Back to the default reading size. */
  resetFont(): void {
    this.onFontSizeChange(15);
  }

  isStarObject(): boolean {
    return !!this.guidance?.star && typeof this.guidance.star === 'object';
  }

  starEntries(): Array<[string, string]> {
    const s = this.guidance?.star;
    if (s && typeof s === 'object') {
      return Object.entries(s).map(([k, v]) => [k, String(v)]);
    }
    return [];
  }

  private onTranscript(text: string, isFinal: boolean): void {
    if (!isFinal) return;
    this.entries.push({ speaker: 'interviewer', text, timestamp: new Date(), isQuestion: QuestionDetectorService.detect(text) });
    // The Transcript panel shows only the latest interviewer message.
    this.lastInterviewerText = text;
    this.detector.pushFragment(text);
    // Demo mode is fully on-device: never forward demo speech to the server,
    // or every demo question gets TWO answers (demo + live AI).
    if (this.ws.isConnected() && !this.live) this.ws.sendTranscript(text, this.responseLength);
  }

  private onQuestion(q: string): void {
    // Same demo guard as onTranscript: the demo sequence drives guidance via
    // onGuidance, so a detector emission must not also fire server AI.
    if (this.live) return;
    this.lastQuestion = q;
    this.ws.setStatus('thinking');
    this.thinking = true;
    if (this.ws.isConnected()) {
      // Transcript fragments were already streamed by onTranscript, so ask the
      // server to analyze its buffer instead of re-sending the same text
      // (re-sending duplicated the question and short questions never fired).
      this.ws.sendForce(q, this.responseLength);
      return;
    }
    // HTTP fallback when WS unavailable
    this.resumeService.analyzeQuestion(q, this.responseLength).subscribe({
      next: (g) => {
        this.thinking = false;
        this.ws.pushLocalGuidance({ ...g, question: q });
      },
      error: () => {
        this.thinking = false;
        this.ws.pushLocalGuidance(this.demo.guidanceFor(q));
        this.error = 'Backend unreachable — showing on-device demo guidance. Start the backend for live AI answers.';
      },
    });
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => this.tickTimer(), 1000);
  }

  /** One second of session time; at the 1h 15m cap the interviewer audio stops itself. */
  private tickTimer(): void {
    this.elapsed++;
    if (this.elapsed < MAX_SESSION_SECONDS) return;
    this.elapsed = MAX_SESSION_SECONDS;
    this.stopTimer();
    if (this.capturingInterviewer) {
      void this.stopInterviewerAudio();
      this.error = 'Interview time limit (1h 15m) reached — shared audio stopped automatically.';
    }
  }

  private stopTimer(keep = false): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!keep) { /* keep elapsed for session record */ }
  }
}

/** Whitespace/case-insensitive question match (server echoes the question). */
function norm(q: string | undefined | null): string {
  return (q ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Collapsed state of the shared-tab preview (storage may be blocked). */
function readSharePreviewHidden(): boolean {
  try {
    return localStorage.getItem(SHARE_PREVIEW_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}
