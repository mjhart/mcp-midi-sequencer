import { v4 as uuidv4 } from 'uuid';
import {
  Loop, Scene, Arrangement, ArrangementStep,
  SwingSettings, TimeSignatureSettings, TempoSettings,
  CreateLoopParams, CreateSceneParams, UpdateSceneParams,
  CreateArrangementParams, UpdateArrangementParams,
  SetSwingParams, SetTimeSignatureParams, SetTempoParams,
  FullState
} from '../types.js';
import { parsePitch } from './timeline.js';

export class MusicSequencerService {
  private loops: Map<string, Loop> = new Map();
  private scenes: Map<string, Scene> = new Map();
  private arrangements: Map<string, Arrangement> = new Map();
  private swing: SwingSettings = { swingAmount: 0, swingSubdivision: '8th_notes' };
  private timeSignature: TimeSignatureSettings = { numerator: 4, denominator: 4 };
  private tempo: TempoSettings = { bpm: 120 };

  // Loop Operations
  createLoop(params: CreateLoopParams): Loop {
    // Validate notes are within loop length
    for (const note of params.notes) {
      parsePitch(note.pitch); // throws if it can't be played
      if (note.startTime < 0 || note.startTime + note.duration > params.length) {
        throw new Error('Note timing must be within loop length');
      }
    }

    const loop: Loop = {
      loopId: uuidv4(),
      instrument: params.instrument,
      length: params.length,
      notes: params.notes
    };

    this.loops.set(loop.loopId, loop);
    return loop;
  }

  getLoop(loopId: string): Loop {
    const loop = this.loops.get(loopId);
    if (!loop) throw new Error(`Loop with ID ${loopId} does not exist`);
    return loop;
  }

  deleteLoop(loopId: string): { loopId: string; status: 'deleted' } {
    this.getLoop(loopId);
    const users = [
      ...[...this.scenes.values()].filter((s) => s.loopIds.includes(loopId)).map((s) => `scene "${s.name}" (${s.sceneId})`),
      ...[...this.arrangements.values()]
        .filter((a) => a.steps.some((step) => step.targetType === 'loop' && step.targetId === loopId))
        .map((a) => `arrangement "${a.name}" (${a.arrangementId})`)
    ];
    if (users.length) throw new Error(`Loop with ID ${loopId} is still used by ${users.join(' and ')}. Remove it from there first`);
    this.loops.delete(loopId);
    return { loopId, status: 'deleted' };
  }

  // Scene Operations
  createScene(params: CreateSceneParams): Scene {
    // Validate all loop IDs exist
    for (const loopId of params.loopIds) {
      if (!this.loops.has(loopId)) {
        throw new Error(`Loop with ID ${loopId} does not exist`);
      }
    }

    const scene: Scene = {
      sceneId: uuidv4(),
      name: params.name,
      loopIds: params.loopIds,
      ...(params.chords && { chords: params.chords }),
      ...(params.key && { key: params.key })
    };

    this.scenes.set(scene.sceneId, scene);
    return scene;
  }

  updateScene(params: UpdateSceneParams): Scene {
    const scene = this.scenes.get(params.sceneId);
    if (!scene) {
      throw new Error(`Scene with ID ${params.sceneId} does not exist`);
    }

    if (params.loopIds) {
      // Validate all loop IDs exist
      for (const loopId of params.loopIds) {
        if (!this.loops.has(loopId)) {
          throw new Error(`Loop with ID ${loopId} does not exist`);
        }
      }
      scene.loopIds = params.loopIds;
    }

    if (params.name !== undefined) {
      scene.name = params.name;
    }
    if (params.chords) scene.chords = params.chords;
    if (params.key !== undefined) scene.key = params.key;

    this.scenes.set(scene.sceneId, scene);
    return scene;
  }

  deleteScene(sceneId: string): { sceneId: string; status: 'deleted' } {
    if (!this.scenes.has(sceneId)) {
      throw new Error(`Scene with ID ${sceneId} does not exist`);
    }

    this.scenes.delete(sceneId);
    return { sceneId, status: 'deleted' };
  }

