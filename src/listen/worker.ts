import { parentPort, workerData } from 'node:worker_threads';
import { analyze } from './analyze.js';

// Analysis takes a moment, so it runs here rather than holding up MIDI timing on the main thread.
parentPort!.postMessage(analyze(workerData));
