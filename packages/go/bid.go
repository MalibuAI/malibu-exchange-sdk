package malibuexchange

import (
	"crypto/ed25519"
	"fmt"
)

// BidSchema is the embedded signed bid schema.
const BidSchema = "ce-bid/v1"

// Pricing is the per-million-token prices and fixed fee of a bid.
type Pricing struct {
	InputMicroUSDPerMTok           uint64 `json:"input_micro_usd_per_mtok"`
	CacheReadMicroUSDPerMTok       uint64 `json:"cache_read_micro_usd_per_mtok"`
	CacheWriteShortMicroUSDPerMTok uint64 `json:"cache_write_short_micro_usd_per_mtok"`
	CacheWriteLongMicroUSDPerMTok  uint64 `json:"cache_write_long_micro_usd_per_mtok"`
	OutputMicroUSDPerMTok          uint64 `json:"output_micro_usd_per_mtok"`
	FixedFeeNanos                  uint64 `json:"fixed_fee_nanos"`
	UpstreamFeeBpsIncluded         uint64 `json:"upstream_fee_bps_included"`
}

// MediaTokenCost is the image token cost of a bid.
type MediaTokenCost struct {
	ImageMaxTokensPerItem uint64 `json:"image_max_tokens_per_item"`
}

// LengthBand is the prompt/output length band of a bid.
type LengthBand struct {
	MinPromptTokens uint64 `json:"min_prompt_tokens"`
	MaxPromptTokens uint64 `json:"max_prompt_tokens"`
	MaxOutputTokens uint64 `json:"max_output_tokens"`
}

// ServiceClass is the latency/service target of a bid.
type ServiceClass struct {
	TTFTMS       uint64 `json:"ttft_ms"`
	CompletionMS uint64 `json:"completion_ms"`
	TPSTarget    uint64 `json:"tps_target"`
}

// Capacity is the concurrency capacity of a bid.
type Capacity struct {
	MaxConcurrentStreams uint64 `json:"max_concurrent_streams"`
	MaxTPS               uint64 `json:"max_tps"`
}

// PromoTerms is the promotional quota of a bid.
type PromoTerms struct {
	Sponsor                string `json:"sponsor"`
	PromoID                string `json:"promo_id"`
	SharedQuotaPoolID      string `json:"shared_quota_pool_id"`
	TotalRequestsRemaining uint64 `json:"total_requests_remaining"`
	PerBuyerDailyRequests  uint64 `json:"per_buyer_daily_requests"`
	QuotaResetAtMS         uint64 `json:"quota_reset_at_ms"`
}

// BidV1 is the unsigned body of a ce-bid/v1 bid.
type BidV1 struct {
	Schema            string         `json:"schema"`
	ProviderID        string         `json:"provider_id"`
	OfferID           string         `json:"offer_id"`
	ModelID           string         `json:"model_id"`
	ServedModel       string         `json:"served_model"`
	MeteringProfileID string         `json:"metering_profile_id"`
	SupplyClass       string         `json:"supply_class"`
	PublisherMode     string         `json:"publisher_mode"`
	SessionNonce      string         `json:"session_nonce"`
	SeqEpoch          uint64         `json:"seq_epoch"`
	Revision          uint64         `json:"revision"`
	IssuedAtMS        uint64         `json:"issued_at_ms"`
	ValidForMS        uint64         `json:"valid_for_ms"`
	Pricing           Pricing        `json:"pricing"`
	MediaTokenCost    MediaTokenCost `json:"media_token_cost"`
	LengthBand        LengthBand     `json:"length_band"`
	SupportedFeatures []string       `json:"supported_features"`
	ReasoningEfforts  []string       `json:"reasoning_efforts"`
	Precision         string         `json:"precision"`
	Region            string         `json:"region"`
	DataCollection    string         `json:"data_collection"`
	FirmCapEnforced   bool           `json:"firm_cap_enforced"`
	ServiceClass      ServiceClass   `json:"service_class"`
	Capacity          Capacity       `json:"capacity"`
	Promo             *PromoTerms    `json:"promo"`
}

