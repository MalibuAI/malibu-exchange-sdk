package malibuexchange

import (
	"encoding/json"
	"fmt"
)

// Detached receipt envelope schemas.
const (
	CoreSchema       = "ce-receipt-core/v1"
	BuyerSchema      = "ce-receipt-buyer/v1"
	ProviderSchema   = "ce-receipt-provider/v1"
	AdjustmentSchema = "ce-receipt-adjustment/v1"
)

// ReceiptUsage holds token usage counters (OpenAPI ReceiptUsage).
type ReceiptUsage struct {
	PromptTokens                 uint64 `json:"prompt_tokens"`
	UncachedInputTokens          uint64 `json:"uncached_input_tokens"`
	CacheReadTokens              uint64 `json:"cache_read_tokens"`
	CacheWriteShortTokens        uint64 `json:"cache_write_short_tokens"`
	CacheWriteLongTokens         uint64 `json:"cache_write_long_tokens"`
	VisibleOutputTokens          uint64 `json:"visible_output_tokens"`
	ReasoningOutputTokens        uint64 `json:"reasoning_output_tokens"`
	ClampedUncachedInputTokens   uint64 `json:"clamped_uncached_input_tokens"`
	ClampedCacheReadTokens       uint64 `json:"clamped_cache_read_tokens"`
	ClampedCacheWriteShortTokens uint64 `json:"clamped_cache_write_short_tokens"`
	ClampedCacheWriteLongTokens  uint64 `json:"clamped_cache_write_long_tokens"`
	ClampedVisibleOutputTokens   uint64 `json:"clamped_visible_output_tokens"`
	ClampedReasoningOutputTokens uint64 `json:"clamped_reasoning_output_tokens"`
}

// ReceiptSplit holds supplier split amounts in nanos (OpenAPI ReceiptSplit).
type ReceiptSplit struct {
	InputNanos           uint64 `json:"input_nanos"`
	CacheReadNanos       uint64 `json:"cache_read_nanos"`
	CacheWriteShortNanos uint64 `json:"cache_write_short_nanos"`
	CacheWriteLongNanos  uint64 `json:"cache_write_long_nanos"`
	OutputNanos          uint64 `json:"output_nanos"`
	FixedFeeNanos        uint64 `json:"fixed_fee_nanos"`
}

// ReceiptCharge is the settlement charge breakdown (OpenAPI ReceiptCharge).
type ReceiptCharge struct {
	FundingSource        string `json:"funding_source"`
	FeeBps               uint64 `json:"fee_bps"`
	RawSupplierNanos     uint64 `json:"raw_supplier_nanos"`
	RawFeeNanos          uint64 `json:"raw_fee_nanos"`
	RawTotalNanos        uint64 `json:"raw_total_nanos"`
	BuyerDebitNanos      uint64 `json:"buyer_debit_nanos"`
	ExchangeFundingNanos uint64 `json:"exchange_funding_nanos"`
	SupplierCreditNanos  uint64 `json:"supplier_credit_nanos"`
	FeeNanos             uint64 `json:"fee_nanos"`
	CapHeldNanos         uint64 `json:"cap_held_nanos"`
}

// ReceiptService holds service timings (OpenAPI ReceiptService).
type ReceiptService struct {
	TTFTMS           *uint64 `json:"ttft_ms"`
	TotalMS          uint64  `json:"total_ms"`
	TPSObservedMilli *uint64 `json:"tps_observed_milli"`
}

// ReceiptAnswerChecks holds answer quality checks (OpenAPI ReceiptAnswerChecks).
type ReceiptAnswerChecks struct {
	EmptyAnswer            bool   `json:"empty_answer"`
	ToolCallStatus         string `json:"tool_call_status"`
	StructuredOutputStatus string `json:"structured_output_status"`
	ReasoningDropped       bool   `json:"reasoning_dropped"`
}

