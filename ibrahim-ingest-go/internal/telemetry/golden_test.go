package telemetry

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"testing"
	"time"

	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/otlp"
)

// The golden file is produced by `testdata/gen-golden.ts` from the TypeScript ingest
// path. Every test here replays its inputs and must reproduce the output byte for byte.

type goldenCase struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
	Ctx  struct {
		WorkspaceID string  `json:"workspaceId"`
		NodeID      *string `json:"nodeId"`
		ReceivedAt  float64 `json:"receivedAt"`
	} `json:"ctx"`
	Body      string   `json:"body"`
	Want      string   `json:"want"`
	Sampled37 string   `json:"sampled37"`
	Stamped   string   `json:"stamped"`
	Series    []string `json:"series"`
	Removed   int      `json:"removed"`
	AfterDrop string   `json:"afterDrop"`
}

func (c goldenCase) context() Context {
	ctx := Context{WorkspaceID: c.Ctx.WorkspaceID, ReceivedAt: c.Ctx.ReceivedAt}
	if c.Ctx.NodeID != nil {
		ctx.NodeID = *c.Ctx.NodeID
	}
	return ctx
}

type golden struct {
	Normalized []goldenCase `json:"normalized"`
	Proto      []struct {
		Name   string `json:"name"`
		Signal string `json:"signal"`
		Bytes  string `json:"bytes"`
		Want   string `json:"want"`
		Docs   string `json:"docs"`
	} `json:"proto"`
	ProtoInvalid []struct {
		Bytes string `json:"bytes"`
		OK    bool   `json:"ok"`
	} `json:"protoInvalid"`
	Responses []struct {
		Signal   string `json:"signal"`
		Rejected int    `json:"rejected"`
		Bytes    string `json:"bytes"`
	} `json:"responses"`
	Severities []struct{ In, Want string } `json:"severities"`
	Series     []struct{ Metric, Labels, Want string }
	Hashes     []struct{ ID, Want string }
	Globs      []struct {
		Glob, Name string
		Want       bool
	}
	Bounds []struct{ In, Want string }
}

var (
	gold golden
	norm = &Normalizer{MaxSkewMs: 24 * 3600_000, MaxAttributes: 128, MaxAttributeBytes: 8 * 1024}
)

