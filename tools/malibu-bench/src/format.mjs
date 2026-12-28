import { formatUsdNanos } from "./bench.mjs";

function fixed(value, digits) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "-";
}

function receiptsLabel(offer) {
  return `${offer.receiptsVerified}/${offer.runsSent}`;
}

function totals(report) {
  let receipts = 0;
  let runs = 0;
  for (const offer of report.offers) {
    receipts += offer.receiptsVerified;
    runs += offer.runsSent;
  }
  return { receipts, runs };
}

/** Compact ASCII table (default terminal report). */
export function formatTable(report) {
  const headers = [
    "Offer",
    "TTFT ms",
    "Decode tok/s",
    "Total ms",
    "Out tok",
    "Cost (USD)",
    "Receipts",
  ];
  const rows = report.offers.map((offer) => [
    offer.offerId,
    fixed(offer.ttftMsAvg, 1),
    fixed(offer.decodeTpsAvg, 1),
    fixed(offer.totalMsAvg, 1),
    offer.outputTokens === null ? "-" : String(offer.outputTokens),
    formatUsdNanos(offer.costNanos),
    receiptsLabel(offer),
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length)),
  );
  const border = `+${widths.map((width) => "-".repeat(width + 2)).join("+")}+`;
  const renderRow = (cells) =>
    `| ${cells.map((cell, index) => cell.padEnd(widths[index])).join(" | ")} |`;

  const lines = [
    `Malibu Exchange benchmark - model ${report.model} - ${report.runsPerOffer} run(s)/offer - ${report.baseUrl}`,
    border,
    renderRow(headers),
    border,
    ...rows.map(renderRow),
    border,
  ];
  if (rows.length === 0) {
    lines.push("No runs executed.");
  }
  const { receipts, runs } = totals(report);
  lines.push("");
  lines.push(
    `Total cost: ${formatUsdNanos(report.totalCostNanos)} | receipts verified: ${receipts}/${runs}`,
  );
  if (report.stoppedReason) {
    lines.push(`Stopped: ${report.stoppedReason}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Shareable Markdown report. */
export function formatMarkdown(report) {
  const { receipts, runs } = totals(report);
  const lines = [
    "# Malibu Exchange benchmark",
    "",
    `- **Model:** \`${report.model}\``,
    `- **Base URL:** ${report.baseUrl}`,
    `- **Runs per offer:** ${report.runsPerOffer}`,
    `- **Max tokens:** ${report.maxTokens}`,
    `- **Generated:** ${report.generatedAt}`,
    `- **Total cost:** ${formatUsdNanos(report.totalCostNanos)}`,
    `- **Receipts verified:** ${receipts}/${runs}`,
    "",
  ];
  if (report.offers.length === 0) {
    lines.push("No runs executed.");
  } else {
    lines.push("| Offer | TTFT (ms) | Decode tok/s | Total (ms) | Output tokens | Cost (USD) | Receipts |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const offer of report.offers) {
      lines.push(
        `| ${offer.offerId} | ${fixed(offer.ttftMsAvg, 1)} | ${fixed(offer.decodeTpsAvg, 1)} | ${fixed(offer.totalMsAvg, 1)} | ${
          offer.outputTokens === null ? "-" : offer.outputTokens
        } | ${formatUsdNanos(offer.costNanos)} | ${receiptsLabel(offer)} |`,
      );
    }
  }
  if (report.stoppedReason) {
    lines.push("");
    lines.push(`> Stopped: ${report.stoppedReason}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatReport(report, format) {
  if (format === "json") {
    return `${JSON.stringify(report, null, 2)}\n`;
  }
  if (format === "markdown") {
    return formatMarkdown(report);
  }
  return formatTable(report);
}
