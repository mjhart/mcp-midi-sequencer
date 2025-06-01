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
  - Parameters:
    - `instrument`: string
    - `length`: number
    - `notes`: array of note objects with:
      - `pitch`: number or string
      - `velocity`: number (0-127)
      - `startTime`: number
      - `duration`: number

### Scene Operations
- `create_scene`: Create a new scene containing a set of loops
  - Parameters:
    - `name`: string
    - `loopIds`: array of string
- `update_scene`: Update an existing scene's name or loop collection
  - Parameters:
    - `sceneId`: string
    - `name`: string (optional)
    - `loopIds`: array of string (optional)
- `delete_scene`: Delete a scene by its ID
  - Parameters:
    - `sceneId`: string

### Arrangement Operations
- `create_arrangement`: Create a new arrangement with a sequence of scenes or loops
  - Parameters:
    - `name`: string
    - `steps`: array of step objects with:
      - `targetType`: 'scene' | 'loop'
      - `targetId`: string
      - `repetitions`: number
- `update_arrangement`: Update an existing arrangement's name or step sequence
  - Parameters:
    - `arrangementId`: string
    - `name`: string (optional)
    - `steps`: array of step objects (optional)
- `delete_arrangement`: Delete an arrangement by its ID
  - Parameters:
    - `arrangementId`: string

### Global Settings
- `set_swing`: Set global swing settings
  - Parameters:
    - `swingAmount`: number (0-1)
    - `swingSubdivision`: '8th_notes'
- `set_time_signature`: Set the global time signature
  - Parameters:
    - `numerator`: positive number
    - `denominator`: positive number
- `set_tempo`: Set the global tempo in BPM
  - Parameters:
    - `bpm`: positive number

### State Management
- `get_full_state`: Retrieve the complete state of the sequencer including all loops, scenes, arrangements, and global settings
  - Returns:
    - `loops`: array of loop objects
    - `scenes`: array of scene objects
    - `arrangements`: array of arrangement objects
    - `swing`: swing settings
    - `timeSignature`: time signature settings
    - `tempo`: tempo settings

## Example MCP Request

```json
{
  "mcp_version": "0.1.0",
  "mcp_operation": "create_loop",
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

## Example Scene Creation

```json
{
  "mcp_version": "0.1.0",
  "mcp_operation": "create_scene",
  "mcp_params": {
    "name": "Verse",
    "loopIds": ["loop1", "loop2"]
  }
}
```

## Example Arrangement Creation

```json
{
  "mcp_version": "0.1.0",
  "mcp_operation": "create_arrangement",
  "mcp_params": {
    "name": "Full Song",
    "steps": [
      {
        "targetType": "scene",
        "targetId": "verse1",
        "repetitions": 2
      },
      {
        "targetType": "loop",
        "targetId": "bridge",
        "repetitions": 1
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