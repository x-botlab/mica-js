import { describe, expect, it } from 'vitest';
import { guideResults } from '../../workbench/operation-guide';
import { fusedChapters } from './operation-guide';

describe('fused operation guide', () => {
  it('searches across chapters ignoring keycap formatting and case', () => {
    const matches = guideResults(fusedChapters, 'ctrl+Shift+z', false);
    expect(matches.flatMap(({ rows }) => rows.map(({ label }) => label))).toEqual(['重做']);
  });
});
