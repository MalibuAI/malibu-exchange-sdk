"""Incremental Server-Sent Events decoder."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class SseEvent:
    """One dispatched Server-Sent Event."""

    data: str
    event: str | None = None
    id: str | None = None
    retry: int | None = None


class SseDecoder:
    """Incremental SSE decoder working on text chunks split at any boundary."""

    def __init__(self) -> None:
        self._buffer = ""
        self._data_lines: list[str] = []
        self._event_type: str | None = None
        self._last_id: str | None = None
        self._retry: int | None = None

    def push(self, chunk: str) -> list[SseEvent]:
        self._buffer += chunk
        events: list[SseEvent] = []
        while True:
            line = self._next_line()
            if line is None:
                break
            event = self._process_line(line)
            if event is not None:
                events.append(event)
        return events

    def finish(self) -> list[SseEvent]:
        events: list[SseEvent] = []
        if self._buffer:
            line = self._buffer
            self._buffer = ""
            event = self._process_line(line)
            if event is not None:
                events.append(event)
        event = self._process_line("")
        if event is not None:
            events.append(event)
        return events

    def _next_line(self) -> str | None:
        index = 0
        while index < len(self._buffer):
            char = self._buffer[index]
            if char == "\n":
                line = self._buffer[:index]
                self._buffer = self._buffer[index + 1 :]
                return line
            if char == "\r":
                if index + 1 == len(self._buffer):
                    # A trailing CR may be the first half of CRLF; wait for more input.
                    return None
                line = self._buffer[:index]
                skip = 2 if self._buffer[index + 1] == "\n" else 1
                self._buffer = self._buffer[index + skip :]
                return line
            index += 1
        return None

    def _process_line(self, line: str) -> SseEvent | None:
        if line == "":
            return self._dispatch()
        if line.startswith(":"):
            return None
        colon = line.find(":")
        if colon == -1:
            field_name = line
            value = ""
        else:
            field_name = line[:colon]
            value = line[colon + 1 :]
            if value.startswith(" "):
                value = value[1:]
        if field_name == "event":
            self._event_type = value
        elif field_name == "data":
            self._data_lines.append(value)
        elif field_name == "id":
            if "\0" not in value:
                self._last_id = value
        elif field_name == "retry":
            if value.isdigit():
                self._retry = int(value)
        return None

    def _dispatch(self) -> SseEvent | None:
        if not self._data_lines:
            self._event_type = None
            return None
        event = SseEvent(
            data="\n".join(self._data_lines),
            event=self._event_type,
            id=self._last_id,
            retry=self._retry,
        )
        self._data_lines = []
        self._event_type = None
        return event


__all__ = ["SseDecoder", "SseEvent"]
