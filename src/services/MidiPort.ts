import { Output } from '@julusian/midi';

/** A virtual MIDI device that other apps, such as Ableton Live, can receive from. */
export class MidiPort {
  private output: Output | null = null;

  open(name: string): void {
    const output = new Output();
    output.openVirtualPort(name);
    this.output = output;
  }

  get isOpen(): boolean {
    return this.output !== null;
  }

  send(message: number[]): void {
    this.output?.sendMessage(message as [number, number, number]);
  }

  close(): void {
    this.output?.closePort();
    this.output = null;
  }
}
