import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClockedPlayer } from './ClockedPlayer.js';
import { DawClock } from './DawClock.js';
import { applySwing, buildTimeline, parsePitch, removeSwing, TargetType } from './timeline.js';
import { buildSongView } from './songView.js';
import { MusicSequencerService } from './MusicSequencerService.js';
import { SavedSong, SongFile } from './SongFile.js';

const CLOCK_MS = 20; // 125 bpm

type Note = [pitch: number, startTime: number, duration: number];

/** Drives the player with a fake clock and records what it sends, in ticks since the rig was made. */
function makeRig(t: { after: (fn: () => void) => void }, swing = 0) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let time = 0;
  const log: string[] = [];
  const service = new MusicSequencerService();
  const daw = new DawClock(() => time);
  const player = new ClockedPlayer(
    ([status, pitch]) => {
      if (status === 0xf8) return;
      if (status >= 0xf0) {
        log.push(`${Math.round(time / (CLOCK_MS / 4))} ${status === 0xfa ? 'start' : 'stop'}`);
        return;
      }
      const kind = (status & 0xf0) === 0x90 ? 'on' : 'off';
      log.push(`${Math.round(time / (CLOCK_MS / 4))} ${kind} ${pitch} ch${(status & 0x0f) + 1}`);
    },
    () => 60_000 / (CLOCK_MS * 24),
    () => swing,
    daw
  );
  const advance = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      time++;
      mock.timers.tick(1);
    }
  };
  return {
    service,
    player,
    daw,
    /** Clocks from the DAW, with the sequencer's own clock running at the same time as it really does. */
    dawClocks: (count: number) => {
      for (let i = 0; i < count; i++) {
        daw.receive([0xf8]);
        player.tick();
        advance(CLOCK_MS);
      }
    },
    wait: advance,
    log,
    loop: (notes: Note[], length = 384, instrument = 'piano') =>
      service.createLoop({
        instrument,
        length,
        notes: notes.map(([pitch, startTime, duration]) => ({ pitch, startTime, duration, velocity: 100 }))
      }).loopId,
    play: (targetType: TargetType, targetId: string, loop: boolean) =>
      player.cue({
        targetType,
        targetId,
        loop,
        ticksPerBar: 384,
        timeline: buildTimeline(service.getFullState(), targetType, targetId)
      }),
    clocks: (count: number) => {
      for (let i = 0; i < count; i++) {
        player.tick();
        advance(CLOCK_MS);
      }
    }
  };
}

test('waits to be started, then loops in time', (t) => {
  const rig = makeRig(t);
  const id = rig.loop([[60, 0, 48], [64, 96, 48]], 192);
  assert.equal(rig.player.start().status, 'stopped');
  assert.equal(rig.play('loop', id, true).status, 'ready');
  rig.clocks(10);
  assert.deepEqual(rig.log, []);
  rig.player.start();
  rig.clocks(60);
  assert.equal(rig.player.getStatus().status, 'playing');
  assert.equal(rig.player.getStatus().bpm, 125);
  assert.deepEqual(rig.log, [
    '40 start', '40 on 60 ch1', '88 off 60 ch1', '136 on 64 ch1', '184 off 64 ch1', '232 on 60 ch1'
  ]);
});

test('stopping releases notes, and starting again plays from the top', (t) => {
  const rig = makeRig(t);
  rig.play('loop', rig.loop([[60, 0, 96], [64, 96, 48]]), true);
  rig.player.start();
  rig.clocks(12);
  assert.equal(rig.player.stop().status, 'ready');
  rig.clocks(12);
  rig.player.start();
  rig.clocks(1);
  assert.deepEqual(rig.log, ['0 start', '0 on 60 ch1', '48 off 60 ch1', '48 stop', '96 start', '96 on 60 ch1']);
});

test('places notes that fall between clocks', (t) => {
  const rig = makeRig(t);
  rig.play('loop', rig.loop([[60, 2, 5], [62, 9, 10]]), false);
  rig.player.start();
  rig.clocks(10);
  assert.deepEqual(rig.log, ['0 start', '2 on 60 ch1', '7 off 60 ch1', '9 on 62 ch1', '19 off 62 ch1']);
});

test('a new target takes over at the next bar', (t) => {
  const rig = makeRig(t);
  const first = rig.loop([[60, 0, 384]]);
  const second = rig.loop([[72, 0, 48]]);
  rig.play('loop', first, true);
  rig.player.start();
  rig.clocks(30);
  assert.equal(rig.play('loop', second, true).status, 'waiting_for_next_bar');
  rig.clocks(67);
  assert.deepEqual(rig.log, ['0 start', '0 on 60 ch1', '384 off 60 ch1', '384 on 72 ch1']);
});

