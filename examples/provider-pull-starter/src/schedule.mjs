const DAY_MINUTES = 24 * 60;

/** Parse "HH:MM-HH:MM" into minutes of the UTC day, or null if malformed or zero-length. */
export function parseWindow(text) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)-(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$/.exec(text);
  if (!match) return null;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = match[3] === undefined ? DAY_MINUTES : Number(match[3]) * 60 + Number(match[4]);
  return start === end ? null : { start, end };
}

/** Whether nowMs is inside any window. The start is included, the end is not. */
export function isWithinHours(windows, nowMs) {
  const minute = Math.floor(nowMs / 60000) % DAY_MINUTES;
  return windows.some((text) => {
    const { start, end } = parseWindow(text);
    return start < end ? minute >= start && minute < end : minute >= start || minute < end;
  });
}
