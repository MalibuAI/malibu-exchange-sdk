package malibuexchange

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
)

// KeyPurpose is what a verification key may be used for.
type KeyPurpose string

const (
	PurposeReceipt KeyPurpose = "receipt"
	PurposeBid     KeyPurpose = "bid"
)

// PublicKeyEntry is one entry of /v1/exchange/.well-known/keys.json
// (OpenAPI PublicKeyEntry).
type PublicKeyEntry struct {
	Kid             string  `json:"kid"`
	Purpose         string  `json:"purpose"`
	PubkeyB64       string  `json:"pubkey_b64"`
	NotBeforeMS     *int64  `json:"not_before_ms,omitempty"`
	NotAfterMS      *int64  `json:"not_after_ms,omitempty"`
	RevokedAtMS     *int64  `json:"revoked_at_ms,omitempty"`
	CompromisedAtMS *int64  `json:"compromised_at_ms,omitempty"`
	Status          *string `json:"status,omitempty"`
}

// KeyRing is a set of public keys looked up by kid.
type KeyRing struct {
	entries []PublicKeyEntry
}

func validateKeyEntry(entry PublicKeyEntry, index int) error {
	what := fmt.Sprintf("keys[%d]", index)
	checks := []struct {
		key   string
		value *int64
	}{
		{"not_before_ms", entry.NotBeforeMS},
		{"not_after_ms", entry.NotAfterMS},
		{"revoked_at_ms", entry.RevokedAtMS},
		{"compromised_at_ms", entry.CompromisedAtMS},
	}
	for _, check := range checks {
		if check.value != nil && (*check.value < 0 || uint64(*check.value) > MaxSafeInteger) {
			return newError(CodeInvalidPayload, what+"."+check.key+" must be a non-negative safe integer or null")
		}
	}
	return nil
}

// NewKeyRing validates and copies key entries into a KeyRing.
func NewKeyRing(entries []PublicKeyEntry) (*KeyRing, error) {
	copied := make([]PublicKeyEntry, len(entries))
	for i, entry := range entries {
		if err := validateKeyEntry(entry, i); err != nil {
			return nil, err
		}
		copied[i] = entry
	}
	return &KeyRing{entries: copied}, nil
}

// ParseKeyRing parses either a {"keys":[...]} well-known document or a bare
// array of PublicKeyEntry.
func ParseKeyRing(data []byte) (*KeyRing, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, newError(CodeJSON, "empty key document")
	}
	var entries []PublicKeyEntry
	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &entries); err != nil {
			return nil, newError(CodeJSON, "invalid key document JSON: "+err.Error())
		}
		return NewKeyRing(entries)
	}
	var wrapper map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &wrapper); err != nil {
		return nil, newError(CodeJSON, "invalid key document JSON: "+err.Error())
	}
	rawKeys, ok := wrapper["keys"]
	if !ok {
		return nil, newError(CodeJSON, `expected a {"keys": [...]} object or a bare array`)
	}
	if err := json.Unmarshal(rawKeys, &entries); err != nil {
		return nil, newError(CodeJSON, "invalid key document JSON: "+err.Error())
	}
	return NewKeyRing(entries)
}

// KeyRingFromRaw builds a single-key ring with no restrictive validity window
// (useful for fixtures and tests).
func KeyRingFromRaw(kid, pubkeyB64, purpose string) (*KeyRing, error) {
	if purpose == "" {
		purpose = "both"
	}
	zero := int64(0)
	status := "active"
	return NewKeyRing([]PublicKeyEntry{{
		Kid:         kid,
		Purpose:     purpose,
		PubkeyB64:   pubkeyB64,
		NotBeforeMS: &zero,
		Status:      &status,
	}})
}

// Entries returns a copy of the key entries in the ring.
func (r *KeyRing) Entries() []PublicKeyEntry {
	out := make([]PublicKeyEntry, len(r.entries))
	copy(out, r.entries)
	return out
}

func (r *KeyRing) get(kid string) (PublicKeyEntry, bool) {
	for _, entry := range r.entries {
		if entry.Kid == kid {
			return entry, true
		}
	}
	return PublicKeyEntry{}, false
}

// CheckKeyValidity enforces spec section 4 against refTimeMS.
func CheckKeyValidity(entry PublicKeyEntry, refTimeMS int64) error {
	if (entry.Status != nil && *entry.Status == "compromised") || entry.CompromisedAtMS != nil {
		return newError(CodeKeyNotUsable, fmt.Sprintf("key %s is compromised", entry.Kid))
	}
	if entry.NotBeforeMS != nil && refTimeMS < *entry.NotBeforeMS {
		return newError(CodeKeyNotUsable, fmt.Sprintf("key %s is not valid before %d ms (reference time %d ms)", entry.Kid, *entry.NotBeforeMS, refTimeMS))
	}
	if entry.NotAfterMS != nil && refTimeMS > *entry.NotAfterMS {
		return newError(CodeKeyNotUsable, fmt.Sprintf("key %s expired after %d ms (reference time %d ms)", entry.Kid, *entry.NotAfterMS, refTimeMS))
	}
	if entry.RevokedAtMS != nil && refTimeMS >= *entry.RevokedAtMS {
		return newError(CodeKeyNotUsable, fmt.Sprintf("key %s was revoked at %d ms (reference time %d ms)", entry.Kid, *entry.RevokedAtMS, refTimeMS))
	}
	return nil
}

func purposeAllows(entryPurpose string, requested KeyPurpose) bool {
	return entryPurpose == "both" ||
		(entryPurpose == string(PurposeReceipt) && requested == PurposeReceipt) ||
		(entryPurpose == string(PurposeBid) && requested == PurposeBid)
}

func parseRawEd25519PublicKey(kid, pubkeyB64 string) (ed25519.PublicKey, error) {
	raw, err := DecodeStrict(pubkeyB64)
	if err != nil {
		return nil, err
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, newError(CodeInvalidKey, fmt.Sprintf("key %s must be 32 bytes, got %d", kid, len(raw)))
	}
	return ed25519.PublicKey(raw), nil
}

// VerifyingKeyFor resolves a verifying key for kid, checking purpose and the
// validity window at refTimeMS.
func (r *KeyRing) VerifyingKeyFor(kid string, purpose KeyPurpose, refTimeMS int64) (ed25519.PublicKey, error) {
	entry, ok := r.get(kid)
	if !ok {
		return nil, newError(CodeUnknownKey, "unknown key id: "+kid)
	}
	if !purposeAllows(entry.Purpose, purpose) {
		return nil, newError(CodeKeyNotUsable, fmt.Sprintf("key %s purpose %q does not allow %q", entry.Kid, entry.Purpose, purpose))
	}
	if err := CheckKeyValidity(entry, refTimeMS); err != nil {
		return nil, err
	}
	return parseRawEd25519PublicKey(entry.Kid, entry.PubkeyB64)
}
