package jsv

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

type golden struct {
	Dates []struct {
		In string   `json:"in"`
		Ms *float64 `json:"ms"`
	} `json:"dates"`
	Numbers []struct{ In, Want, JSON string } `json:"numbers"`
}

// Strings V8's legacy date parser turns into a date that the port deliberately reports
// as unparseable (the caller then stamps ingest time). Listed so the difference is a
// decision on record rather than a surprise.
var legacyOnly = map[string]bool{}

func TestDateParseGolden(t *testing.T) {
	time.Local = time.UTC
	var gold golden
	raw, err := os.ReadFile(goldenPath())
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	for _, c := range gold.Dates {
		ms, ok := DateParse(c.In)
		switch {
		case c.Ms == nil && ok:
			t.Errorf("DateParse(%q) = %v, V8 says NaN", c.In, ms)
		case c.Ms != nil && !ok:
			if !legacyOnly[c.In] {
				t.Errorf("DateParse(%q) = NaN, V8 says %v", c.In, *c.Ms)
			}
		case c.Ms != nil && ms != *c.Ms:
			t.Errorf("DateParse(%q) = %v, V8 says %v", c.In, ms, *c.Ms)
		}
	}
	for _, c := range gold.Numbers {
		v, err := Parse([]byte(c.JSON))
		if err != nil {
			t.Fatal(err)
		}
		n := v.([]any)[0].(float64)
		if got := NumberString(n); got != c.Want && !(c.Want == "0" && got == "0") {
			t.Errorf("String(%s) = %s, want %s", c.In, got, c.Want)
		}
		if got := string(AppendJSON(nil, v)); got != c.JSON {
			t.Errorf("JSON.stringify([%s]) = %s, want %s", c.In, got, c.JSON)
		}
	}
}

func TestISOString(t *testing.T) {
	for ms, want := range map[float64]string{
		0:               "1970-01-01T00:00:00.000Z",
		1787026262481:   "2026-08-18T04:11:02.481Z",
		-62198755200000: "-000001-01-01T00:00:00.000Z",
		253402300800000: "+010000-01-01T00:00:00.000Z",
		-1:              "1969-12-31T23:59:59.999Z",
	} {
		if got := ISOString(ms); got != want {
			t.Errorf("ISOString(%v) = %s, want %s", ms, got, want)
		}
	}
}

func TestMapOrder(t *testing.T) {
	v, err := Parse([]byte(`{"b":1,"10":2,"a":3,"2":4,"b":5,"01":6}`))
	if err != nil {
		t.Fatal(err)
	}
	// index-like keys first in numeric order, then insertion order; a repeated key keeps
	// its first position and its last value
	if got, want := string(AppendJSON(nil, v)), `{"2":4,"10":2,"b":5,"a":3,"01":6}`; got != want {
		t.Errorf("got %s want %s", got, want)
	}
}

// GOLDEN_FILE points the tests at a soak corpus generated with GOLDEN_OUT.
func goldenPath() string {
	if path := os.Getenv("GOLDEN_FILE"); path != "" {
		return path
	}
	return "../../testdata/golden.json"
}
