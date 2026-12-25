import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MusicSequencerService } from "./services/MusicSequencerService.js";
import { Clock } from "./services/Clock.js";
import { ClockSource, ClockedPlayer } from "./services/ClockedPlayer.js";
import { DawClock } from "./services/DawClock.js";
import { MidiPort } from "./services/MidiPort.js";
import { TargetType, buildTimeline, ticksPerBar } from "./services/timeline.js";
import { buildSongView } from "./services/songView.js";
import { buildLibrary } from "./services/library.js";
import { Listener, PositionPoint } from "./listen/listen.js";
import { clientFolder } from "./listen/audio.js";
import { SavedSong, SongFile } from "./services/SongFile.js";
import * as describe from "./describe.js";
import { Loop } from "./types.js";
import { z } from "zod";
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SONG_FILE = path.resolve(process.env.SONG_FILE || path.join(__dirname, '../data/song.json'));
const RECORDINGS = path.join(path.dirname(SONG_FILE), 'recordings');

// Shared across requests: each request gets its own MCP server, but they all use the same state.
const musicSequencer = new MusicSequencerService();
const MIDI_PORT_NAME = process.env.MIDI_PORT_NAME || "MCP Sequencer";
const midiPort = new MidiPort();
const dawClock = new DawClock();
const player = new ClockedPlayer(
  (message) => midiPort.send(message),
  () => musicSequencer.getFullState().tempo.bpm,
  () => musicSequencer.getFullState().swing.swingAmount,
  dawClock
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
  if (player.getStatus().clock === 'daw') throw new Error("The sequencer is following the DAW's clock, so change the tempo in the DAW");
  const tempo = musicSequencer.setTempo({ bpm });
  player.onUpdate('song');
  return tempo;
};

const setClock = (source: ClockSource) => {
  if (listener.isPlaying()) throw new Error("Claude is recording. Change the clock once it has finished");
  keepDawTempo();
  player.setClock(source);
  return player.getStatus();
};

/** Carries on at the DAW's tempo once its clock is no longer there to follow. */
const keepDawTempo = () => {
  const bpm = player.getStatus().clock === 'daw' ? dawClock.steadyBpm() : null;
  if (bpm && bpm >= MIN_BPM && bpm <= MAX_BPM) musicSequencer.setTempo({ bpm });
};
const stopWithDaw = dawClock.onStop;
dawClock.onStop = () => {
  if (!listener.isPlaying()) keepDawTempo(); // a recording may be on its own clock, at a tempo that can't move
  stopWithDaw();
};

/** Saves a loop and gives its instrument a MIDI channel, so its channel is known before it is played. */
const createLoop = (params: Omit<Loop, 'loopId'>) => {
  const loop = musicSequencer.createLoop(params);
  try {
    player.reserveChannel(loop.instrument);
  } catch (error) {
    musicSequencer.deleteLoop(loop.loopId);
    throw error;
  }
  return loop;
};

/** Deletes a loop, and frees its instrument's channel if no other loop uses it. */
const deleteLoop = (loopId: string) => {
  const { instrument } = musicSequencer.getLoop(loopId);
  if (listener.isPlaying()) throw new Error("Claude is recording. Wait for it to finish, or stop it first");
  const { status, targetId } = player.getStatus();
  if (targetId === loopId && status !== 'ready') throw new Error("That loop is playing. Stop it first");
  const result = musicSequencer.deleteLoop(loopId);
  if (targetId === loopId) player.clear();
  const same = (name: string) => name.trim().toLowerCase() === instrument.trim().toLowerCase();
  if (!musicSequencer.getFullState().loops.some((l) => same(l.instrument))) player.releaseChannel(instrument);
  return result;
};

const channelOf = (instrument: string) => player.getChannel(instrument);

const stop = () => {
  listener.cancel();
  return player.stop();
};

// Ableton's own lower limit, and as fast as is ever useful.
const [MIN_BPM, MAX_BPM] = [20, 400];

