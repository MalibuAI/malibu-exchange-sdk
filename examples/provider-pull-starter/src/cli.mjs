import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { parseManifest, verifySignedBid } from "./bid.mjs";
import { loadConfig } from "./config.mjs";
import { generateSigningKey, writeSigningKeyFile } from "./keys.mjs";
import { startManifestServer } from "./manifest-server.mjs";
import { runPricingLoop } from "./pricing.mjs";

export const VERSION = "0.1.0";

const here = path.dirname(fileURLToPath(import.meta.url));

export const USAGE = `provider-pull-starter - Mode B Pull reference starter kit for Malibu Exchange

Commands:
  generate-key --out <file.pem> [--kid <kid>] [--force]
      Generate a dedicated Ed25519 signing key (private key stays local, never committed)
      and print the kid + pubkey_b64 to register with the exchange.

  serve --config <config.json>
      Start the minimal manifest server (HTTPS by default; local HTTP only when
      server.allow_insecure_http is true) serving GET /offers.json.

  price --config <config.json> [--once]
      Run the auto-pricing loop: poll standing-demand and live offers, compute
      floor-safe quotes, sign ce-bid/v1 bids and atomically update the manifest.
      --once runs a single iteration and prints a JSON summary.

  verify-bid --manifest <offers.json> --pubkey <b64> [--kid <kid>] [--ref-time-ms <ms>]
      Verify every signed ce-bid/v1 bid in a strict {"seq_epoch", "bids"} manifest
      offline (strict base64url, canonical JCS, Ed25519 signature, BidV1 shape).

  verify-vectors [--vectors <path>]
      Verify the golden ce-bid/v1 vectors in vectors/receipt-v1.json with this
      starter's verifier (default path: repository vectors/receipt-v1.json).

  -h, --help       Show this help
  --version        Print the version

Exit codes: 0 ok, 1 runtime/verification error, 2 usage error.`;

class UsageError extends Error {}