// BidSigning is the embedded signing object of a bid.
type BidSigning struct {
	Kid    string `json:"kid"`
	SigB64 string `json:"sig_b64"`
}

// VerifiedBid is a verified ce-bid/v1 bid.
type VerifiedBid struct {
	Bid            BidV1
	Signing        BidSigning
	CanonicalBytes []byte
}

func stringArrayField(m map[string]any, key, what string) ([]string, error) {
	value, ok := m[key]
	if !ok {
		return nil, newError(CodeInvalidPayload, what+"."+key+" must be an array")
	}
	items, ok := value.([]any)
	if !ok {
		return nil, newError(CodeInvalidPayload, what+"."+key+" must be an array")
	}
	out := make([]string, len(items))
	for i, item := range items {
		s, ok := item.(string)
		if !ok {
			return nil, newError(CodeInvalidPayload, fmt.Sprintf("%s.%s[%d] must be a string", what, key, i))
		}
		out[i] = s
	}
	return out, nil
}

func decodePricing(obj map[string]any) (Pricing, error) {
	var out Pricing
	fields := []struct {
		key string
		dst *uint64
	}{
		{"input_micro_usd_per_mtok", &out.InputMicroUSDPerMTok},
		{"cache_read_micro_usd_per_mtok", &out.CacheReadMicroUSDPerMTok},
		{"cache_write_short_micro_usd_per_mtok", &out.CacheWriteShortMicroUSDPerMTok},
		{"cache_write_long_micro_usd_per_mtok", &out.CacheWriteLongMicroUSDPerMTok},
		{"output_micro_usd_per_mtok", &out.OutputMicroUSDPerMTok},
		{"fixed_fee_nanos", &out.FixedFeeNanos},
		{"upstream_fee_bps_included", &out.UpstreamFeeBpsIncluded},
	}
	for _, field := range fields {
		value, err := uintField(obj, field.key, "bid.pricing")
		if err != nil {
			return Pricing{}, err
		}
		*field.dst = value
	}
	return out, nil
}