test('an arrangement repeats its steps, fills scenes and finishes', (t) => {
  const rig = makeRig(t);
  const bass = rig.loop([[36, 0, 24]], 96, 'bass');
  const lead = rig.loop([[72, 0, 24]], 192, 'lead');
  const { sceneId } = rig.service.createScene({ name: 'A', loopIds: [bass, lead] });
  const { arrangementId } = rig.service.createArrangement({
    name: 'Song',
    steps: [
      { targetType: 'scene', targetId: sceneId, repetitions: 1 },
      { targetType: 'loop', targetId: bass, repetitions: 2 }
    ]
  });
  rig.play('arrangement', arrangementId, false);
  rig.player.start();
  rig.clocks(150);
  assert.deepEqual(rig.log.filter((line) => line.includes(' on ')), [
    '0 on 36 ch1', '0 on 72 ch2', '96 on 36 ch1', '192 on 36 ch1', '288 on 36 ch1'
  ]);
  assert.equal(rig.log.filter((line) => line.includes(' off ')).length, 5);
  assert.equal(rig.player.getStatus().status, 'ready'); // stopped by itself, so anything following stops too
  assert.equal(rig.log.at(-1), '384 stop');
});

test('swing delays off-beat eighths', (t) => {
  const rig = makeRig(t, 1);
  rig.play('loop', rig.loop([[60, 0, 24], [62, 48, 24], [64, 96, 24]]), false);
  rig.player.start();
  rig.clocks(40);
  assert.deepEqual(rig.log.filter((line) => line.includes(' on ')), ['0 on 60 ch1', '64 on 62 ch1', '96 on 64 ch1']);
  for (let tick = 0; tick < 200; tick += 0.5) {
    assert.ok(Math.abs(removeSwing(applySwing(tick, 0.7), 0.7) - tick) < 1e-9);
  }
});

test('back-to-back and overlapping notes of one pitch never stick', (t) => {
  const rig = makeRig(t);
  rig.play('loop', rig.loop([[60, 0, 96], [60, 48, 96], [60, 144, 48]], 192), true);
  rig.player.start();
  rig.clocks(49);
  rig.player.stop();
  let sounding = 0;
  for (const line of rig.log.filter((l) => l.includes(' ch'))) {
    sounding += line.includes(' on ') ? 1 : -1;
    assert.ok(sounding === 0 || sounding === 1, rig.log.join('\n'));
  }
  assert.equal(sounding, 0);
});

test('muting one part silences it at once and leaves the rest', (t) => {
  const rig = makeRig(t);
  const piano = rig.loop([[60, 0, 384]], 384, 'Piano');
  const bass = rig.loop([[36, 0, 48], [36, 96, 48]], 384, 'bass');
  const { sceneId } = rig.service.createScene({ name: 'A', loopIds: [piano, bass] });
  rig.play('scene', sceneId, true);
  rig.player.start();
  rig.clocks(12);
  rig.player.setMuted('piano', true);
  rig.clocks(97);
  assert.deepEqual(rig.log, [
    '0 start', '0 on 60 ch1', '0 on 36 ch2', '48 off 60 ch1', '48 off 36 ch2', '96 on 36 ch2', '144 off 36 ch2',
    '384 on 36 ch2', '432 off 36 ch2'
  ]);
  rig.player.setMuted('piano', false);
  assert.equal(rig.player.getStatus().channels[0].muted, false);
});

test('describes the song and reports the position within it', (t) => {
  const rig = makeRig(t);
  const id = rig.loop([[60, 0, 48]]);
  const a = rig.service.createScene({ name: 'A', loopIds: [id], key: 'C minor', chords: [{ startTime: 192, symbol: 'G7' }, { startTime: 0, symbol: 'Cm' }] });
  const { arrangementId } = rig.service.createArrangement({ name: 'Song', steps: [{ targetType: 'scene', targetId: a.sceneId, repetitions: 2 }] });
  const view = buildSongView(rig.service.getFullState(), 'arrangement', arrangementId, true);
  assert.deepEqual(view.sections.map((s) => [s.name, s.start, s.key, s.chords.map((c) => `${c.start} ${c.symbol}`)]), [
    ['A', 0, 'C minor', ['0 Cm', '192 G7']], ['A', 384, 'C minor', ['384 Cm', '576 G7']]
  ]);
  const kinds: string[] = [];
  rig.player.onUpdate = (kind) => kinds.push(kind);
  rig.play('arrangement', arrangementId, true);
  rig.player.start();
  rig.clocks(200); // 800 ticks into a 768-tick song
  assert.deepEqual([rig.player.getJamPosition().tick, rig.player.getJamPosition().running], [32, true]);
  assert.equal(kinds.filter((k) => k === 'position').length, 34);
});