// ReceiptCoreV1 is the core receipt payload (ce-receipt-core/v1).
type ReceiptCoreV1 struct {
	JobID              string              `json:"job_id"`
	AwardID            string              `json:"award_id"`
	OperationGroupID   string              `json:"operation_group_id"`
	SettledAtMS        uint64              `json:"settled_at_ms"`
	ExecutionEpoch     uint64              `json:"execution_epoch"`
	ExchangeSeq        uint64              `json:"exchange_seq"`
	BuyerRef           string              `json:"buyer_ref"`
	ProviderID         string              `json:"provider_id"`
	ProviderSlug       string              `json:"provider_slug"`
	OfferID            string              `json:"offer_id"`
	MeteringProfileID  string              `json:"metering_profile_id"`
	BidSigSHA256       string              `json:"bid_sig_sha256"`
	RequestMetaSHA256  string              `json:"request_meta_sha256"`
	MatchAuditSHA256   string              `json:"match_audit_sha256"`
	EffectiveMaxTokens uint64              `json:"effective_max_tokens"`
	ModelID            string              `json:"model_id"`
	ServedModel        string              `json:"served_model"`
	SupplyClass        string              `json:"supply_class"`
	FirmCapEnforced    bool                `json:"firm_cap_enforced"`
	TerminalState      string              `json:"terminal_state"`
	ChargeSource       string              `json:"charge_source"`
	Usage              ReceiptUsage        `json:"usage"`
	Split              ReceiptSplit        `json:"split"`
	Charge             ReceiptCharge       `json:"charge"`
	Service            ReceiptService      `json:"service"`
	AnswerChecks       ReceiptAnswerChecks `json:"answer_checks"`
}

// BuyerPrice is the display price arithmetic (OpenAPI BuyerPrice).
type BuyerPrice struct {
	InputDisplayNanos           uint64 `json:"input_display_nanos"`
	CacheReadDisplayNanos       uint64 `json:"cache_read_display_nanos"`
	CacheWriteShortDisplayNanos uint64 `json:"cache_write_short_display_nanos"`
	CacheWriteLongDisplayNanos  uint64 `json:"cache_write_long_display_nanos"`
	OutputDisplayNanos          uint64 `json:"output_display_nanos"`
	FixedFeeDisplayNanos        uint64 `json:"fixed_fee_display_nanos"`
	CapReductionNanos           uint64 `json:"cap_reduction_nanos"`
	FeeRoundingNanos            uint64 `json:"fee_rounding_nanos"`
	TotalNanos                  uint64 `json:"total_nanos"`
}

// ReceiptBuyerV1 is the buyer receipt payload (ce-receipt-buyer/v1).
type ReceiptBuyerV1 struct {
	CoreSHA256      string     `json:"core_sha256"`
	BuyerAccountID  string     `json:"buyer_account_id"`
	Tag             *string    `json:"tag,omitempty"`
	BuyerLimitNanos uint64     `json:"buyer_limit_nanos"`
	AuthorizedNanos uint64     `json:"authorized_nanos"`
	BuyerPrice      BuyerPrice `json:"buyer_price"`
}

// ReceiptProviderV1 is the provider receipt payload (ce-receipt-provider/v1).
type ReceiptProviderV1 struct {
	CoreSHA256             string  `json:"core_sha256"`
	UpstreamOfferID        *string `json:"upstream_offer_id,omitempty"`
	NoticeEpoch            uint64  `json:"notice_epoch"`
	NoticeSeq              uint64  `json:"notice_seq"`
	SettlementMode         string  `json:"settlement_mode"`
	SubProviderSlug        *string `json:"sub_provider_slug,omitempty"`
	UpstreamFeeBpsIncluded uint64  `json:"upstream_fee_bps_included"`
}

// ReceiptAdjustmentV1 is the adjustment payload (ce-receipt-adjustment/v1).
type ReceiptAdjustmentV1 struct {
	AdjustmentID       string  `json:"adjustment_id"`
	OperationGroupID   string  `json:"operation_group_id"`
	CreatedAtMS        uint64  `json:"created_at_ms"`
	OriginalJobID      string  `json:"original_job_id"`
	OriginalCoreSHA256 string  `json:"original_core_sha256"`
	Direction          string  `json:"direction"`
	AmountNanos        uint64  `json:"amount_nanos"`
	ReasonCode         string  `json:"reason_code"`
	TicketRef          *string `json:"ticket_ref,omitempty"`
}

// ReceiptBundle holds the three detached envelopes of a settled request
// (OpenAPI ReceiptBundle).
type ReceiptBundle struct {
	CoreEnv     *DetachedEnvelope `json:"core_env"`
	BuyerEnv    *DetachedEnvelope `json:"buyer_env"`
	ProviderEnv *DetachedEnvelope `json:"provider_env"`
}

