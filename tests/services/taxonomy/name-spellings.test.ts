/** @fileoverview Store variants sent on live and text searches. */
import { expect, it } from 'vitest';
import { storeSpellings } from '@/services/taxonomy/name-spellings.js';

it('keeps supplied names and variations without duplicate keys', () => {
  expect(storeSpellings('Lidl')).toEqual(['Lidl', 'lidl', 'LIDL']);
  expect(storeSpellings("Trader Joe's")).toEqual(
    expect.arrayContaining(["Trader Joe's", 'Trader Joe’s', 'trader-joe-s']),
  );
  expect(storeSpellings('Σκλαβενίτης')).toContain('σκλαβενίτης');
});

it.each(['ΑΒ Βασιλόπουλος', 'ΑΒ ΒΑΣΙΛΌΠΟΥΛΟΣ'])('includes both exact slugs of %s', (name) => {
  const forms = storeSpellings(name);
  expect(forms).toContain('αβ-βασιλόπουλοσ');
  expect(forms).toContain('αβ-βασιλόπουλος');
  expect(new Set(forms).size).toBe(forms.length);
});