// Clients may not pass these on to the agent, so the descriptions of the tools that need it say it too.
const INSTRUCTIONS = `This sequencer only sends MIDI. The sound comes from the user's DAW, such as Ableton Live, and the user is responsible for setting up an instrument there for each MIDI channel. You can't see or change that setup. The instrument names and channels in get_full_state only show where the sequencer sends notes, not what the DAW has there.

- If the user has told you which instruments are set up and on which channels, go ahead and use those. Give loops those instruments, and use set_channel where a channel differs from what the user said. If the piece needs something else, you can ask the user to add an instrument or change the mapping; don't use it until they say it is ready.
- If the user hasn't told you about any instruments, ask before calling play or listen. List the instruments you want with a MIDI channel for each, ask the user to set them up, and wait for their answer. You can write loops and scenes in the meantime.

To check your work, listen to it. If you can hear audio, use listen_audio: it gives you the sound itself, and the path of a saved copy to open if your client doesn't pass the audio on, so you can judge the groove, the tone and how the parts sit together by ear. Use listen if you can't hear audio, or when you want measurements.`;
const NEEDS_SETUP = "Only use this once the user has told you which instruments are set up in their DAW and on which MIDI channels. If they haven't, ask them to set up the ones you need, with a channel for each, and wait for their answer.";