// VerifiedReceipt is a fully verified receipt bundle.
type VerifiedReceipt struct {
	Core         ReceiptCoreV1
	Buyer        ReceiptBuyerV1
	Provider     ReceiptProviderV1
	CoreSHA256   string
	CoreRawBytes []byte
}

// VerifiedAdjustment is a verified adjustment envelope.
type VerifiedAdjustment struct {
	Adjustment ReceiptAdjustmentV1
	RawBytes   []byte
}

func objectField(m map[string]any, key, what string) (map[string]any, error) {
	value, ok := m[key]
	if !ok {
		return nil, newError(CodeInvalidPayload, what+"."+key+" must be a JSON object")
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, newError(CodeInvalidPayload, what+"."+key+" must be a JSON object")
	}
	return obj, nil
}

func stringField(m map[string]any, key, what string) (string, error) {
	value, ok := m[key]
	if !ok {
		return "", newError(CodeInvalidPayload, what+"."+key+" must be a string")
	}
	s, ok := value.(string)
	if !ok {
		return "", newError(CodeInvalidPayload, what+"."+key+" must be a string")
	}
	return s, nil
}

func uintField(m map[string]any, key, what string) (uint64, error) {
	value, ok := m[key]
	if !ok {
		return 0, newError(CodeInvalidPayload, what+"."+key+" must be a non-negative safe integer")
	}
	u, ok := value.(uint64)
	if !ok || u > MaxSafeInteger {
		return 0, newError(CodeInvalidPayload, what+"."+key+" must be a non-negative safe integer")
	}
	return u, nil
}

func boolField(m map[string]any, key, what string) (bool, error) {
	value, ok := m[key]
	if !ok {
		return false, newError(CodeInvalidPayload, what+"."+key+" must be a boolean")
	}
	b, ok := value.(bool)
	if !ok {
		return false, newError(CodeInvalidPayload, what+"."+key+" must be a boolean")
	}
	return b, nil
}

func optionalStringField(m map[string]any, key, what string) (*string, error) {
	value, ok := m[key]
	if !ok || value == nil {
		return nil, nil
	}
	s, ok := value.(string)
	if !ok {
		return nil, newError(CodeInvalidPayload, what+"."+key+" must be a string or null")
	}
	return &s, nil
}

func optionalUintField(m map[string]any, key, what string) (*uint64, error) {
	value, ok := m[key]
	if !ok || value == nil {
		return nil, nil
	}
	u, ok := value.(uint64)
	if !ok || u > MaxSafeInteger {
		return nil, newError(CodeInvalidPayload, what+"."+key+" must be a non-negative safe integer or null")
	}
	return &u, nil
}

func decodeUsage(obj map[string]any) (ReceiptUsage, error) {
	var out ReceiptUsage
	fields := []struct {
		key string
		dst *uint64
	}{
		{"prompt_tokens", &out.PromptTokens},
		{"uncached_input_tokens", &out.UncachedInputTokens},
		{"cache_read_tokens", &out.CacheReadTokens},
		{"cache_write_short_tokens", &out.CacheWriteShortTokens},
		{"cache_write_long_tokens", &out.CacheWriteLongTokens},
		{"visible_output_tokens", &out.VisibleOutputTokens},
		{"reasoning_output_tokens", &out.ReasoningOutputTokens},
		{"clamped_uncached_input_tokens", &out.ClampedUncachedInputTokens},
		{"clamped_cache_read_tokens", &out.ClampedCacheReadTokens},
		{"clamped_cache_write_short_tokens", &out.ClampedCacheWriteShortTokens},
		{"clamped_cache_write_long_tokens", &out.ClampedCacheWriteLongTokens},
		{"clamped_visible_output_tokens", &out.ClampedVisibleOutputTokens},
		{"clamped_reasoning_output_tokens", &out.ClampedReasoningOutputTokens},
	}
	for _, field := range fields {
		value, err := uintField(obj, field.key, "usage")
		if err != nil {
			return ReceiptUsage{}, err
		}
		*field.dst = value
	}
	return out, nil
}

