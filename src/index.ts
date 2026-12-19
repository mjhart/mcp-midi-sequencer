import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MusicSequencerService } from "./services/MusicSequencerService.js";
import { Clock } from "./services/Clock.js";
import { ClockedPlayer } from "./services/ClockedPlayer.js";
import { MidiPort } from "./services/MidiPort.js";
import { TargetType, buildTimeline, ticksPerBar } from "./services/timeline.js";
import { buildSongView } from "./services/songView.js";
import { Listener, PositionPoint } from "./listen/listen.js";
import { SavedSong, SongFile } from "./services/SongFile.js";
import { z } from "zod";
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// Shared across requests: each request gets its own MCP server, but they all use the same state.
const musicSequencer = new MusicSequencerService();
const MIDI_PORT_NAME = process.env.MIDI_PORT_NAME || "MCP Sequencer";
const midiPort = new MidiPort();
const player = new ClockedPlayer(
  (message) => midiPort.send(message),
  () => musicSequencer.getFullState().tempo.bpm,
  () => musicSequencer.getFullState().swing.swingAmount
);
const clock = new Clock(() => musicSequencer.getFullState().tempo.bpm, () => player.tick());
const getState = () => ({ ...musicSequencer.getFullState(), playback: player.getStatus() });

// Recent song positions, so a recording can be lined up with the notes that were sent.
const positions: PositionPoint[] = [];
const listener = new Listener(player, () => positions, () => broadcast('song', getSong()));

const buildRequest = (targetType: TargetType, targetId: string, loop: boolean) => {
  const state = musicSequencer.getFullState();
  return {
    targetType,
    targetId,
    loop,
    ticksPerBar: ticksPerBar(state.timeSignature),
    timeline: buildTimeline(state, targetType, targetId),
    view: buildSongView(state, targetType, targetId, loop)
  };
};

const checkCanPlay = () => {
  if (!midiPort.isOpen) throw new Error("The MIDI port is not open; see the server log");
  if (listener.isPlaying()) throw new Error("Claude is recording. Wait for it to finish, or stop it first");
};

/** Gets something ready, or switches to it at the next bar if the sequencer is already playing. */
const cue = (targetType: TargetType, targetId: string, loop = targetType !== 'arrangement') => {
  checkCanPlay();
  return player.cue(buildRequest(targetType, targetId, loop));
};

const setTempo = (bpm: number) => {
  // A recording is timed in advance, so its tempo can't move.
  if (listener.isPlaying()) throw new Error("Claude is recording. Change the tempo once it has finished");
  const tempo = musicSequencer.setTempo({ bpm });
  player.onUpdate('song');
  return tempo;
};

const stop = () => {
  listener.cancel();
  return player.stop();
};

// Ableton's own lower limit, and as fast as is ever useful.
const [MIN_BPM, MAX_BPM] = [20, 400];

