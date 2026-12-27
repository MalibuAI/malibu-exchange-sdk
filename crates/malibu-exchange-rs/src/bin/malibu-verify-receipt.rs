//! `malibu-verify-receipt`: verify a Malibu Exchange receipt bundle offline.

use std::io::Read;
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use malibu_exchange_rs::{verify_receipt_bundle, KeyRing, ReceiptBundle};
use serde_json::Value;

const USAGE: &str = "\
Usage: malibu-verify-receipt --keys <keys-file> [--bundle <bundle-file>|-] [--ref-time-ms <ms>]

Reads a receipt bundle JSON ({core_env, buyer_env, provider_env}) and verifies it
offline against the Ed25519 exchange keys in <keys-file>. The bundle defaults to
stdin when --bundle is omitted or is \"-\".

<keys-file> may be:
  - the well-known key document: {\"keys\": [PublicKeyEntry, ...]}
  - a bare array of PublicKeyEntry objects
  - the golden-vector shape: {\"exchange_kid\": \"...\", \"exchange_pub_b64\": \"...\"}

Exit codes: 0 valid, 1 invalid receipt, 2 bad usage or I/O error.
";

struct Args {
    keys: Option<String>,
    bundle: Option<String>,
    ref_time_ms: Option<u64>,
    help: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        keys: None,
        bundle: None,
        ref_time_ms: None,
        help: false,
    };
    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--keys" | "-k" => {
                args.keys = Some(
                    iter.next()
                        .ok_or_else(|| "--keys requires a path".to_owned())?,
                );
            }
            "--bundle" | "-b" => {
                args.bundle = Some(
                    iter.next()
                        .ok_or_else(|| "--bundle requires a path or '-'".to_owned())?,
                );
            }
            "--ref-time-ms" => {
                let raw = iter
                    .next()
                    .ok_or_else(|| "--ref-time-ms requires an integer".to_owned())?;
                args.ref_time_ms = Some(
                    raw.parse::<u64>()
                        .map_err(|_| format!("invalid --ref-time-ms value: {raw}"))?,
                );
            }
            "--help" | "-h" => {
                args.help = true;
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(args)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn load_key_ring(text: &str) -> Result<KeyRing, String> {
    let value: Value = serde_json::from_str(text).map_err(|e| format!("invalid keys JSON: {e}"))?;
    if let Some(exchange_pub) = value.get("exchange_pub_b64").and_then(Value::as_str) {
        let kid = value
            .get("exchange_kid")
            .and_then(Value::as_str)
            .ok_or_else(|| "exchange_kid is required alongside exchange_pub_b64".to_owned())?;
        return KeyRing::from_raw(kid, exchange_pub).map_err(|e| e.to_string());
    }
    KeyRing::from_json_str(text).map_err(|e| e.to_string())
}

fn read_bundle(path: Option<&str>) -> Result<ReceiptBundle, String> {
    let text = match path {
        None | Some("-") => {
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .map_err(|e| format!("failed to read bundle from stdin: {e}"))?;
            buf
        }
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| format!("failed to read bundle {path}: {e}"))?,
    };
    serde_json::from_str(&text).map_err(|e| format!("invalid receipt bundle JSON: {e}"))
}

fn run() -> Result<ExitCode, String> {
    let args = parse_args()?;
    if args.help {
        print!("{USAGE}");
        return Ok(ExitCode::SUCCESS);
    }
    let keys_path = args
        .keys
        .ok_or_else(|| "--keys <keys-file> is required".to_owned())?;
    let keys_text = std::fs::read_to_string(&keys_path)
        .map_err(|e| format!("failed to read keys file {keys_path}: {e}"))?;
    let ring = load_key_ring(&keys_text)?;
    let bundle = read_bundle(args.bundle.as_deref())?;
    let ref_time_ms = args.ref_time_ms.unwrap_or_else(now_ms);

    match verify_receipt_bundle(&ring, &bundle, ref_time_ms) {
        Ok(verified) => {
            println!(
                "OK job_id={} buyer_debit_nanos={} core_sha256={}",
                verified.core.job_id, verified.buyer.buyer_price.total_nanos, verified.core_sha256
            );
            Ok(ExitCode::SUCCESS)
        }
        Err(error) => {
            eprintln!("INVALID: {error}");
            Ok(ExitCode::from(1))
        }
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(message) => {
            eprintln!("error: {message}\n\n{USAGE}");
            ExitCode::from(2)
        }
    }
}
