/** Incremental Server-Sent Events parser (text chunks split at any boundary). */
export class SseParser {
  constructor() {
    this.buffer = "";
    this.dataLines = [];
    this.eventType = undefined;
    this.lastId = undefined;
    this.retry = undefined;
  }

  push(chunk) {
    this.buffer += chunk;
    const events = [];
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

  finish() {
    const events = [];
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

  nextLine() {
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (ch === "\n") {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        return line;
      }
      if (ch === "\r") {
        if (i + 1 === this.buffer.length) {
          // Trailing CR may be the first half of CRLF; wait for more input.
          return undefined;
        }
        const line = this.buffer.slice(0, i);
        const skip = this.buffer[i + 1] === "\n" ? 2 : 1;
        this.buffer = this.buffer.slice(i + skip);
        return line;
      }
    }
    return undefined;
  }

  processLine(line) {
    if (line === "") {
      return this.dispatch();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colon = line.indexOf(":");
    let field;
    let value;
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
    if (field === "event") {
      this.eventType = value;
    } else if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) {
        this.lastId = value;
      }
    } else if (field === "retry" && /^\d+$/.test(value)) {
      this.retry = Number(value);
    }
    return undefined;
  }

  dispatch() {
    if (this.dataLines.length === 0) {
      this.eventType = undefined;
      return undefined;
    }
    const event = { data: this.dataLines.join("\n") };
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
