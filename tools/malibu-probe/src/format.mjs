/** Replace every occurrence of the secret with `***`. */
export function redact(text, secret) {
  if (!secret) {
    return text;
  }
  return text.split(secret).join("***");
}

function pad(value, width) {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function renderTable(rows, headers) {
  const widths = headers.map((header, index) => {
    return Math.max(header.length, ...rows.map((row) => row[index].length));
  });
  const lines = [];
  lines.push(headers.map((header, index) => pad(header, widths[index])).join("  "));
  lines.push(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) {
    const cells = row.map((cell, index) =>
      index === row.length - 1 ? cell : pad(cell, widths[index]),
    );
    lines.push(cells.join("  ").replace(/\s+$/, ""));
  }
  return lines.join("\n");
}

/** Render the human-readable PASS/FAIL table plus a summary line. */
export function formatReport(results, ctx) {
  const headers = ["Check", "Result", "TTFT (ms)", "tok/s", "Details"];
  const rows = results.map((result) => {
    const ttft =
      typeof result.ttftMs === "number" && Number.isFinite(result.ttftMs)
        ? result.ttftMs.toFixed(0)
        : "-";
    const tps =
      typeof result.tokPerSec === "number" && Number.isFinite(result.tokPerSec)
        ? result.tokPerSec.toFixed(1)
        : "-";
    // Redact before clipping, or a key cut in half would be printed.
    const details = redact(String(result.details ?? ""), ctx.apiKey).replace(/[\s\p{Cc}]+/gu, " ").trim();
    const clipped = details.length > 110 ? `${details.slice(0, 107)}...` : details;
    return [
      result.name,
      result.passed ? "PASS" : "FAIL",
      ttft,
      tps,
      clipped,
    ];
  });

  const passed = results.filter((result) => result.passed).length;
  const failed = results.length - passed;
  const optional = [
    ctx.checkCacheReport ? "cache.report" : null,
    ctx.vision ? "vision" : null,
    ctx.anthropic || ctx.checkAnthropic ? "anthropic" : null,
  ].filter(Boolean);
  const headerLines = [
    "malibu-probe",
    `Base URL : ${ctx.rootUrl}`,
    `Model    : ${ctx.model}`,
    `Checks   : ${results.length} (7 required${optional.length > 0 ? ` + ${optional.join(", ")} optional` : ""})`,
    "",
    renderTable(rows, headers),
    "",
    `${passed} passed, ${failed} failed`,
  ];
  return redact(`${headerLines.join("\n")}\n`, ctx.apiKey);
}