  // Arrangement Operations
  createArrangement(params: CreateArrangementParams): Arrangement {
    const steps: ArrangementStep[] = params.steps.map((step: { targetType: 'scene' | 'loop'; targetId: string; repetitions: number }) => ({
      stepId: uuidv4(),
      targetType: step.targetType,
      targetId: step.targetId,
      repetitions: step.repetitions
    }));

    // Validate all target IDs exist
    for (const step of steps) {
      if (step.targetType === 'scene' && !this.scenes.has(step.targetId)) {
        throw new Error(`Scene with ID ${step.targetId} does not exist`);
      }
      if (step.targetType === 'loop' && !this.loops.has(step.targetId)) {
        throw new Error(`Loop with ID ${step.targetId} does not exist`);
      }
    }

    const arrangement: Arrangement = {
      arrangementId: uuidv4(),
      name: params.name,
      steps
    };

    this.arrangements.set(arrangement.arrangementId, arrangement);
    return arrangement;
  }

  updateArrangement(params: UpdateArrangementParams): Arrangement {
    const arrangement = this.arrangements.get(params.arrangementId);
    if (!arrangement) {
      throw new Error(`Arrangement with ID ${params.arrangementId} does not exist`);
    }

    if (params.steps) {
      const steps: ArrangementStep[] = params.steps.map((step: { targetType: 'scene' | 'loop'; targetId: string; repetitions: number }) => ({
        stepId: uuidv4(),
        targetType: step.targetType,
        targetId: step.targetId,
        repetitions: step.repetitions
      }));

      // Validate all target IDs exist
      for (const step of steps) {
        if (step.targetType === 'scene' && !this.scenes.has(step.targetId)) {
          throw new Error(`Scene with ID ${step.targetId} does not exist`);
        }
        if (step.targetType === 'loop' && !this.loops.has(step.targetId)) {
          throw new Error(`Loop with ID ${step.targetId} does not exist`);
        }
      }

      arrangement.steps = steps;
    }

    if (params.name !== undefined) {
      arrangement.name = params.name;
    }

    this.arrangements.set(arrangement.arrangementId, arrangement);
    return arrangement;
  }

  deleteArrangement(arrangementId: string): { arrangementId: string; status: 'deleted' } {
    if (!this.arrangements.has(arrangementId)) {
      throw new Error(`Arrangement with ID ${arrangementId} does not exist`);
    }

    this.arrangements.delete(arrangementId);
    return { arrangementId, status: 'deleted' };
  }

  // Global Settings Operations
  setSwing(params: SetSwingParams): SwingSettings {
    if (params.swingAmount < 0 || params.swingAmount > 1) {
      throw new Error('Swing amount must be between 0 and 1');
    }
    this.swing = params;
    return this.swing;
  }

  setTimeSignature(params: SetTimeSignatureParams): TimeSignatureSettings {
    if (params.numerator <= 0 || params.denominator <= 0) {
      throw new Error('Time signature values must be positive');
    }
    this.timeSignature = params;
    return this.timeSignature;
  }

  setTempo(params: SetTempoParams): TempoSettings {
    if (params.bpm <= 0) {
      throw new Error('Tempo must be positive');
    }
    this.tempo = params;
    return this.tempo;
  }

  /** Replaces everything with a saved song. */
  restore(state: FullState): void {
    this.loops = new Map(state.loops.map((l) => [l.loopId, l]));
    this.scenes = new Map(state.scenes.map((s) => [s.sceneId, s]));
    this.arrangements = new Map(state.arrangements.map((a) => [a.arrangementId, a]));
    this.swing = state.swing;
    this.timeSignature = state.timeSignature;
    this.tempo = state.tempo;
  }

  // State Retrieval
  getFullState(): FullState {
    return {
      loops: Array.from(this.loops.values()),
      scenes: Array.from(this.scenes.values()),
      arrangements: Array.from(this.arrangements.values()),
      swing: this.swing,
      timeSignature: this.timeSignature,
      tempo: this.tempo
    };
  }
} 