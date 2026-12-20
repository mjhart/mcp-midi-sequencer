import { Arrangement, FullState, Loop, Scene } from './types.js';
import { PlaybackStatus } from './services/ClockedPlayer.js';
import { ticksPerBar } from './services/timeline.js';

/** Everything about a loop but its notes, which can run to thousands of words. */
export interface LoopSummary {
  loopId: string;
  instrument: string;
  channel: number | null;
  length: number;
  noteCount: number;
}

type Named = Pick<FullState, 'scenes' | 'arrangements'> & { loops: Pick<Loop, 'loopId' | 'instrument' | 'length'>[] };

export function summarizeLoop(loop: Loop, channelOf: (instrument: string) => number | null): LoopSummary {
  const { loopId, instrument, length, notes } = loop;
  return { loopId, instrument, channel: channelOf(instrument), length, noteCount: notes.length };
}

const bars = (ticks: number, perBar: number) => {
  const count = Math.round((ticks / perBar) * 100) / 100;
  return `${ticks} ticks (${count} ${count === 1 ? 'bar' : 'bars'})`;
};

export function loopLine(loop: LoopSummary, perBar: number): string {
  const channel = loop.channel === null ? 'no MIDI channel until it is played' : `MIDI channel ${loop.channel}`;
  return `loop ${loop.loopId}: ${loop.instrument}, ${channel}, ${bars(loop.length, perBar)}, ${loop.noteCount} notes`;
}

export function sceneLine(scene: Scene, state: Named, perBar: number): string {
  const loops = scene.loopIds.map((id) => state.loops.find((l) => l.loopId === id));
  const length = Math.max(0, ...loops.map((l) => l?.length ?? 0));
  const parts = scene.loopIds.map((id, i) => `${loops[i]?.instrument ?? 'missing'} ${id}`);
  return [
    `scene ${scene.sceneId}: "${scene.name ?? ''}", ${bars(length, perBar)}${scene.key ? `, ${scene.key}` : ''}`,
    `  loops: ${parts.join(', ') || 'none'}`,
    ...(scene.chords?.length ? [`  chords, as tick symbol: ${scene.chords.map((c) => `${c.startTime} ${c.symbol}`).join(', ')}`] : [])
  ].join('\n');
}

const nameOf = (type: string, id: string, state: Named) => {
  if (type === 'loop') return state.loops.find((l) => l.loopId === id)?.instrument ?? 'missing';
  const name = type === 'scene' ? state.scenes.find((s) => s.sceneId === id)?.name : state.arrangements.find((a) => a.arrangementId === id)?.name;
  return `"${name ?? ''}"`;
};

export function arrangementLine(arrangement: Arrangement, state: Named): string {
  const steps = arrangement.steps.map((s) => `${s.targetType} ${nameOf(s.targetType, s.targetId, state)} ${s.targetId} x${s.repetitions}`);
  return `arrangement ${arrangement.arrangementId}: "${arrangement.name ?? ''}"\n  steps: ${steps.join(', ') || 'none'}`;
}

export function playbackText(playback: PlaybackStatus, state: Named): string {
  const { status, targetType, targetId, loop, bpm, channels, clock } = playback;
  const what = targetType && targetId ? ` ${targetType} ${nameOf(targetType, targetId, state)} ${targetId}${loop ? ', looping' : ', once'}` : '';
  const label = status === 'ready' ? 'stopped, ready to play' : status === 'waiting_for_daw' ? 'waiting for the user to press play in their DAW,' : status.replace(/_/g, ' ');
  const list = channels.map((c) => `${c.channel} ${c.instrument}${c.muted ? ' (muted)' : ''}`);
  return `Playback: ${label}${what}, ${bpm} BPM${clock === 'daw' ? "\nFollowing the DAW's clock, so its tempo and transport are in charge" : ''}\nMIDI channels the sequencer sends on (only the user knows what their DAW has on each): ${list.join(', ') || 'none in use'}`;
}

export function stateText(state: Omit<FullState, 'loops'> & { loops: LoopSummary[]; playback: PlaybackStatus }): string {
  const { timeSignature, swing, loops, scenes, arrangements } = state;
  const perBar = ticksPerBar(timeSignature);
  const used = new Set([
    ...scenes.flatMap((s) => s.loopIds),
    ...arrangements.flatMap((a) => a.steps.filter((s) => s.targetType === 'loop').map((s) => s.targetId))
  ]);
  const section = (title: string, lines: string[]) => ['', `${title}: ${lines.length || 'none'}`, ...lines];
  return [
    playbackText(state.playback, state),
    `Time signature ${timeSignature.numerator}/${timeSignature.denominator}, swing ${swing.swingAmount}`,
    ...section('Arrangements', arrangements.map((a) => arrangementLine(a, state))),
    ...section('Scenes', scenes.map((s) => sceneLine(s, state, perBar))),
    ...section('Loops, without their notes (see get_loop)', loops.map((l) => `${loopLine(l, perBar)}${used.has(l.loopId) ? '' : ', unused'}`))
  ].join('\n');
}