const getServer = () => {
  // Create the server with a name and version
  const server = new McpServer({
    name: "MidiSequencer",
    version: "1.0.0"
  }, { instructions: INSTRUCTIONS });

  // Zod schemas for createLoop
  const NoteSchema = z.object({
    pitch: z.union([z.number(), z.string()]),
    velocity: z.number().int().min(0).max(127),
    startTime: z.number(),
    duration: z.number()
  });

  const CreateLoopParamsSchema = z.object({
    instrument: z.string().trim().min(1).describe("Such as piano, synth bass or drums. Use the instruments the user has said are set up in their DAW. Reuse an existing instrument's exact name to share its MIDI channel; any other name takes the first free channel, which set_channel can change."),
    length: z.number(),
    notes: z.array(NoteSchema)
  });

  const LoopSummarySchema = z.object({
    loopId: z.string(),
    instrument: z.string(),
    channel: z.number().nullable(), // null until it is first played, for loops from older saved songs
    length: z.number(),
    noteCount: z.number()
  });
  const LoopSchema = LoopSummarySchema.extend({ notes: z.array(NoteSchema) });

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
    status: z.enum(['stopped', 'ready', 'waiting_for_daw', 'waiting_for_next_bar', 'playing']),
    targetType: z.enum(['loop', 'scene', 'arrangement']).optional(),
    targetId: z.string().optional(),
    loop: z.boolean().optional(),
    channels: z.array(z.object({ instrument: z.string(), channel: z.number(), muted: z.boolean() })),
    bpm: z.number(),
    positionInBeats: z.number(),
    clock: z.enum(['sequencer', 'daw']),
    dawRunning: z.boolean()
  });

  // Full state schema
  const FullStateSchema = z.object({
    loops: z.array(LoopSummarySchema),
    scenes: z.array(SceneSchema),
    arrangements: z.array(ArrangementSchema),
    swing: SwingSettingsSchema,
    timeSignature: TimeSignatureSettingsSchema,
    tempo: TempoSettingsSchema,
    playback: PlaybackStatusSchema
  });

  // Some clients show only the text and others only the structured content, so each must be enough to carry on with.
  const reply = (text: string, structured: object) => ({
    content: [{ type: "text" as const, text }],
    structuredContent: { ...structured } as { [x: string]: unknown }
  });
  const barLength = () => ticksPerBar(musicSequencer.getFullState().timeSignature);

  // Tool definitions
  server.registerTool(
    "create_loop",
    {
      description: "Creates a new immutable musical loop with specified notes. All notes must be within the loop's length. Times are in ticks, 96 per quarter note, so a 4/4 bar is 384. Pitch is a MIDI number or a note name, where C4 is 60. Each instrument name plays on its own MIDI channel, so check get_full_state for the names already in use. Returns the loopId, which create_scene, play and listen need, and the channel.",
      inputSchema: CreateLoopParamsSchema.shape,
      outputSchema: LoopSummarySchema.shape
    },
    async (params) => {
      const summary = describe.summarizeLoop(createLoop(params), channelOf);
      return reply(`Created ${describe.loopLine(summary, barLength())}`, summary);
    }
  );

  server.registerTool(
    "get_loop",
    {
      description: "Retrieves one loop with all its notes, in the form create_loop takes.",
      inputSchema: { loopId: z.string() },
      outputSchema: LoopSchema.shape
    },
    async ({ loopId }) => {
      const loop = musicSequencer.getLoop(loopId);
      const summary = describe.summarizeLoop(loop, channelOf);
      return reply(`${describe.loopLine(summary, barLength())}\nnotes: ${JSON.stringify(loop.notes)}`, { ...summary, notes: loop.notes });
    }
  );

  server.registerTool(
    "delete_loop",
    {
      description: "Deletes a loop by its ID. Loops can't be edited, so use this to tidy up one you have replaced. A loop that a scene or arrangement still uses can't be deleted; take it out of there first. If no other loop uses its instrument name, its MIDI channel becomes free.",
      inputSchema: { loopId: z.string() },
      outputSchema: { loopId: z.string(), status: z.literal('deleted') }
    },
    async ({ loopId }) => reply(`Deleted loop ${loopId}`, deleteLoop(loopId))
  );

  server.registerTool(
    "set_channel",
    {
      description: "Sets the MIDI channel an instrument name is sent on, to match what the user has set up in their DAW. This changes only the sequencer: the user sets up the DAW's side. All loops with that instrument name follow. Fails if another instrument has the channel.",
      inputSchema: { instrument: z.string().trim().min(1), channel: z.number().int().min(1).max(16) },
      outputSchema: { instrument: z.string(), channel: z.number() }
    },
    async ({ instrument, channel }) => {
      if (listener.isPlaying()) throw new Error("Claude is recording. Wait for it to finish, or stop it first");
      player.setChannel(instrument, channel);
      return reply(`${instrument} is now sent on MIDI channel ${channel}`, { instrument, channel });
    }
  );

  server.registerTool(
    "create_scene",
    {
      description: "Creates a new scene: a set of loops that play together, each repeating to fill the longest. Takes the loopIds from create_loop, and returns the sceneId that play, listen and create_arrangement need.",
      inputSchema: CreateSceneParamsSchema.shape,
      outputSchema: SceneSchema.shape
    },
    async (params) => {
      const scene = musicSequencer.createScene(params as any);
      return reply(`Created ${describe.sceneLine(scene, musicSequencer.getFullState(), barLength())}`, scene);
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
      return reply(`Updated ${describe.sceneLine(scene, musicSequencer.getFullState(), barLength())}`, scene);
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
      return reply(`Deleted scene ${result.sceneId}`, result);
    }
  );

  server.registerTool(
    "create_arrangement",
    {
      description: "Creates a new arrangement: scenes or loops played one after another. Returns the arrangementId that play and listen need.",
      inputSchema: CreateArrangementParamsSchema.shape,
      outputSchema: ArrangementSchema.shape
    },
    async (params) => {
      const arrangement = musicSequencer.createArrangement(params as any);
      return reply(`Created ${describe.arrangementLine(arrangement, musicSequencer.getFullState())}`, arrangement);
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
      return reply(`Updated ${describe.arrangementLine(arrangement, musicSequencer.getFullState())}`, arrangement);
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
      return reply(`Deleted arrangement ${result.arrangementId}`, result);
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
      return reply(`Swing is now ${swing.swingAmount} on ${swing.swingSubdivision}`, swing);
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
      return reply(`Time signature is now ${timeSignature.numerator}/${timeSignature.denominator}`, timeSignature);
    }
  );

  server.registerTool(
    "set_tempo",
    {
      description: "Sets the tempo in BPM, straight away if the sequencer is playing. Ableton Live follows it when set to sync to the sequencer. Not available while the sequencer follows the DAW's clock, as the tempo is then set there.",
      inputSchema: TempoSettingsSchema.shape,
      outputSchema: TempoSettingsSchema.shape
    },
    async (params) => {
      const tempo = setTempo(params.bpm);
      return reply(`Tempo is now ${tempo.bpm} BPM`, tempo);
    }
  );

  server.registerTool(
    "set_clock_source",
    {
      description: "Chooses who keeps time. \"sequencer\": the sequencer sends MIDI clock, so it sets the tempo, and play and stop work at once. \"daw\": the sequencer follows the MIDI clock from the user's DAW, so the tempo is set there and the music plays when the user presses play there. Stops playback. Only change it if the user asks, as their DAW needs a matching change: in Ableton Live, EXT on to follow the sequencer, or EXT off, with Sync on for the \"MCP Sequencer\" output, to lead it. Tell them so.",
      inputSchema: z.object({ source: z.enum(['sequencer', 'daw']) }).shape,
      outputSchema: PlaybackStatusSchema.shape
    },
    async ({ source }) => {
      const playback = setClock(source);
      return reply(describe.playbackText(playback, musicSequencer.getFullState()), playback);
    }
  );

  server.registerTool(
    "get_full_state",
    {
      description: "Retrieves an overview of the sequencer: every loop, scene and arrangement with its ID, the instrument names and the MIDI channels they are sent on, tempo and other settings, and playback status. Call it first, to see what is already there. It can't show which instruments the user has set up in their DAW; only the user can tell you that. It leaves out the loops' notes; get_loop has those.",
      inputSchema: z.object({}).shape,
      outputSchema: FullStateSchema.shape
    },
    async () => {
      const full = getState();
      const state = { ...full, loops: full.loops.map((l) => describe.summarizeLoop(l, channelOf)) };
      return reply(describe.stateText(state), state);
    }
  );

  server.registerTool(
    "play",
    {
      description: "Plays a loop, scene or arrangement for the user to hear. " + NEEDS_SETUP + " To check your own work, call listen_audio if you can hear audio, or listen if you can't, without play before it: they play the music themselves and report back. Sends notes to the \"MCP Sequencer\" MIDI port, at the tempo from set_tempo, and starts Ableton Live along with it if Live is set to sync to the sequencer. Starts at once, or at the next bar if something is already playing, which it replaces. If the sequencer follows the DAW's clock (see set_clock_source) and the DAW isn't playing, it waits for the user to press play there, so tell them. Later edits to a scene or arrangement are heard after calling play again.",
      inputSchema: PlayParamsSchema.shape,
      outputSchema: PlaybackStatusSchema.shape
    },
    async ({ targetType, targetId, loop }) => {
      cue(targetType, targetId, loop);
      const playback = player.start();
      return reply(describe.playbackText(playback, musicSequencer.getFullState()), playback);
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
      const playback = stop();
      return reply(describe.playbackText(playback, musicSequencer.getFullState()), playback);
    }
  );

  // Two ways to listen, which differ only in what they report.
  const ListenParams = {
    targetType: z.enum(['loop', 'scene', 'arrangement']).optional().describe("What to play, with targetId. Defaults to what is playing or ready to play."),
    targetId: z.string().optional(),
    bars: z.number().int().min(1).max(16).optional().describe("How many bars to play and record. Defaults to 8, or the whole of something shorter. Never more than 45 seconds."),
    solo: z.array(z.number().int().min(1).max(16)).min(1).optional().describe("MIDI channels to play on their own, such as [2] or [2, 3]. Leave it out to play everything. get_full_state lists the channels.")
  };
  const listenRequest = (
    { targetType, targetId, bars = 8, solo = [] }: { targetType?: TargetType; targetId?: string; bars?: number; solo?: number[] },
    clientGone: AbortSignal
  ) => {
    if (!midiPort.isOpen) throw new Error("The MIDI port is not open; see the server log");
    if (Boolean(targetType) !== Boolean(targetId)) throw new Error("Give both targetType and targetId, or neither");
    const ready = player.getStatus();
    const [type, id] = [targetType ?? ready.targetType, targetId ?? ready.targetId];
    if (!type || !id) throw new Error("Nothing is ready to play, so give a targetType and targetId");
    return { song: buildRequest(type, id, false), bars, solo, clientGone };
  };
  const LISTENING = " Plays a loop, scene or arrangement once from its start, records Ableton Live while it does, then stops the sequencer.";
  const ABOUT_LISTENING = " Plays every instrument unless you solo some MIDI channels, which is how to check whether one is silent, or what it sounds like without the rest. Use it to check your work after changing the music. It needs nothing from the user, but it makes sound and stops anything already playing, and takes a few seconds longer than it plays for. The web page shows that it is recording.";

  // No output schemas: clients that show structured results would hide the image and the audio.
  server.registerTool(
    "listen",
    {
      description: "If you can hear audio, prefer listen_audio, and use this for measurements. " + NEEDS_SETUP + LISTENING + " Reports how it sounds: loudness, clipping, stereo, frequency balance, and each bar's level and pitches, plus a spectrogram image. Works for any model." + ABOUT_LISTENING,
      inputSchema: ListenParams
    },
    async (params, { signal }) => {
      const { text, png } = await listener.listen(listenRequest(params, signal));
      return { content: [{ type: "text", text }, { type: "image", data: png.toString('base64'), mimeType: "image/png" }] };
    }
  );

  server.registerTool(
    "listen_audio",
    {
      description: "The best way to check your work if you can hear audio: you get the sound itself, in the reply and as a file you can open, so you can judge what measurements miss, such as groove, tone, balance, wrong notes and whether it sounds good. Choose it over listen whenever your model accepts audio, and listen again after each change. If you can't hear audio, use listen, which describes the sound. " + NEEDS_SETUP + LISTENING + " Returns a mono WAV, with the time each bar starts and the full path of a saved copy. If your client drops the audio from the reply, open the saved copy instead. Give saveTo to choose its folder, such as one you can read or the user's project; otherwise it goes in the sequencer's own folder, which keeps the last 20. It can't show stereo width or the very highest frequencies, and has no exact levels, so follow up with listen for those." + ABOUT_LISTENING,
      inputSchema: {
        ...ListenParams,
        saveTo: z.string().min(1).optional().describe("The full path of a folder on the computer running the sequencer to save the WAV in, such as \"/Users/you/Music/takes\". \"~\" means the home folder. Created if it doesn't exist. Nothing in it is ever deleted. Leave it out to use the sequencer's own recordings folder.")
      }
    },
    async ({ saveTo, ...params }, { signal }) => {
      // Checked first, so a bad folder doesn't cost a take.
      const where = saveTo ? { folder: await clientFolder(saveTo), prune: false } : { folder: RECORDINGS, prune: true };
      const { text, audio } = await listener.getAudio(listenRequest(params, signal), where);
      return { content: [{ type: "text", text }, { type: "audio", data: audio.toString('base64'), mimeType: "audio/wav" }] };
    }
  );
  return server;
}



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
const getSong = () => ({ ...player.getSongs(), channels: player.getStatus().channels, clock: player.getStatus().clock, dawRunning: dawClock.running, position: player.getJamPosition(), take: listener.getTake() });
const getLibrary = () => buildLibrary(musicSequencer.getFullState());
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
command('/api/clock', z.object({ source: z.enum(['sequencer', 'daw']) }), ({ source }) => setClock(source));
command('/api/stop', z.object({}), () => stop());
command('/api/mute', z.object({ instrument: z.string(), muted: z.boolean() }), ({ instrument, muted }) =>
  player.setMuted(instrument, muted)
);

// Saved after each change and loaded again at startup, with what was ready to play.
const songFile = new SongFile(SONG_FILE, (): SavedSong => {
  const { muted } = player.getFeel();
  const { targetType, targetId, loop } = player.getStatus();
  const ready = targetType && targetId && !listener.isPlaying() ? { targetType, targetId, loop: Boolean(loop) } : null;
  return { version: 1, ...musicSequencer.getFullState(), instruments: player.getInstruments(), muted, ready, clock: player.getStatus().clock };
});
const saved = songFile.load();
if (saved) {
  musicSequencer.restore(saved);
  player.restore(saved.instruments, saved.muted);
  player.setClock(saved.clock ?? 'sequencer');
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
    midiPort.open(MIDI_PORT_NAME, (message) => dawClock.receive(message));
    clock.start();
    setInterval(() => dawClock.check(), 250).unref();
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