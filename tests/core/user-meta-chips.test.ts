import { expect, it } from 'vitest';
import {
  deriveCleanSessionTitleFromChips,
  extractUserMessageMeta,
  packMessageForSend,
  unwrapAllComposerChips,
} from '../../src/shared/composer-chips.js';

it('packs and extracts userMeta badges, command and sticker semantics without leaking into UI body', () => {
  const packed = packMessageForSend({
    text: 'Check this out',
    annotations: [],
    topLongTexts: [],
    userMeta: {
      badges: ['plan', 'goal'],
      command: '/plan',
      stickers: [{ name: 'cat.png', label: 'happy', tags: ['cute'] }],
    },
  });

  const extracted = extractUserMessageMeta(packed);
  expect(extracted.meta).toEqual({
    badges: ['plan', 'goal'],
    command: '/plan',
    stickers: [{ name: 'cat.png', label: 'happy', tags: ['cute'] }],
  });
  expect(extracted.body).toBe('Check this out');

  const modelText = unwrapAllComposerChips(packed);
  expect(modelText).toContain('Check this out');
  expect(modelText).toContain('[Sticker: cat.png (happy, cute)]');

  const title = deriveCleanSessionTitleFromChips(packed);
  expect(title).toBe('Check this out');
});
