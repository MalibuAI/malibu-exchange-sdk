//! Canonical JSON (JCS) serialization and validation for signed payloads.
//!
//! Rules implemented (see `spec/receipt-verification.md` section 3):
//! - root value must be a plain JSON object
//! - `exchange_sig` must not appear in the signed payload
//! - numbers are safe non-negative integers `0..=2^53-1`
//! - strings contain no unpaired UTF-16 surrogates (guaranteed by Rust/&serde_json)
//! - object keys are sorted by UTF-16 code unit order
//! - re-serializing the parsed value must reproduce the signed bytes exactly

use serde_json::Value;

use crate::Error;

/// Largest integer that is exactly representable in a JCS payload (`2^53 - 1`).
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// UTF-16 code unit order (matches JavaScript string comparison).
fn cmp_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn push_json_string(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{09}' => out.push_str("\\t"),
            '\u{0a}' => out.push_str("\\n"),
            '\u{0c}' => out.push_str("\\f"),
            '\u{0d}' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_canonical(value: &Value, out: &mut String) -> Result<(), Error> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                if u > MAX_SAFE_INTEGER {
                    return Err(Error::UnsafeNumber(format!("{u} exceeds 2^53 - 1")));
                }
                out.push_str(&u.to_string());
            } else if let Some(i) = n.as_i64() {
                return Err(Error::UnsafeNumber(format!(
                    "{i} is negative; only 0..=2^53-1 are allowed"
                )));
            } else {
                return Err(Error::UnsafeNumber(format!(
                    "{n} is not a non-negative integer"
                )));
            }
        }
        Value::String(s) => push_json_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| cmp_utf16(a, b));
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_json_string(key, out);
                out.push(':');
                write_canonical(&map[*key], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Serialize a JSON value as canonical JCS.
///
/// Fails if the value contains a number that is not a safe non-negative
/// integer.
pub fn canonicalize(value: &Value) -> Result<String, Error> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Ok(out)
}

/// Parse signed bytes as a canonical JCS JSON object.
///
/// Returns the parsed value only when:
/// - the bytes are strict UTF-8,
/// - they parse as a JSON object,
/// - the root object does not contain `exchange_sig`,
/// - all numbers are safe non-negative integers, and
/// - canonicalizing the parsed value reproduces the exact input bytes.
pub fn parse_canonical_object(raw: &[u8]) -> Result<Value, Error> {
    let text = std::str::from_utf8(raw).map_err(|_| Error::InvalidUtf8)?;
    let value: Value = serde_json::from_str(text).map_err(|e| Error::Json(e.to_string()))?;
    let object = value.as_object().ok_or(Error::NotAnObject)?;
    if object.contains_key("exchange_sig") {
        return Err(Error::ForbiddenExchangeSig);
    }
    let canonical = canonicalize(&value)?;
    if canonical.as_bytes() != raw {
        return Err(Error::NonCanonicalJcs(diff_summary(
            raw,
            canonical.as_bytes(),
        )));
    }
    Ok(value)
}

fn diff_summary(raw: &[u8], canonical: &[u8]) -> String {
    let pos = raw.iter().zip(canonical.iter()).position(|(a, b)| a != b);
    match pos {
        Some(i) => format!(
            "bytes differ at offset {i} (signed {} bytes, canonical {} bytes)",
            raw.len(),
            canonical.len()
        ),
        None => format!(
            "length mismatch (signed {} bytes, canonical {} bytes)",
            raw.len(),
            canonical.len()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sorts_keys_and_escapes_like_jcs() {
        let value = json!({
            "b": 1,
            "a": "line\n\"quoted\"\\\u{0001}\u{0008}\u{000c}\u{000d}\u{0009}",
            "é": true,
            "z": [null, 0, 9007199254740991u64, "ok/é"]
        });
        assert_eq!(
            canonicalize(&value).unwrap(),
            "{\"a\":\"line\\n\\\"quoted\\\"\\\\\\u0001\\b\\f\\r\\t\",\"b\":1,\"z\":[null,0,9007199254740991,\"ok/é\"],\"é\":true}"
        );
    }

    #[test]
    fn uses_utf16_code_unit_order_not_code_point_order() {
        // U+1F600 is encoded as a surrogate pair (0xD83D 0xDE00), which sorts
        // before U+E000 in UTF-16 code unit order.
        let value = json!({ "\u{e000}": 1, "\u{1f600}": 2 });
        assert_eq!(canonicalize(&value).unwrap(), "{\"😀\":2,\"\":1}");
    }

    #[test]
    fn rejects_unsafe_numbers() {
        for raw in [
            "{\"a\":-1}",
            "{\"a\":1.5}",
            "{\"a\":1e2}",
            "{\"a\":9007199254740992}",
            "{\"a\":[{\"b\":1.0}]}",
        ] {
            let v: Value = serde_json::from_str(raw).unwrap();
            assert!(canonicalize(&v).is_err(), "expected reject for {raw}");
        }
    }

    #[test]
    fn parse_canonical_object_checks_roundtrip() {
        assert!(parse_canonical_object(br#"{"a":1,"b":"x"}"#).is_ok());
        // whitespace
        assert!(matches!(
            parse_canonical_object(br#"{"a": 1}"#),
            Err(Error::NonCanonicalJcs(_))
        ));
        // unsorted keys
        assert!(matches!(
            parse_canonical_object(br#"{"b":1,"a":2}"#),
            Err(Error::NonCanonicalJcs(_))
        ));
        // duplicate keys do not survive the roundtrip
        assert!(matches!(
            parse_canonical_object(br#"{"a":1,"a":1}"#),
            Err(Error::NonCanonicalJcs(_))
        ));
        // forbidden exchange_sig
        assert!(matches!(
            parse_canonical_object(br#"{"exchange_sig":"x"}"#),
            Err(Error::ForbiddenExchangeSig)
        ));
        // root must be an object
        assert!(matches!(
            parse_canonical_object(br#"[1,2]"#),
            Err(Error::NotAnObject)
        ));
        // invalid UTF-8
        assert!(matches!(
            parse_canonical_object(b"\xff\xfe"),
            Err(Error::InvalidUtf8)
        ));
        // lone surrogate escape is rejected by the JSON parser
        assert!(matches!(
            parse_canonical_object(br#"{"a":"\ud800"}"#),
            Err(Error::Json(_))
        ));
    }
}
