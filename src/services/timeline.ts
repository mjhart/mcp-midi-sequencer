import { FullState, Loop, Scene } from '../types.js';

export const TICKS_PER_BEAT = 96;
const BEATS_PER_WHOLE_NOTE = 4;
const MAX_TIMELINE_NOTES = 100_000;

export type TargetType = 'loop' | 'scene' | 'arrangement';

export interface TimelineNote {
  start: number; // ticks from the start of the timeline
  end: number;
  instrument: string;
  pitch: number;
  velocity: number;
}

export interface Timeline {
  length: number; // ticks
  notes: TimelineNote[]; // sorted by start
}

const SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** Converts a MIDI number or a note name (C4 = 60) to a MIDI number. */
export function parsePitch(pitch: number | string): number {
  let value = NaN;
  if (typeof pitch === 'number') {
    value = pitch;
  } else if (/^\d+$/.test(pitch.trim())) {
    value = Number(pitch);
  } else {
    const match = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(pitch.trim());
    if (match) {
      const accidental = match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0;
      value = SEMITONES[match[1].toUpperCase()] + accidental + (Number(match[3]) + 1) * 12;
    }
  }
  if (!Number.isInteger(value) || value < 0 || value > 127) {
    throw new Error(`Invalid pitch "${pitch}": use a MIDI number from 0 to 127 or a note name such as C4 or F#3`);
  }
  return value;
}

export function ticksPerBar(timeSignature: { numerator: number; denominator: number }): number {
  return (timeSignature.numerator * TICKS_PER_BEAT * BEATS_PER_WHOLE_NOTE) / timeSignature.denominator;
}

// Swing delays the off-beat eighth note. At amount 1 the beat splits 2:1, a full triplet feel.
const swungMidpoint = (amount: number) => TICKS_PER_BEAT / 2 + (TICKS_PER_BEAT / 6) * amount;

/** Written position to played position. */
export function applySwing(tick: number, amount: number): number {
  const half = TICKS_PER_BEAT / 2;
  const mid = swungMidpoint(amount);
  const beat = Math.floor(tick / TICKS_PER_BEAT) * TICKS_PER_BEAT;
  const x = tick - beat;
  return beat + (x < half ? (x * mid) / half : mid + ((x - half) * (TICKS_PER_BEAT - mid)) / half);
}

/** Played position to written position: the inverse of applySwing. */
export function removeSwing(tick: number, amount: number): number {
  const half = TICKS_PER_BEAT / 2;
  const mid = swungMidpoint(amount);
  const beat = Math.floor(tick / TICKS_PER_BEAT) * TICKS_PER_BEAT;
  const x = tick - beat;
  return beat + (x < mid ? (x * half) / mid : half + ((x - mid) * half) / (TICKS_PER_BEAT - mid));
}

/** Flattens a loop, scene or arrangement into one sorted list of notes. */
export function buildTimeline(state: FullState, targetType: TargetType, targetId: string): Timeline {
  const notes: TimelineNote[] = [];

  const findLoop = (id: string): Loop => {
    const loop = state.loops.find((l) => l.loopId === id);
    if (!loop) throw new Error(`Loop with ID ${id} does not exist`);
    if (loop.length < 1) throw new Error(`Loop with ID ${id} is too short to play`);
    return loop;
  };

  // Writes the loop from `from` until `to`, repeating it to fill the space.
  const addLoop = (loop: Loop, from: number, to: number) => {
    if (loop.notes.length === 0) return;
    for (let cycle = from; cycle < to; cycle += loop.length) {
      for (const note of loop.notes) {
        const start = cycle + note.startTime;
        if (start >= to || note.velocity === 0) continue;
        if (notes.length >= MAX_TIMELINE_NOTES) {
          throw new Error(`Too many notes to play: the limit is ${MAX_TIMELINE_NOTES}`);
        }
        notes.push({
          start,
          end: Math.max(start + 1, Math.min(start + note.duration, to)),
          instrument: loop.instrument,
          pitch: parsePitch(note.pitch),
          velocity: note.velocity
        });
      }
    }
  };

  // Adds one target `repetitions` times and returns where it ends.
  const addTarget = (type: 'loop' | 'scene', id: string, from: number, repetitions: number): number => {
    let loops: Loop[];
    if (type === 'loop') {
      loops = [findLoop(id)];
    } else {
      const scene: Scene | undefined = state.scenes.find((s) => s.sceneId === id);
      if (!scene) throw new Error(`Scene with ID ${id} does not exist`);
      loops = scene.loopIds.map(findLoop);
      if (loops.length === 0) throw new Error(`Scene with ID ${id} has no loops to play`);
    }
    // A scene lasts as long as its longest loop; shorter loops repeat to fill it.
    const length = Math.max(...loops.map((l) => l.length));
    for (let i = 0; i < repetitions; i++) {
      for (const loop of loops) addLoop(loop, from + i * length, from + (i + 1) * length);
    }
    return from + repetitions * length;
  };

  let length = 0;
  if (targetType === 'arrangement') {
    const arrangement = state.arrangements.find((a) => a.arrangementId === targetId);
    if (!arrangement) throw new Error(`Arrangement with ID ${targetId} does not exist`);
    if (arrangement.steps.length === 0) throw new Error(`Arrangement with ID ${targetId} has no steps to play`);
    for (const step of arrangement.steps) {
      if (!Number.isInteger(step.repetitions) || step.repetitions < 1 || step.repetitions > 10_000) {
        throw new Error('Arrangement step repetitions must be a whole number from 1 to 10000');
      }
      length = addTarget(step.targetType, step.targetId, length, step.repetitions);
    }
  } else {
    length = addTarget(targetType, targetId, 0, 1);
  }

  notes.sort((a, b) => a.start - b.start);
  return { length, notes };
}
