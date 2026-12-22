package jsv

import (
	"fmt"
	"strings"
	"time"
)

// the largest time value a JS Date can hold; `new Date(ms)` past it is an Invalid Date
const maxDateMs = 8.64e15

// ISOString is `new Date(ms).toISOString()`. Where JS would throw a RangeError (a time
// value past ±8.64e15) the value saturates instead — ingest must never fail on a clock.
func ISOString(ms float64) string {
	if ms != ms {
		ms = 0
	}
	if ms > maxDateMs {
		ms = maxDateMs
	} else if ms < -maxDateMs {
		ms = -maxDateMs
	}
	t := time.UnixMilli(int64(ms)).UTC()
	if y := t.Year(); y < 0 || y > 9999 {
		sign := '+'
		if y < 0 {
			sign, y = '-', -y
		}
		return fmt.Sprintf("%c%06d-%s", sign, y, t.Format("01-02T15:04:05.000Z"))
	}
	return t.Format("2006-01-02T15:04:05.000Z")
}

// DateParse is `Date.parse(s)` for the shapes a log line or a shipper actually carries:
// the ECMAScript ISO format and the neighbours V8's legacy parser also accepts for it
// (a space for the `T`, `±HHMM`, a trailing `UTC`), plus the RFC 2822 / ctime family.
//
// A value with no offset is local time unless it is date-only, as in JS. What V8's
// legacy parser makes of free text beyond these ("12" → December 2001) is not
// reproduced: such a string is reported unparseable and the caller falls back to
// ingest time, which is the kinder answer for a document.
func DateParse(s string) (ms float64, ok bool) {
	if ms, ok := parseISOFamily(s); ok {
		return ms, true
	}
	return parseLegacy(s)
}

func digits(s string, i, n int) (int, bool) {
	if i+n > len(s) {
		return 0, false
	}
	v := 0
	for _, c := range []byte(s[i : i+n]) {
		if c < '0' || c > '9' {
			return 0, false
		}
		v = v*10 + int(c-'0')
	}
	return v, true
}

func parseISOFamily(s string) (float64, bool) {
	i := 0
	if s == "" {
		return 0, false
	}
	var year int
	var ok bool
	if s[0] == '+' || s[0] == '-' {
		if year, ok = digits(s, 1, 6); !ok {
			return 0, false
		}
		if s[0] == '-' {
			year = -year
		}
		i = 7
	} else {
		if year, ok = digits(s, 0, 4); !ok {
			return 0, false
		}
		i = 4
	}
	month, day := 1, 1
	if i < len(s) && s[i] == '-' {
		if month, ok = digits(s, i+1, 2); !ok || month < 1 || month > 12 {
			return 0, false
		}
		i += 3
		if i < len(s) && s[i] == '-' {
			if day, ok = digits(s, i+1, 2); !ok || day < 1 || day > 31 {
				return 0, false
			}
			i += 3
		}
	}
	if i == len(s) {
		// date-only forms are UTC
		return float64(time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC).UnixMilli()), true
	}

	sep := s[i]
	if sep != 'T' && sep != 't' && sep != ' ' {
		return 0, false
	}
	i++
	hour, ok := digits(s, i, 2)
	if !ok || i+2 >= len(s) || s[i+2] != ':' {
		return 0, false
	}
	minute, ok := digits(s, i+3, 2)
	if !ok {
		return 0, false
	}
	i += 5
	second, milli := 0, 0
	if i < len(s) && s[i] == ':' {
		if second, ok = digits(s, i+1, 2); !ok {
			return 0, false
		}
		i += 3
		if i < len(s) && s[i] == '.' {
			i++
			start := i
			for i < len(s) && s[i] >= '0' && s[i] <= '9' {
				// digits past the third are truncated, not rounded
				if n := i - start; n < 3 {
					milli = milli*10 + int(s[i]-'0')
				}
				i++
			}
			switch i - start {
			case 0:
				return 0, false
			case 1:
				milli *= 100
			case 2:
				milli *= 10
			}
		}
	}
	if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute != 0 || second != 0 || milli != 0)) {
		return 0, false
	}

	loc, ok := parseZone(s[i:], sep == ' ')
	if !ok {
		return 0, false
	}
	t := time.Date(year, time.Month(month), day, hour, minute, second, milli*int(time.Millisecond), loc)
	return float64(t.UnixMilli()), true
}

// parseZone reads what follows the time. The strict ISO form allows only an attached
// `Z` or `±HH:MM`; the space-separated form goes through V8's legacy parser, which
// also takes a detached offset and the words UTC / GMT.
func parseZone(rest string, legacy bool) (*time.Location, bool) {
	if rest == "" {
		return time.Local, true
	}
	if rest == "Z" || rest == "z" {
		return time.UTC, true
	}
	if legacy {
		rest = strings.TrimPrefix(rest, " ")
		switch rest {
		case "Z", "z", "UTC", "GMT":
			return time.UTC, true
		}
		// Go's own time.Time.String(): "… +0000 UTC". V8 lets the trailing word win over
		// the offset before it.
		if strings.HasSuffix(rest, " UTC") || strings.HasSuffix(rest, " GMT") {
			if _, ok := numericZone(rest[:len(rest)-4]); ok {
				return time.UTC, true
			}
			return nil, false
		}
	}
	return numericZone(rest)
}

func numericZone(z string) (*time.Location, bool) {
	if len(z) < 5 || (z[0] != '+' && z[0] != '-') {
		return nil, false
	}
	hh, ok := digits(z, 1, 2)
	if !ok {
		return nil, false
	}
	var mm int
	switch {
	case len(z) == 5:
		mm, ok = digits(z, 3, 2)
	case len(z) == 6 && z[3] == ':':
		mm, ok = digits(z, 4, 2)
	default:
		return nil, false
	}
	if !ok || hh > 23 || mm > 59 {
		return nil, false
	}
	offset := hh*3600 + mm*60
	if z[0] == '-' {
		offset = -offset
	}
	if offset == 0 {
		return time.UTC, true
	}
	return time.FixedZone("", offset), true
}

// the RFC 2822 / ctime / `Date.prototype.toString` family; a layout without a zone is local
var legacyLayouts = []string{
	"Mon, 2 Jan 2006 15:04:05 GMT",
	"Mon, 2 Jan 2006 15:04:05 -0700",
	"Mon, 2 Jan 2006 15:04:05",
	"2 Jan 2006 15:04:05 GMT",
	"2 Jan 2006 15:04:05 -0700",
	"2 Jan 2006 15:04:05",
	"Jan 2 2006 15:04:05",
	"Jan 2, 2006 15:04:05",
	"Mon Jan _2 15:04:05 2006",
	"Mon Jan 2 2006 15:04:05 GMT-0700",
	"2006/1/2 15:04:05",
	"1/2/2006 15:04:05",
}

// the same family with no clock: local midnight
var legacyDateLayouts = []string{"Jan 2 2006", "Jan 2, 2006", "2 Jan 2006", "2006/1/2", "1/2/2006"}

func parseLegacy(s string) (float64, bool) {
	if len(s) < 8 || len(s) > 80 {
		return 0, false
	}
	// "Tue Aug 18 2026 04:11:02 GMT+0800 (Malaysia Time)"
	if strings.HasSuffix(s, ")") {
		if open := strings.LastIndex(s, " ("); open > 0 {
			s = s[:open]
		}
	}
	for _, layout := range legacyLayouts {
		if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
			return float64(t.UnixMilli()), true
		}
	}
	for _, layout := range legacyDateLayouts {
		if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
			return float64(t.UnixMilli()), true
		}
	}
	return 0, false
}