func decodeBid(unsigned map[string]any) (BidV1, error) {
	const what = "bid"
	var out BidV1
	var err error
	if out.Schema, err = stringField(unsigned, "schema", what); err != nil {
		return BidV1{}, err
	}
	if out.Schema != BidSchema {
		return BidV1{}, newError(CodeSchemaMismatch, fmt.Sprintf("schema mismatch: expected %s, got %s", BidSchema, out.Schema))
	}

	pricingObj, err := objectField(unsigned, "pricing", what)
	if err != nil {
		return BidV1{}, err
	}
	if out.Pricing, err = decodePricing(pricingObj); err != nil {
		return BidV1{}, err
	}

	mediaObj, err := objectField(unsigned, "media_token_cost", what)
	if err != nil {
		return BidV1{}, err
	}
	if out.MediaTokenCost.ImageMaxTokensPerItem, err = uintField(mediaObj, "image_max_tokens_per_item", "bid.media_token_cost"); err != nil {
		return BidV1{}, err
	}

	bandObj, err := objectField(unsigned, "length_band", what)
	if err != nil {
		return BidV1{}, err
	}
	if out.LengthBand.MinPromptTokens, err = uintField(bandObj, "min_prompt_tokens", "bid.length_band"); err != nil {
		return BidV1{}, err
	}
	if out.LengthBand.MaxPromptTokens, err = uintField(bandObj, "max_prompt_tokens", "bid.length_band"); err != nil {
		return BidV1{}, err
	}
	if out.LengthBand.MaxOutputTokens, err = uintField(bandObj, "max_output_tokens", "bid.length_band"); err != nil {
		return BidV1{}, err
	}

	serviceObj, err := objectField(unsigned, "service_class", what)
	if err != nil {
		return BidV1{}, err
	}
	if out.ServiceClass.TTFTMS, err = uintField(serviceObj, "ttft_ms", "bid.service_class"); err != nil {
		return BidV1{}, err
	}
	if out.ServiceClass.CompletionMS, err = uintField(serviceObj, "completion_ms", "bid.service_class"); err != nil {
		return BidV1{}, err
	}
	if out.ServiceClass.TPSTarget, err = uintField(serviceObj, "tps_target", "bid.service_class"); err != nil {
		return BidV1{}, err
	}

	capacityObj, err := objectField(unsigned, "capacity", what)
	if err != nil {
		return BidV1{}, err
	}
	if out.Capacity.MaxConcurrentStreams, err = uintField(capacityObj, "max_concurrent_streams", "bid.capacity"); err != nil {
		return BidV1{}, err
	}
	if out.Capacity.MaxTPS, err = uintField(capacityObj, "max_tps", "bid.capacity"); err != nil {
		return BidV1{}, err
	}

	if out.SupportedFeatures, err = stringArrayField(unsigned, "supported_features", what); err != nil {
		return BidV1{}, err
	}
	if out.ReasoningEfforts, err = stringArrayField(unsigned, "reasoning_efforts", what); err != nil {
		return BidV1{}, err
	}

	if promoRaw, ok := unsigned["promo"]; ok && promoRaw != nil {
		promoObj, ok := promoRaw.(map[string]any)
		if !ok {
			return BidV1{}, newError(CodeInvalidPayload, "bid.promo must be a JSON object")
		}
		promo := &PromoTerms{}
		if promo.Sponsor, err = stringField(promoObj, "sponsor", "bid.promo"); err != nil {
			return BidV1{}, err
		}
		if promo.PromoID, err = stringField(promoObj, "promo_id", "bid.promo"); err != nil {
			return BidV1{}, err
		}
		if promo.SharedQuotaPoolID, err = stringField(promoObj, "shared_quota_pool_id", "bid.promo"); err != nil {
			return BidV1{}, err
		}
		if promo.TotalRequestsRemaining, err = uintField(promoObj, "total_requests_remaining", "bid.promo"); err != nil {
			return BidV1{}, err
		}
		if promo.PerBuyerDailyRequests, err = uintField(promoObj, "per_buyer_daily_requests", "bid.promo"); err != nil {
			return BidV1{}, err
		}
		if promo.QuotaResetAtMS, err = uintField(promoObj, "quota_reset_at_ms", "bid.promo"); err != nil {
			return BidV1{}, err
		}
		out.Promo = promo
	}

	if out.ProviderID, err = stringField(unsigned, "provider_id", what); err != nil {
		return BidV1{}, err
	}
	if out.OfferID, err = stringField(unsigned, "offer_id", what); err != nil {
		return BidV1{}, err
	}
	if out.ModelID, err = stringField(unsigned, "model_id", what); err != nil {
		return BidV1{}, err
	}
	if out.ServedModel, err = stringField(unsigned, "served_model", what); err != nil {
		return BidV1{}, err
	}
	if out.MeteringProfileID, err = stringField(unsigned, "metering_profile_id", what); err != nil {
		return BidV1{}, err
	}
	if out.SupplyClass, err = stringField(unsigned, "supply_class", what); err != nil {
		return BidV1{}, err
	}
	if out.PublisherMode, err = stringField(unsigned, "publisher_mode", what); err != nil {
		return BidV1{}, err
	}
	if out.SessionNonce, err = stringField(unsigned, "session_nonce", what); err != nil {
		return BidV1{}, err
	}
	if out.SeqEpoch, err = uintField(unsigned, "seq_epoch", what); err != nil {
		return BidV1{}, err
	}
	if out.Revision, err = uintField(unsigned, "revision", what); err != nil {
		return BidV1{}, err
	}
	if out.IssuedAtMS, err = uintField(unsigned, "issued_at_ms", what); err != nil {
		return BidV1{}, err
	}
	if out.ValidForMS, err = uintField(unsigned, "valid_for_ms", what); err != nil {
		return BidV1{}, err
	}
	if out.Precision, err = stringField(unsigned, "precision", what); err != nil {
		return BidV1{}, err
	}
	if out.Region, err = stringField(unsigned, "region", what); err != nil {
		return BidV1{}, err
	}
	if out.DataCollection, err = stringField(unsigned, "data_collection", what); err != nil {
		return BidV1{}, err
	}
	if out.FirmCapEnforced, err = boolField(unsigned, "firm_cap_enforced", what); err != nil {
		return BidV1{}, err
	}
	return out, nil
}

