import { Input, Output } from '@julusian/midi';

/** A virtual MIDI device that other apps, such as Ableton Live, can receive from and send their clock to. */
export class MidiPort {
  private input: Input | null = null;
  private output: Output | null = null;
  private off = false;

  /** The name "off" opens nothing and drops every message, for trying the server without making sound. */
  open(name: string, onMessage: (message: number[]) => void): void {
    if (name === 'off') {
      this.off = true;
      return;
    }
    const input = new Input();
    const output = new Output();
    input.on('message', (_deltaTime, message) => onMessage([...message]));
    // Timing messages are ignored unless asked for. Skip sysex and active sensing.
    input.ignoreTypes(true, false, true);
    input.openVirtualPort(name);
    output.openVirtualPort(name);
    this.input = input;
    this.output = output;
  }

  get isOpen(): boolean {
    return this.off || this.output !== null;
  }

  send(message: number[]): void {
    this.output?.sendMessage(message as [number, number, number]);
  }

  close(): void {
    this.input?.closePort();
    this.output?.closePort();
    this.input = null;
    this.output = null;
  }
}
