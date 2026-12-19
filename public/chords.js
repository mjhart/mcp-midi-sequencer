// Chord and key theory for the jam-along page. Pitch classes run from 0 (C) to 11 (B).

const LETTERS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARPS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLATS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
const MODES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  ionian: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  minor: [0, 2, 3, 5, 7, 8, 10],
  aeolian: [0, 2, 3, 5, 7, 8, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10]
};
// Semitones from a mode's tonic up to the tonic of its relative major.
const TO_RELATIVE_MAJOR = { major: 0, ionian: 0, dorian: 10, phrygian: 8, lydian: 7, mixolydian: 5, minor: 3, aeolian: 3, locrian: 1 };
const FLAT_MAJORS = [5, 10, 3, 8, 1]; // F, Bb, Eb, Ab, Db

const accidental = (sign) => (sign === '#' || sign === '♯' ? 1 : sign === 'b' || sign === '♭' ? -1 : 0);
const pitchClass = (letter, sign) => (LETTERS[letter] + accidental(sign) + 12) % 12;

/** Reads a chord name. Returns null if it isn't one; `tones` lists pitch classes, root first. */
export function parseChord(symbol) {
  const match = /^([A-G])([#b♯♭]?)(.*?)(?:\/([A-G])([#b♯♭]?))?$/.exec(symbol.trim());
  if (!match) return null;
  const [, letter, sign, quality, bassLetter, bassSign] = match;
  const root = pitchClass(letter, sign);
  const intervals = qualityIntervals(quality);
  if (!intervals) return null;
  const tones = [...new Set(intervals.map((i) => (root + i) % 12))];
  const bass = bassLetter ? pitchClass(bassLetter, bassSign) : root;
  if (!tones.includes(bass)) tones.push(bass);
  return { root, bass, tones, quality };
}

function qualityIntervals(quality) {
  let rest = quality.replace(/[()\s,]/g, '').replace(/♭/g, 'b').replace(/♯/g, '#');
  const take = (pattern) => {
    const found = pattern.exec(rest);
    if (found) rest = rest.slice(0, found.index) + rest.slice(found.index + found[0].length);
    return found;
  };
  const extras = [];
  const altered = {};
  for (let m; (m = take(/add(2|4|6|9|11|13)/)); ) extras.push({ 2: 2, 4: 5, 6: 9, 9: 2, 11: 5, 13: 9 }[m[1]]);
  for (let m; (m = take(/([b#])(5|9|11|13)/)); ) {
    (altered[m[2]] ??= []).push({ 5: 7, 9: 2, 11: 5, 13: 9 }[m[2]] + accidental(m[1]));
  }
  let third = 4;
  let fifth = 7;
  let seventh = 10;
  const sus = take(/sus([24]?)/);
  const halfDiminished = take(/ø/);
  const diminished = take(/dim|°/);
  const augmented = take(/aug|\+/);
  const majorSeventh = take(/maj|Δ|M/);
  const minor = take(/^(min|m|-)/);
  if (minor || diminished || halfDiminished) third = 3;
  if (diminished || halfDiminished) fifth = 6;
  if (augmented) fifth = 8;
  if (diminished) seventh = 9;
  if (majorSeventh) seventh = 11;
  if (sus) third = sus[1] === '2' ? 2 : 5;

  const number = take(/^(69|13|11|9|7|6|5)/)?.[1] ?? (halfDiminished ? '7' : '');
  if (rest) return null; // something we don't understand
  const tones = [0];
  if (number !== '5') tones.push(third);
  tones.push(...(altered[5] ?? [fifth]));
  if (number === '6' || number === '69') tones.push(9);
  if (number === '69') tones.push(2);
  if (['7', '9', '11', '13'].includes(number)) tones.push(seventh);
  if (['9', '11', '13'].includes(number) && !altered[9]) tones.push(2);
  if (number === '11') tones.push(5);
  if (number === '13') tones.push(9);
  return [...tones, ...(altered[9] ?? []), ...(altered[11] ?? []), ...(altered[13] ?? []), ...extras];
}

/** Reads a key such as "C minor" or "F# dorian". Returns null if it isn't one. */
export function parseKey(key) {
  const match = /^([A-G])([#b♯♭]?)\s*(\w*)$/.exec((key ?? '').trim());
  if (!match) return null;
  const name = match[3] === 'm' ? 'minor' : match[3].toLowerCase() || 'major';
  if (!MODES[name]) return null;
  const tonic = pitchClass(match[1], match[2]);
  const relativeMajor = (tonic + TO_RELATIVE_MAJOR[name]) % 12;
  const flats = match[2] ? accidental(match[2]) < 0 : FLAT_MAJORS.includes(relativeMajor);
  return { tonic, scale: MODES[name].map((i) => (tonic + i) % 12), flats };
}

export const noteName = (pitch, flats) => (flats ? FLATS : SHARPS)[pitch];

/** Splits a chord name for display, with proper flat and sharp signs. */
export function splitSymbol(symbol) {
  const pretty = symbol.trim().replace(/(?<=[A-G1-9(a-z+]|^)b(?=\d|$|[^a-z])/g, '♭').replace(/#/g, '♯');
  const match = /^([A-G][♭♯b]?)(.*)$/.exec(pretty);
  return match ? { root: match[1].replace('b', '♭'), rest: match[2] } : { root: pretty, rest: '' };
}
