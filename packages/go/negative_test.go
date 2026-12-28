package malibuexchange

import (
	"crypto/ed25519"
	"encoding/json"
	"testing"
)

func envPtr(env DetachedEnvelope) *DetachedEnvelope { return &env }

func TestBase64URLStrict(t *testing.T) {
	invalid := []string{
		"AA==",
		"AAA=",
		"a+b",
		"a/b",
		"A",
		"AAAAA",
		"AA A",
		"AA\nA",
		"AB",
		"=",
	}
	for _, input := range invalid {
		if _, err := DecodeStrict(input); err == nil {
			t.Fatalf("DecodeStrict(%q) succeeded, want error", input)
		} else if ErrorCode(err) != CodeBase64URL {
			t.Fatalf("DecodeStrict(%q) code = %q, want %q", input, ErrorCode(err), CodeBase64URL)
		}
	}
	for _, input := range []string{"", "AA", "AAA", "AAAA", "AQ", "_w", "-_8"} {
		decoded, err := DecodeStrict(input)
		if err != nil {
			t.Fatalf("DecodeStrict(%q): %v", input, err)
		}
		if EncodeUnpadded(decoded) != input {
			t.Fatalf("roundtrip mismatch for %q", input)
		}
	}
}

func TestCanonicalJCS(t *testing.T) {
	canonical, err := CanonicalizeJCS(map[string]any{
		"b": "x\"\\\b\f\n\r\t\x1f\u2028",
		"a": uint64(1),
		"c": []any{true, nil},
	})
	if err != nil {
		t.Fatalf("CanonicalizeJCS: %v", err)
	}
	expected := `{"a":1,"b":"x\"\\\b\f\n\r\t\u001f` + "\u2028" + `","c":[true,null]}`
	if string(canonical) != expected {
		t.Fatalf("canonical = %s\nwant      %s", canonical, expected)
	}
	parsed, err := ParseCanonicalObject(canonical)
	if err != nil {
		t.Fatalf("ParseCanonicalObject: %v", err)
	}
	if got := parsed["a"].(uint64); got != 1 {
		t.Fatalf("parsed a = %d", got)
	}
}

func TestJCSKeysSortByUTF16CodeUnits(t *testing.T) {
	// 😀 (U+1F600) is D83D DE00 in UTF-16, which sorts before U+E000,
	// even though its UTF-8 bytes (F0 9F 98 80) sort after U+E000 (EE 80 80).
	canonical, err := CanonicalizeJCS(map[string]any{
		"\uE000":     1,
		"\U0001F600": 2,
	})
	if err != nil {
		t.Fatalf("CanonicalizeJCS: %v", err)
	}
	expected := "{\"\U0001F600\":2,\"\uE000\":1}"
	if string(canonical) != expected {
		t.Fatalf("UTF-16 order wrong: %s", canonical)
	}
	if _, err := ParseCanonicalObject(canonical); err != nil {
		t.Fatalf("ParseCanonicalObject on UTF-16 ordered keys: %v", err)
	}
}

