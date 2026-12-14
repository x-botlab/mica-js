import { describe, expect, it } from 'vitest';
import { fusedChapters } from '../fused/parts/operation-guide';
import { sceneGuideChapters } from '../scene-3d/operation-guide';
import { guideResults } from './operation-guide';

describe('operation guide', () => {
  it('searches across chapters ignoring keycap formatting and case', () => {
    const matches = guideResults(fusedChapters, 'ctrl+Shift+z', false);
    expect(matches.flatMap(({ rows }) => rows.map(({ label }) => label))).toEqual(['重做']);
  });

  it('searches the displayed gestures without exposing keyboard-only instructions', () => {
    expect(guideResults(sceneGuideChapters, 'Backspace', true)).toEqual([]);
    expect(guideResults(sceneGuideChapters, '退回', true)).toMatchObject([
      { id: 'path', rows: [{ label: '撤回上一点' }] },
    ]);
    expect(guideResults(sceneGuideChapters, '45°', true)).toEqual([]);
  });
});