func decodeSplit(obj map[string]any) (ReceiptSplit, error) {
	var out ReceiptSplit
	fields := []struct {
		key string
		dst *uint64
	}{
		{"input_nanos", &out.InputNanos},
		{"cache_read_nanos", &out.CacheReadNanos},
		{"cache_write_short_nanos", &out.CacheWriteShortNanos},
		{"cache_write_long_nanos", &out.CacheWriteLongNanos},
		{"output_nanos", &out.OutputNanos},
		{"fixed_fee_nanos", &out.FixedFeeNanos},
	}
	for _, field := range fields {
		value, err := uintField(obj, field.key, "split")
		if err != nil {
			return ReceiptSplit{}, err
		}
		*field.dst = value
	}
	return out, nil
}

func decodeCharge(obj map[string]any) (ReceiptCharge, error) {
	fundingSource, err := stringField(obj, "funding_source", "charge")
	if err != nil {
		return ReceiptCharge{}, err
	}
	var out ReceiptCharge
	out.FundingSource = fundingSource
	fields := []struct {
		key string
		dst *uint64
	}{
		{"fee_bps", &out.FeeBps},
		{"raw_supplier_nanos", &out.RawSupplierNanos},
		{"raw_fee_nanos", &out.RawFeeNanos},
		{"raw_total_nanos", &out.RawTotalNanos},
		{"buyer_debit_nanos", &out.BuyerDebitNanos},
		{"exchange_funding_nanos", &out.ExchangeFundingNanos},
		{"supplier_credit_nanos", &out.SupplierCreditNanos},
		{"fee_nanos", &out.FeeNanos},
		{"cap_held_nanos", &out.CapHeldNanos},
	}
	for _, field := range fields {
		value, err := uintField(obj, field.key, "charge")
		if err != nil {
			return ReceiptCharge{}, err
		}
		*field.dst = value
	}
	return out, nil
}

func decodeService(obj map[string]any) (ReceiptService, error) {
	ttft, err := optionalUintField(obj, "ttft_ms", "service")
	if err != nil {
		return ReceiptService{}, err
	}
	tps, err := optionalUintField(obj, "tps_observed_milli", "service")
	if err != nil {
		return ReceiptService{}, err
	}
	total, err := uintField(obj, "total_ms", "service")
	if err != nil {
		return ReceiptService{}, err
	}
	return ReceiptService{TTFTMS: ttft, TotalMS: total, TPSObservedMilli: tps}, nil
}

func decodeAnswerChecks(obj map[string]any) (ReceiptAnswerChecks, error) {
	empty, err := boolField(obj, "empty_answer", "answer_checks")
	if err != nil {
		return ReceiptAnswerChecks{}, err
	}
	toolStatus, err := stringField(obj, "tool_call_status", "answer_checks")
	if err != nil {
		return ReceiptAnswerChecks{}, err
	}
	structuredStatus, err := stringField(obj, "structured_output_status", "answer_checks")
	if err != nil {
		return ReceiptAnswerChecks{}, err
	}
	dropped, err := boolField(obj, "reasoning_dropped", "answer_checks")
	if err != nil {
		return ReceiptAnswerChecks{}, err
	}
	return ReceiptAnswerChecks{
		EmptyAnswer:            empty,
		ToolCallStatus:         toolStatus,
		StructuredOutputStatus: structuredStatus,
		ReasoningDropped:       dropped,
	}, nil
}

