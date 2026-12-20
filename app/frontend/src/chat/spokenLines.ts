/** Recent completed lines stay in this meeting's memory only. The server
 * still grants every replay, including the exact text allowed for the event. */
interface Identity { runId?: string; eventId?: string }
interface Clip { run: string; text: string; language: string; rate: number; pcm: Uint8Array }

const MAX_LINE = 1024 * 1024;
const MAX_BYTES = 6 * MAX_LINE;
const MAX_LINES = 24;

export class SpokenLines {
  private readonly clips = new Map<string, Clip>();
  private bytes = 0;
  private revision = 0;

  clear() {
    this.revision++;
    this.clips.clear();
    this.bytes = 0;
  }

  find({runId, eventId}: Identity, text: string, language: string) {
    const clip = eventId && this.clips.get(eventId);
    return clip && clip.run === runId && clip.text === text && clip.language === language ? clip : undefined;
  }

  capture({runId, eventId}: Identity, text: string, language: string) {
    if (!runId || !eventId) return;
    const revision = this.revision;
    const parts: Uint8Array[] = [];
    let bytes = 0;
    return {
      append: (pcm: Uint8Array) => {
        bytes += pcm.byteLength;
        if (bytes <= MAX_LINE && parts.length < 1024) parts.push(pcm.byteLength === pcm.buffer.byteLength ? pcm : pcm.slice());
        else {
          bytes = MAX_LINE + 1;
          parts.length = 0;
        }
      },
      drained: (rate: number) => {
        if (this.revision !== revision || !bytes || bytes > MAX_LINE || !rate || bytes % 2) return;
        const pcm = new Uint8Array(bytes);
        let offset = 0;
        for (const part of parts) {
          pcm.set(part, offset);
          offset += part.byteLength;
        }
        this.remove(eventId);
        while (this.bytes + bytes > MAX_BYTES || this.clips.size >= MAX_LINES) {
          this.remove(this.clips.keys().next().value!);
        }
        this.clips.set(eventId, {run: runId, text, language, rate, pcm});
        this.bytes += bytes;
        parts.length = 0;
        bytes = 0;
      },
    };
  }

  private remove(id: string) {
    const clip = this.clips.get(id);
    if (clip) {
      this.bytes -= clip.pcm.byteLength;
      this.clips.delete(id);
    }
  }
}
