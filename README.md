# MCP Music Sequencer

A music sequencer server that implements the Model Context Protocol (MCP) for LLM interaction. This server provides a comprehensive set of operations for managing musical loops, scenes, arrangements, and global playback settings.

## Features

- Create and manage immutable musical loops with precise note timing
- Organize loops into scenes for concurrent playback
- Create arrangements by sequencing scenes and loops
- Control global settings like swing, time signature, and tempo
- All timing operations use 96 PPQN (Pulses Per Quarter Note) for high precision

## Installation

```bash
npm install
```

## Usage

Start the server:

```bash
npm start
```

The server will listen on port 3000 by default. You can change this by setting the `PORT` environment variable.

## MCP Operations

The server implements the following MCP operations:

### Loop Operations
- `create_loop`: Create a new immutable musical loop with specified notes

### Scene Operations
- `create_scene`: Create a new scene (collection of loops)
- `update_scene`: Update an existing scene
- `delete_scene`: Delete a scene

### Arrangement Operations
- `create_arrangement`: Create a new arrangement (sequence of scenes/loops)
- `update_arrangement`: Update an existing arrangement
- `delete_arrangement`: Delete an arrangement

### Global Settings
- `set_swing`: Set global swing parameters
- `set_time_signature`: Set the global time signature
- `set_tempo`: Set the global tempo in BPM

### State Management
- `get_full_state`: Retrieve the entire current state

## Example MCP Request

```json
{
  "mcp_version": "0.1.0",
  "mcp_operation": "music_sequencer.create_loop",
  "mcp_params": {
    "instrument": "drums",
    "length": 384,  // 4 bars at 96 PPQN
    "notes": [
      {
        "pitch": "C4",
        "velocity": 100,
        "startTime": 0,
        "duration": 96
      }
    ]
  }
}
```

## Development

Build the project:

```bash
npm run build
```

Run in development mode:

```bash
npm run dev
```

## License

ISC 