func TestVerifyDetachedRejectsNonCanonicalPayloads(t *testing.T) {
	key := newTestKey(t, "k1", "receipt")
	cases := []struct {
		name     string
		raw      []byte
		wantCode string
	}{
		{"whitespace", []byte(`{ "a":1}`), CodeNonCanonicalJCS},
		{"unsorted keys", []byte(`{"b":1,"a":2}`), CodeNonCanonicalJCS},
		{"float number", []byte(`{"a":1.5}`), CodeUnsafeNumber},
		{"negative number", []byte(`{"a":-1}`), CodeUnsafeNumber},
		{"number above 2^53-1", []byte(`{"a":9007199254740992}`), CodeUnsafeNumber},
		{"exponent number", []byte(`{"a":1e2}`), CodeNonCanonicalJCS},
		{"duplicate key", []byte(`{"a":1,"a":2}`), CodeNonCanonicalJCS},
		{"exchange_sig present", []byte(`{"exchange_sig":"abc"}`), CodeForbiddenExchangeSig},
		{"non-object root", []byte(`[1,2]`), CodeNotObject},
		{"invalid utf8", []byte{'{', '"', 'a', '"', ':', '"', 0xff, '"', '}'}, CodeUTF8},
		{"escaped lone surrogate", []byte(`{"a":"\ud800"}`), CodeNonCanonicalJCS},
		{"escaped unicode", []byte(`{"a":"\u00e9"}`), CodeNonCanonicalJCS},
	}
	for _, tc := range cases {
		env := signRaw(key.priv, key.kid, "ce-test/v1", tc.raw)
		_, err := VerifyDetachedEnvelope(key.ring, env, "ce-test/v1", 0)
		assertErrorCode(t, err, tc.wantCode)
	}

	valid := signRaw(key.priv, key.kid, "ce-test/v1", []byte(`{"a":1,"b":"x","c":[true,null]}`))
	if _, err := VerifyDetachedEnvelope(key.ring, valid, "ce-test/v1", 0); err != nil {
		t.Fatalf("valid canonical payload rejected: %v", err)
	}
}

func TestVerifyDetachedEnvelopeErrors(t *testing.T) {
	key := newTestKey(t, "k1", "receipt")
	valid := signRaw(key.priv, key.kid, "ce-test/v1", []byte(`{"a":1}`))

	wrongSchema := valid
	wrongSchema.Schema = "other/v1"
	_, err := VerifyDetachedEnvelope(key.ring, wrongSchema, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeSchemaMismatch)

	emptyKid := valid
	emptyKid.Kid = ""
	_, err = VerifyDetachedEnvelope(key.ring, emptyKid, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeInvalidEnvelope)

	badRawB64 := valid
	badRawB64.RawJCSB64 = "AA=="
	_, err = VerifyDetachedEnvelope(key.ring, badRawB64, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeBase64URL)

	badSigB64 := valid
	badSigB64.SigB64 = "AA=="
	_, err = VerifyDetachedEnvelope(key.ring, badSigB64, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeBase64URL)

	shortSig := valid
	shortSig.SigB64 = EncodeUnpadded([]byte{1, 2, 3})
	_, err = VerifyDetachedEnvelope(key.ring, shortSig, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeInvalidEnvelope)

	badSig := valid
	sigBytes, decErr := DecodeStrict(badSig.SigB64)
	if decErr != nil {
		t.Fatalf("decode sig: %v", decErr)
	}
	sigBytes[0] ^= 0x01
	badSig.SigB64 = EncodeUnpadded(sigBytes)
	_, err = VerifyDetachedEnvelope(key.ring, badSig, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeBadSignature)

	unknownKid := valid
	unknownKid.Kid = "nope"
	_, err = VerifyDetachedEnvelope(key.ring, unknownKid, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeUnknownKey)

	wrongPurposeRing, ringErr := KeyRingFromRaw(key.kid, EncodeUnpadded(key.pub), "bid")
	if ringErr != nil {
		t.Fatalf("ring: %v", ringErr)
	}
	_, err = VerifyDetachedEnvelope(wrongPurposeRing, valid, "ce-test/v1", 0)
	assertErrorCode(t, err, CodeKeyNotUsable)
}

