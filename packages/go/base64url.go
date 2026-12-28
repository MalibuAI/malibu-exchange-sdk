package malibuexchange

import (
	"encoding/base64"
	"fmt"
)

func isBase64URLChar(c byte) bool {
	return (c >= 'A' && c <= 'Z') ||
		(c >= 'a' && c <= 'z') ||
		(c >= '0' && c <= '9') ||
		c == '-' || c == '_'
}

// DecodeStrict decodes unpadded RFC 4648 base64url, rejecting padding,
// non-alphabet characters, lengths congruent to 1 mod 4 and non-canonical
// trailing bits.
func DecodeStrict(s string) ([]byte, error) {
	if len(s)%4 == 1 {
		return nil, newError(CodeBase64URL, fmt.Sprintf("invalid base64url length: %d", len(s)))
	}
	for i := 0; i < len(s); i++ {
		if !isBase64URLChar(s[i]) {
			return nil, newError(CodeBase64URL, fmt.Sprintf("invalid base64url character at offset %d", i))
		}
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil {
		return nil, newError(CodeBase64URL, fmt.Sprintf("invalid base64url: %v", err))
	}
	if base64.RawURLEncoding.EncodeToString(decoded) != s {
		return nil, newError(CodeBase64URL, "non-canonical base64url trailing bits")
	}
	return decoded, nil
}

// EncodeUnpadded encodes bytes as unpadded RFC 4648 base64url.
func EncodeUnpadded(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}
