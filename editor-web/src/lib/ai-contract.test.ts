import { test, expect } from 'vitest';
import cases from './ai-fixtures.json';
import { validPick } from './ai-contract';
test('strict AI hit contract shared with Python', () => {
  for (const [ok, value] of cases) expect(validPick(value)).toEqual(ok);
});