func TestKeyValidityWindows(t *testing.T) {
	key := newTestKey(t, "k1", "receipt")
	env := signRaw(key.priv, key.kid, "ce-test/v1", []byte(`{"a":1}`))
	pub := EncodeUnpadded(key.pub)
	cases := []struct {
		name     string
		entry    PublicKeyEntry
		refTime  int64
		wantCode string
	}{
		{"not yet valid", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, NotBeforeMS: int64Ptr(1000)}, 999, CodeKeyNotUsable},
		{"at not_before", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, NotBeforeMS: int64Ptr(1000)}, 1000, ""},
		{"expired", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, NotAfterMS: int64Ptr(1000)}, 1001, CodeKeyNotUsable},
		{"at not_after", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, NotAfterMS: int64Ptr(1000)}, 1000, ""},
		{"revoked", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, RevokedAtMS: int64Ptr(1000)}, 1000, CodeKeyNotUsable},
		{"before revoked", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, RevokedAtMS: int64Ptr(1000)}, 999, ""},
		{"compromised status", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, Status: stringPtr("compromised")}, 0, CodeKeyNotUsable},
		{"compromised timestamp", PublicKeyEntry{Kid: "k1", Purpose: "receipt", PubkeyB64: pub, CompromisedAtMS: int64Ptr(1)}, 0, CodeKeyNotUsable},
	}
	for _, tc := range cases {
		ring, err := NewKeyRing([]PublicKeyEntry{tc.entry})
		if err != nil {
			t.Fatalf("%s: ring: %v", tc.name, err)
		}
		_, err = VerifyDetachedEnvelope(ring, env, "ce-test/v1", tc.refTime)
		if tc.wantCode == "" {
			if err != nil {
				t.Fatalf("%s: unexpected error: %v", tc.name, err)
			}
			continue
		}
		if got := ErrorCode(err); got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (%v)", tc.name, got, tc.wantCode, err)
		}
	}
}

func syntheticReceipt(t *testing.T, key *testKey, vectors vectorFile) (ReceiptBundle, map[string]any, map[string]any, map[string]any) {
	t.Helper()
	rc := vectors.Receipts[0]
	core := decodeEnvelopePayload(t, rc.CoreEnv)
	buyer := decodeEnvelopePayload(t, rc.BuyerEnv)
	provider := decodeEnvelopePayload(t, rc.ProviderEnv)
	bundle := ReceiptBundle{
		CoreEnv:     envPtr(signPayload(t, key.priv, key.kid, CoreSchema, core)),
		BuyerEnv:    envPtr(signPayload(t, key.priv, key.kid, BuyerSchema, buyer)),
		ProviderEnv: envPtr(signPayload(t, key.priv, key.kid, ProviderSchema, provider)),
	}
	return bundle, core, buyer, provider
}

func envSHA(t *testing.T, env *DetachedEnvelope) string {
	t.Helper()
	raw, err := DecodeStrict(env.RawJCSB64)
	if err != nil {
		t.Fatalf("decode raw: %v", err)
	}
	return SHA256Hex(raw)
}

