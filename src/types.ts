export interface Note {
  pitch: number | string;  // MIDI number or note name (e.g., 'C4')
  velocity: number;        // 0-127
  startTime: number;       // PPQN ticks from loop start
  duration: number;        // PPQN ticks
}

export interface Loop {
  loopId: string;         // UUID
  instrument: string;
  length: number;         // PPQN ticks
  notes: Note[];
}

export interface Scene {
  sceneId: string;        // UUID
  name?: string;
  loopIds: string[];      // References to existing loop IDs
  chords?: ChordChange[]; // Shown on the jam-along page
  key?: string;           // Such as 'C minor'
}

export interface ChordChange {
  startTime: number;      // PPQN ticks from scene start
  symbol: string;         // Such as 'Abmaj7'
}

export interface ArrangementStep {
  stepId: string;         // UUID
  targetType: 'scene' | 'loop';
  targetId: string;       // References sceneId or loopId
  repetitions: number;
}

export interface Arrangement {
  arrangementId: string;  // UUID
  name?: string;
  steps: ArrangementStep[];
}

export interface SwingSettings {
  swingAmount: number;    // 0.0-1.0
  swingSubdivision: '8th_notes' | '16th_notes';
}

export interface TimeSignatureSettings {
  numerator: number;
  denominator: number;
}

export interface TempoSettings {
  bpm: number;
}

export interface FullState {
  loops: Loop[];
  scenes: Scene[];
  arrangements: Arrangement[];
  swing: SwingSettings;
  timeSignature: TimeSignatureSettings;
  tempo: TempoSettings;
}

// MCP Operation Types
export interface CreateLoopParams {
  instrument: string;
  length: number;
  notes: Note[];
}

export interface CreateSceneParams {
  name?: string;
  loopIds: string[];
  chords?: ChordChange[];
  key?: string;
}

export interface UpdateSceneParams {
  sceneId: string;
  name?: string;
  loopIds?: string[];
  chords?: ChordChange[];
  key?: string;
}

export interface DeleteSceneParams {
  sceneId: string;
}

export interface CreateArrangementParams {
  name?: string;
  steps: {
    targetType: 'scene' | 'loop';
    targetId: string;
    repetitions: number;
  }[];
}

export interface UpdateArrangementParams {
  arrangementId: string;
  name?: string;
  steps?: {
    targetType: 'scene' | 'loop';
    targetId: string;
    repetitions: number;
  }[];
}

export interface DeleteArrangementParams {
  arrangementId: string;
}

export interface SetSwingParams {
  swingAmount: number;
  swingSubdivision: '8th_notes' | '16th_notes';
}

export interface SetTimeSignatureParams {
  numerator: number;
  denominator: number;
}

export interface SetTempoParams {
  bpm: number;
} 