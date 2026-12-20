import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { FullState } from '../types.js';
import { ClockSource } from './ClockedPlayer.js';
import { TargetType } from './timeline.js';

const SAVE_DELAY_MS = 300;

export interface SavedSong extends FullState {
  version: 1;
  instruments: string[]; // in MIDI channel order, with '' for a free channel
  muted: string[];
  ready: { targetType: TargetType; targetId: string; loop: boolean } | null;
  clock?: ClockSource; // missing in older files, when the sequencer always led
}

// Enough to know the file is ours and whole; the rest was checked when it was made.
const SavedSongSchema = z.looseObject({
  version: z.literal(1),
  loops: z.array(z.looseObject({ loopId: z.string(), instrument: z.string(), length: z.number(), notes: z.array(z.looseObject({})) })),
  scenes: z.array(z.looseObject({ sceneId: z.string(), loopIds: z.array(z.string()) })),
  arrangements: z.array(z.looseObject({ arrangementId: z.string(), steps: z.array(z.looseObject({})) })),
  swing: z.looseObject({ swingAmount: z.number() }),
  timeSignature: z.object({ numerator: z.number(), denominator: z.number() }),
  tempo: z.object({ bpm: z.number() }),
  instruments: z.array(z.string()),
  muted: z.array(z.string()),
  ready: z.object({ targetType: z.enum(['loop', 'scene', 'arrangement']), targetId: z.string(), loop: z.boolean() }).nullable(),
  clock: z.enum(['sequencer', 'daw']).optional()
});

/** Keeps everything written so far in one JSON file. */
export class SongFile {
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  private last = '';

  constructor(private readonly file: string, private readonly getSong: () => SavedSong) {}

  load(): SavedSong | null {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const song = SavedSongSchema.parse(JSON.parse(text)) as unknown as SavedSong;
      this.last = text;
      return song;
    } catch (error) {
      // Set it aside rather than saving over it.
      const aside = `${this.file}.unreadable-${Date.now()}`;
      renameSync(this.file, aside);
      console.error(`Could not read the saved song, so starting empty. The old file is now ${aside}:`, error);
      return null;
    }
  }

  /** Saves shortly, so a burst of changes is one write and MIDI timing isn't held up. */
  save(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      const text = this.toText();
      if (text === this.last) return;
      this.last = text;
      this.writing = this.writing.then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        await writeFile(`${this.file}.new`, text);
        await rename(`${this.file}.new`, this.file);
      }).catch((error) => {
        this.last = '';
        console.error('Could not save the song:', error);
      });
    }, SAVE_DELAY_MS);
  }

  /** For shutting down, when there is no time to wait. */
  saveNow(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.exit`, this.toText());
      renameSync(`${this.file}.exit`, this.file);
    } catch (error) {
      console.error('Could not save the song:', error);
    }
  }

  private toText(): string {
    return JSON.stringify(this.getSong(), null, 1);
  }
}
