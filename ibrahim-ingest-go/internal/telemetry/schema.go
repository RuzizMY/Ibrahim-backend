package telemetry

import (
	"strings"

	"ibrahim-ingest-go/internal/jsv"
)

// Signal is one of the three telemetry kinds; it is also the BullMQ job name.
type Signal string

const (
	Logs    Signal = "logs"
	Traces  Signal = "traces"
	Metrics Signal = "metrics"
)

var Signals = []Signal{Logs, Traces, Metrics}

var (
	logSourceKinds = map[string]bool{"file": true, "journald": true, "docker": true, "kubernetes": true, "otlp": true, "windows_event": true}
	logFormats     = map[string]bool{"auto": true, "json": true, "docker": true, "cri": true, "journald": true, "syslog": true, "nginx": true, "plain": true}
)

// ValidRawLogRecord is `rawLogRecordSchema.safeParse(v).success` — the plain batch
// shape, for Fluent Bit's `http` output and anything that would rather not speak OTLP.
// Every known field is optional; one that is present must have the right type (an
// explicit null does not), and every other key passes through into `attributes`.
func ValidRawLogRecord(v any) bool {
	record := jsv.AsMap(v)
	if record == nil {
		return false
	}
	for _, key := range []string{"@timestamp", "timestamp", "time", "date"} {
		switch value := record.Get(key).(type) {
		case string:
		case float64:
			if value != value {
				return false
			}
		default:
			if !jsv.IsUndef(value) {
				return false
			}
		}
	}
	// 0 = no length bound; lengths are UTF-16 units, as zod counts them
	str := func(key string, max int) (string, bool, bool) {
		value := record.Get(key)
		if jsv.IsUndef(value) {
			return "", false, true
		}
		text, ok := value.(string)
		if !ok || (max > 0 && len(text) > max && jsv.UTF16Len(text) > max) {
			return "", false, false
		}
		return text, true, true
	}
	for _, field := range []struct {
		key string
		max int
	}{
		{"body", 0}, {"message", 0}, {"log", 0}, {"severity", 0}, {"level", 0},
		{"ibr_source_id", 80}, {"ibr_service_name", 200}, {"ibr_environment", 80},
		{"sourcePath", 4096}, {"trace_id", 64}, {"span_id", 32},
	} {
		if _, _, ok := str(field.key, field.max); !ok {
			return false
		}
	}
	if source, present, ok := str("source", 0); !ok || (present && !logSourceKinds[source]) {
		return false
	}
	if format, present, ok := str("ibr_format", 0); !ok || (present && !logFormats[format]) {
		return false
	}
	if appID, present, ok := str("ibr_app_id", 0); !ok || (present && !uuidRE.MatchString(appID)) {
		return false
	}
	return true
}

// AsRecords reads the plain-batch body: a JSON array, a single object, `{ records: [...] }`,
// or NDJSON text. Fluent Bit's `http` output emits the array form; hand-rolled shippers
// emit all four.
func AsRecords(body any) []any {
	switch b := body.(type) {
	case []any:
		return b
	case *jsv.Map:
		if records, ok := b.Get("records").([]any); ok {
			return records
		}
		return []any{b}
	case string:
		return ndjsonRecords(b)
	}
	return nil
}

func ndjsonRecords(raw string) []any {
	var out []any
	for _, line := range strings.Split(raw, "\n") {
		trimmed := jsv.Trim(line)
		if trimmed == "" {
			continue
		}
		// a shipper that flushed mid-line should not lose the whole batch
		if v, err := jsv.Parse([]byte(trimmed)); err == nil {
			out = append(out, v)
		}
	}
	return out
}

// RawLogDocs is the `/telemetry/logs` build step: records that fail the schema are
// skipped and show up as `dropped`.
func (n *Normalizer) RawLogDocs(body any, ctx Context) (docs []*jsv.Map, received int) {
	records := AsRecords(body)
	docs = make([]*jsv.Map, 0, len(records))
	for _, record := range records {
		if ValidRawLogRecord(record) {
			docs = append(docs, n.NormalizeRawLog(record.(*jsv.Map), ctx))
		}
	}
	return docs, len(records)
}

// OtlpDocs turns an OTLP export request (already in the OTLP/JSON object shape) into
// documents. Shared by OTLP/HTTP JSON, OTLP/HTTP protobuf and OTLP/gRPC, so all three
// produce identical rows.
func (n *Normalizer) OtlpDocs(signal Signal, body any, ctx Context) (docs []*jsv.Map, received int) {
	switch signal {
	case Logs:
		docs = n.NormalizeOtlpLogs(body, ctx)
		return docs, len(docs)
	case Traces:
		docs = n.NormalizeOtlpTraces(body, ctx)
		return docs, countOtlp(body, "resourceSpans", "scopeSpans", "spans")
	default:
		docs = n.NormalizeOtlpMetrics(body, ctx)
		return docs, len(docs)
	}
}

// countOtlp: how many records the payload actually held — the denominator for `dropped`.
func countOtlp(body any, resourceKey, scopeKey, itemKey string) int {
	total := 0
	for _, resource := range jsv.AsArray(jsv.Field(body, resourceKey)) {
		for _, scope := range jsv.AsArray(jsv.Field(resource, scopeKey)) {
			total += len(jsv.AsArray(jsv.Field(scope, itemKey)))
		}
	}
	return total
}
