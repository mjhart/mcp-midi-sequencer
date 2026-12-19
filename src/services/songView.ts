import { FullState, Scene } from '../types.js';
import { TargetType, ticksPerBar } from './timeline.js';

const MAX_SECTIONS = 500;

export interface SongSection {
  name: string;
  start: number; // ticks from the start of the song
  length: number;
  key?: string;
  chords: { start: number; symbol: string }[];
}

/** The structure of what is playing, for showing to a person rather than playing back. */
export interface SongView {
  targetType: TargetType;
  targetId: string;
  title: string;
  loop: boolean;
  length: number;
  ticksPerBar: number;
  beatsPerBar: number;
  instruments: string[];
  sections: SongSection[];
}

export function buildSongView(state: FullState, targetType: TargetType, targetId: string, loop: boolean): SongView {
  const sections: SongSection[] = [];
  const instruments = new Set<string>();
  let length = 0;
  let title = '';

  const add = (type: 'loop' | 'scene', id: string, repetitions: number) => {
    const scene: Scene | undefined = type === 'scene' ? state.scenes.find((s) => s.sceneId === id) : undefined;
    const loopIds = scene ? scene.loopIds : [id];
    const loops = state.loops.filter((l) => loopIds.includes(l.loopId));
    for (const l of loops) instruments.add(l.instrument.trim().toLowerCase());
    const sectionLength = Math.max(0, ...loops.map((l) => l.length));
    const name = scene ? scene.name || 'Untitled scene' : `${loops[0]?.instrument ?? 'Untitled'} loop`;
    title = name;
    for (let i = 0; i < repetitions; i++) {
      if (sections.length < MAX_SECTIONS) {
        sections.push({
          name,
          start: length,
          length: sectionLength,
          ...(scene?.key && { key: scene.key }),
          chords: (scene?.chords ?? [])
            .filter((c) => c.startTime >= 0 && c.startTime < sectionLength)
            .map((c) => ({ start: length + c.startTime, symbol: c.symbol }))
            .sort((a, b) => a.start - b.start)
        });
      }
      length += sectionLength;
    }
  };

  if (targetType === 'arrangement') {
    const arrangement = state.arrangements.find((a) => a.arrangementId === targetId);
    for (const step of arrangement?.steps ?? []) add(step.targetType, step.targetId, step.repetitions);
    title = arrangement?.name || 'Untitled arrangement';
  } else {
    add(targetType, targetId, 1);
  }

  return {
    targetType,
    targetId,
    title,
    loop,
    length,
    ticksPerBar: ticksPerBar(state.timeSignature),
    beatsPerBar: state.timeSignature.numerator,
    instruments: [...instruments],
    sections
  };
}