func decodeCore(parsed map[string]any) (ReceiptCoreV1, error) {
	const what = "core_env"
	var out ReceiptCoreV1
	var err error
	if out.JobID, err = stringField(parsed, "job_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.AwardID, err = stringField(parsed, "award_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.OperationGroupID, err = stringField(parsed, "operation_group_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.SettledAtMS, err = uintField(parsed, "settled_at_ms", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ExecutionEpoch, err = uintField(parsed, "execution_epoch", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ExchangeSeq, err = uintField(parsed, "exchange_seq", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.BuyerRef, err = stringField(parsed, "buyer_ref", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ProviderID, err = stringField(parsed, "provider_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ProviderSlug, err = stringField(parsed, "provider_slug", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.OfferID, err = stringField(parsed, "offer_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.MeteringProfileID, err = stringField(parsed, "metering_profile_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.BidSigSHA256, err = stringField(parsed, "bid_sig_sha256", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.RequestMetaSHA256, err = stringField(parsed, "request_meta_sha256", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.MatchAuditSHA256, err = stringField(parsed, "match_audit_sha256", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.EffectiveMaxTokens, err = uintField(parsed, "effective_max_tokens", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ModelID, err = stringField(parsed, "model_id", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ServedModel, err = stringField(parsed, "served_model", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.SupplyClass, err = stringField(parsed, "supply_class", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.FirmCapEnforced, err = boolField(parsed, "firm_cap_enforced", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.TerminalState, err = stringField(parsed, "terminal_state", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.ChargeSource, err = stringField(parsed, "charge_source", what); err != nil {
		return ReceiptCoreV1{}, err
	}
	usageObj, err := objectField(parsed, "usage", what)
	if err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.Usage, err = decodeUsage(usageObj); err != nil {
		return ReceiptCoreV1{}, err
	}
	splitObj, err := objectField(parsed, "split", what)
	if err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.Split, err = decodeSplit(splitObj); err != nil {
		return ReceiptCoreV1{}, err
	}
	chargeObj, err := objectField(parsed, "charge", what)
	if err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.Charge, err = decodeCharge(chargeObj); err != nil {
		return ReceiptCoreV1{}, err
	}
	serviceObj, err := objectField(parsed, "service", what)
	if err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.Service, err = decodeService(serviceObj); err != nil {
		return ReceiptCoreV1{}, err
	}
	checksObj, err := objectField(parsed, "answer_checks", what)
	if err != nil {
		return ReceiptCoreV1{}, err
	}
	if out.AnswerChecks, err = decodeAnswerChecks(checksObj); err != nil {
		return ReceiptCoreV1{}, err
	}
	return out, nil
}

func decodeBuyer(parsed map[string]any) (ReceiptBuyerV1, error) {
	const what = "buyer_env"
	out := ReceiptBuyerV1{}
	var err error
	if out.CoreSHA256, err = stringField(parsed, "core_sha256", what); err != nil {
		return ReceiptBuyerV1{}, err
	}
	if out.BuyerAccountID, err = stringField(parsed, "buyer_account_id", what); err != nil {
		return ReceiptBuyerV1{}, err
	}
	if out.BuyerLimitNanos, err = uintField(parsed, "buyer_limit_nanos", what); err != nil {
		return ReceiptBuyerV1{}, err
	}
	if out.AuthorizedNanos, err = uintField(parsed, "authorized_nanos", what); err != nil {
		return ReceiptBuyerV1{}, err
	}
	if out.Tag, err = optionalStringField(parsed, "tag", what); err != nil {
		return ReceiptBuyerV1{}, err
	}
	priceObj, err := objectField(parsed, "buyer_price", what)
	if err != nil {
		return ReceiptBuyerV1{}, err
	}
	priceFields := []struct {
		key string
		dst *uint64
	}{
		{"input_display_nanos", &out.BuyerPrice.InputDisplayNanos},
		{"cache_read_display_nanos", &out.BuyerPrice.CacheReadDisplayNanos},
		{"cache_write_short_display_nanos", &out.BuyerPrice.CacheWriteShortDisplayNanos},
		{"cache_write_long_display_nanos", &out.BuyerPrice.CacheWriteLongDisplayNanos},
		{"output_display_nanos", &out.BuyerPrice.OutputDisplayNanos},
		{"fixed_fee_display_nanos", &out.BuyerPrice.FixedFeeDisplayNanos},
		{"cap_reduction_nanos", &out.BuyerPrice.CapReductionNanos},
		{"fee_rounding_nanos", &out.BuyerPrice.FeeRoundingNanos},
		{"total_nanos", &out.BuyerPrice.TotalNanos},
	}
	for _, field := range priceFields {
		value, err := uintField(priceObj, field.key, "buyer_price")
		if err != nil {
			return ReceiptBuyerV1{}, err
		}
		*field.dst = value
	}
	return out, nil
}

func decodeProvider(parsed map[string]any) (ReceiptProviderV1, error) {
	const what = "provider_env"
	out := ReceiptProviderV1{}
	var err error
	if out.CoreSHA256, err = stringField(parsed, "core_sha256", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	if out.NoticeEpoch, err = uintField(parsed, "notice_epoch", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	if out.NoticeSeq, err = uintField(parsed, "notice_seq", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	if out.SettlementMode, err = stringField(parsed, "settlement_mode", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	if out.UpstreamFeeBpsIncluded, err = uintField(parsed, "upstream_fee_bps_included", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	if out.UpstreamOfferID, err = optionalStringField(parsed, "upstream_offer_id", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	if out.SubProviderSlug, err = optionalStringField(parsed, "sub_provider_slug", what); err != nil {
		return ReceiptProviderV1{}, err
	}
	return out, nil
}

func decodeAdjustment(parsed map[string]any) (ReceiptAdjustmentV1, error) {
	const what = "adjustment"
	out := ReceiptAdjustmentV1{}
	var err error
	if out.AdjustmentID, err = stringField(parsed, "adjustment_id", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.OperationGroupID, err = stringField(parsed, "operation_group_id", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.CreatedAtMS, err = uintField(parsed, "created_at_ms", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.OriginalJobID, err = stringField(parsed, "original_job_id", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.OriginalCoreSHA256, err = stringField(parsed, "original_core_sha256", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.Direction, err = stringField(parsed, "direction", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.AmountNanos, err = uintField(parsed, "amount_nanos", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.ReasonCode, err = stringField(parsed, "reason_code", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	if out.TicketRef, err = optionalStringField(parsed, "ticket_ref", what); err != nil {
		return ReceiptAdjustmentV1{}, err
	}
	return out, nil
}

func sumUint(parts ...uint64) uint64 {
	var total uint64
	for _, part := range parts {
		total += part
	}
	return total
}

// VerifyReceiptBundle verifies the three detached envelopes of a settled
// request against ring at refTimeMS, enforcing every rule in
// spec/receipt-verification.md section 5:
//  1. buyer.core_sha256 == hex(SHA256(core_raw_jcs_bytes))
//  2. provider.core_sha256 == hex(SHA256(core_raw_jcs_bytes))
//  3. split sum equals core.charge.raw_supplier_nanos
//  4. buyer display sum plus rounding equals total_nanos and matches
//     core.charge.buyer_debit_nanos
//  5. total_nanos <= buyer.authorized_nanos
//  6. role isolation (no buyer fields in core, no upstream fields in buyer)
func VerifyReceiptBundle(ring *KeyRing, bundle ReceiptBundle, refTimeMS int64) (*VerifiedReceipt, error) {
	if bundle.ProviderEnv == nil {
		return nil, newError(CodeMissingProviderEnv, "receipt bundle is missing provider_env")
	}
	if bundle.CoreEnv == nil || bundle.BuyerEnv == nil {
		return nil, newError(CodeInvalidEnvelope, "receipt bundle is missing core_env or buyer_env")
	}
	coreEnv, err := VerifyDetachedEnvelope(ring, *bundle.CoreEnv, CoreSchema, refTimeMS)
	if err != nil {
		return nil, err
	}
	buyerEnv, err := VerifyDetachedEnvelope(ring, *bundle.BuyerEnv, BuyerSchema, refTimeMS)
	if err != nil {
		return nil, err
	}
	providerEnv, err := VerifyDetachedEnvelope(ring, *bundle.ProviderEnv, ProviderSchema, refTimeMS)
	if err != nil {
		return nil, err
	}

	for _, field := range []string{"buyer_account_id", "tag"} {
		if _, exists := coreEnv.Parsed[field]; exists {
			return nil, newError(CodeRoleIsolation, fmt.Sprintf("core payload must not contain %q", field))
		}
	}
	for _, field := range []string{"upstream_offer_id", "sub_provider_slug", "upstream_fee_bps_included"} {
		if _, exists := buyerEnv.Parsed[field]; exists {
			return nil, newError(CodeRoleIsolation, fmt.Sprintf("buyer payload must not contain %q", field))
		}
	}

	core, err := decodeCore(coreEnv.Parsed)
	if err != nil {
		return nil, err
	}
	buyer, err := decodeBuyer(buyerEnv.Parsed)
	if err != nil {
		return nil, err
	}
	provider, err := decodeProvider(providerEnv.Parsed)
	if err != nil {
		return nil, err
	}

	coreSHA256 := SHA256Hex(coreEnv.RawBytes)
	if buyer.CoreSHA256 != coreSHA256 {
		return nil, newError(CodeCoreSHA256Mismatch, fmt.Sprintf("buyer.core_sha256 %s != sha256(core) %s", buyer.CoreSHA256, coreSHA256))
	}
	if provider.CoreSHA256 != coreSHA256 {
		return nil, newError(CodeCoreSHA256Mismatch, fmt.Sprintf("provider.core_sha256 %s != sha256(core) %s", provider.CoreSHA256, coreSHA256))
	}

	splitSum := sumUint(
		core.Split.InputNanos,
		core.Split.CacheReadNanos,
		core.Split.CacheWriteShortNanos,
		core.Split.CacheWriteLongNanos,
		core.Split.OutputNanos,
		core.Split.FixedFeeNanos,
	)
	if splitSum != core.Charge.RawSupplierNanos {
		return nil, newError(CodeArithmeticCheck, fmt.Sprintf("split sum %d != charge.raw_supplier_nanos %d", splitSum, core.Charge.RawSupplierNanos))
	}

	displayBase := sumUint(
		buyer.BuyerPrice.InputDisplayNanos,
		buyer.BuyerPrice.CacheReadDisplayNanos,
		buyer.BuyerPrice.CacheWriteShortDisplayNanos,
		buyer.BuyerPrice.CacheWriteLongDisplayNanos,
		buyer.BuyerPrice.OutputDisplayNanos,
		buyer.BuyerPrice.FixedFeeDisplayNanos,
	)
	displayTotal := displayBase + buyer.BuyerPrice.FeeRoundingNanos
	if displayTotal != buyer.BuyerPrice.TotalNanos {
		return nil, newError(CodeArithmeticCheck, fmt.Sprintf("display sum + fee_rounding_nanos %d != buyer_price.total_nanos %d", displayTotal, buyer.BuyerPrice.TotalNanos))
	}
	if buyer.BuyerPrice.TotalNanos != core.Charge.BuyerDebitNanos {
		return nil, newError(CodeArithmeticCheck, fmt.Sprintf("buyer_price.total_nanos %d != charge.buyer_debit_nanos %d", buyer.BuyerPrice.TotalNanos, core.Charge.BuyerDebitNanos))
	}
	if buyer.BuyerPrice.TotalNanos > buyer.AuthorizedNanos {
		return nil, newError(CodeArithmeticCheck, fmt.Sprintf("buyer_price.total_nanos %d > buyer.authorized_nanos %d", buyer.BuyerPrice.TotalNanos, buyer.AuthorizedNanos))
	}

	return &VerifiedReceipt{
		Core:         core,
		Buyer:        buyer,
		Provider:     provider,
		CoreSHA256:   coreSHA256,
		CoreRawBytes: coreEnv.RawBytes,
	}, nil
}

// VerifyReceiptBundleJSON parses a receipt bundle JSON document and verifies
// it.
func VerifyReceiptBundleJSON(ring *KeyRing, bundleJSON []byte, refTimeMS int64) (*VerifiedReceipt, error) {
	var bundle ReceiptBundle
	if err := json.Unmarshal(bundleJSON, &bundle); err != nil {
		return nil, newError(CodeJSON, "invalid receipt bundle JSON: "+err.Error())
	}
	return VerifyReceiptBundle(ring, bundle, refTimeMS)
}

// VerifyAdjustment verifies a single adjustment envelope against ring at
// refTimeMS.
func VerifyAdjustment(ring *KeyRing, env DetachedEnvelope, refTimeMS int64) (*VerifiedAdjustment, error) {
	verified, err := VerifyDetachedEnvelope(ring, env, AdjustmentSchema, refTimeMS)
	if err != nil {
		return nil, err
	}
	adjustment, err := decodeAdjustment(verified.Parsed)
	if err != nil {
		return nil, err
	}
	return &VerifiedAdjustment{Adjustment: adjustment, RawBytes: verified.RawBytes}, nil
}

// VerifyAdjustments verifies a list of adjustment envelopes, rejecting
// duplicate adjustment_id values.
func VerifyAdjustments(ring *KeyRing, envelopes []DetachedEnvelope, refTimeMS int64) ([]VerifiedAdjustment, error) {
	seen := make(map[string]struct{}, len(envelopes))
	out := make([]VerifiedAdjustment, 0, len(envelopes))
	for _, env := range envelopes {
		verified, err := VerifyAdjustment(ring, env, refTimeMS)
		if err != nil {
			return nil, err
		}
		id := verified.Adjustment.AdjustmentID
		if _, duplicate := seen[id]; duplicate {
			return nil, newError(CodeInvalidPayload, "duplicate adjustment_id "+id)
		}
		seen[id] = struct{}{}
		out = append(out, *verified)
	}
	return out, nil
}
