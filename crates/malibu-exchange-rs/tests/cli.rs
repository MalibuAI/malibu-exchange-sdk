//! CLI tests for `malibu-verify-receipt`.

use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use malibu_exchange_rs::{base64url, ReceiptBundle};
use serde_json::Value;

const BIN: &str = env!("CARGO_BIN_EXE_malibu-verify-receipt");

fn vectors() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../vectors/receipt-v1.json"
    )))
    .unwrap()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "malibu-verify-receipt-{}-{tag}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn cli_verifies_golden_bundle_and_rejects_tampering() {
    let v = vectors();
    let dir = temp_dir("golden");
    let keys_path = dir.join("keys.json");
    std::fs::write(
        &keys_path,
        serde_json::json!({
            "exchange_kid": v["keys"]["exchange_kid"],
            "exchange_pub_b64": v["keys"]["exchange_pub_b64"],
        })
        .to_string(),
    )
    .unwrap();

    // Receipt bundle from the first golden vector (strip the vector's `name`).
    let mut rc = v["receipts"][0].clone();
    rc.as_object_mut().unwrap().remove("name");
    let bundle: ReceiptBundle = serde_json::from_value(rc).unwrap();
    let bundle_json = serde_json::to_string(&bundle).unwrap();
    let bundle_path = dir.join("bundle.json");
    std::fs::write(&bundle_path, &bundle_json).unwrap();
    let keys_arg = keys_path.to_str().unwrap().to_owned();
    let bundle_arg = bundle_path.to_str().unwrap().to_owned();

    // Valid bundle -> exit 0 and summary on stdout.
    let out = Command::new(BIN)
        .args([
            "--keys",
            &keys_arg,
            "--bundle",
            &bundle_arg,
            "--ref-time-ms",
            "0",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("OK job_id="), "stdout: {stdout}");
    assert!(
        stdout.contains("buyer_debit_nanos=237300"),
        "stdout: {stdout}"
    );

    // Bundle on stdin (no --bundle flag).
    let mut child = Command::new(BIN)
        .args(["--keys", &keys_arg, "--ref-time-ms", "0"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(bundle_json.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("OK"));

    // Tampered payload bytes -> exit 1 with INVALID on stderr.
    let mut tampered = bundle.clone();
    let mut raw = base64url::decode_strict(&tampered.buyer_env.raw_jcs_b64).unwrap();
    let mid = raw.len() / 2;
    raw[mid] ^= 0x01;
    tampered.buyer_env.raw_jcs_b64 = base64url::encode_unpadded(&raw);
    let tampered_path = dir.join("tampered.json");
    std::fs::write(&tampered_path, serde_json::to_string(&tampered).unwrap()).unwrap();
    let out = Command::new(BIN)
        .args([
            "--keys",
            &keys_arg,
            "--bundle",
            tampered_path.to_str().unwrap(),
            "--ref-time-ms",
            "0",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("INVALID:"));

    // Well-known keys document shape works too.
    let well_known = serde_json::json!({
        "keys": [{
            "kid": v["keys"]["exchange_kid"],
            "purpose": "both",
            "pubkey_b64": v["keys"]["exchange_pub_b64"],
            "not_before_ms": 0,
            "not_after_ms": null,
            "revoked_at_ms": null,
            "compromised_at_ms": null,
            "status": "active"
        }]
    });
    let wk_path = dir.join("well-known.json");
    std::fs::write(&wk_path, well_known.to_string()).unwrap();
    let out = Command::new(BIN)
        .args([
            "--keys",
            wk_path.to_str().unwrap(),
            "--bundle",
            &bundle_arg,
            "--ref-time-ms",
            "0",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // Expired/revoked key at the reference time -> exit 1.
    let expired_keys = dir.join("expired-keys.json");
    std::fs::write(
        &expired_keys,
        serde_json::json!({
            "keys": [{
                "kid": v["keys"]["exchange_kid"],
                "purpose": "both",
                "pubkey_b64": v["keys"]["exchange_pub_b64"],
                "not_before_ms": 0,
                "not_after_ms": 100,
                "revoked_at_ms": null,
                "compromised_at_ms": null,
                "status": "active"
            }]
        })
        .to_string(),
    )
    .unwrap();
    let out = Command::new(BIN)
        .args([
            "--keys",
            expired_keys.to_str().unwrap(),
            "--bundle",
            &bundle_arg,
            "--ref-time-ms",
            "1000",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));

    // Missing --keys -> exit 2.
    let out = Command::new(BIN)
        .args(["--bundle", &bundle_arg])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));

    let _ = std::fs::remove_dir_all(&dir);
}
