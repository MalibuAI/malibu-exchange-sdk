package malibuexchange

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// DetachedEnvelope is an Ed25519-signed JSON envelope (OpenAPI
// DetachedEnvelope).
type DetachedEnvelope struct {
	Schema    string `json:"schema"`
	Kid       string `json:"kid"`
	RawJCSB64 string `json:"raw_jcs_b64"`
	SigB64    string `json:"sig_b64"`
}

// VerifiedEnvelope is a verified detached envelope.
type VerifiedEnvelope struct {
	// RawBytes are the exact signed canonical JCS bytes.
	RawBytes []byte
	// Parsed is the verified canonical JSON object.
	Parsed map[string]any
}

// VerifyDetachedEnvelope verifies a detached envelope against ring at
// refTimeMS (spec sections 2 and 3):
//  1. schema equals expectedSchema
//  2. strict unpadded base64url decoding of payload and signature
//  3. Ed25519 signature over schema + "\n" || raw_jcs_bytes, checked before
//     parsing the JSON
//  4. strict UTF-8, JSON object root, no exchange_sig, safe numbers and a
//     byte-for-byte canonical JCS roundtrip
func VerifyDetachedEnvelope(ring *KeyRing, env DetachedEnvelope, expectedSchema string, refTimeMS int64) (*VerifiedEnvelope, error) {
	if env.Schema != expectedSchema {
		return nil, newError(CodeSchemaMismatch, fmt.Sprintf("schema mismatch: expected %s, got %s", expectedSchema, env.Schema))
	}
	if env.Kid == "" {
		return nil, newError(CodeInvalidEnvelope, "empty kid")
	}
	rawBytes, err := DecodeStrict(env.RawJCSB64)
	if err != nil {
		return nil, err
	}
	sigBytes, err := DecodeStrict(env.SigB64)
	if err != nil {
		return nil, err
	}
	if len(sigBytes) != ed25519.SignatureSize {
		return nil, newError(CodeInvalidEnvelope, fmt.Sprintf("signature must be 64 bytes, got %d", len(sigBytes)))
	}
	verifyingKey, err := ring.VerifyingKeyFor(env.Kid, PurposeReceipt, refTimeMS)
	if err != nil {
		return nil, err
	}
	message := make([]byte, 0, len(env.Schema)+1+len(rawBytes))
	message = append(message, env.Schema...)
	message = append(message, '\n')
	message = append(message, rawBytes...)
	if !ed25519.Verify(verifyingKey, message, sigBytes) {
		return nil, newError(CodeBadSignature, fmt.Sprintf("signature verification failed for %s with %s", env.Schema, env.Kid))
	}
	parsed, err := ParseCanonicalObject(rawBytes)
	if err != nil {
		return nil, err
	}
	return &VerifiedEnvelope{RawBytes: rawBytes, Parsed: parsed}, nil
}

// SHA256Hex returns the lowercase hex SHA-256 of arbitrary bytes.
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
