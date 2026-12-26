import { describe, expect, it } from 'vitest';

import { hasUnsavedAnnotationInput, isAnnotationInputFocused, nextAnnotationId, noteCounterAfter, shouldWriteAnnotationLayer } from './useAnnotations';

describe('annotation input focus', () => {
  it('only treats the textarea as editing while it actually has focus', () => {
    const input = {} as HTMLTextAreaElement;
    const button = {} as HTMLElement;
    expect(isAnnotationInputFocused(input, { activeElement: input } as Document)).toBe(true);
    // Tab to Save moves focus away: Esc no longer belongs to the input.
    expect(isAnnotationInputFocused(input, { activeElement: button } as Document)).toBe(false);
    expect(isAnnotationInputFocused(null, { activeElement: input } as Document)).toBe(false);
  });

  it('protects unsubmitted draft and edit text from being replaced by another model click', () => {
    const hit = {} as never;
    const draft = (text: string) => ({ hit, text, frame: null });
    const editing = { id: 'note-1', text: '改到一半' };
    expect(hasUnsavedAnnotationInput(draft('临时文字'), null)).toBe(true);
    expect(hasUnsavedAnnotationInput(null, editing)).toBe(true);
    expect(hasUnsavedAnnotationInput(draft(''), editing)).toBe(true);
    expect(hasUnsavedAnnotationInput(draft(''), null)).toBe(false);
    expect(hasUnsavedAnnotationInput(null, null)).toBe(false);
  });
});

describe('annotation id generation after import', () => {
  it('ignores huge/unsafe numeric suffix ids and never produces Infinity or a collision', () => {
    const huge = `note-${'9'.repeat(40)}`;
    expect(noteCounterAfter([huge, 'note-9007199254740993'], 0)).toBe(0);
    expect(nextAnnotationId([huge, 'note-9007199254740993'], 0)).toEqual({ id: 'note-1', counter: 1 });
    expect(() => nextAnnotationId([huge], 0)).not.toThrow();
  });

  it('skips imported ids and wraps at the safe integer limit', () => {
    expect(nextAnnotationId(['note-1', 'note-3', 'custom'], 0)).toEqual({ id: 'note-4', counter: 4 });
    const max = Number.MAX_SAFE_INTEGER;
    expect(nextAnnotationId([`note-${max}`, 'note-1'], max)).toEqual({ id: 'note-2', counter: 2 });
    expect(nextAnnotationId(['note-2'], 1)).toEqual({ id: 'note-3', counter: 3 });
  });
});

describe('single annotation layer write', () => {
  it('skips the effect write for the exact list/view/version replaceAll already wrote, and writes otherwise', () => {
    const view = {} as never;
    const list = [] as never;
    const skip = { list, view, sceneVersion: 2 };
    expect(shouldWriteAnnotationLayer(skip, list, view, 2)).toBe(false);
    expect(shouldWriteAnnotationLayer(skip, list, view, 3)).toBe(true);
    expect(shouldWriteAnnotationLayer(skip, [] as never, view, 2)).toBe(true);
    expect(shouldWriteAnnotationLayer(skip, list, {} as never, 2)).toBe(true);
    expect(shouldWriteAnnotationLayer(null, list, view, 2)).toBe(true);
  });
});
