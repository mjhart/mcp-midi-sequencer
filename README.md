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

The server will listen on port 8081 by default, with the MCP endpoint at `/mcp`. You can change this by setting the `PORT` environment variable.

## Playing through Ableton Live

On macOS and Linux, the server opens a virtual MIDI port called "MCP Sequencer". Notes go out through it, along with MIDI clock, so Live can follow the sequencer's tempo and its starts and stops.

1. Start the server.
2. In Live, open Settings > Link, Tempo & MIDI. Under MIDI Ports, turn on **Track** and **Sync** for the "MCP Sequencer" input.
3. Turn off **Link** if it is on, then turn on **EXT** at the left of Live's control bar. Live's own play button and tempo do nothing while EXT is on.
4. On a MIDI track with an instrument, set MIDI From to "MCP Sequencer" and Monitor to **In**. Each instrument name gets its own MIDI channel, given in the `create_loop` result. Reuse a name exactly to keep using its channel.

   You set up the instruments and their channels in Live; the server can't see them. Tell Claude what you have, such as "piano on channel 1, drums on 10", and it will use those. If you haven't said, the server tells it to ask before playing anything. The web page shows each instrument's channel.
5. Call `play`, or press Play on the web page.

Step 3 is only needed if Live has clips, a metronome or synced effects that should keep time with the sequencer. Notes play either way. C4 is MIDI note 60, which Live shows as C3.

### Following Live's clock instead

The sequencer leads by default. To have Live set the tempo and start and stop the music, choose **Follow DAW** on the web page, or ask Claude to use the `set_clock_source` tool. Then, in Live:

1. Turn off **EXT**.
2. In Settings > Link, Tempo & MIDI, turn on **Sync** for the "MCP Sequencer" **output**. In its options, use the **Song** MIDI Clock Type so playback follows jumps in the arrangement.
3. Press play in Live. If Live was already playing, press Play on the web page to join at the next bar.

Both Sync settings can stay on, so switching back only takes **Send to DAW** on the page and EXT in Live. `listen` still needs no button presses: if Live is stopped, it plays at Live's last tempo. The choice is saved with the song.

## Jamming along

Open http://localhost:8081 while the server runs. Play, stop and set the tempo there, or press the space bar to play and stop. The page shows the current and next chord, the bar and beat, and the chord's notes on a keyboard. Dots mark the other notes in the key. The menu shows what is in each scene: its length, key, chords, and each instrument's MIDI channel and notes. Pick what plays there, and turn off any part you want to play yourself.

Chords and the key come from the `chords` and `key` saved with each scene.

## Letting Claude listen

The `listen` tool plays part of the song once, records Ableton's output while it does, then stops the sequencer. It describes what it heard: loudness, clipping, stereo, frequency balance, and how the sound compares with the notes sent, plus a spectrogram. It plays everything unless it is asked to solo some MIDI channels. The `listen_audio` tool does the same but returns the sound itself. The tool descriptions encourage models that can hear audio to choose it. Both need macOS 14.2 or later and Xcode's command line tools. Build its small recording app once:

```bash
npm run build:native
```

The first time it records, macOS may ask to let "MCP Sequencer capture" record audio. It only records Ableton. `listen` deletes its recording once it has been analysed. `listen_audio` also saves each one in `data/recordings`, for clients that don't pass audio on to the model, and keeps the last 20. A client can pass `saveTo` with the full path of another folder instead, which is created if needed and never cleared out. The web page shows a red banner while it is recording.

## Saved songs

Everything you make is saved to `data/song.json` after each change and loaded again when the server starts, including the MIDI channels, muted parts and what was ready to play. Set `SONG_FILE` to use another file.

To try the server without making sound, set `MIDI_PORT_NAME=off`.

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
  - Returns the loop's ID, MIDI channel and size, without its notes
- `get_loop`: Retrieve one loop with its notes
  - Parameters:
    - `loopId`: string
- `set_channel`: Set the MIDI channel an instrument is sent on, to match the DAW
  - Parameters:
    - `instrument`: string
    - `channel`: number from 1 to 16
- `delete_loop`: Delete a loop that no scene or arrangement uses. Its MIDI channel becomes free if no other loop has the same instrument
  - Parameters:
    - `loopId`: string

### Scene Operations
- `create_scene`: Create a new scene containing a set of loops
  - Parameters:
    - `name`: string
    - `loopIds`: array of string
    - `chords`: array of `{ startTime, symbol }` (optional), such as `{ "startTime": 384, "symbol": "Abmaj7" }`
    - `key`: string (optional), such as "C minor"
- `update_scene`: Update an existing scene's name or loop collection
  - Parameters:
    - `sceneId`: string
    - `name`: string (optional)
    - `loopIds`: array of string (optional)
    - `chords`, `key`: as above (optional)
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
- `set_clock_source`: Choose who keeps time
  - Parameters:
    - `source`: 'sequencer' (it sends MIDI clock) | 'daw' (it follows the DAW's)
- `set_tempo`: Set the tempo in BPM, which Ableton can follow. Not available while following the DAW
  - Parameters:
    - `bpm`: number from 20 to 400

### Playback
- `play`: Play a loop, scene or arrangement. It starts at once, or at the next bar if something is already playing
  - Parameters:
    - `targetType`: 'loop' | 'scene' | 'arrangement'
    - `targetId`: string
    - `loop`: boolean (optional; on by default for loops and scenes)
- `stop`: Stop playback. What was playing stays ready to play again from the top

### Listening
- `listen`: Play something once, record Ableton while it plays, and report how it sounds
  - Parameters:
    - `targetType`, `targetId`: what to play (optional; what is ready to play by default)
    - `bars`: number from 1 to 16 (optional; 8 by default)
    - `solo`: array of MIDI channels to play on their own (optional; plays everything by default)
- `listen_audio`: The same, with the same parameters, but returns the recording as a mono 24 kHz WAV, and the path of a saved copy, instead of a report

### State Management
- `get_full_state`: Retrieve an overview of the sequencer: all loops (without their notes), scenes, arrangements, and global settings
  - Returns:
    - `loops`: array of `{ loopId, instrument, channel, length, noteCount }`
    - `scenes`: array of scene objects
    - `arrangements`: array of arrangement objects
    - `swing`: swing settings
    - `timeSignature`: time signature settings
    - `tempo`: tempo settings
    - `playback`: playback status, tempo, position and MIDI channels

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

Run the tests:

```bash
npm test
```

## License

ISC 