// VerifySignedBid verifies an embedded ce-bid/v1 bid against ring at
// refTimeMS.
//
// The signing field is removed, the remaining object is serialized with
// canonical JCS, and the signature is checked over
// "ce-bid/v1\n" || canonical_jcs_bytes with the provider key named by
// signing.kid.
func VerifySignedBid(ring *KeyRing, signedBidJSON []byte, refTimeMS int64) (*VerifiedBid, error) {
	parsed, err := parseJSONBytes(signedBidJSON)
	if err != nil {
		return nil, err
	}
	object, ok := parsed.(map[string]any)
	if !ok {
		return nil, newError(CodeInvalidPayload, "signed bid must be a JSON object")
	}
	signingRaw, ok := object["signing"]
	if !ok {
		return nil, newError(CodeInvalidBid, "missing or invalid signing field")
	}
	signingObj, ok := signingRaw.(map[string]any)
	if !ok {
		return nil, newError(CodeInvalidBid, "missing or invalid signing field")
	}
	kid, ok := signingObj["kid"].(string)
	if !ok || kid == "" {
		return nil, newError(CodeInvalidBid, "empty signing.kid")
	}
	sigB64, ok := signingObj["sig_b64"].(string)
	if !ok {
		return nil, newError(CodeInvalidBid, "signing.sig_b64 must be a string")
	}
	signing := BidSigning{Kid: kid, SigB64: sigB64}

	if _, forbidden := object["exchange_sig"]; forbidden {
		return nil, newError(CodeForbiddenExchangeSig, "exchange_sig is forbidden inside the signed payload")
	}
	unsigned := make(map[string]any, len(object))
	for key, value := range object {
		if key != "signing" {
			unsigned[key] = value
		}
	}
	schema, ok := unsigned["schema"].(string)
	if !ok || schema != BidSchema {
		got := "non-string"
		if ok {
			got = schema
		}
		return nil, newError(CodeSchemaMismatch, fmt.Sprintf("schema mismatch: expected %s, got %s", BidSchema, got))
	}
	canonical, err := CanonicalizeJCS(unsigned)
	if err != nil {
		return nil, err
	}
	sigBytes, err := DecodeStrict(signing.SigB64)
	if err != nil {
		return nil, err
	}
	if len(sigBytes) != ed25519.SignatureSize {
		return nil, newError(CodeInvalidBid, fmt.Sprintf("signature must be 64 bytes, got %d", len(sigBytes)))
	}
	verifyingKey, err := ring.VerifyingKeyFor(signing.Kid, PurposeBid, refTimeMS)
	if err != nil {
		return nil, err
	}
	message := append([]byte(BidSchema+"\n"), canonical...)
	if !ed25519.Verify(verifyingKey, message, sigBytes) {
		return nil, newError(CodeBadSignature, fmt.Sprintf("signature verification failed for %s with %s", BidSchema, signing.Kid))
	}
	bid, err := decodeBid(unsigned)
	if err != nil {
		return nil, err
	}
	return &VerifiedBid{Bid: bid, Signing: signing, CanonicalBytes: canonical}, nil
}