const getServer = () => {
  // Create the server with a name and version
  const server = new McpServer({
    name: "MidiSequencer",
    version: "1.0.0"
  });

  // Zod schemas for createLoop
  const NoteSchema = z.object({
    pitch: z.union([z.number(), z.string()]),
    velocity: z.number().int().min(0).max(127),
    startTime: z.number(),
    duration: z.number()
  });

  const CreateLoopParamsSchema = z.object({
    instrument: z.string(),
    length: z.number(),
    notes: z.array(NoteSchema)
  });

  const LoopSchema = z.object({
    loopId: z.string(),
    instrument: z.string(),
    length: z.number(),
    notes: z.array(NoteSchema)
  });

  // Scene schemas
  const ChordsSchema = z.array(z.object({
    startTime: z.number().min(0),
    symbol: z.string().max(20)
  })).optional().describe("The chord changes, shown on the jam-along web page. startTime is in ticks from the start of the scene; symbol is a chord name such as Abmaj7, G7sus4 or C/E. Always include these when the scene has harmony.");
  const KeySchema = z.string().max(30).optional().describe("The key, such as \"C minor\" or \"D dorian\".");

  const CreateSceneParamsSchema = z.object({
    name: z.string(),
    loopIds: z.array(z.string()),
    chords: ChordsSchema,
    key: KeySchema
  });

  const SceneSchema = z.object({
    sceneId: z.string(),
    name: z.string(),
    loopIds: z.array(z.string()),
    chords: ChordsSchema,
    key: KeySchema
  });

  const UpdateSceneParamsSchema = z.object({
    sceneId: z.string(),
    name: z.string().optional(),
    loopIds: z.array(z.string()).optional(),
    chords: ChordsSchema,
    key: KeySchema
  });

  // Arrangement schemas
  const ArrangementStepSchema = z.object({
    stepId: z.string(),
    targetType: z.enum(['scene', 'loop']),
    targetId: z.string(),
    repetitions: z.number()
  });

  const CreateArrangementParamsSchema = z.object({
    name: z.string(),
    steps: z.array(z.object({
      targetType: z.enum(['scene', 'loop']),
      targetId: z.string(),
      repetitions: z.number()
    }))
  });

  const ArrangementSchema = z.object({
    arrangementId: z.string(),
    name: z.string(),
    steps: z.array(ArrangementStepSchema)
  });

  const UpdateArrangementParamsSchema = z.object({
    arrangementId: z.string(),
    name: z.string().optional(),
    steps: z.array(z.object({
      targetType: z.enum(['scene', 'loop']),
      targetId: z.string(),
      repetitions: z.number()
    })).optional()
  });

  // Global settings schemas
  const SwingSettingsSchema = z.object({
    swingAmount: z.number().min(0).max(1),
    swingSubdivision: z.enum(['8th_notes'])
  });

  const TimeSignatureSettingsSchema = z.object({
    numerator: z.number().positive(),
    denominator: z.number().positive()
  });

  const TempoSettingsSchema = z.object({
    bpm: z.number().min(MIN_BPM).max(MAX_BPM)
  });

  // Playback schemas
  const PlayParamsSchema = z.object({
    targetType: z.enum(['loop', 'scene', 'arrangement']),
    targetId: z.string(),
    loop: z.boolean().optional().describe("Repeat until stopped. Defaults to true for loops and scenes, false for arrangements.")
  });

  const PlaybackStatusSchema = z.object({
    status: z.enum(['stopped', 'ready', 'waiting_for_next_bar', 'playing']),
    targetType: z.enum(['loop', 'scene', 'arrangement']).optional(),
    targetId: z.string().optional(),
    loop: z.boolean().optional(),
    channels: z.array(z.object({ instrument: z.string(), channel: z.number(), muted: z.boolean() })),
    bpm: z.number(),
    positionInBeats: z.number()
  });

  // Full state schema
  const FullStateSchema = z.object({
    loops: z.array(LoopSchema),
    scenes: z.array(SceneSchema),
    arrangements: z.array(ArrangementSchema),
    swing: SwingSettingsSchema,
    timeSignature: TimeSignatureSettingsSchema,
    tempo: TempoSettingsSchema,
    playback: PlaybackStatusSchema
  });

  // Tool definitions
  server.registerTool(
    "create_loop",
    {
      description: "Creates a new immutable musical loop with specified notes. All notes must be within the loop's length. Times are in ticks, 96 per quarter note, so a 4/4 bar is 384. Pitch is a MIDI number or a note name, where C4 is 60. Each instrument name plays on its own MIDI channel.",
      inputSchema: CreateLoopParamsSchema.shape,
      outputSchema: LoopSchema.shape
    },
    async (params) => {
      const loop = musicSequencer.createLoop(params);
      return { content: [{ type: "text", text: "Loop created successfully" }], structuredContent: loop as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "create_scene",
    {
      description: "Creates a new scene containing a set of loops.",
      inputSchema: CreateSceneParamsSchema.shape,
      outputSchema: SceneSchema.shape
    },
    async (params) => {
      const scene = musicSequencer.createScene(params as any);
      return { content: [{ type: "text", text: "Scene created successfully" }], structuredContent: scene as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "update_scene",
    {
      description: "Updates an existing scene's name or loop collection.",
      inputSchema: UpdateSceneParamsSchema.shape,
      outputSchema: SceneSchema.shape
    },
    async (params) => {
      const scene = musicSequencer.updateScene(params as any);
      return { content: [{ type: "text", text: "Scene updated successfully" }], structuredContent: scene as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "delete_scene",
    {
      description: "Deletes a scene by its ID.",
      inputSchema: z.object({ sceneId: z.string() }).shape,
      outputSchema: z.object({ sceneId: z.string(), status: z.literal('deleted') }).shape
    },
    async (params) => {
      const result = musicSequencer.deleteScene(params.sceneId);
      return { content: [{ type: "text", text: "Scene deleted successfully" }], structuredContent: result as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "create_arrangement",
    {
      description: "Creates a new arrangement with a sequence of scenes or loops.",
      inputSchema: CreateArrangementParamsSchema.shape,
      outputSchema: ArrangementSchema.shape
    },
    async (params) => {
      const arrangement = musicSequencer.createArrangement(params as any);
      return { content: [{ type: "text", text: "Arrangement created successfully" }], structuredContent: arrangement as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "update_arrangement",
    {
      description: "Updates an existing arrangement's name or step sequence.",
      inputSchema: UpdateArrangementParamsSchema.shape,
      outputSchema: ArrangementSchema.shape
    },
    async (params) => {
      const arrangement = musicSequencer.updateArrangement(params as any);
      return { content: [{ type: "text", text: "Arrangement updated successfully" }], structuredContent: arrangement as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "delete_arrangement",
    {
      description: "Deletes an arrangement by its ID.",
      inputSchema: z.object({ arrangementId: z.string() }).shape,
      outputSchema: z.object({ arrangementId: z.string(), status: z.literal('deleted') }).shape
    },
    async (params) => {
      const result = musicSequencer.deleteArrangement(params.arrangementId);
      return { content: [{ type: "text", text: "Arrangement deleted successfully" }], structuredContent: result as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "set_swing",
    {
      description: "Sets the global swing settings.",
      inputSchema: SwingSettingsSchema.shape,
      outputSchema: SwingSettingsSchema.shape
    },
    async (params) => {
      const swing = musicSequencer.setSwing(params as any);
      return { content: [{ type: "text", text: "Swing settings updated successfully" }], structuredContent: swing as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "set_time_signature",
    {
      description: "Sets the global time signature.",
      inputSchema: TimeSignatureSettingsSchema.shape,
      outputSchema: TimeSignatureSettingsSchema.shape
    },
    async (params) => {
      const timeSignature = musicSequencer.setTimeSignature(params as any);
      return { content: [{ type: "text", text: "Time signature updated successfully" }], structuredContent: timeSignature as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "set_tempo",
    {
      description: "Sets the tempo in BPM, straight away if the sequencer is playing. Ableton Live follows it when set to sync to the sequencer.",
      inputSchema: TempoSettingsSchema.shape,
      outputSchema: TempoSettingsSchema.shape
    },
    async (params) => {
      const tempo = setTempo(params.bpm);
      return { content: [{ type: "text", text: "Tempo updated successfully" }], structuredContent: tempo as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "get_full_state",
    {
      description: "Retrieves the complete state of the sequencer including all loops, scenes, arrangements, global settings, and playback status.",
      inputSchema: z.object({}).shape,
      outputSchema: FullStateSchema.shape
    },
    async () => {
      const state = getState();
      return { content: [{ type: "text", text: "Full state retrieved" }], structuredContent: state as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "play",
    {
      description: "Plays a loop, scene or arrangement to the \"MCP Sequencer\" MIDI port, at the tempo from set_tempo, and starts Ableton Live along with it if Live is set to sync to the sequencer. Starts at once, or at the next bar if something is already playing, which it replaces. Later edits to a scene or arrangement are heard after calling play again.",
      inputSchema: PlayParamsSchema.shape,
      outputSchema: PlaybackStatusSchema.shape
    },
    async ({ targetType, targetId, loop }) => {
      cue(targetType, targetId, loop);
      const playback = player.start();
      return { content: [{ type: "text", text: `Playback status: ${playback.status}` }], structuredContent: { ...playback } };
    }
  );

  server.registerTool(
    "stop",
    {
      description: "Stops the sequencer's playback and releases all notes, and cancels any recording in progress. What was playing stays ready to play again from the top.",
      inputSchema: z.object({}).shape,
      outputSchema: PlaybackStatusSchema.shape
    },
    async () => {
      return { content: [{ type: "text", text: "Playback stopped" }], structuredContent: { ...stop() } };
    }
  );

  // No output schema: clients that show structured results would hide the image.
  server.registerTool(
    "listen",
    {
      description: "Plays a loop, scene or arrangement once from its start, records Ableton Live while it does, then stops the sequencer. Reports how it sounds: loudness, clipping, stereo, frequency balance, each bar's level and pitches, and whether the notes sent can be heard, plus a spectrogram image. Use it to check your work after changing the music. It needs nothing from the user, but it makes sound and stops anything already playing, and takes a few seconds longer than the music. The web page shows that it is recording.",
      inputSchema: {
        targetType: z.enum(['loop', 'scene', 'arrangement']).optional().describe("What to play, with targetId. Defaults to what is playing or ready to play."),
        targetId: z.string().optional(),
        bars: z.number().int().min(1).max(16).optional().describe("How many bars to play and record. Defaults to 8, or the whole of something shorter. Never more than 45 seconds.")
      }
    },
    async ({ targetType, targetId, bars = 8 }, { signal }) => {
      if (!midiPort.isOpen) throw new Error("The MIDI port is not open; see the server log");
      if (Boolean(targetType) !== Boolean(targetId)) throw new Error("Give both targetType and targetId, or neither");
      const ready = player.getStatus();
      const [type, id] = [targetType ?? ready.targetType, targetId ?? ready.targetId];
      if (!type || !id) throw new Error("Nothing is ready to play, so give a targetType and targetId");
      const { text, png } = await listener.listen(buildRequest(type, id, false), bars, signal);
      return { content: [{ type: "text", text }, { type: "image", data: png.toString('base64'), mimeType: "image/png" }] };
    }
  );
  return server;
}


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());
const port = process.env.PORT || 8081;

app.post('/mcp', async (req: Request, res: Response) => {
  // In stateless mode, create a new instance of transport and server for each request
  // to ensure complete isolation. A single instance would cause request ID collisions
  // when multiple clients connect concurrently.

  try {
    const server = getServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      console.log('Request closed');
      transport.close();
      server.close();
      sendLibrary();
      songFile.save();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('Error handling MCP request:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: 'Internal server error',
        },
        id: null,
      });
    }
  }
});

app.use(express.static(path.join(__dirname, '../public')));

app.get('/api/state', (req, res) => {
  res.json(getState());
});

// Live updates for the jam-along page, as server-sent events.
const listeners = new Set<Response>();
const broadcast = (event: string, data: unknown) => {
  for (const res of listeners) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};
const getSong = () => ({ ...player.getSongs(), channels: player.getStatus().channels, position: player.getJamPosition(), take: listener.getTake() });
const getLibrary = () => {
  const { arrangements, scenes } = musicSequencer.getFullState();
  return [
    ...arrangements.map((a) => ({ targetType: 'arrangement', targetId: a.arrangementId, name: a.name })),
    ...scenes.map((s) => ({ targetType: 'scene', targetId: s.sceneId, name: s.name }))
  ];
};
let lastLibrary = '[]';
const sendLibrary = () => {
  const library = getLibrary();
  const json = JSON.stringify(library);
  if (json !== lastLibrary) broadcast('library', library);
  lastLibrary = json;
};
player.onUpdate = (kind) => {
  const { tick, running } = player.getJamPosition();
  positions.push({ at: Date.now(), tick, running, song: player.getSongs().current });
  if (positions.length > 2000) positions.shift();
  if (kind === 'song') {
    broadcast('song', getSong());
    songFile.save();
  } else broadcast('position', player.getJamPosition());
};

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  res.write(`retry: 1000\nevent: library\ndata: ${JSON.stringify(getLibrary())}\n\n`);
  res.write(`event: song\ndata: ${JSON.stringify(getSong())}\n\n`);
  listeners.add(res);
  req.on('close', () => listeners.delete(res));
});

// Requiring JSON means other websites can't trigger these from a visitor's browser.
const command = <T>(route: string, schema: z.ZodType<T>, run: (body: T) => void) =>
  app.post(route, (req, res) => {
    const body = schema.safeParse(req.body);
    if (!req.is('json') || !body.success) {
      res.status(400).json({ error: 'That request was not valid' });
      return;
    }
    try {
      run(body.data);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

const CueCommand = z.object({ targetType: z.enum(['loop', 'scene', 'arrangement']), targetId: z.string() });
command('/api/cue', CueCommand, ({ targetType, targetId }) => cue(targetType, targetId, true));
command('/api/start', z.object({}), () => {
  checkCanPlay();
  player.start();
});
command('/api/tempo', z.object({ bpm: z.number().min(MIN_BPM).max(MAX_BPM) }), ({ bpm }) => setTempo(bpm));
command('/api/stop', z.object({}), () => stop());
command('/api/mute', z.object({ instrument: z.string(), muted: z.boolean() }), ({ instrument, muted }) =>
  player.setMuted(instrument, muted)
);

// Saved after each change and loaded again at startup, with what was ready to play.
const songFile = new SongFile(process.env.SONG_FILE || path.join(__dirname, '../data/song.json'), (): SavedSong => {
  const { muted } = player.getFeel();
  const { targetType, targetId, loop } = player.getStatus();
  const ready = targetType && targetId && !listener.isPlaying() ? { targetType, targetId, loop: Boolean(loop) } : null;
  return { version: 1, ...musicSequencer.getFullState(), instruments: player.getInstruments(), muted, ready };
});
const saved = songFile.load();
if (saved) {
  musicSequencer.restore(saved);
  player.restore(saved.instruments, saved.muted);
  try {
    if (saved.ready) player.cue(buildRequest(saved.ready.targetType, saved.ready.targetId, saved.ready.loop));
  } catch (error) {
    console.error('Could not get the last song ready to play:', error);
  }
}

app.listen(port, (error) => {
  if (error) throw error;
  console.log(`HTTP server listening on http://localhost:${port}`);
  try {
    midiPort.open(MIDI_PORT_NAME);
    clock.start();
    console.log(`MIDI port "${MIDI_PORT_NAME}" is open`);
  } catch (midiError) {
    console.error('Could not open the MIDI port, so playback is unavailable:', midiError);
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    songFile.saveNow();
    stop();
    clock.stop();
    midiPort.close();
    process.exit(0);
  });
}

export * from './types.js';
export * from './services/MusicSequencerService.js';