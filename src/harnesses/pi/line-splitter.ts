/** The longest line, in characters, that is kept; a longer one is dropped whole. */
const MAX_LINE_LENGTH = 1048576;

/**
 * Splits a byte stream into lines as chunks arrive, with bounded state: a line longer than
 * `MAX_LINE_LENGTH` is dropped instead of buffered, and the stream resumes at its next line.
 */
export class LineSplitter {
  private decoder = new TextDecoder();
  private buffer = "";
  private dropping = false;

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!this.dropping && line.length <= MAX_LINE_LENGTH) this.onLine(line);
      this.dropping = false;
      newline = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_LINE_LENGTH) {
      this.buffer = "";
      this.dropping = true;
    }
  }
}
