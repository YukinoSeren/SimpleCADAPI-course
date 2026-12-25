import { describe, expect, it } from 'vitest';

import { hasUnsavedAnnotationInput, isAnnotationInputFocused } from './useAnnotations';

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
