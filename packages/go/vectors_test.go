package malibuexchange

import (
	"encoding/json"
	"fmt"
	"sort"
	"testing"
)

func TestVerifySignedBidVectors(t *testing.T) {
	vectors := loadVectors(t)
	ring, err := KeyRingFromRaw(vectors.Keys.ProviderKid, vectors.Keys.ProviderPubB64, "bid")
	if err != nil {
		t.Fatalf("ring: %v", err)
	}
	cases := []struct {
		name string
		raw  json.RawMessage
	}{
		{"bid_spot", vectors.BidSpot},
		{"bid_promo", vectors.BidPromo},
		{"bid_hosted", vectors.BidHosted},
	}
	for _, tc := range cases {
		verified, err := VerifySignedBid(ring, tc.raw, 0)
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
		var expected map[string]any
		if err := json.Unmarshal(tc.raw, &expected); err != nil {
			t.Fatalf("%s: unmarshal raw bid: %v", tc.name, err)
		}
		if verified.Bid.Schema != BidSchema {
			t.Fatalf("%s: schema = %q", tc.name, verified.Bid.Schema)
		}
		if verified.Signing.Kid != vectors.Keys.ProviderKid {
			t.Fatalf("%s: kid = %q", tc.name, verified.Signing.Kid)
		}
		if verified.Bid.OfferID != expected["offer_id"] {
			t.Fatalf("%s: offer_id = %q", tc.name, verified.Bid.OfferID)
		}
		if verified.Bid.ModelID != expected["model_id"] {
			t.Fatalf("%s: model_id = %q", tc.name, verified.Bid.ModelID)
		}
		if verified.Bid.FirmCapEnforced != expected["firm_cap_enforced"] {
			t.Fatalf("%s: firm_cap_enforced = %v", tc.name, verified.Bid.FirmCapEnforced)
		}
		if len(verified.CanonicalBytes) == 0 {
			t.Fatalf("%s: empty canonical bytes", tc.name)
		}
	}
}

func TestVerifyReceiptVectors(t *testing.T) {
	vectors := loadVectors(t)
	ring, err := KeyRingFromRaw(vectors.Keys.ExchangeKid, vectors.Keys.ExchangePubB64, "receipt")
	if err != nil {
		t.Fatalf("ring: %v", err)
	}
	byName := make(map[string]*VerifiedReceipt, len(vectors.Receipts))
	for _, rc := range vectors.Receipts {
		verified, err := VerifyReceiptBundle(ring, rc.ReceiptBundle, 0)
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", rc.Name, err)
		}
		if verified.Buyer.CoreSHA256 != verified.CoreSHA256 {
			t.Fatalf("%s: buyer core_sha256 mismatch", rc.Name)
		}
		if verified.Provider.CoreSHA256 != verified.CoreSHA256 {
			t.Fatalf("%s: provider core_sha256 mismatch", rc.Name)
		}
		if len(verified.Core.JobID) != 36 {
			t.Fatalf("%s: job_id length = %d", rc.Name, len(verified.Core.JobID))
		}
		if len(verified.CoreRawBytes) == 0 {
			t.Fatalf("%s: empty core raw bytes", rc.Name)
		}
		byName[rc.Name] = verified
	}
	if len(byName) != 8 {
		t.Fatalf("verified %d receipts, want 8", len(byName))
	}
	must := func(name string) *VerifiedReceipt {
		verified, ok := byName[name]
		if !ok {
			t.Fatalf("missing receipt vector %q", name)
		}
		return verified
	}
	if got := must("vector1_settled").Core.Charge.BuyerDebitNanos; got != 237300 {
		t.Fatalf("vector1_settled buyer debit = %d", got)
	}
	if got := must("vector3_rounding").Core.Charge.BuyerDebitNanos; got != 238605 {
		t.Fatalf("vector3_rounding buyer debit = %d", got)
	}
	if got := must("vector3_rounding").Buyer.BuyerPrice.FeeRoundingNanos; got != 2 {
		t.Fatalf("vector3_rounding fee rounding = %d", got)
	}
	if got := must("inclusive_reasoning_clamped").Core.Usage.ClampedReasoningOutputTokens; got != 1192 {
		t.Fatalf("inclusive_reasoning_clamped clamped reasoning = %d", got)
	}
	if got := must("additive_reasoning_clamped").Core.Usage.ClampedReasoningOutputTokens; got != 2048 {
		t.Fatalf("additive_reasoning_clamped clamped reasoning = %d", got)
	}
	if got := must("cap_held_overflow").Core.Charge.CapHeldNanos; got != 38605 {
		t.Fatalf("cap_held_overflow cap held = %d", got)
	}
	if got := must("promo_zero").Core.OfferID; got != "acme-gpu:example-model-v1-free" {
		t.Fatalf("promo_zero offer_id = %q", got)
	}
	if got := must("promo_zero").Core.Charge.BuyerDebitNanos; got != 0 {
		t.Fatalf("promo_zero buyer debit = %d", got)
	}
	if got := must("waived_zero_cost").Core.Charge.FundingSource; got != "WAIVED" {
		t.Fatalf("waived_zero_cost funding source = %q", got)
	}
	if got := must("waived_zero_cost").Core.Split.InputNanos; got != 0 {
		t.Fatalf("waived_zero_cost split input = %d", got)
	}
	if got := must("exchange_funded_restart").Core.Charge.FundingSource; got != "EXCHANGE_FUNDED" {
		t.Fatalf("exchange_funded_restart funding source = %q", got)
	}
	if got := must("exchange_funded_restart").Core.Charge.FeeNanos; got != 0 {
		t.Fatalf("exchange_funded_restart fee = %d", got)
	}

	// JSON convenience entry point.
	bundleJSON, err := json.Marshal(vectors.Receipts[0].ReceiptBundle)
	if err != nil {
		t.Fatalf("marshal bundle: %v", err)
	}
	fromJSON, err := VerifyReceiptBundleJSON(ring, bundleJSON, 0)
	if err != nil {
		t.Fatalf("VerifyReceiptBundleJSON: %v", err)
	}
	if fromJSON.CoreSHA256 != must(vectors.Receipts[0].Name).CoreSHA256 {
		t.Fatalf("JSON path core_sha256 mismatch")
	}
}

