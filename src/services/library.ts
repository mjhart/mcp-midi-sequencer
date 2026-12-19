import { FullState } from '../types.js';
import { TargetType, buildTimeline } from './timeline.js';
import { buildSongView } from './songView.js';

const MAX_NOTES = 2000; // for each part, plenty for a small picture

/** One choice in the page's song list, with enough to show what is in it. */
export interface LibraryItem {
  targetType: TargetType;
  targetId: string;
  name: string;
  length: number; // ticks
  bars: number;
  instruments: string[];
  steps?: { name: string; repetitions: number }[]; // arrangements
  key?: string; // scenes
  chords?: string[];
  parts?: { instrument: string; notes: [start: number, length: number, pitch: number][] }[];
}

export function buildLibrary(state: FullState): LibraryItem[] {
  const item = (targetType: TargetType, targetId: string) => {
    const view = buildSongView(state, targetType, targetId, true);
    const { title, length, instruments, ticksPerBar } = view;
    return { view, base: { targetType, targetId, name: title, length, bars: Math.round((length / ticksPerBar) * 100) / 100, instruments } };
  };
  const arrangements = state.arrangements.map(({ arrangementId, steps }) => ({
    ...item('arrangement', arrangementId).base,
    steps: steps.map((s) => ({ name: buildSongView(state, s.targetType, s.targetId, false).title, repetitions: s.repetitions }))
  }));
  const scenes = state.scenes.map(({ sceneId }) => {
    const { view, base } = item('scene', sceneId);
    const [section] = view.sections;
    return { ...base, ...(section.key && { key: section.key }), chords: section.chords.map((c) => c.symbol), parts: partsOf(state, sceneId, view.instruments) };
  });
  return [...arrangements, ...scenes];
}

function partsOf(state: FullState, sceneId: string, instruments: string[]): NonNullable<LibraryItem['parts']> {
  let notes: ReturnType<typeof buildTimeline>['notes'] = [];
  try {
    notes = buildTimeline(state, 'scene', sceneId).notes;
  } catch {
    // It can't be played, so there is nothing to draw. Playing it says why.
  }
  return instruments.map((instrument) => ({
    instrument,
    notes: notes
      .filter((n) => n.instrument.trim().toLowerCase() === instrument)
      .slice(0, MAX_NOTES)
      .map((n) => [n.start, n.end - n.start, n.pitch])
  }));
}
