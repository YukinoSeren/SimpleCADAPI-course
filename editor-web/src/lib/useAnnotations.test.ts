import { describe, expect, it } from 'vitest';

import { isAnnotationInputFocused } from './useAnnotations';

describe('annotation input focus', () => {
  it('only treats the textarea as editing while it actually has focus', () => {
    const input = {} as HTMLTextAreaElement;
    const button = {} as HTMLElement;
    expect(isAnnotationInputFocused(input, { activeElement: input } as Document)).toBe(true);
    // Tab to Save moves focus away: Esc no longer belongs to the input.
    expect(isAnnotationInputFocused(input, { activeElement: button } as Document)).toBe(false);
    expect(isAnnotationInputFocused(null, { activeElement: input } as Document)).toBe(false);
  });
});