test('a saved song comes back the same, and a damaged file is kept', (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'song-file-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = path.join(folder, 'data', 'song.json');
  const service = new MusicSequencerService();
  const { loopId } = service.createLoop({ instrument: 'Bass', length: 96, notes: [{ pitch: 'C2', velocity: 90, startTime: 0, duration: 48 }] });
  const { sceneId } = service.createScene({ name: 'A', loopIds: [loopId], key: 'C minor', chords: [{ startTime: 0, symbol: 'Cm' }] });
  service.createArrangement({ name: 'Song', steps: [{ targetType: 'scene', targetId: sceneId, repetitions: 2 }] });
  const song: SavedSong = { version: 1, ...service.getFullState(), instruments: ['piano', 'bass'], muted: ['piano'], ready: { targetType: 'scene', targetId: sceneId, loop: true } };
  const songFile = new SongFile(file, () => song);
  assert.equal(songFile.load(), null);
  songFile.saveNow();
  const loaded = new SongFile(file, () => song).load()!;
  assert.deepEqual(loaded, song);
  const restored = new MusicSequencerService();
  restored.restore(loaded);
  assert.deepEqual(restored.getFullState(), service.getFullState());
  const player = new ClockedPlayer(() => {}, () => 120);
  player.restore(loaded.instruments, loaded.muted);
  assert.deepEqual(player.getStatus().channels, [{ instrument: 'piano', channel: 1, muted: true }, { instrument: 'bass', channel: 2, muted: false }]);

  writeFileSync(file, '{"version": 1, "loops"');
  t.mock.method(console, 'error', () => {});
  assert.equal(new SongFile(file, () => song).load(), null);
  assert.ok(readdirSync(path.dirname(file)).some((name) => name.includes('unreadable')));
});

test('parses pitches and rejects bad ones', () => {
  assert.deepEqual(['C4', 'F#3', 'Bb2', 'C-1', '60', 127].map(parsePitch), [60, 54, 46, 0, 60, 127]);
  for (const bad of ['H4', 'kick', '', 128, -1, 60.5]) assert.throws(() => parsePitch(bad), /Invalid pitch/);
});

test('rejects arrangements that cannot be played', () => {
  const service = new MusicSequencerService();
  const { loopId } = service.createLoop({ instrument: 'p', length: 96, notes: [{ pitch: 60, velocity: 1, startTime: 0, duration: 1 }] });
  for (const repetitions of [0, 1.5, 1e9]) {
    const { arrangementId } = service.createArrangement({ name: 'x', steps: [{ targetType: 'loop', targetId: loopId, repetitions }] });
    assert.throws(() => buildTimeline(service.getFullState(), 'arrangement', arrangementId), /repetitions/);
  }
});

test('keeps channels steady, and gives a freed one to the next new instrument', () => {
  const player = new ClockedPlayer(() => {}, () => 120);
  for (const name of ['piano', 'synth bass', 'drums', 'Piano ']) player.reserveChannel(name);
  assert.deepEqual([player.getChannel('PIANO'), player.getChannel('drums'), player.getChannel('pad')], [1, 3, null]);
  player.releaseChannel('synth bass');
  assert.deepEqual(player.getInstruments(), ['piano', '', 'drums']);
  const restored = new ClockedPlayer(() => {}, () => 120);
  restored.restore(player.getInstruments(), []);
  assert.equal(restored.getChannel('drums'), 3);
  restored.reserveChannel('pad');
  assert.deepEqual(restored.getInstruments(), ['piano', 'pad', 'drums']);
  for (let i = 0; i < 13; i++) restored.reserveChannel(`part ${i}`);
  assert.throws(() => restored.reserveChannel('one more'), /Reuse one of these names/);
});

test('moving an instrument to another channel ends its notes and takes the rest with it', (t) => {
  const rig = makeRig(t);
  const id = rig.loop([[60, 0, 96], [62, 96, 48]], 384, 'Drums');
  rig.play('loop', id, false);
  rig.player.start();
  rig.clocks(12);
  rig.player.setChannel('drums', 10);
  rig.clocks(40);
  assert.deepEqual(rig.log.slice(0, 5), ['0 start', '0 on 60 ch1', '48 off 60 ch1', '96 on 62 ch10', '144 off 62 ch10']);
  rig.player.reserveChannel('bass');
  assert.throws(() => rig.player.setChannel('bass', 10), /already belongs to "drums"/);
  assert.equal(rig.player.getChannel('bass'), 1);
});

