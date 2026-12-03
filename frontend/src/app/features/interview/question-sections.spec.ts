import {
  DEFAULT_SECTION_PAUSE_MS,
  MAX_SECTIONS,
  MAX_SECTION_CHARS,
  STALE_SECTION_MS,
  SectionTracker,
  awaitsContinuation,
  clampPauseMs,
  pauseFor,
  worthAutoAnswer,
} from './question-sections';

describe('Speaker sections (manual answer mode)', () => {
  it('keeps a long, multi-line question read out over minutes in ONE section', () => {
    const t = new SectionTracker();
    let now = 0;
    for (let i = 0; i < 90; i++) {
      t.add(`Requirement ${i}: the service must handle case ${i}.`, now);
      now += 3_000; // natural pauses between read-out lines
    }
    t.add('How would you design this system?', now);
    expect(t.sections.length).toBe(1);
    expect(t.sections[0].segments.length).toBe(91);
    expect(t.sections[0].isQuestion).toBeTrue();
    expect(t.sections[0].status).toBe('open');
  });

  it('closes the open section once the interviewer is quiet for the pause (default 2.5 s)', () => {
    expect(DEFAULT_SECTION_PAUSE_MS).toBe(2_500);
    const t = new SectionTracker();
    t.add('What is a Saga pattern?', 0);
    expect(t.closeIfQuiet(2_499, DEFAULT_SECTION_PAUSE_MS)).toBeNull();
    expect(t.closeIfQuiet(2_500, DEFAULT_SECTION_PAUSE_MS)?.status).toBe('ready');
    t.add('Tell me about Kafka consumer groups.', 10_000);
    expect(t.sections.length).toBe(2);
    expect(t.sections[1].status).toBe('open');
  });

  it('the pause is configurable', () => {
    const t = new SectionTracker();
    t.add('Explain dependency injection.', 0);
    expect(t.closeIfQuiet(4_000, 5_000)).toBeNull();
    expect(t.closeIfQuiet(5_000, 5_000)).not.toBeNull();
    expect(clampPauseMs(100)).toBe(250);
    expect(clampPauseMs(250)).toBe(250);
    expect(clampPauseMs(500)).toBe(500);
    expect(clampPauseMs(60_000)).toBe(10_000);
    expect(clampPauseMs('oops')).toBe(DEFAULT_SECTION_PAUSE_MS);
  });

  it('a sentence left hanging waits twice the pause', () => {
    expect(awaitsContinuation('and then the service calls')).toBeTrue();
    expect(awaitsContinuation('So the first requirement is,')).toBeTrue();
    expect(awaitsContinuation('Explain microservices.')).toBeFalse();
    expect(pauseFor('Explain microservices.', 2_500)).toBe(2_500);
    expect(pauseFor('Consider orders and', 2_500)).toBe(5_000);
    const t = new SectionTracker();
    t.add('Consider an e-commerce system where orders and', 0);
    expect(t.closeIfQuiet(4_000, 2_500)).toBeNull();
    t.add('payments are separate services.', 4_000);
    expect(t.sections.length).toBe(1);
  });

  it('without a quiet check, a long-silent section still never grows forever', () => {
    const t = new SectionTracker();
    t.add('Explain REST.', 0);
    t.add('Next topic.', STALE_SECTION_MS);
    expect(t.sections.length).toBe(2);
  });

  it('Auto answers questions and long prompts, never small talk', () => {
    const t = new SectionTracker();
    const q = t.add('How does Kafka guarantee ordering?', 0)!;
    t.closeCurrent();
    const chat = t.add('Okay, thank you.', 1)!;
    t.closeCurrent();
    const prompt = t.add('Design a parking lot with multiple floors, EV charging spots and a payment kiosk.', 2)!;
    expect(worthAutoAnswer(q)).toBeTrue();
    expect(worthAutoAnswer(chat)).toBeFalse();
    expect(worthAutoAnswer(prompt)).toBeTrue();
  });

  it('ignores the same clip text twice in a row', () => {
    const t = new SectionTracker();
    t.add('Explain dependency injection', 0);
    t.add('Explain dependency injection', 500);
    expect(t.sections[0].segments.length).toBe(1);
  });

  it('starts a new section when one would exceed the AI input cap', () => {
    const t = new SectionTracker();
    const big = 'x'.repeat(MAX_SECTION_CHARS - 10);
    t.add(big, 0);
    t.add('And how would you scale it', 100);
    expect(t.sections.length).toBe(2);
  });

  it('merges a section split by a long pause back into one question', () => {
    const t = new SectionTracker();
    t.add('Design a parking lot system.', 0);
    const second = t.add('It should support EV charging spots?', 60_000)!;
    expect(t.sections.length).toBe(2);
    const merged = t.mergeWithPrevious(second.id)!;
    expect(t.sections.length).toBe(1);
    expect(merged.text).toBe('Design a parking lot system. It should support EV charging spots?');
    expect(merged.status).toBe('open');
  });

  it('one section generates at a time; the answer lands on it', () => {
    const t = new SectionTracker();
    const a = t.add('What is a Saga?', 0)!;
    const b = t.add('What is CQRS?', 60_000)!;
    t.markGenerating(a.id);
    t.markGenerating(b.id); // supersedes a (backend cancels it)
    expect(a.status).toBe('ready');
    expect(b.status).toBe('generating');
    const g = { question: 'What is CQRS?' } as never;
    expect(t.markAnswered(g)).toBe(b);
    expect(b.status).toBe('answered');
    expect(b.guidance).toBe(g);
    expect(t.markAnswered()).toBeNull(); // nothing generating: no stray mark
  });

  it('after Generate, new speech starts a new section', () => {
    const t = new SectionTracker();
    const a = t.add('Explain REST.', 0)!;
    t.markGenerating(a.id);
    t.add('Okay next one.', 1_000);
    expect(t.sections.length).toBe(2);
    expect(a.segments).toEqual(['Explain REST.']);
  });

  it('a generating section cannot be removed or merged', () => {
    const t = new SectionTracker();
    t.add('Q one?', 0);
    const b = t.add('Q two?', 60_000)!;
    t.markGenerating(b.id);
    expect(t.mergeWithPrevious(b.id)).toBeNull();
    t.remove(b.id);
    expect(t.sections.length).toBe(2);
  });

  it('keeps at most 7 questions, dropping the oldest (never the one being answered)', () => {
    expect(MAX_SECTIONS).toBe(7);
    const t = new SectionTracker();
    const first = t.add('Question 0?', 0)!;
    t.markGenerating(first.id);
    for (let i = 1; i <= 10; i++) t.add(`Question ${i}?`, i * 60_000);
    expect(t.sections.length).toBe(7);
    expect(t.sections[0].id).toBe(first.id);
    expect(t.sections[6].text).toBe('Question 10?');
    expect(t.sections.map((s) => s.text)).not.toContain('Question 1?');
  });
});
