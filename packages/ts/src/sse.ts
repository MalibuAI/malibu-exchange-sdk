/** One dispatched Server-Sent Event. */
export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
}

/**
 * Incremental Server-Sent Events decoder (works on text chunks split at any
 * byte boundary; feed decoded text with `push`, then call `finish` at EOF).
 */
export class SseDecoder {
  private buffer = "";
  private dataLines: string[] = [];
  private eventType: string | undefined;
  private lastId: string | undefined;
  private retry: number | undefined;

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const line = this.nextLine();
      if (line === undefined) {
        break;
      }
      const event = this.processLine(line);
      if (event !== undefined) {
        events.push(event);
      }
    }
    return events;
  }

  finish(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      const event = this.processLine(line);
      if (event !== undefined) {
        events.push(event);
      }
    }
    const event = this.processLine("");
    if (event !== undefined) {
      events.push(event);
    }
    return events;
  }

  private nextLine(): string | undefined {
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (ch === "\n") {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        return line;
      }
      if (ch === "\r") {
        if (i + 1 === this.buffer.length) {
          // A trailing CR may be the first half of CRLF; wait for more input.
          return undefined;
        }
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(this.buffer[i + 1] === "\n" ? i + 2 : i + 1);
        return line;
      }
    }
    return undefined;
  }

  private processLine(line: string): SseEvent | undefined {
    if (line === "") {
      return this.dispatch();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colon = line.indexOf(":");
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }
    switch (field) {
      case "event":
        this.eventType = value;
        break;
      case "data":
        this.dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) {
          this.lastId = value;
        }
        break;
      case "retry": {
        if (/^\d+$/.test(value)) {
          this.retry = Number(value);
        }
        break;
      }
      default:
        break;
    }
    return undefined;
  }

  private dispatch(): SseEvent | undefined {
    if (this.dataLines.length === 0) {
      this.eventType = undefined;
      return undefined;
    }
    const event: SseEvent = { data: this.dataLines.join("\n") };
    if (this.eventType !== undefined) {
      event.event = this.eventType;
    }
    if (this.lastId !== undefined) {
      event.id = this.lastId;
    }
    if (this.retry !== undefined) {
      event.retry = this.retry;
    }
    this.dataLines = [];
    this.eventType = undefined;
    return event;
  }
}
