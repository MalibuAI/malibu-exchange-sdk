package malibuexchange

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"os"
	"testing"
)

type testKey struct {
	kid  string
	pub  ed25519.PublicKey
	priv ed25519.PrivateKey
	ring *KeyRing
}

func newTestKey(t *testing.T, kid, purpose string) *testKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	ring, err := KeyRingFromRaw(kid, EncodeUnpadded(pub), purpose)
	if err != nil {
		t.Fatalf("ring: %v", err)
	}
	return &testKey{kid: kid, pub: pub, priv: priv, ring: ring}
}

func signRaw(priv ed25519.PrivateKey, kid, schema string, raw []byte) DetachedEnvelope {
	message := append([]byte(schema+"\n"), raw...)
	sig := ed25519.Sign(priv, message)
	return DetachedEnvelope{
		Schema:    schema,
		Kid:       kid,
		RawJCSB64: EncodeUnpadded(raw),
		SigB64:    EncodeUnpadded(sig),
	}
}

func signPayload(t *testing.T, priv ed25519.PrivateKey, kid, schema string, payload map[string]any) DetachedEnvelope {
	t.Helper()
	raw, err := CanonicalizeJCS(payload)
	if err != nil {
		t.Fatalf("canonicalize: %v", err)
	}
	return signRaw(priv, kid, schema, raw)
}

func int64Ptr(v int64) *int64    { return &v }
func stringPtr(v string) *string { return &v }
func boolPtr(v bool) *bool       { return &v }

type vectorReceipt struct {
	Name string `json:"name"`
	ReceiptBundle
}

type vectorFile struct {
	Keys struct {
		ExchangeKid    string `json:"exchange_kid"`
		ExchangePubB64 string `json:"exchange_pub_b64"`
		ProviderKid    string `json:"provider_kid"`
		ProviderPubB64 string `json:"provider_pub_b64"`
	} `json:"keys"`
	BidSpot     json.RawMessage    `json:"bid_spot"`
	BidPromo    json.RawMessage    `json:"bid_promo"`
	BidHosted   json.RawMessage    `json:"bid_hosted"`
	Receipts    []vectorReceipt    `json:"receipts"`
	Adjustments []DetachedEnvelope `json:"adjustments"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	data, err := os.ReadFile("../../vectors/receipt-v1.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vectors vectorFile
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	return vectors
}

func decodeEnvelopePayload(t *testing.T, env *DetachedEnvelope) map[string]any {
	t.Helper()
	raw, err := DecodeStrict(env.RawJCSB64)
	if err != nil {
		t.Fatalf("decode raw payload: %v", err)
	}
	parsed, err := ParseCanonicalObject(raw)
	if err != nil {
		t.Fatalf("parse payload: %v", err)
	}
	return parsed
}

func cloneMap(t *testing.T, m map[string]any) map[string]any {
	t.Helper()
	data, err := CanonicalizeJCS(m)
	if err != nil {
		t.Fatalf("clone canonicalize: %v", err)
	}
	clone, err := ParseCanonicalObject(data)
	if err != nil {
		t.Fatalf("clone parse: %v", err)
	}
	return clone
}

func assertErrorCode(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error code %q, got nil", want)
	}
	if got := ErrorCode(err); got != want {
		t.Fatalf("expected error code %q, got %q (%v)", want, got, err)
	}
}