func TestVerifyAdjustmentVectors(t *testing.T) {
	vectors := loadVectors(t)
	ring, err := KeyRingFromRaw(vectors.Keys.ExchangeKid, vectors.Keys.ExchangePubB64, "receipt")
	if err != nil {
		t.Fatalf("ring: %v", err)
	}
	verified, err := VerifyAdjustments(ring, vectors.Adjustments, 0)
	if err != nil {
		t.Fatalf("VerifyAdjustments: %v", err)
	}
	if len(verified) != 3 {
		t.Fatalf("verified %d adjustments, want 3", len(verified))
	}
	ids := make(map[string]struct{}, len(verified))
	directions := make([]string, 0, len(verified))
	for _, item := range verified {
		ids[item.Adjustment.AdjustmentID] = struct{}{}
		directions = append(directions, item.Adjustment.Direction)
		if len(item.RawBytes) == 0 {
			t.Fatalf("adjustment %s has empty raw bytes", item.Adjustment.AdjustmentID)
		}
	}
	if len(ids) != 3 {
		t.Fatalf("expected 3 distinct adjustment ids, got %d", len(ids))
	}
	sort.Strings(directions)
	want := []string{"clawback_provider", "credit_buyer", "credit_provider"}
	for i := range want {
		if directions[i] != want[i] {
			t.Fatalf("directions = %v, want %v", directions, want)
		}
	}
}

func TestKeyRingJSONShapes(t *testing.T) {
	vectors := loadVectors(t)
	wrapped := fmt.Sprintf(`{"keys":[{"kid":"ex-k1","purpose":"both","pubkey_b64":%q,"status":"active","not_before_ms":0,"not_after_ms":null,"revoked_at_ms":null,"compromised_at_ms":null}]}`, vectors.Keys.ExchangePubB64)
	ring, err := ParseKeyRing([]byte(wrapped))
	if err != nil {
		t.Fatalf("wrapped key ring: %v", err)
	}
	if got := len(ring.Entries()); got != 1 {
		t.Fatalf("wrapped entries = %d", got)
	}
	if got := ring.Entries()[0].Kid; got != "ex-k1" {
		t.Fatalf("wrapped kid = %q", got)
	}

	bare := fmt.Sprintf(`[{"kid":"ex-k1","purpose":"both","pubkey_b64":%q}]`, vectors.Keys.ExchangePubB64)
	ring, err = ParseKeyRing([]byte(bare))
	if err != nil {
		t.Fatalf("bare key ring: %v", err)
	}
	if got := ring.Entries()[0].Kid; got != "ex-k1" {
		t.Fatalf("bare kid = %q", got)
	}

	if _, err := ParseKeyRing([]byte(`{"nope":[]}`)); err == nil {
		t.Fatalf("expected error for missing keys array")
	}
	badRing, err := ParseKeyRing([]byte(`[{"kid":"k","purpose":"both","pubkey_b64":"AAAA"}]`))
	if err != nil {
		t.Fatalf("parse short key ring: %v", err)
	}
	if _, err := badRing.VerifyingKeyFor("k", PurposeReceipt, 0); err == nil {
		t.Fatalf("expected invalid key length error")
	} else if ErrorCode(err) != CodeInvalidKey {
		t.Fatalf("error code = %q, want %q", ErrorCode(err), CodeInvalidKey)
	}
}
