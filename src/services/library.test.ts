import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLibrary } from './library.js';
import { MusicSequencerService } from './MusicSequencerService.js';

test('lists what each scene and arrangement includes', () => {
  const service = new MusicSequencerService();
  const loop = (instrument: string, length: number, pitch: string) =>
    service.createLoop({ instrument, length, notes: [{ pitch, velocity: 90, startTime: 0, duration: 96 }] }).loopId;
  const piano = loop('Piano', 768, 'C4');
  const verse = service.createScene({ name: 'Verse', loopIds: [piano, loop('bass', 384, 'C2')], key: 'C minor', chords: [{ startTime: 384, symbol: 'G7' }, { startTime: 0, symbol: 'Cm' }] });
  const empty = service.createScene({ name: 'Empty', loopIds: [] });
  const song = service.createArrangement({
    name: 'Song', steps: [{ targetType: 'scene', targetId: verse.sceneId, repetitions: 2 }, { targetType: 'loop', targetId: piano, repetitions: 1 }]
  });
  assert.deepEqual(buildLibrary(service.getFullState()), [
    {
      targetType: 'arrangement', targetId: song.arrangementId, name: 'Song', length: 2304, bars: 6, instruments: ['piano', 'bass'],
      steps: [{ name: 'Verse', repetitions: 2 }, { name: 'Piano loop', repetitions: 1 }]
    },
    {
      targetType: 'scene', targetId: verse.sceneId, name: 'Verse', length: 768, bars: 2, instruments: ['piano', 'bass'], key: 'C minor', chords: ['Cm', 'G7'],
      // The shorter loop repeats to fill the scene.
      parts: [{ instrument: 'piano', notes: [[0, 96, 60]] }, { instrument: 'bass', notes: [[0, 96, 36], [384, 96, 36]] }]
    },
    { targetType: 'scene', targetId: empty.sceneId, name: 'Empty', length: 0, bars: 0, instruments: [], chords: [], parts: [] }
  ]);
});
