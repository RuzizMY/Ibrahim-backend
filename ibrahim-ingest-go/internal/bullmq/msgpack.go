package bullmq

import (
	"encoding/binary"
	"math"

	"ibrahim-ingest-go/internal/jsv"
)

// The scripts read their option arguments with cmsgpack. BullMQ packs them with
// msgpackr; these are the same values in the same encoding family, written by hand
// because the shapes are few and small.

// packable is an ordered list of key, value, key, value… encoded as a map.
type packable []any

// packMap encodes key/value pairs as a msgpack map.
func packMap(pairs ...any) []byte { return appendValue(nil, packable(pairs)) }

// packArray encodes its arguments as a msgpack array.
func packArray(items ...any) []byte { return appendValue(nil, items) }

func appendValue(b []byte, v any) []byte {
	switch x := v.(type) {
	case nil:
		return append(b, 0xc0)
	case bool:
		return append(b, packBool(x))
	case string:
		return appendString(b, x)
	case []byte:
		return appendString(b, string(x))
	case int:
		return appendInt(b, int64(x))
	case int64:
		return appendInt(b, x)
	case float64:
		// a JSON number that is a whole value travels as an integer, as msgpackr sends it
		if x == math.Trunc(x) && math.Abs(x) < 1<<53 {
			return appendInt(b, int64(x))
		}
		return binary.BigEndian.AppendUint64(append(b, 0xcb), math.Float64bits(x))
	case packable:
		b = appendMapHeader(b, len(x)/2)
		for i := 0; i+1 < len(x); i += 2 {
			b = appendString(b, x[i].(string))
			b = appendValue(b, x[i+1])
		}
		return b
	case *jsv.Map:
		keys := x.Keys()
		n := 0
		for _, key := range keys {
			if !jsv.IsUndef(x.Get(key)) {
				n++
			}
		}
		b = appendMapHeader(b, n)
		for _, key := range keys {
			if value := x.Get(key); !jsv.IsUndef(value) {
				b = appendValue(appendString(b, key), value)
			}
		}
		return b
	case []any:
		switch n := len(x); {
		case n < 16:
			b = append(b, 0x90|byte(n))
		case n < 1<<16:
			b = binary.BigEndian.AppendUint16(append(b, 0xdc), uint16(n))
		default:
			b = binary.BigEndian.AppendUint32(append(b, 0xdd), uint32(n))
		}
		for _, item := range x {
			b = appendValue(b, item)
		}
		return b
	}
	return append(b, 0xc0)
}

func appendMapHeader(b []byte, n int) []byte {
	if n < 16 {
		return append(b, 0x80|byte(n))
	}
	return binary.BigEndian.AppendUint16(append(b, 0xde), uint16(n))
}

func appendString(b []byte, s string) []byte {
	switch n := len(s); {
	case n < 32:
		b = append(b, 0xa0|byte(n))
	case n < 1<<8:
		b = append(b, 0xd9, byte(n))
	case n < 1<<16:
		b = binary.BigEndian.AppendUint16(append(b, 0xda), uint16(n))
	default:
		b = binary.BigEndian.AppendUint32(append(b, 0xdb), uint32(n))
	}
	return append(b, s...)
}

func appendInt(b []byte, v int64) []byte {
	switch {
	case v >= 0 && v < 128:
		return append(b, byte(v))
	case v < 0 && v >= -32:
		return append(b, byte(v))
	case v >= 0 && v < 1<<16:
		return binary.BigEndian.AppendUint16(append(b, 0xcd), uint16(v))
	case v >= 0 && v < 1<<32:
		return binary.BigEndian.AppendUint32(append(b, 0xce), uint32(v))
	case v >= 0:
		return binary.BigEndian.AppendUint64(append(b, 0xcf), uint64(v))
	case v >= math.MinInt32:
		return binary.BigEndian.AppendUint32(append(b, 0xd2), uint32(int32(v)))
	}
	return binary.BigEndian.AppendUint64(append(b, 0xd3), uint64(v))
}
