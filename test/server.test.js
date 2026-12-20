import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const freePort = () => new Promise((resolve) => {
  const probe = createServer().listen(0, () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

/** Runs the real server with its own song file and no MIDI. Calls return only the text, as some clients show nothing else. */
async function startServer(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'mcp-sequencer-test-'));
  const port = await freePort();
  const songFile = path.join(folder, 'song.json');
  const server = spawn(process.execPath, ['dist/index.js'], {
    env: { ...process.env, PORT: String(port), SONG_FILE: songFile, MIDI_PORT_NAME: 'off' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const exited = new Promise((resolve) => server.once('exit', resolve));
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => {
    await client.close();
    server.kill();
    await exited;
    rmSync(folder, { recursive: true });
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (data) => String(data).includes('is open') && resolve());
    exited.then(() => reject(new Error('The server stopped')));
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`)));
  const call = async (name, args = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: args });
    const text = content.map((c) => c.text).join('\n');
    if (isError) throw new Error(text);
    return text;
  };
  return { call, client, songFile };
}

const idIn = (text) => /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(text)[0];
const note = { pitch: 'C4', velocity: 90, startTime: 0, duration: 96 };

test('a song can be built and played from the text of each reply alone', async (t) => {
  const { call } = await startServer(t);
  const piano = await call('create_loop', { instrument: 'piano', length: 384, notes: [note] });
  assert.match(piano, /piano, MIDI channel 1, 384 ticks \(1 bar\), 1 notes/);
  const bass = await call('create_loop', { instrument: 'synth bass', length: 768, notes: [{ ...note, pitch: 36 }] });
  assert.match(bass, /MIDI channel 2/);
  assert.match(await call('create_loop', { instrument: 'Synth Bass', length: 384, notes: [note] }), /MIDI channel 2/);

  const scene = await call('create_scene', { name: 'Verse', loopIds: [idIn(piano), idIn(bass)], key: 'C minor', chords: [{ startTime: 0, symbol: 'Cm' }] });
  const arrangement = await call('create_arrangement', { name: 'Song', steps: [{ targetType: 'scene', targetId: idIn(scene), repetitions: 2 }] });
  assert.match(await call('play', { targetType: 'arrangement', targetId: idIn(arrangement) }), /Playback: playing arrangement "Song"/);
  assert.match(await call('stop'), /stopped, ready to play/);
  assert.match(await call('set_tempo', { bpm: 97 }), /97 BPM/);

  const state = await call('get_full_state');
  for (const made of [piano, bass, scene, arrangement]) assert.ok(state.includes(idIn(made)), state);
  assert.match(state, /97 BPM\nMIDI channels .*: 1 piano, 2 synth bass\n/);
  assert.match(state, /"Verse", 768 ticks \(2 bars\), C minor/);
  assert.match(state, /0 Cm/);
  assert.doesNotMatch(state, /velocity/);
  assert.match(await call('get_loop', { loopId: idIn(piano) }), /"pitch":"C4","velocity":90,"startTime":0,"duration":96/);
});

test('loops in use are kept, and deleting the last one frees its channel', async (t) => {
  const { call, songFile } = await startServer(t);
  const piano = idIn(await call('create_loop', { instrument: 'piano', length: 384, notes: [note] }));
  const bass = idIn(await call('create_loop', { instrument: 'bass', length: 384, notes: [note] }));
  const scene = idIn(await call('create_scene', { name: 'A', loopIds: [piano] }));
  await assert.rejects(call('delete_loop', { loopId: piano }), /still used by scene "A"/);
  await call('play', { targetType: 'loop', targetId: bass });
  await assert.rejects(call('delete_loop', { loopId: bass }), /Stop it first/);
  await call('stop');
  await call('delete_loop', { loopId: bass });
  await assert.rejects(call('get_loop', { loopId: bass }), /does not exist/);
  const state = await call('get_full_state');
  assert.match(state, /Playback: stopped, 120 BPM\nMIDI channels .*: 1 piano\n/);
  assert.ok(state.includes(scene));
  assert.match(await call('create_loop', { instrument: 'pad', length: 384, notes: [note] }), /MIDI channel 2/);
  await new Promise((resolve) => setTimeout(resolve, 600)); // saves are held back briefly
  assert.deepEqual(JSON.parse(readFileSync(songFile, 'utf8')).instruments, ['piano', 'pad']);
});

test('agents are told that the user sets up the instruments, and can match their channels', async (t) => {
  const { call, client } = await startServer(t);
  assert.match(client.getInstructions(), /user is responsible for setting up an instrument/);
  const { tools } = await client.listTools();
  for (const name of ['play', 'listen', 'listen_audio']) assert.match(tools.find((tool) => tool.name === name).description, /wait for their answer/);
  assert.match(client.getInstructions(), /If you can hear audio, use listen_audio/);
  assert.match(tools.find((tool) => tool.name === 'listen').description, /^If you can hear audio, prefer listen_audio/);
  await call('create_loop', { instrument: 'drums', length: 384, notes: [note] });
  assert.match(await call('set_channel', { instrument: 'drums', channel: 10 }), /MIDI channel 10/);
  assert.match(await call('get_full_state'), /: 10 drums\n/);
  await assert.rejects(call('set_channel', { instrument: 'pad', channel: 10 }), /already belongs to "drums"/);
});

test('listen explains a solo it cannot play', async (t) => {
  const { call } = await startServer(t);
  const piano = idIn(await call('create_loop', { instrument: 'piano', length: 384, notes: [note] }));
  for (const tool of ['listen', 'listen_audio']) {
    await assert.rejects(call(tool, { targetType: 'loop', targetId: piano, solo: [3] }), /channel 3\. It uses: 1 piano/);
  }
  await assert.rejects(call('listen', { targetType: 'loop', targetId: piano, solo: [] }));
});

test('switching the clock source is remembered, and the tempo is then the DAW\'s', async (t) => {
  const { call, songFile } = await startServer(t);
  const loop = idIn(await call('create_loop', { instrument: 'piano', length: 384, notes: [note] }));
  assert.match(await call('set_clock_source', { source: 'daw' }), /Following the DAW's clock/);
  await assert.rejects(call('set_tempo', { bpm: 90 }), /change the tempo in the DAW/);
  assert.match(await call('play', { targetType: 'loop', targetId: loop }), /waiting for the user to press play in their DAW/);
  await new Promise((resolve) => setTimeout(resolve, 600)); // saves are held back briefly
  assert.equal(JSON.parse(readFileSync(songFile, 'utf8')).clock, 'daw');
  assert.doesNotMatch(await call('set_clock_source', { source: 'sequencer' }), /Following/);
  assert.match(await call('play', { targetType: 'loop', targetId: loop }), /Playback: playing/);
});
