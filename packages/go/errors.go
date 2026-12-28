package malibuexchange

import "errors"

// Error codes matching the other Malibu Exchange SDKs.
const (
	CodeBase64URL            = "base64url"
	CodeJSON                 = "json"
	CodeUTF8                 = "utf8"
	CodeNotObject            = "not_object"
	CodeForbiddenExchangeSig = "forbidden_exchange_sig"
	CodeNonCanonicalJCS      = "non_canonical_jcs"
	CodeUnsafeNumber         = "unsafe_number"
	CodeSchemaMismatch       = "schema_mismatch"
	CodeInvalidEnvelope      = "invalid_envelope"
	CodeUnknownKey           = "unknown_key"
	CodeKeyNotUsable         = "key_not_usable"
	CodeInvalidKey           = "invalid_key"
	CodeBadSignature         = "bad_signature"
	CodeInvalidPayload       = "invalid_payload"
	CodeMissingProviderEnv   = "missing_provider_envelope"
	CodeCoreSHA256Mismatch   = "core_sha256_mismatch"
	CodeArithmeticCheck      = "arithmetic_check"
	CodeRoleIsolation        = "role_isolation"
	CodeInvalidBid           = "invalid_bid"
)

// Error is a verification failure with a machine-readable Code.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func newError(code, message string) *Error {
	return &Error{Code: code, Message: message}
}

// ErrorCode returns the verification error code for err, or "" when err is
// not a *Error (for example a network failure from the HTTP client).
func ErrorCode(err error) string {
	var verr *Error
	if errors.As(err, &verr) {
		return verr.Code
	}
	return ""
}
