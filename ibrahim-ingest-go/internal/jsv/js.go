package jsv

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Space is the JS `\s` class as a Go character-class body. RE2's own `\s` is ASCII
// only, so every regexp ported from the TypeScript side spells whitespace with this.
const Space = `\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

func isSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00a0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// Trim is `String.prototype.trim`.
func Trim(s string) string { return strings.TrimFunc(s, isSpace) }

// Truthy is the JS boolean coercion (`if (v)`, `a || b`).
func Truthy(v any) bool {
	switch x := v.(type) {
	case nil, undefined:
		return false
	case bool:
		return x
	case float64:
		return x != 0 && !math.IsNaN(x)
	case string:
		return x != ""
	}
	return true
}

var (
	decimalLiteral = regexp.MustCompile(`^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)$`)
	infinity       = regexp.MustCompile(`^[+-]?Infinity$`)
)

// ToNumber is `Number(v)`.
func ToNumber(v any) float64 {
	switch x := v.(type) {
	case nil:
		return 0
	case undefined:
		return math.NaN()
	case bool:
		if x {
			return 1
		}
		return 0
	case float64:
		return x
	case string:
		return stringToNumber(x)
	case []any:
		// an array goes through its string form: [] → "" → 0, [x] → Number(String(x))
		switch len(x) {
		case 0:
			return 0
		case 1:
			switch e := x[0].(type) {
			case nil, undefined:
				return 0
			case float64, string:
				return ToNumber(e)
			}
		}
		return math.NaN()
	}
	return math.NaN()
}

func stringToNumber(s string) float64 {
	s = Trim(s)
	if s == "" {
		return 0
	}
	if decimalLiteral.MatchString(s) {
		f, _ := strconv.ParseFloat(s, 64)
		return f
	}
	if infinity.MatchString(s) {
		if s[0] == '-' {
			return math.Inf(-1)
		}
		return math.Inf(1)
	}
	if len(s) > 2 && s[0] == '0' {
		base := 0
		switch s[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 && !strings.ContainsAny(s[2:], "_+-") {
			if n, err := strconv.ParseUint(s[2:], base, 64); err == nil {
				return float64(n)
			}
		}
	}
	return math.NaN()
}

// IsFinite is `Number.isFinite`.
func IsFinite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

// Round is `Math.round`: halves go toward +∞ (Go's math.Round sends them away from zero).
func Round(f float64) float64 { return math.Floor(f + 0.5) }

// UTF16Len is `str.length`, which zod's `.max()` and the cardinality clip both count in.
func UTF16Len(s string) int {
	n := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			i++
			n++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		i += size
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// SliceUTF16 is `str.slice(0, units)`. A cut through a surrogate pair drops the pair:
// the lone half JS would keep cannot be represented in a Go string.
func SliceUTF16(s string, units int) string {
	if len(s) <= units {
		return s
	}
	n := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if n+w > units {
			return s[:i]
		}
		n += w
		i += size
	}
	return s
}

// LessUTF16 orders strings the way `Array.prototype.sort()` does — by UTF-16 code unit.
// That is byte order except between a supplementary character and U+E000..U+FFFF.
func LessUTF16(a, b string) bool {
	if isASCII(a) || isASCII(b) {
		return a < b
	}
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// DecodeBase64Lenient is `Buffer.from(s, 'base64')`: both alphabets, padding optional,
// characters outside the alphabet skipped, decoding stops at the first `=`.
func DecodeBase64Lenient(s string) []byte {
	out := make([]byte, 0, len(s)*3/4)
	var acc uint32
	bits := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		var v uint32
		switch {
		case c >= 'A' && c <= 'Z':
			v = uint32(c - 'A')
		case c >= 'a' && c <= 'z':
			v = uint32(c-'a') + 26
		case c >= '0' && c <= '9':
			v = uint32(c-'0') + 52
		case c == '+' || c == '-':
			v = 62
		case c == '/' || c == '_':
			v = 63
		case c == '=':
			return out
		default:
			continue
		}
		acc = acc<<6 | v
		bits += 6
		if bits >= 8 {
			bits -= 8
			out = append(out, byte(acc>>uint(bits)))
		}
	}
	return out
}
