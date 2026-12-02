import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ProblemsView } from './problems';

it('prioritizes errors, keeps known diagnostic details collapsed, and locates existing devices', () => {
  const html = renderToStaticMarkup(
    createElement(ProblemsView, {
      diagnostics: [
        {
          severity: 'warning',
          code: 'layout/body-overlap',
          message: 'S1 overlaps D1',
          instanceId: 's1',
        },
        {
          severity: 'error',
          code: 'custom/failure',
          message: '宿主提供的原始消息',
          instanceId: 'missing',
        },
      ],
      instances: [{ id: 's1', designator: 'S1' }],
      onReveal() {},
    }),
  );

  expect(html).toMatch(/宿主提供的原始消息.*S1 · 器件外形重叠/);
  expect(html).toContain(
    '<details><summary>技术详情</summary><code>layout/body-overlap</code><p>S1 overlaps D1</p></details>',
  );
  expect(html.match(/<button[^>]*>.*?<\/button>/g)).toEqual([
    '<button type="button">定位 S1</button>',
  ]);
});