func TestReceiptBundleErrors(t *testing.T) {
	vectors := loadVectors(t)
	key := newTestKey(t, "k1", "receipt")

	// Baseline synthetic bundle verifies.
	bundle, core, buyer, provider := syntheticReceipt(t, key, vectors)
	if _, err := VerifyReceiptBundle(key.ring, bundle, 0); err != nil {
		t.Fatalf("baseline synthetic bundle rejected: %v", err)
	}

	// Missing provider_env.
	missingProvider := ReceiptBundle{CoreEnv: bundle.CoreEnv, BuyerEnv: bundle.BuyerEnv}
	_, err := VerifyReceiptBundle(key.ring, missingProvider, 0)
	assertErrorCode(t, err, CodeMissingProviderEnv)

	// Tampered core payload without updating core_sha256 binding.
	tamperedCore := cloneMap(t, core)
	usage := tamperedCore["usage"].(map[string]any)
	usage["prompt_tokens"] = usage["prompt_tokens"].(uint64) + 1
	tampered := ReceiptBundle{
		CoreEnv:     envPtr(signPayload(t, key.priv, key.kid, CoreSchema, tamperedCore)),
		BuyerEnv:    bundle.BuyerEnv,
		ProviderEnv: bundle.ProviderEnv,
	}
	_, err = VerifyReceiptBundle(key.ring, tampered, 0)
	assertErrorCode(t, err, CodeCoreSHA256Mismatch)

	// Buyer display arithmetic mismatch.
	badDisplay := cloneMap(t, buyer)
	price := badDisplay["buyer_price"].(map[string]any)
	price["total_nanos"] = price["total_nanos"].(uint64) + 1
	arithmeticBundle := ReceiptBundle{
		CoreEnv:     bundle.CoreEnv,
		BuyerEnv:    envPtr(signPayload(t, key.priv, key.kid, BuyerSchema, badDisplay)),
		ProviderEnv: bundle.ProviderEnv,
	}
	_, err = VerifyReceiptBundle(key.ring, arithmeticBundle, 0)
	assertErrorCode(t, err, CodeArithmeticCheck)

	// total_nanos <= authorized_nanos.
	overAuthorized := cloneMap(t, buyer)
	overAuthorized["authorized_nanos"] = overAuthorized["buyer_price"].(map[string]any)["total_nanos"].(uint64) - 1
	authBundle := ReceiptBundle{
		CoreEnv:     bundle.CoreEnv,
		BuyerEnv:    envPtr(signPayload(t, key.priv, key.kid, BuyerSchema, overAuthorized)),
		ProviderEnv: bundle.ProviderEnv,
	}
	_, err = VerifyReceiptBundle(key.ring, authBundle, 0)
	assertErrorCode(t, err, CodeArithmeticCheck)

	// Role isolation: buyer-only fields are forbidden in core.
	leakedCore := cloneMap(t, core)
	leakedCore["tag"] = "smuggled"
	leakedCoreEnv := signPayload(t, key.priv, key.kid, CoreSchema, leakedCore)
	leakedSHA := envSHA(t, &leakedCoreEnv)
	leakedBuyer := cloneMap(t, buyer)
	leakedBuyer["core_sha256"] = leakedSHA
	leakedProvider := cloneMap(t, provider)
	leakedProvider["core_sha256"] = leakedSHA
	roleBundle := ReceiptBundle{
		CoreEnv:     envPtr(leakedCoreEnv),
		BuyerEnv:    envPtr(signPayload(t, key.priv, key.kid, BuyerSchema, leakedBuyer)),
		ProviderEnv: envPtr(signPayload(t, key.priv, key.kid, ProviderSchema, leakedProvider)),
	}
	_, err = VerifyReceiptBundle(key.ring, roleBundle, 0)
	assertErrorCode(t, err, CodeRoleIsolation)

	// Role isolation: upstream provider fields are forbidden in buyer.
	leakedUpstream := cloneMap(t, buyer)
	leakedUpstream["upstream_offer_id"] = "upstream:offer"
	upstreamBundle := ReceiptBundle{
		CoreEnv:     bundle.CoreEnv,
		BuyerEnv:    envPtr(signPayload(t, key.priv, key.kid, BuyerSchema, leakedUpstream)),
		ProviderEnv: bundle.ProviderEnv,
	}
	_, err = VerifyReceiptBundle(key.ring, upstreamBundle, 0)
	assertErrorCode(t, err, CodeRoleIsolation)

	// Duplicate adjustment ids are rejected.
	duplicated := []DetachedEnvelope{vectors.Adjustments[0], vectors.Adjustments[0]}
	exchangeRing, ringErr := KeyRingFromRaw(vectors.Keys.ExchangeKid, vectors.Keys.ExchangePubB64, "receipt")
	if ringErr != nil {
		t.Fatalf("exchange ring: %v", ringErr)
	}
	_, err = VerifyAdjustments(exchangeRing, duplicated, 0)
	assertErrorCode(t, err, CodeInvalidPayload)
}

func signedBidJSON(t *testing.T, key *testKey, unsigned map[string]any) []byte {
	t.Helper()
	canonical, err := CanonicalizeJCS(unsigned)
	if err != nil {
		t.Fatalf("canonicalize bid: %v", err)
	}
	sig := ed25519.Sign(key.priv, append([]byte(BidSchema+"\n"), canonical...))
	signed := make(map[string]any, len(unsigned)+1)
	for k, v := range unsigned {
		signed[k] = v
	}
	signed["signing"] = map[string]any{
		"kid":     key.kid,
		"sig_b64": EncodeUnpadded(sig),
	}
	data, err := json.Marshal(signed)
	if err != nil {
		t.Fatalf("marshal signed bid: %v", err)
	}
	return data
}

