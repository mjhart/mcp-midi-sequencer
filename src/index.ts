import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MusicSequencerService } from "./services/MusicSequencerService.js";
import { ClockedPlayer } from "./services/ClockedPlayer.js";
import { MidiPort } from "./services/MidiPort.js";
import { TICKS_PER_BEAT, TargetType, buildTimeline, ticksPerBar } from "./services/timeline.js";
import { buildSongView } from "./services/songView.js";
import { PositionPoint, listen } from "./listen/listen.js";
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
  () => musicSequencer.getFullState().swing.swingAmount
);
const getState = () => ({ ...musicSequencer.getFullState(), playback: player.getStatus() });

const play = (targetType: TargetType, targetId: string, loop = targetType !== 'arrangement') => {
  if (!midiPort.isOpen) throw new Error("The MIDI port is not open; see the server log");
  const state = musicSequencer.getFullState();
  return player.play({
    targetType,
    targetId,
    loop,
    ticksPerBar: ticksPerBar(state.timeSignature),
    timeline: buildTimeline(state, targetType, targetId),
    view: buildSongView(state, targetType, targetId, loop)
  });
};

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
    bpm: z.number().positive()
  });

  // Playback schemas
  const PlayParamsSchema = z.object({
    targetType: z.enum(['loop', 'scene', 'arrangement']),
    targetId: z.string(),
    loop: z.boolean().optional().describe("Repeat until stopped. Defaults to true for loops and scenes, false for arrangements.")
  });

  const PlaybackStatusSchema = z.object({
    status: z.enum(['stopped', 'waiting_for_clock', 'waiting_for_transport', 'waiting_for_next_bar', 'playing', 'finished']),
    targetType: z.enum(['loop', 'scene', 'arrangement']).optional(),
    targetId: z.string().optional(),
    loop: z.boolean().optional(),
    channels: z.array(z.object({ instrument: z.string(), channel: z.number(), muted: z.boolean() })),
    clock: z.object({
      receiving: z.boolean(),
      transportRunning: z.boolean(),
      bpm: z.number().nullable(),
      positionInBeats: z.number()
    })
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
      description: "Sets the stored tempo in BPM. Playback ignores it and follows the tempo of the MIDI clock source, such as Ableton Live.",
      inputSchema: TempoSettingsSchema.shape,
      outputSchema: TempoSettingsSchema.shape
    },
    async (params) => {
      const tempo = musicSequencer.setTempo(params as any);
      return { content: [{ type: "text", text: "Tempo updated successfully" }], structuredContent: tempo as unknown as { [x: string]: unknown } };
    }
  );

  server.registerTool(
    "get_full_state",
    {
      description: "Retrieves the complete state of the sequencer including all loops, scenes, arrangements, global settings, and playback and MIDI clock status.",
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
      description: "Plays a loop, scene or arrangement to the \"MCP Sequencer\" MIDI port, following the MIDI clock and transport of an app such as Ableton Live. Starts at the next bar if that transport is running, otherwise when the user presses play there. Replaces whatever is playing. Later edits to a scene or arrangement are heard after calling play again.",
      inputSchema: PlayParamsSchema.shape,
      outputSchema: PlaybackStatusSchema.shape
    },
    async ({ targetType, targetId, loop }) => {
      const playback = play(targetType, targetId, loop);
      return { content: [{ type: "text", text: `Playback status: ${playback.status}` }], structuredContent: { ...playback } };
    }
  );

  server.registerTool(
    "stop",
    {
      description: "Stops the sequencer's playback and releases all notes. It does not stop the transport of the app sending the clock.",
      inputSchema: z.object({}).shape,
      outputSchema: PlaybackStatusSchema.shape
    },
    async () => {
      return { content: [{ type: "text", text: "Playback stopped" }], structuredContent: { ...player.stop() } };
    }
  );

  // No output schema: clients that show structured results would hide the image.
  server.registerTool(
    "listen",
    {
      description: "Records what Ableton Live is playing right now and reports how it sounds: loudness, clipping, stereo, frequency balance, each bar's level and pitches, and whether the notes sent can be heard, plus a spectrogram image. Use it to check your work after changing the music. Ableton must be playing, and it takes as long as the bars it records.",
      inputSchema: {
        bars: z.number().int().min(1).max(16).optional().describe("How many bars to record. Defaults to 8, and stops at 45 seconds.")
      }
    },
    async ({ bars = 8 }) => {
      const { clock } = player.getStatus();
      if (!clock.transportRunning || !clock.bpm) throw new Error("Ableton is not playing. Ask the user to press play, then try again");
      const beats = (bars * ticksPerBar(musicSequencer.getFullState().timeSignature)) / TICKS_PER_BEAT;
      const { text, png } = await listen((beats * 60) / clock.bpm, () => player.getCurrent(), () => positions);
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
const getSong = () => ({ ...player.getSongs(), channels: player.getStatus().channels, position: player.getJamPosition() });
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
// Recent song positions, so a recording can be lined up with the notes that were sent.
const positions: PositionPoint[] = [];
player.onUpdate = (kind) => {
  const { tick, running } = player.getJamPosition();
  positions.push({ at: Date.now(), tick, running, song: player.getSongs().current });
  if (positions.length > 2000) positions.shift();
  if (kind === 'song') broadcast('song', getSong());
  else broadcast('position', player.getJamPosition());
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

const PlayCommand = z.object({ targetType: z.enum(['loop', 'scene', 'arrangement']), targetId: z.string() });
command('/api/play', PlayCommand, ({ targetType, targetId }) => play(targetType, targetId, true));
command('/api/stop', z.object({}), () => player.stop());
command('/api/mute', z.object({ instrument: z.string(), muted: z.boolean() }), ({ instrument, muted }) =>
  player.setMuted(instrument, muted)
);

app.listen(port, (error) => {
  if (error) throw error;
  console.log(`HTTP server listening on http://localhost:${port}`);
  try {
    midiPort.open(MIDI_PORT_NAME, (message) => player.receive(message));
    console.log(`MIDI port "${MIDI_PORT_NAME}" is open`);
  } catch (midiError) {
    console.error('Could not open the MIDI port, so playback is unavailable:', midiError);
  }
});

setInterval(() => player.checkClock(), 250).unref();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    player.stop();
    midiPort.close();
    process.exit(0);
  });
}

export * from './types.js';
export * from './services/MusicSequencerService.js';