function parseCommandArgs(args, options) {
  try {
    const { values } = parseArgs({ args, options, allowPositionals: false, strict: true });
    return values;
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function resolveConfigPaths(config, configPath) {
  const baseDir = path.dirname(path.resolve(configPath));
  const clone = structuredClone(config);
  const resolvePath = (value) => (path.isAbsolute(value) ? value : path.resolve(baseDir, value));
  clone.provider.signing_key_path = resolvePath(clone.provider.signing_key_path);
  clone.provider.manifest_path = resolvePath(clone.provider.manifest_path);
  if (clone.server.tls !== null && clone.server.tls !== undefined) {
    clone.server.tls.cert_path = resolvePath(clone.server.tls.cert_path);
    clone.server.tls.key_path = resolvePath(clone.server.tls.key_path);
  }
  return clone;
}

function runGenerateKey(args) {
  const values = parseCommandArgs(args, {
    out: { type: "string" },
    kid: { type: "string" },
    force: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  });
  if (values.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const out = values.out?.trim();
  if (!out) {
    throw new UsageError("--out is required");
  }
  const { privateKeyPem, publicKeyB64 } = generateSigningKey();
  const kid = values.kid?.trim() || `pull-${publicKeyB64.slice(0, 8)}`;
  if (kid.length === 0) {
    throw new UsageError("--kid must not be empty");
  }
  try {
    writeSigningKeyFile(out, privateKeyPem, { force: values.force === true });
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`signing key file already exists: ${out} (use --force to overwrite)`);
    }
    throw error;
  }
  const resolved = path.resolve(out);
  const stdout = [
    `Generated Ed25519 signing key: ${resolved}`,
    `kid: ${kid}`,
    `pubkey_b64: ${publicKeyB64}`,
    "Register kid + pubkey_b64 with Malibu Exchange before publishing pull offers.",
    "Keep the private key local (mode 0600); .secrets/ is git-ignored.",
    "",
  ].join("\n");
  return { exitCode: 0, stdout, stderr: "" };
}

async function runServe(args) {
  const values = parseCommandArgs(args, {
    config: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  });
  if (values.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const configPath = values.config?.trim();
  if (!configPath) {
    throw new UsageError("--config is required");
  }
  const config = resolveConfigPaths(loadConfig(configPath), configPath);
  const started = await startManifestServer({ config, manifestPath: config.provider.manifest_path });
  const isTls = config.server.tls !== null && config.server.tls !== undefined;
  const stdout = [
    `Serving ${isTls ? "HTTPS" : "HTTP (insecure local mode)"} manifest at ${started.url}`,
    `Manifest file: ${config.provider.manifest_path}`,
    "",
  ].join("\n");
  return { exitCode: 0, stdout, stderr: "" };
}

function formatSummary(result) {
  const lines = [
    `Wrote ${result.manifest_path} (${result.offer_count} offer(s), issued_at_ms=${result.issued_at_ms})`,
  ];
  for (const offer of result.offers) {
    const pricing = offer.pricing;
    const ceiling =
      offer.demand_ceiling_micro_usd_per_mtok === null
        ? "none"
        : String(offer.demand_ceiling_micro_usd_per_mtok);
    lines.push(
      `- ${offer.offer_id} revision=${offer.revision} input=${pricing.input_micro_usd_per_mtok} ` +
        `cache_read=${pricing.cache_read_micro_usd_per_mtok} ` +
        `cache_write_short=${pricing.cache_write_short_micro_usd_per_mtok} ` +
        `cache_write_long=${pricing.cache_write_long_micro_usd_per_mtok} ` +
        `output=${pricing.output_micro_usd_per_mtok} ceiling=${ceiling} ` +
        `competitors=${offer.competitor_count}`,
    );
    for (const note of offer.notes) {
      lines.push(`  note: ${note}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function runPrice(args) {
  const values = parseCommandArgs(args, {
    config: { type: "string" },
    once: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  });
  if (values.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const configPath = values.config?.trim();
  if (!configPath) {
    throw new UsageError("--config is required");
  }
  const config = resolveConfigPaths(loadConfig(configPath), configPath);
  const input = {
    config,
    signingKeyPath: config.provider.signing_key_path,
    manifestPath: config.provider.manifest_path,
  };
  if (values.once === true) {
    const result = await runPricingLoop(input, { once: true });
    return { exitCode: 0, stdout: formatSummary(result), stderr: "" };
  }
  const started = `Starting auto-pricing loop (every ${config.pricing_loop.poll_interval_ms} ms); writing ${config.provider.manifest_path}\n`;
  runPricingLoop(input, {
    once: false,
    onIteration: (result) => {
      process.stdout.write(formatSummary(result));
    },
    onError: (error) => {
      process.stderr.write(`pricing iteration failed: ${error instanceof Error ? error.message : String(error)}\n`);
    },
  }).catch((error) => {
    process.stderr.write(`pricing loop stopped: ${error instanceof Error ? error.message : String(error)}\n`);
  });
  return { exitCode: 0, stdout: started, stderr: "" };
}

function runVerifyBid(args) {
  const values = parseCommandArgs(args, {
    manifest: { type: "string" },
    pubkey: { type: "string" },
    kid: { type: "string" },
    "ref-time-ms": { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  });
  if (values.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const manifestPath = values.manifest?.trim();
  const pubkey = values.pubkey?.trim();
  if (!manifestPath) {
    throw new UsageError("--manifest is required");
  }
  if (!pubkey) {
    throw new UsageError("--pubkey is required");
  }
  let refTimeMs = Date.now();
  if (values["ref-time-ms"] !== undefined) {
    refTimeMs = Number(values["ref-time-ms"]);
    if (!Number.isSafeInteger(refTimeMs) || refTimeMs < 0) {
      throw new UsageError("--ref-time-ms must be a non-negative integer");
    }
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`cannot read manifest ${manifestPath}: ${error.message}`);
  }
  const offers = parseManifest(manifest);
  if (offers.length === 0) {
    throw new Error("manifest contains no offers");
  }
  const key = { pubkey_b64: pubkey, purpose: "bid" };
  const kid = values.kid?.trim();
  if (kid) {
    key.kid = kid;
  }
  const lines = [];
  for (const signedBid of offers) {
    const verified = verifySignedBid(key, signedBid, refTimeMs);
    lines.push(
      `OK offer=${verified.bid.offer_id} kid=${verified.signing.kid} revision=${verified.bid.revision} provider=${verified.bid.provider_id}`,
    );
  }
  lines.push(`Verified ${offers.length} bid(s).`);
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

function runVerifyVectors(args) {
  const values = parseCommandArgs(args, {
    vectors: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  });
  if (values.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const vectorsPath =
    values.vectors?.trim() || path.resolve(here, "../../../vectors/receipt-v1.json");
  let vectors;
  try {
    vectors = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
  } catch (error) {
    throw new Error(`cannot read vectors ${vectorsPath}: ${error.message}`);
  }
  const keys = vectors.keys;
  if (keys === null || typeof keys !== "object") {
    throw new Error("vectors file is missing keys");
  }
  const key = { kid: keys.provider_kid, pubkey_b64: keys.provider_pub_b64, purpose: "bid" };
  const lines = [];
  for (const name of ["bid_spot", "bid_promo", "bid_hosted"]) {
    if (vectors[name] === undefined) {
      throw new Error(`vectors file is missing ${name}`);
    }
    const verified = verifySignedBid(key, vectors[name], 0);
    lines.push(
      `OK ${name} offer=${verified.bid.offer_id} kid=${verified.signing.kid} revision=${verified.bid.revision}`,
    );
  }
  lines.push(`Verified 3 vector bid(s) against provider kid ${keys.provider_kid}.`);
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

export async function main(argv) {
  if (argv.length === 0) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `Error: missing command\n\n${USAGE}\n`,
    };
  }
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  if (command === "--version" || command === "version") {
    return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
  }
  try {
    switch (command) {
      case "generate-key":
        return runGenerateKey(rest);
      case "serve":
        return await runServe(rest);
      case "price":
        return await runPrice(rest);
      case "verify-bid":
        return runVerifyBid(rest);
      case "verify-vectors":
        return runVerifyVectors(rest);
      default:
        throw new UsageError(`unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      return { exitCode: 2, stdout: "", stderr: `Error: ${error.message}\n\n${USAGE}\n` };
    }
    const code = error && typeof error === "object" && typeof error.code === "string" ? `${error.code}: ` : "";
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `Error: ${code}${message}\n` };
  }
}
