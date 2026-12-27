//! Strict unpadded base64url (RFC 4648 Section 5) encoding and decoding.

use crate::Error;

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn sextet(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

/// Decode an unpadded base64url string strictly.
///
/// Rejects padding (`=`), characters outside `[A-Za-z0-9_-]`, inputs where
/// `len % 4 == 1`, and non-canonical trailing bits (the decoded bytes must
/// re-encode to the exact input string).
pub fn decode_strict(input: &str) -> Result<Vec<u8>, Error> {
    if input.contains('=') {
        return Err(Error::Base64Url("padding is not allowed".to_owned()));
    }
    if input.len() % 4 == 1 {
        return Err(Error::Base64Url(format!(
            "invalid length {} (len % 4 == 1)",
            input.len()
        )));
    }
    let bytes = input.as_bytes();
    let mut values = Vec::with_capacity(bytes.len());
    for &b in bytes {
        let v = sextet(b).ok_or_else(|| {
            Error::Base64Url(format!("invalid character {:?} in input", b as char))
        })?;
        values.push(v);
    }

    let mut out = Vec::with_capacity(values.len() / 4 * 3 + 2);
    let mut chunks = values.chunks_exact(4);
    for c in &mut chunks {
        out.push((c[0] << 2) | (c[1] >> 4));
        out.push((c[1] << 4) | (c[2] >> 2));
        out.push((c[2] << 6) | c[3]);
    }
    let rem = chunks.remainder();
    match rem.len() {
        0 => {}
        2 => {
            out.push((rem[0] << 2) | (rem[1] >> 4));
            // The low 4 bits of the second sextet are trailing bits and must be zero.
            if rem[1] & 0x0f != 0 {
                return Err(Error::Base64Url("non-canonical trailing bits".to_owned()));
            }
        }
        3 => {
            out.push((rem[0] << 2) | (rem[1] >> 4));
            out.push((rem[1] << 4) | (rem[2] >> 2));
            // The low 2 bits of the third sextet are trailing bits and must be zero.
            if rem[2] & 0x03 != 0 {
                return Err(Error::Base64Url("non-canonical trailing bits".to_owned()));
            }
        }
        _ => {
            return Err(Error::Base64Url("invalid length (len % 4 == 1)".to_owned()));
        }
    }

    // Defense in depth: the decoder above is already canonical, but make the
    // roundtrip guarantee explicit.
    if encode_unpadded(&out) != input {
        return Err(Error::Base64Url("non-canonical trailing bits".to_owned()));
    }
    Ok(out)
}

/// Encode bytes as unpadded base64url.
pub fn encode_unpadded(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut chunks = bytes.chunks_exact(3);
    for c in &mut chunks {
        out.push(ALPHABET[(c[0] >> 2) as usize] as char);
        out.push(ALPHABET[(((c[0] & 0x03) << 4) | (c[1] >> 4)) as usize] as char);
        out.push(ALPHABET[(((c[1] & 0x0f) << 2) | (c[2] >> 6)) as usize] as char);
        out.push(ALPHABET[(c[2] & 0x3f) as usize] as char);
    }
    match chunks.remainder() {
        [] => {}
        [a] => {
            out.push(ALPHABET[(a >> 2) as usize] as char);
            out.push(ALPHABET[((a & 0x03) << 4) as usize] as char);
        }
        [a, b] => {
            out.push(ALPHABET[(a >> 2) as usize] as char);
            out.push(ALPHABET[(((a & 0x03) << 4) | (b >> 4)) as usize] as char);
            out.push(ALPHABET[((b & 0x0f) << 2) as usize] as char);
        }
        _ => unreachable!("chunks_exact(3) leaves at most 2 bytes"),
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_known_values() {
        assert_eq!(decode_strict("").unwrap(), b"");
        assert_eq!(decode_strict("AA").unwrap(), [0u8]);
        assert_eq!(decode_strict("AAA").unwrap(), [0u8, 0u8]);
        assert_eq!(decode_strict("AAAA").unwrap(), [0u8, 0u8, 0u8]);
        assert_eq!(encode_unpadded(&[0xfb, 0xff]), "-_8");
        assert_eq!(decode_strict("-_8").unwrap(), [0xfb, 0xff]);
    }

    #[test]
    fn rejects_padding_and_bad_alphabet() {
        for bad in ["AA==", "AAA=", "A+AA", "A/AA", "AA A", "AA\n", "ÿ"] {
            assert!(decode_strict(bad).is_err(), "expected reject for {bad:?}");
        }
    }

    #[test]
    fn rejects_bad_length_and_trailing_bits() {
        assert!(decode_strict("AAAAA").is_err());
        assert!(decode_strict("AB").is_err());
        assert!(decode_strict("AAB").is_err());
        // 3-char form where the final sextet has non-zero low bits.
        assert!(decode_strict("AAB").is_err());
        assert!(decode_strict("AAC").is_err());
        assert!(decode_strict("AAD").is_err());
        assert!(decode_strict("AAE").is_ok());
    }
}
