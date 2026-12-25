import { execFile } from 'node:child_process';
import { access, constants, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Models mix audio down to mono and lower its rate anyway, so this loses little and is a tenth the size.
const RATE = 24000;

export function wav(data: Buffer, channels: number, rate: number, kind: 'int16' | 'float32'): Buffer {
  const bytes = kind === 'int16' ? 2 : 4;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(kind === 'int16' ? 1 : 3, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * bytes, 28);
  header.writeUInt16LE(channels * bytes, 32);
  header.writeUInt16LE(bytes * 8, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** The samples in a WAV file, skipping any padding its writer added. */
function dataOf(file: Buffer): Buffer {
  for (let at = 12; at + 8 <= file.length; ) {
    const size = file.readUInt32LE(at + 4);
    if (file.toString('latin1', at, at + 4) === 'data') return file.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size % 2);
  }
  throw new Error('Could not convert the recording');
}

/** Makes a small mono WAV from interleaved samples, with the converter built into macOS. */
export async function compactWav(samples: Float32Array, channels: number, rate: number, folder: string): Promise<Buffer> {
  const [from, to] = ['full.wav', 'small.wav'].map((name) => path.join(folder, name));
  await writeFile(from, wav(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength), channels, rate, 'float32'));
  await promisify(execFile)('/usr/bin/afconvert', ['-f', 'WAVE', '-d', `LEI16@${RATE}`, '-c', '1', '--mix', from, to]);
  return wav(dataOf(await readFile(to)), 1, RATE, 'int16');
}

const KEPT = 20;
const OURS = /^\d{4}-\d\d-\d\d_\d\d\.\d\d\.\d\d\.\d{3}_.*\.wav$/;

/** Keeps a recording where other programs can open it, and deletes our oldest ones. Returns its full path. */
/**
 * Checks a folder a client asked to save into, before anything plays, and creates it if needed.
 * It must be a full path, as the client can't know the server's working folder. "~" is the home folder.
 */
export async function clientFolder(folder: string): Promise<string> {
  const expanded = folder === '~' || folder.startsWith('~/') ? path.join(homedir(), folder.slice(1)) : folder;
  if (!path.isAbsolute(expanded)) throw new Error(`saveTo must be a full path, such as /Users/you/Music/takes, not "${folder}"`);
  const resolved = path.resolve(expanded);
  try {
    await mkdir(resolved, { recursive: true });
    if (!(await stat(resolved)).isDirectory()) throw new Error('it is not a folder');
    await access(resolved, constants.W_OK);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'it is not a folder' : error instanceof Error ? error.message : String(error);
    throw new Error(`Can't save recordings in ${resolved}: ${reason}`);
  }
  return resolved;
}

/** Saves a recording. Old ones are only cleared out of the server's own folder, never one a client chose. */
export async function saveRecording(file: Buffer, name: string, folder: string, prune = true): Promise<string> {
  await mkdir(folder, { recursive: true });
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
  // No spaces, so the path is easy to use in a command.
  const safe = name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60).replace(/^-|-$/g, '');
  const saved = path.resolve(folder, `${local.slice(0, 10)}_${local.slice(11, 23).replace(/:/g, '.')}_${safe || 'recording'}.wav`);
  // Renamed into place, so nothing reads half a file.
  await writeFile(`${saved}.new`, file);
  await rename(`${saved}.new`, saved);
  if (!prune) return saved;
  const old = (await readdir(folder)).filter((f) => OURS.test(f)).sort().slice(0, -KEPT);
  await Promise.all(old.map((f) => rm(path.join(folder, f), { force: true })));
  return saved;
}
