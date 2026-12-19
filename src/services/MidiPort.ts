import { Output } from '@julusian/midi';

/** A virtual MIDI device that other apps, such as Ableton Live, can receive from. */
export class MidiPort {
  private output: Output | null = null;
  private off = false;

  /** The name "off" opens nothing and drops every message, for trying the server without making sound. */
  open(name: string): void {
    if (name === 'off') {
      this.off = true;
      return;
    }
    const output = new Output();
    output.openVirtualPort(name);
    this.output = output;
  }

  get isOpen(): boolean {
    return this.off || this.output !== null;
  }

  send(message: number[]): void {
    this.output?.sendMessage(message as [number, number, number]);
  }

  close(): void {
    this.output?.closePort();
    this.output = null;
  }
}