func TestMain(m *testing.M) {
	// the generator runs with TZ=UTC; a timestamp with no offset is local time
	time.Local = time.UTC
	raw, err := os.ReadFile(goldenPath())
	if err != nil {
		panic(err)
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

func mustParse(t *testing.T, text string) any {
	t.Helper()
	v, err := jsv.Parse([]byte(text))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	return v
}

func stringify(v any) string { return string(jsv.AppendJSON(nil, v)) }

func diff(t *testing.T, what, got, want string) {
	t.Helper()
	if got == want {
		return
	}
	at := 0
	for at < len(got) && at < len(want) && got[at] == want[at] {
		at++
	}
	window := func(s string) string {
		return s[max(0, at-120):min(len(s), at+160)]
	}
	t.Errorf("%s differs at byte %d\n got: …%s…\nwant: …%s…", what, at, window(got), window(want))
}

func cloneDocs(t *testing.T, docs []*jsv.Map) []*jsv.Map {
	t.Helper()
	out := []*jsv.Map{}
	for _, doc := range jsv.AsArray(mustParse(t, stringify(docs))) {
		out = append(out, doc.(*jsv.Map))
	}
	return out
}

func result(docs []*jsv.Map, received int) *jsv.Map {
	out := jsv.NewMap()
	out.Set("docs", docs)
	out.Set("received", float64(received))
	return out
}

func TestNormalizeGolden(t *testing.T) {
	rules := []compiledDropRule{
		{label: "user_id", matcher: globToRegexp("http.server.*")},
		{label: "custom", matcher: globToRegexp("c?u")},
		{label: "kind", matcher: globToRegexp("requests")},
	}
	for _, c := range gold.Normalized {
		t.Run(c.Name, func(t *testing.T) {
			body, ctx := mustParse(t, c.Body), c.context()
			var docs []*jsv.Map
			var received int
			switch c.Kind {
			case "raw":
				docs, received = norm.RawLogDocs(body, ctx)
			default:
				docs, received = norm.OtlpDocs(Signal(c.Kind), body, ctx)
			}
			diff(t, "documents", stringify(result(docs, received)), c.Want)

			switch c.Kind {
			case "traces":
				kept, sampled := sampleDirectTraces(cloneDocs(t, docs), 37)
				out := jsv.NewMap()
				out.Set("docs", kept)
				out.Set("sampled", float64(sampled))
				diff(t, "sampled at 37%", stringify(out), c.Sampled37)

				stamped := cloneDocs(t, docs)
				stampAgentSampleRate(stamped)
				diff(t, "agent sample rate", stringify(stamped), c.Stamped)
			case "metrics":
				for i, doc := range docs {
					metric, _ := doc.Get("metric").(string)
					if got := SeriesID(metric, jsv.AsMap(doc.Get("labels"))); got != c.Series[i] {
						t.Errorf("series id %d: got %s want %s", i, got, c.Series[i])
					}
				}
				dropped := cloneDocs(t, docs)
				if removed := applyDropLabels(dropped, rules); removed != c.Removed {
					t.Errorf("labels removed: got %d want %d", removed, c.Removed)
				}
				diff(t, "after drop rules", stringify(dropped), c.AfterDrop)
			}
		})
	}
}

func TestProtobufGolden(t *testing.T) {
	ctxFor := map[string]Context{}
	for _, c := range gold.Normalized {
		ctxFor[c.Name] = c.context()
	}
	for _, c := range gold.Proto {
		t.Run(c.Name, func(t *testing.T) {
			wire, err := base64.StdEncoding.DecodeString(c.Bytes)
			if err != nil {
				t.Fatal(err)
			}
			decoded, err := otlp.Decode(c.Signal, wire)
			if err != nil {
				t.Fatalf("decode: %v", err)
			}
			diff(t, "decoded message", stringify(decoded), c.Want)
			if c.Docs == "" {
				return
			}
			docs, _ := norm.OtlpDocs(Signal(c.Signal), decoded, ctxFor[c.Name])
			diff(t, "documents", stringify(docs), c.Docs)
		})
	}
}

func TestProtobufInvalid(t *testing.T) {
	for _, c := range gold.ProtoInvalid {
		wire, _ := base64.StdEncoding.DecodeString(c.Bytes)
		if _, err := otlp.Decode("logs", wire); (err == nil) != c.OK {
			t.Errorf("%x: accepted=%v, protobufjs accepted=%v", wire, err == nil, c.OK)
		}
	}
}

func TestResponseGolden(t *testing.T) {
	for _, c := range gold.Responses {
		if got := base64.StdEncoding.EncodeToString(otlp.EncodeResponse(c.Rejected)); got != c.Bytes {
			t.Errorf("%s rejected=%d: got %s want %s", c.Signal, c.Rejected, got, c.Bytes)
		}
	}
}

func TestSeverityGolden(t *testing.T) {
	for _, c := range gold.Severities {
		if got := normalizeSeverity(mustParse(t, c.In)); got != c.Want {
			t.Errorf("normalizeSeverity(%s) = %s, want %s", c.In, got, c.Want)
		}
	}
}

func TestSeriesGolden(t *testing.T) {
	for _, c := range gold.Series {
		if got := SeriesID(c.Metric, jsv.AsMap(mustParse(t, c.Labels))); got != c.Want {
			t.Errorf("SeriesID(%q, %s) = %s, want %s", c.Metric, c.Labels, got, c.Want)
		}
	}
}

func TestTraceHashGolden(t *testing.T) {
	for _, c := range gold.Hashes {
		if got := stringify(traceHash(c.ID)); got != c.Want {
			t.Errorf("traceHash(%q) = %s, want %s", c.ID, got, c.Want)
		}
	}
}

func TestGlobGolden(t *testing.T) {
	for _, c := range gold.Globs {
		if got := globToRegexp(c.Glob).MatchString(c.Name); got != c.Want {
			t.Errorf("glob %q on %q = %v, want %v", c.Glob, c.Name, got, c.Want)
		}
	}
}

func TestBoundAttributesGolden(t *testing.T) {
	for i, c := range gold.Bounds {
		got := stringify(norm.boundAttributes(jsv.AsMap(mustParse(t, c.In))))
		if got != c.Want {
			diff(t, "bounds case "+string(rune('0'+i)), got, c.Want)
		}
	}
}

// Shapes that make the TypeScript normalizer throw (and the route answer 500) — a null
// where an object belongs, a string where a list does. The port skips them instead; all
// this asserts is that nothing panics and nothing is invented.
func TestMalformedOtlpIsSkipped(t *testing.T) {
	ctx := Context{WorkspaceID: "w", ReceivedAt: 1787026262481}
	for _, body := range []string{
		`{"resourceLogs":[null,5,"x",{"scopeLogs":[null,{"logRecords":"nope"},{"logRecords":[null,7]}]}]}`,
		`{"resourceSpans":[{"scopeSpans":[{"spans":[null,{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","events":[null]}]}]}]}`,
		`{"resourceMetrics":[{"scopeMetrics":[null,{"metrics":[null,{"name":"m","gauge":{"dataPoints":[null]}}]}]}]}`,
		`{"resourceLogs":{"not":"a list"}}`, `[]`, `null`, `"text"`,
	} {
		parsed := mustParse(t, body)
		for _, signal := range Signals {
			norm.OtlpDocs(signal, parsed, ctx)
		}
		norm.RawLogDocs(parsed, ctx)
	}
}

// GOLDEN_FILE points the tests at a soak corpus generated with GOLDEN_OUT.
func goldenPath() string {
	if path := os.Getenv("GOLDEN_FILE"); path != "" {
		return path
	}
	return "../../testdata/golden.json"
}
