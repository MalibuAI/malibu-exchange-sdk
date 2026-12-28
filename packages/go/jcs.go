package malibuexchange

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"unicode/utf8"
)

// MaxSafeInteger is the largest integer exactly representable in a JCS
// payload (2^53 - 1).
const MaxSafeInteger uint64 = 9007199254740991

// CanonicalizeJCS serializes v as canonical JSON (RFC 8785 subset used by the
// exchange): keys sorted by UTF-16 code unit order, no whitespace, safe
// non-negative integers only, no unpaired UTF-16 surrogates.
func CanonicalizeJCS(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := appendCanonical(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func appendCanonical(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case string:
		if !utf8.ValidString(val) {
			return newError(CodeUTF8, "string is not valid UTF-8")
		}
		appendCanonicalString(buf, val)
	case json.Number:
		u, err := normalizeJSONNumber(val)
		if err != nil {
			return err
		}
		buf.WriteString(strconv.FormatUint(u, 10))
	case int:
		return appendInteger(buf, int64(val))
	case int8:
		return appendInteger(buf, int64(val))
	case int16:
		return appendInteger(buf, int64(val))
	case int32:
		return appendInteger(buf, int64(val))
	case int64:
		return appendInteger(buf, val)
	case uint:
		return appendUnsigned(buf, uint64(val))
	case uint8:
		return appendUnsigned(buf, uint64(val))
	case uint16:
		return appendUnsigned(buf, uint64(val))
	case uint32:
		return appendUnsigned(buf, uint64(val))
	case uint64:
		return appendUnsigned(buf, val)
	case float32:
		return appendFloat(buf, float64(val))
	case float64:
		return appendFloat(buf, val)
	case []any:
		buf.WriteByte('[')
		for i, item := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := appendCanonical(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(val))
		for key := range val {
			keys = append(keys, key)
		}
		sort.Slice(keys, func(i, j int) bool {
			return compareUTF16(keys[i], keys[j]) < 0
		})
		buf.WriteByte('{')
		for i, key := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			if !utf8.ValidString(key) {
				return newError(CodeUTF8, "object key is not valid UTF-8")
			}
			appendCanonicalString(buf, key)
			buf.WriteByte(':')
			if err := appendCanonical(buf, val[key]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return newError(CodeJSON, fmt.Sprintf("unsupported value type in signed payload: %T", v))
	}
	return nil
}

func appendInteger(buf *bytes.Buffer, v int64) error {
	if v < 0 || uint64(v) > MaxSafeInteger {
		return newError(CodeUnsafeNumber, fmt.Sprintf("unsafe number in signed payload: %d", v))
	}
	buf.WriteString(strconv.FormatInt(v, 10))
	return nil
}

func appendUnsigned(buf *bytes.Buffer, v uint64) error {
	if v > MaxSafeInteger {
		return newError(CodeUnsafeNumber, fmt.Sprintf("unsafe number in signed payload: %d", v))
	}
	buf.WriteString(strconv.FormatUint(v, 10))
	return nil
}

func appendFloat(buf *bytes.Buffer, f float64) error {
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f || f < 0 || f > float64(MaxSafeInteger) {
		return newError(CodeUnsafeNumber, fmt.Sprintf("unsafe number in signed payload: %v", f))
	}
	buf.WriteString(strconv.FormatFloat(f, 'f', 0, 64))
	return nil
}

func isCanonicalUintText(s string) bool {
	if s == "0" {
		return true
	}
	if len(s) == 0 || s[0] < '1' || s[0] > '9' {
		return false
	}
	for i := 1; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// normalizeJSONNumber converts a raw JSON number token into a safe
// non-negative integer, rejecting fractions, negatives and out-of-range
// values. Non-canonical encodings such as 1e2 are normalised to their integer
// value here; ParseCanonicalObject then rejects them via the byte-for-byte
// JCS roundtrip check.
func normalizeJSONNumber(n json.Number) (uint64, error) {
	s := n.String()
	if isCanonicalUintText(s) {
		u, err := strconv.ParseUint(s, 10, 64)
		if err == nil && u <= MaxSafeInteger {
			return u, nil
		}
		return 0, newError(CodeUnsafeNumber, "unsafe number in signed payload: "+s)
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f || f < 0 || f > float64(MaxSafeInteger) {
		return 0, newError(CodeUnsafeNumber, "unsafe number in signed payload: "+s)
	}
	return uint64(f), nil
}

// appendCanonicalString writes a JSON string with the RFC 8785 escaping rules
// (control characters, quote and backslash escaped; everything else verbatim
// UTF-8).
func appendCanonicalString(buf *bytes.Buffer, s string) {
	const hexDigits = "0123456789abcdef"
	buf.WriteByte('"')
	for i := 0; i < len(s); {
		c := s[i]
		if c < 0x80 {
			switch c {
			case '"':
				buf.WriteString(`\"`)
			case '\\':
				buf.WriteString(`\\`)
			case '\b':
				buf.WriteString(`\b`)
			case '\f':
				buf.WriteString(`\f`)
			case '\n':
				buf.WriteString(`\n`)
			case '\r':
				buf.WriteString(`\r`)
			case '\t':
				buf.WriteString(`\t`)
			default:
				if c < 0x20 {
					buf.WriteString(`\u00`)
					buf.WriteByte(hexDigits[c>>4])
					buf.WriteByte(hexDigits[c&0x0f])
				} else {
					buf.WriteByte(c)
				}
			}
			i++
			continue
		}
		_, size := utf8.DecodeRuneInString(s[i:])
		buf.WriteString(s[i : i+size])
		i += size
	}
	buf.WriteByte('"')
}

func utf16Units(s string) []uint16 {
	units := make([]uint16, 0, len(s))
	for _, r := range s {
		if r <= 0xFFFF {
			units = append(units, uint16(r))
			continue
		}
		r -= 0x10000
		units = append(units, uint16(0xD800+(r>>10)), uint16(0xDC00+(r&0x3FF)))
	}
	return units
}

// compareUTF16 compares two strings by UTF-16 code unit order (the JCS key
// ordering rule), not by UTF-8 bytes or code points.
func compareUTF16(a, b string) int {
	ua, ub := utf16Units(a), utf16Units(b)
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] < ub[i] {
			return -1
		}
		if ua[i] > ub[i] {
			return 1
		}
	}
	switch {
	case len(ua) < len(ub):
		return -1
	case len(ua) > len(ub):
		return 1
	default:
		return 0
	}
}

// parseJSONBytes decodes one JSON value (rejecting trailing data and invalid
// UTF-8) and normalises every number to a safe non-negative uint64.
func parseJSONBytes(raw []byte) (any, error) {
	if !utf8.Valid(raw) {
		return nil, newError(CodeUTF8, "signed payload is not valid UTF-8")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, newError(CodeJSON, "invalid JSON: "+err.Error())
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		if err == nil {
			return nil, newError(CodeJSON, "invalid JSON: multiple top-level values")
		}
		return nil, newError(CodeJSON, "invalid JSON: "+err.Error())
	}
	return normalizeParsedJSON(value)
}

func normalizeParsedJSON(v any) (any, error) {
	switch value := v.(type) {
	case json.Number:
		return normalizeJSONNumber(value)
	case []any:
		for i, item := range value {
			normalised, err := normalizeParsedJSON(item)
			if err != nil {
				return nil, err
			}
			value[i] = normalised
		}
		return value, nil
	case map[string]any:
		for key, item := range value {
			normalised, err := normalizeParsedJSON(item)
			if err != nil {
				return nil, err
			}
			value[key] = normalised
		}
		return value, nil
	default:
		return v, nil
	}
}

// ParseCanonicalObject parses signed bytes as a canonical JCS JSON object,
// rejecting invalid UTF-8, non-object roots, root exchange_sig, unsafe
// numbers, unpaired surrogates and non-canonical serialisations.
func ParseCanonicalObject(raw []byte) (map[string]any, error) {
	if !utf8.Valid(raw) {
		return nil, newError(CodeUTF8, "signed payload is not valid UTF-8")
	}
	parsed, err := parseJSONBytes(raw)
	if err != nil {
		return nil, err
	}
	obj, ok := parsed.(map[string]any)
	if !ok {
		return nil, newError(CodeNotObject, "signed payload must be a JSON object")
	}
	if _, forbidden := obj["exchange_sig"]; forbidden {
		return nil, newError(CodeForbiddenExchangeSig, "exchange_sig is forbidden inside the signed payload")
	}
	canonical, err := CanonicalizeJCS(obj)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(canonical, raw) {
		return nil, newError(CodeNonCanonicalJCS, "signed payload is not canonical JCS: "+diffSummary(raw, canonical))
	}
	return obj, nil
}

func diffSummary(raw, canonical []byte) string {
	limit := len(raw)
	if len(canonical) < limit {
		limit = len(canonical)
	}
	for i := 0; i < limit; i++ {
		if raw[i] != canonical[i] {
			return fmt.Sprintf("bytes differ at offset %d (signed %d bytes, canonical %d bytes)", i, len(raw), len(canonical))
		}
	}
	return fmt.Sprintf("length mismatch (signed %d bytes, canonical %d bytes)", len(raw), len(canonical))
}
