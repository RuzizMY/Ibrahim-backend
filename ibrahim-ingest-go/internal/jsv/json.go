package jsv

import (
	"errors"
	"fmt"
	"math"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

// ---- parse -------------------------------------------------------------------------------

// ErrProtoKey mirrors Fastify's default JSON parser (secure-json-parse), which refuses a
// body carrying a `__proto__` key instead of handing it to the route.
var ErrProtoKey = errors.New("Object contains forbidden prototype property")

// far past anything a real payload nests, well short of what would grow the stack badly
const maxDepth = 5000

type parser struct {
	b        []byte
	i        int
	depth    int
	protoKey bool
}

// Parse is `JSON.parse`: objects become *Map (key order kept, a repeated key keeps its
// first position and its last value), every number is a float64.
func Parse(b []byte) (any, error) {
	v, _, err := parse(b)
	return v, err
}

// ParseStrict is Parse plus the `__proto__` refusal applied to an `application/json` body.
func ParseStrict(b []byte) (any, error) {
	v, proto, err := parse(b)
	if err != nil {
		return nil, err
	}
	if proto {
		return nil, ErrProtoKey
	}
	return v, nil
}

func parse(b []byte) (any, bool, error) {
	p := &parser{b: b}
	p.ws()
	v, err := p.value()
	if err != nil {
		return nil, false, err
	}
	p.ws()
	if p.i != len(p.b) {
		return nil, false, p.errf("Unexpected non-whitespace character after JSON")
	}
	return v, p.protoKey, nil
}

func (p *parser) errf(msg string) error {
	return fmt.Errorf("%s at position %d", msg, p.i)
}

func (p *parser) ws() {
	for p.i < len(p.b) {
		switch p.b[p.i] {
		case ' ', '\t', '\n', '\r':
			p.i++
		default:
			return
		}
	}
}

func (p *parser) value() (any, error) {
	if p.i >= len(p.b) {
		return nil, errors.New("Unexpected end of JSON input")
	}
	switch c := p.b[p.i]; {
	case c == '{':
		return p.object()
	case c == '[':
		return p.array()
	case c == '"':
		return p.str()
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	case c == 't':
		return p.literal("true", true)
	case c == 'f':
		return p.literal("false", false)
	case c == 'n':
		return p.literal("null", nil)
	}
	return nil, p.errf("Unexpected token")
}

func (p *parser) literal(word string, v any) (any, error) {
	if len(p.b)-p.i < len(word) || string(p.b[p.i:p.i+len(word)]) != word {
		return nil, p.errf("Unexpected token")
	}
	p.i += len(word)
	return v, nil
}

func (p *parser) object() (any, error) {
	if p.depth++; p.depth > maxDepth {
		return nil, errors.New("JSON is nested too deeply")
	}
	defer func() { p.depth-- }()
	p.i++ // {
	out := NewMap()
	p.ws()
	if p.i < len(p.b) && p.b[p.i] == '}' {
		p.i++
		return out, nil
	}
	for {
		p.ws()
		if p.i >= len(p.b) {
			return nil, errors.New("Unexpected end of JSON input")
		}
		if p.b[p.i] != '"' {
			return nil, p.errf("Expected double-quoted property name in JSON")
		}
		key, err := p.str()
		if err != nil {
			return nil, err
		}
		p.ws()
		if p.i >= len(p.b) || p.b[p.i] != ':' {
			return nil, p.errf("Expected ':' after property name in JSON")
		}
		p.i++
		p.ws()
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		if key == "__proto__" {
			p.protoKey = true
		}
		out.Set(key, v)
		p.ws()
		if p.i >= len(p.b) {
			return nil, errors.New("Unexpected end of JSON input")
		}
		switch p.b[p.i] {
		case ',':
			p.i++
		case '}':
			p.i++
			return out, nil
		default:
			return nil, p.errf("Expected ',' or '}' after property value in JSON")
		}
	}
}

func (p *parser) array() (any, error) {
	if p.depth++; p.depth > maxDepth {
		return nil, errors.New("JSON is nested too deeply")
	}
	defer func() { p.depth-- }()
	p.i++ // [
	out := []any{}
	p.ws()
	if p.i < len(p.b) && p.b[p.i] == ']' {
		p.i++
		return out, nil
	}
	for {
		p.ws()
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		out = append(out, v)
		p.ws()
		if p.i >= len(p.b) {
			return nil, errors.New("Unexpected end of JSON input")
		}
		switch p.b[p.i] {
		case ',':
			p.i++
		case ']':
			p.i++
			return out, nil
		default:
			return nil, p.errf("Expected ',' or ']' after array element in JSON")
		}
	}
}

func (p *parser) number() (any, error) {
	start := p.i
	if p.b[p.i] == '-' {
		p.i++
	}
	digits := func() int {
		n := 0
		for p.i < len(p.b) && p.b[p.i] >= '0' && p.b[p.i] <= '9' {
			p.i++
			n++
		}
		return n
	}
	if p.i < len(p.b) && p.b[p.i] == '0' {
		p.i++
	} else if digits() == 0 {
		return nil, p.errf("No number after minus sign in JSON")
	}
	if p.i < len(p.b) && p.b[p.i] == '.' {
		p.i++
		if digits() == 0 {
			return nil, p.errf("Unterminated fractional number in JSON")
		}
	}
	if p.i < len(p.b) && (p.b[p.i] == 'e' || p.b[p.i] == 'E') {
		p.i++
		if p.i < len(p.b) && (p.b[p.i] == '+' || p.b[p.i] == '-') {
			p.i++
		}
		if digits() == 0 {
			return nil, p.errf("Exponent part is missing a number in JSON")
		}
	}
	// a range error still carries ±Inf / 0, which is what JS produces for 1e999 / 1e-999
	f, _ := strconv.ParseFloat(string(p.b[start:p.i]), 64)
	return f, nil
}

func (p *parser) str() (string, error) {
	p.i++ // opening quote
	start := p.i
	// fast path: no escapes, pure ASCII
	for p.i < len(p.b) {
		c := p.b[p.i]
		if c == '"' {
			s := string(p.b[start:p.i])
			p.i++
			return s, nil
		}
		if c == '\\' || c < 0x20 || c >= utf8.RuneSelf {
			break
		}
		p.i++
	}
	buf := make([]byte, 0, p.i-start+32)
	buf = append(buf, p.b[start:p.i]...)
	for p.i < len(p.b) {
		c := p.b[p.i]
		switch {
		case c == '"':
			p.i++
			return string(buf), nil
		case c < 0x20:
			return "", p.errf("Bad control character in string literal in JSON")
		case c == '\\':
			p.i++
			if p.i >= len(p.b) {
				return "", errors.New("Unterminated string in JSON")
			}
			esc := p.b[p.i]
			p.i++
			switch esc {
			case '"', '\\', '/':
				buf = append(buf, esc)
			case 'b':
				buf = append(buf, '\b')
			case 'f':
				buf = append(buf, '\f')
			case 'n':
				buf = append(buf, '\n')
			case 'r':
				buf = append(buf, '\r')
			case 't':
				buf = append(buf, '\t')
			case 'u':
				r, ok := p.hex4()
				if !ok {
					return "", p.errf("Bad Unicode escape in JSON")
				}
				if utf16.IsSurrogate(r) {
					// a pair is one code point; a lone half cannot live in a Go string
					low, ok := p.peekLowSurrogate()
					if dec := utf16.DecodeRune(r, low); ok && dec != utf8.RuneError {
						p.i += 6
						r = dec
					} else {
						r = utf8.RuneError
					}
				}
				buf = utf8.AppendRune(buf, r)
			default:
				return "", p.errf("Bad escaped character in JSON")
			}
		case c < utf8.RuneSelf:
			buf = append(buf, c)
			p.i++
		default:
			// Node decodes the body as UTF-8 before parsing: invalid bytes become U+FFFD
			r, size := utf8.DecodeRune(p.b[p.i:])
			buf = utf8.AppendRune(buf, r)
			p.i += size
		}
	}
	return "", errors.New("Unterminated string in JSON")
}

func (p *parser) hex4() (rune, bool) {
	if len(p.b)-p.i < 4 {
		return 0, false
	}
	v, err := strconv.ParseUint(string(p.b[p.i:p.i+4]), 16, 16)
	if err != nil {
		return 0, false
	}
	p.i += 4
	return rune(v), true
}

func (p *parser) peekLowSurrogate() (rune, bool) {
	if len(p.b)-p.i < 6 || p.b[p.i] != '\\' || p.b[p.i+1] != 'u' {
		return 0, false
	}
	v, err := strconv.ParseUint(string(p.b[p.i+2:p.i+6]), 16, 16)
	if err != nil {
		return 0, false
	}
	return rune(v), true
}

// ---- stringify ---------------------------------------------------------------------------

// Stringify is `JSON.stringify(v)`. ok is false where JS would return `undefined`
// (a top-level `undefined`), which callers pair with `??`.
func Stringify(v any) (string, bool) {
	if IsUndef(v) {
		return "", false
	}
	return string(AppendJSON(nil, v)), true
}

// AppendJSON appends the `JSON.stringify` encoding of v: an `undefined` property is
// omitted, an `undefined` array element and a non-finite number are `null`, and only
// the characters JSON requires are escaped (no HTML escaping, unlike encoding/json).
func AppendJSON(b []byte, v any) []byte {
	switch x := v.(type) {
	case nil:
		return append(b, "null"...)
	case undefined:
		return append(b, "null"...)
	case bool:
		if x {
			return append(b, "true"...)
		}
		return append(b, "false"...)
	case float64:
		return appendNumber(b, x)
	case int:
		return strconv.AppendInt(b, int64(x), 10)
	case int64:
		return strconv.AppendInt(b, x, 10)
	case string:
		return appendString(b, x)
	case []string:
		b = append(b, '[')
		for i, s := range x {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendString(b, s)
		}
		return append(b, ']')
	case []any:
		b = append(b, '[')
		for i, e := range x {
			if i > 0 {
				b = append(b, ',')
			}
			b = AppendJSON(b, e)
		}
		return append(b, ']')
	case []*Map:
		b = append(b, '[')
		for i, e := range x {
			if i > 0 {
				b = append(b, ',')
			}
			b = AppendJSON(b, e)
		}
		return append(b, ']')
	case *Map:
		if x == nil {
			return append(b, "null"...)
		}
		b = append(b, '{')
		first := true
		for _, k := range x.Keys() {
			val := x.m[k]
			if IsUndef(val) {
				continue
			}
			if !first {
				b = append(b, ',')
			}
			first = false
			b = appendString(b, k)
			b = append(b, ':')
			b = AppendJSON(b, val)
		}
		return append(b, '}')
	}
	return append(b, "null"...)
}

// appendNumber is ECMAScript Number::toString — decimal between 1e-7 and 1e21,
// exponent form outside it — which is also what `String(n)` gives.
func appendNumber(b []byte, f float64) []byte {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return append(b, "null"...)
	}
	if f == 0 {
		return append(b, '0') // -0 prints as 0
	}
	abs := math.Abs(f)
	format := byte('f')
	if abs < 1e-6 || abs >= 1e21 {
		format = 'e'
	}
	b = strconv.AppendFloat(b, f, format, -1, 64)
	if format == 'e' {
		// e-09 → e-9
		if n := len(b); n >= 4 && b[n-4] == 'e' && (b[n-3] == '-' || b[n-3] == '+') && b[n-2] == '0' {
			b[n-2] = b[n-1]
			b = b[:n-1]
		}
	}
	return b
}

// NumberString is `String(n)`.
func NumberString(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	}
	return string(appendNumber(nil, f))
}

const hexDigits = "0123456789abcdef"

func appendString(b []byte, s string) []byte {
	b = append(b, '"')
	start := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x20 && c != '"' && c != '\\' {
			continue
		}
		b = append(b, s[start:i]...)
		switch c {
		case '"':
			b = append(b, '\\', '"')
		case '\\':
			b = append(b, '\\', '\\')
		case '\b':
			b = append(b, '\\', 'b')
		case '\f':
			b = append(b, '\\', 'f')
		case '\n':
			b = append(b, '\\', 'n')
		case '\r':
			b = append(b, '\\', 'r')
		case '\t':
			b = append(b, '\\', 't')
		default:
			b = append(b, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&0xf])
		}
		start = i + 1
	}
	b = append(b, s[start:]...)
	return append(b, '"')
}
