import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noteName, parseChord, parseKey, splitSymbol } from '../public/chords.js';

const spell = (symbol) => parseChord(symbol)?.tones.map((t) => noteName(t, true)).join(' ');

test('spells out chords', () => {
  const expected = {
    C: 'C E G', Cm9: 'C E♭ G B♭ D', Abmaj7: 'A♭ C E♭ G', Ebmaj9: 'E♭ G B♭ D F', 'Bb(add9)': 'B♭ D F C', Fm9: 'F A♭ C E♭ G',
    G7sus4: 'G C D F', G7b9: 'G B D F A♭', Bb9: 'B♭ D F A♭ C', Bm7b5: 'B D F A', 'C#dim7': 'D♭ E G B♭', C6: 'C E G A', 'C/E': 'C E G',
    'Am7/D': 'A C E G D', G5: 'G D', Caug: 'C E A♭', 'F#m': 'G♭ A D♭', 'Cm(maj7)': 'C E♭ G B', G13: 'G B D F A E', Dsus2: 'D E A', 'Bø': 'B D F A'
  };
  for (const [symbol, tones] of Object.entries(expected)) assert.equal(spell(symbol), tones, symbol);
});

test('rejects what it cannot read', () => {
  for (const symbol of ['', 'H7', 'N.C.', 'Cwat', 'Intro']) assert.equal(parseChord(symbol), null, symbol);
});

test('reads keys', () => {
  assert.deepEqual(parseKey('C minor'), { tonic: 0, scale: [0, 2, 3, 5, 7, 8, 10], flats: true });
  assert.equal(parseKey('A minor').flats, false);
  assert.equal(parseKey('D dorian').flats, false);
  assert.equal(parseKey('F# minor').flats, false);
  assert.equal(parseKey('nonsense'), null);
  assert.equal(parseKey(undefined), null);
});

test('splits names for display', () => {
  assert.deepEqual(['Abmaj7', 'G7b9', 'Bb(add9)', 'C#m7b5', 'Bb', 'C/Bb'].map((s) => Object.values(splitSymbol(s)).join('|')), [
    'A♭|maj7', 'G|7♭9', 'B♭|(add9)', 'C♯|m7♭5', 'B♭|', 'C|/B♭'
  ]);
});
