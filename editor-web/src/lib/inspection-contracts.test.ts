import { describe, expect, it } from 'vitest';

import fixtures from '../../../test/fixtures/inspection-contracts.json';
import { inspectionReplyMatches, isInspectionPayload, type InspectionContract } from './inspection-contracts';

describe('inspection HTTP contracts', () => {
  it.each(fixtures.shape)('$name', ({ contract, valid, value }) => {
    expect(isInspectionPayload(contract as InspectionContract, value)).toBe(valid);
  });

  it.each(fixtures.association)('$name', ({ contract, issued, current, reply, matches }) => {
    if (contract === 'section_reply') {
      if (!isInspectionPayload('section_request', issued) ||
          (current !== null && !isInspectionPayload('section_request', current)) ||
          !isInspectionPayload('section_reply', reply)) throw new Error('Invalid section association fixture');
      expect(inspectionReplyMatches(issued, current, reply)).toBe(matches);
    } else {
      if (contract !== 'measure_reply' || !isInspectionPayload('measure_request', issued) ||
          (current !== null && !isInspectionPayload('measure_request', current)) ||
          !isInspectionPayload('measure_reply', reply)) throw new Error('Invalid measurement association fixture');
      expect(inspectionReplyMatches(issued, current, reply)).toBe(matches);
    }
  });

  it('rejects a finite-field overflow from JSON input', () => {
    const request = fixtures.shape[0].value;
    expect(isInspectionPayload('section_request', { ...request, origin_mm: [Infinity, 0, 30] })).toBe(false);
  });
});
