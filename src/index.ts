import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MusicSequencerService } from "./services/MusicSequencerService.js";
import { z } from "zod";
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// Shared across requests: each request gets its own MCP server, but they all use the same state.
const musicSequencer = new MusicSequencerService();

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
  const CreateSceneParamsSchema = z.object({
    name: z.string(),
    loopIds: z.array(z.string())
  });

  const SceneSchema = z.object({
    sceneId: z.string(),
    name: z.string(),
    loopIds: z.array(z.string())
  });

  const UpdateSceneParamsSchema = z.object({
    sceneId: z.string(),
    name: z.string().optional(),
    loopIds: z.array(z.string()).optional()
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

  // Full state schema
  const FullStateSchema = z.object({
    loops: z.array(LoopSchema),
    scenes: z.array(SceneSchema),
    arrangements: z.array(ArrangementSchema),
    swing: SwingSettingsSchema,
    timeSignature: TimeSignatureSettingsSchema,
    tempo: TempoSettingsSchema
  });

  // Tool definitions
  server.registerTool(
    "create_loop",
    {
      description: "Creates a new immutable musical loop with specified notes. All notes must be within the loop's length.",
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
      description: "Sets the global tempo in BPM.",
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
      description: "Retrieves the complete state of the sequencer including all loops, scenes, arrangements, and global settings.",
      inputSchema: z.object({}).shape,
      outputSchema: FullStateSchema.shape
    },
    async () => {
      const state = musicSequencer.getFullState();
      return { content: [{ type: "text", text: "Full state retrieved" }], structuredContent: state as unknown as { [x: string]: unknown } };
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
  res.json(musicSequencer.getFullState());
});

app.listen(port, () => {
  console.log(`HTTP server listening on http://localhost:${port}`);
});

export * from './types.js';
export * from './services/MusicSequencerService.js';