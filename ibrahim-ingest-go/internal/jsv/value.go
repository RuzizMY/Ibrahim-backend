// Package jsv models the JavaScript values the TypeScript ingest path works with.
//
// The Go port has to produce the same documents as `src/modules/telemetry/normalize.ts`,
// and several of that file's rules are defined in terms of JS object semantics: key
// insertion order ("first writer wins", "keys past the cap are dropped in insertion
// order"), the difference between a missing key and an explicit null, and what
// `Number()` / `JSON.stringify()` make of a value. A Go `map[string]any` loses all
// three, so a decoded body is a tree of:
//
//	nil, bool, float64, string, []any, *Map, and Undef for "no such key".
package jsv

import (
	"sort"
	"strconv"
)

type undefined struct{}

// Undef is JavaScript's `undefined`: what reading a missing key yields. It is
// distinct from nil (JSON null) because `??`, `Number()` and zod all tell them apart.
var Undef = undefined{}

// IsUndef reports whether v is `undefined`.
func IsUndef(v any) bool { _, ok := v.(undefined); return ok }

// IsNullish is `v === null || v === undefined` — the test behind `??`.
func IsNullish(v any) bool { return v == nil || IsUndef(v) }

// Coalesce is the `a ?? b ?? c` chain.
func Coalesce(vs ...any) any {
	for _, v := range vs {
		if !IsNullish(v) {
			return v
		}
	}
	return Undef
}

// Map is a JS object: string keys in insertion order.
type Map struct {
	keys []string
	m    map[string]any
	// set once an array-index-like key ("0", "42") is stored; JS enumerates those
	// first, in ascending numeric order, ahead of every other key
	indexKeys bool
}

func NewMap() *Map { return &Map{m: make(map[string]any)} }

func NewMapCap(n int) *Map {
	return &Map{keys: make([]string, 0, n), m: make(map[string]any, n)}
}

func (o *Map) Len() int {
	if o == nil {
		return 0
	}
	return len(o.keys)
}

// Get returns Undef for a missing key, exactly as `obj[key]` does.
func (o *Map) Get(key string) any {
	if o == nil {
		return Undef
	}
	if v, ok := o.m[key]; ok {
		return v
	}
	return Undef
}

// Has is the `key in obj` test (own keys only — there is no prototype here).
func (o *Map) Has(key string) bool {
	if o == nil {
		return false
	}
	_, ok := o.m[key]
	return ok
}

// Set assigns in place when the key exists and appends otherwise, which is how both
// `obj[key] = v` and an object spread treat a repeated key.
func (o *Map) Set(key string, v any) {
	if _, ok := o.m[key]; !ok {
		o.keys = append(o.keys, key)
		if !o.indexKeys && isArrayIndex(key) {
			o.indexKeys = true
		}
	}
	o.m[key] = v
}

// SetDefault is `obj[key] ??= v`.
func (o *Map) SetDefault(key string, v any) {
	if IsNullish(o.Get(key)) {
		o.Set(key, v)
	}
}

func (o *Map) Delete(key string) bool {
	if _, ok := o.m[key]; !ok {
		return false
	}
	delete(o.m, key)
	for i, k := range o.keys {
		if k == key {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
	return true
}

// Keys is `Object.keys(obj)`. The returned slice must not be modified.
func (o *Map) Keys() []string {
	if o == nil {
		return nil
	}
	if !o.indexKeys {
		return o.keys
	}
	type indexed struct {
		key string
		n   uint64
	}
	var idx []indexed
	rest := make([]string, 0, len(o.keys))
	for _, k := range o.keys {
		if isArrayIndex(k) {
			n, _ := strconv.ParseUint(k, 10, 64)
			idx = append(idx, indexed{k, n})
		} else {
			rest = append(rest, k)
		}
	}
	sort.Slice(idx, func(i, j int) bool { return idx[i].n < idx[j].n })
	out := make([]string, 0, len(o.keys))
	for _, e := range idx {
		out = append(out, e.key)
	}
	return append(out, rest...)
}

// Each visits entries in `Object.entries` order. fn must not add or remove keys.
func (o *Map) Each(fn func(key string, v any)) {
	for _, k := range o.Keys() {
		fn(k, o.m[k])
	}
}

// Clone is a shallow copy — `{ ...obj }`.
func (o *Map) Clone() *Map {
	out := NewMapCap(o.Len())
	if o == nil {
		return out
	}
	out.keys = append(out.keys, o.keys...)
	for k, v := range o.m {
		out.m[k] = v
	}
	out.indexKeys = o.indexKeys
	return out
}

// Assign is `Object.assign(o, src)`.
func (o *Map) Assign(src *Map) {
	src.Each(o.Set)
}

// isArrayIndex: a canonical uint32 below 2^32-1, the keys JS orders numerically.
func isArrayIndex(key string) bool {
	n := len(key)
	if n == 0 || n > 10 {
		return false
	}
	if key[0] == '0' {
		return n == 1
	}
	for i := 0; i < n; i++ {
		if key[i] < '0' || key[i] > '9' {
			return false
		}
	}
	if n < 10 {
		return true
	}
	v, err := strconv.ParseUint(key, 10, 64)
	return err == nil && v < 4294967295
}

// AsMap returns v as an object, or nil when it is anything else (including an array).
func AsMap(v any) *Map {
	m, _ := v.(*Map)
	return m
}

// AsArray returns v as an array, or nil.
func AsArray(v any) []any {
	a, _ := v.([]any)
	return a
}

// AsString is the `typeof v === 'string'` guard.
func AsString(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

// AsNumber is the `typeof v === 'number'` guard.
func AsNumber(v any) (float64, bool) {
	f, ok := v.(float64)
	return f, ok
}

// Field is `(v as object)?.[key]` for a value that may not be an object at all.
func Field(v any, key string) any {
	return AsMap(v).Get(key)
}