test('follows the DAW: its start, position and stop, sending only notes', (t) => {
  const rig = makeRig(t);
  rig.player.setClock('daw');
  rig.play('loop', rig.loop([[60, 0, 48], [64, 96, 48], [67, 288, 48]]), true);
  assert.equal(rig.player.start().status, 'waiting_for_daw');
  rig.clocks(30);
  assert.deepEqual(rig.log, []);
  rig.daw.receive([0xfa]);
  rig.dawClocks(30);
  assert.deepEqual([rig.player.getStatus().status, rig.player.getStatus().bpm], ['playing', 125]);
  rig.daw.receive([0xfc]);
  assert.equal(rig.player.getStatus().status, 'waiting_for_daw');
  assert.deepEqual(rig.log, ['120 on 60 ch1', '168 off 60 ch1', '216 on 64 ch1', '240 off 64 ch1']);
  rig.log.length = 0;
  rig.daw.receive([0xf2, 28, 0]); // 28 sixteenths is beat 7, which is beat 3 of the loop's second time round
  rig.daw.receive([0xfb]);
  assert.equal(rig.player.getJamPosition().tick, 288);
  rig.dawClocks(1);
  assert.deepEqual(rig.log, ['240 on 67 ch1']);
});

test('stops by itself when following, and joins a DAW that is playing at its next bar', (t) => {
  const rig = makeRig(t);
  rig.player.setClock('daw');
  rig.play('loop', rig.loop([[60, 0, 48]]), true);
  rig.daw.receive([0xfa]);
  rig.dawClocks(10);
  assert.equal(rig.player.stop().status, 'ready');
  assert.deepEqual(rig.log, ['0 on 60 ch1', '40 off 60 ch1']);
  assert.equal(rig.player.getJamPosition().tick, 0);
  rig.dawClocks(10);
  assert.equal(rig.player.start().status, 'waiting_for_next_bar');
  rig.dawClocks(90);
  assert.deepEqual(rig.log.slice(2), ['384 on 60 ch1', '432 off 60 ch1']);
});

test('a DAW that vanishes stops the notes, but one that just started does not', (t) => {
  const rig = makeRig(t);
  rig.player.setClock('daw');
  rig.play('loop', rig.loop([[60, 0, 384]]), true);
  rig.wait(5000);
  rig.daw.receive([0xfa]);
  rig.daw.check();
  rig.dawClocks(5);
  rig.daw.check();
  assert.equal(rig.player.getStatus().status, 'playing');
  rig.wait(1100);
  rig.daw.check();
  assert.equal(rig.player.getStatus().status, 'waiting_for_daw');
  assert.match(rig.log.at(-1)!, /off 60/);
});

test('a recording plays on its own clock if the DAW is stopped, and with the DAW if not', (t) => {
  const rig = makeRig(t);
  rig.player.setClock('daw');
  const id = rig.loop([[60, 0, 48]]);
  rig.play('loop', id, false);
  rig.player.startRecording();
  rig.clocks(20);
  rig.daw.receive([0xfa]); // pressing play meanwhile doesn't disturb it
  rig.dawClocks(80);
  assert.deepEqual(rig.log, ['0 on 60 ch1', '48 off 60 ch1']);
  assert.equal(rig.player.getStatus().status, 'ready');
  rig.player.startRecording();
  assert.equal(rig.player.getStatus().status, 'waiting_for_next_bar');
  rig.dawClocks(20);
  assert.deepEqual(rig.log.slice(2), ['464 on 60 ch1']);
});

test('ignores the DAW while leading, and tells it to stop before following it', (t) => {
  const rig = makeRig(t);
  rig.play('loop', rig.loop([[60, 0, 48]]), true);
  rig.daw.receive([0xfa]);
  rig.dawClocks(5);
  assert.deepEqual(rig.log, []);
  rig.player.start();
  rig.daw.receive([0xfc]);
  rig.clocks(2);
  rig.player.setClock('daw');
  rig.clocks(5);
  assert.deepEqual(rig.log, ['20 start', '20 on 60 ch1', '28 off 60 ch1', '28 stop']);
});

test('reads a steady tempo through jitter', () => {
  let time = 0;
  const daw = new DawClock(() => time + (Math.round(time * 7) % 3) - 1);
  for (let i = 0; i < 100; i++, time += 2500 / 92) daw.receive([0xf8]);
  assert.equal(daw.steadyBpm(), 92);
  assert.ok(Math.abs(daw.bpm()! - 92) < 0.5);
});