func TestSignedBidErrors(t *testing.T) {
	vectors := loadVectors(t)
	key := newTestKey(t, "prov-test", "bid")
	parsed, err := parseJSONBytes(vectors.BidSpot)
	if err != nil {
		t.Fatalf("parse bid vector: %v", err)
	}
	unsigned := parsed.(map[string]any)
	delete(unsigned, "signing")

	validJSON := signedBidJSON(t, key, unsigned)
	if _, err := VerifySignedBid(key.ring, validJSON, 0); err != nil {
		t.Fatalf("valid synthetic bid rejected: %v", err)
	}

	// Tampered signature.
	var signedMap map[string]any
	if err := json.Unmarshal(validJSON, &signedMap); err != nil {
		t.Fatalf("unmarshal signed bid: %v", err)
	}
	signing := signedMap["signing"].(map[string]any)
	sigBytes, decErr := DecodeStrict(signing["sig_b64"].(string))
	if decErr != nil {
		t.Fatalf("decode sig: %v", decErr)
	}
	sigBytes[0] ^= 0x01
	signing["sig_b64"] = EncodeUnpadded(sigBytes)
	tampered, marshalErr := json.Marshal(signedMap)
	if marshalErr != nil {
		t.Fatalf("marshal tampered: %v", marshalErr)
	}
	_, err = VerifySignedBid(key.ring, tampered, 0)
	assertErrorCode(t, err, CodeBadSignature)

	// Wrong key purpose.
	receiptRing, ringErr := KeyRingFromRaw(key.kid, EncodeUnpadded(key.pub), "receipt")
	if ringErr != nil {
		t.Fatalf("ring: %v", ringErr)
	}
	_, err = VerifySignedBid(receiptRing, validJSON, 0)
	assertErrorCode(t, err, CodeKeyNotUsable)

	// Expired key.
	expiredRing, expiredErr := NewKeyRing([]PublicKeyEntry{{
		Kid:        key.kid,
		Purpose:    "bid",
		PubkeyB64:  EncodeUnpadded(key.pub),
		NotAfterMS: int64Ptr(5),
	}})
	if expiredErr != nil {
		t.Fatalf("expired ring: %v", expiredErr)
	}
	_, err = VerifySignedBid(expiredRing, validJSON, 10)
	assertErrorCode(t, err, CodeKeyNotUsable)

	// Missing signing field.
	noSigning, err := json.Marshal(unsigned)
	if err != nil {
		t.Fatalf("marshal unsigned: %v", err)
	}
	_, err = VerifySignedBid(key.ring, noSigning, 0)
	assertErrorCode(t, err, CodeInvalidBid)

	// Wrong schema.
	wrongSchema := cloneMap(t, unsigned)
	wrongSchema["schema"] = "ce-bid/v2"
	_, err = VerifySignedBid(key.ring, signedBidJSON(t, key, wrongSchema), 0)
	assertErrorCode(t, err, CodeSchemaMismatch)

	// exchange_sig inside the signed bid.
	withExchangeSig := cloneMap(t, unsigned)
	withExchangeSig["exchange_sig"] = "abc"
	_, err = VerifySignedBid(key.ring, signedBidJSON(t, key, withExchangeSig), 0)
	assertErrorCode(t, err, CodeForbiddenExchangeSig)

	// Unsafe number.
	_, err = VerifySignedBid(key.ring, []byte(`{"schema":"ce-bid/v1","revision":1.5,"signing":{"kid":"k","sig_b64":"AA"}}`), 0)
	assertErrorCode(t, err, CodeUnsafeNumber)

	// Invalid JSON.
	_, err = VerifySignedBid(key.ring, []byte(`{not json`), 0)
	assertErrorCode(t, err, CodeJSON)
}
