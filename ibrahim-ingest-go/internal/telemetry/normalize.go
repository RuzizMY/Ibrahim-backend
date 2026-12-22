package telemetry

import (
	"encoding/hex"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"ibrahim-ingest-go/internal/jsv"
)

// Any input shape → the canonical document. The port of
// `src/modules/telemetry/normalize.ts`, and held to it byte for byte by the golden
// tests in this package: a host that ships through the Go ingest and one that ships
// through the Node ingest must index the same document.
//
// Two invariants hold everywhere in this file:
//  1. Tenant fields come from Context, which the accept path built from the
//     authenticated credential. Whatever the payload said is dropped on the floor.
//  2. Nothing is discarded for being unrecognised. Unknown keys land in
//     `attributes`; an implausible timestamp is flagged `late`, not dropped.

// Context is the resolved caller.
type Context struct {
	WorkspaceID string
	// "" for direct-OTLP applications that ship without an agent on the host
	NodeID string
	// ingest wall clock in epoch millis — the reference point for skew and the fallback timestamp
	ReceivedAt float64
}

func (c Context) nodeID() any {
	if c.NodeID == "" {
		return nil
	}
	return c.NodeID
}

// Normalizer carries the three environment bounds normalization depends on.
type Normalizer struct {
	MaxSkewMs         float64
	MaxAttributes     int
	MaxAttributeBytes int
}

// ---- severity --------------------------------------------------------------------------

var severityAliases = map[string]string{
	"trace": "TRACE", "trace1": "TRACE", "verbose": "TRACE", "finest": "TRACE", "finer": "TRACE",
	"debug": "DEBUG", "dbg": "DEBUG", "fine": "DEBUG",
	"info": "INFO", "information": "INFO", "informational": "INFO", "notice": "INFO", "log": "INFO", "default": "INFO",
	"warn": "WARN", "warning": "WARN",
	"error": "ERROR", "err": "ERROR", "severe": "ERROR", "exception": "ERROR",
	"fatal": "FATAL", "critical": "FATAL", "crit": "FATAL", "alert": "FATAL", "emerg": "FATAL", "emergency": "FATAL", "panic": "FATAL",
}

// OTel severity number bands (1-4 TRACE … 21-24 FATAL).
func severityFromNumber(n float64) (string, bool) {
	switch {
	case !jsv.IsFinite(n) || n < 1:
		return "", false
	case n <= 4:
		return "TRACE", true
	case n <= 8:
		return "DEBUG", true
	case n <= 12:
		return "INFO", true
	case n <= 16:
		return "WARN", true
	case n <= 20:
		return "ERROR", true
	}
	return "FATAL", true
}

var leadWordRE = regexp.MustCompile(`^[a-z]+`)

// normalizeSeverity: normalized once, at ingest. The raw value survives at `attributes.rawSeverity`.
func normalizeSeverity(raw any) string {
	if n, ok := jsv.AsNumber(raw); ok {
		if band, ok := severityFromNumber(n); ok {
			return band
		}
		return "INFO"
	}
	text, ok := jsv.AsString(raw)
	if !ok || text == "" {
		return "INFO"
	}
	// proto3 JSON writes the enum NAME (`SEVERITY_NUMBER_WARN2`); the band is the word after it
	key := strings.TrimPrefix(strings.ToLower(jsv.Trim(text)), "severity_number_")
	if alias, ok := severityAliases[key]; ok {
		return alias
	}
	if numeric := jsv.ToNumber(key); jsv.IsFinite(numeric) {
		if band, ok := severityFromNumber(numeric); ok {
			return band
		}
		return "INFO"
	}
	// "ERROR: connection refused" — take the leading word before giving up on INFO
	if alias, ok := severityAliases[leadWordRE.FindString(key)]; ok {
		return alias
	}
	return "INFO"
}

// ---- attribute bounds --------------------------------------------------------------------

// TruncatedKey names what boundAttributes shortened or removed — never silently.
const TruncatedKey = "_truncated"
const maxTruncatedNames = 64

// boundAttributes: at most MaxAttributes keys and MaxAttributeBytes per value. Keys past
// the cap are dropped in insertion order, an oversized value is clipped at a UTF-8
// boundary (an object/array becomes its clipped JSON), and every affected key is listed
// in `_truncated`. An input needing no change is returned as-is, without a copy.
func (n *Normalizer) boundAttributes(attrs *jsv.Map) *jsv.Map {
	keys := attrs.Keys()
	if len(keys) <= n.MaxAttributes {
		clean := true
		for _, key := range keys {
			if _, over := n.oversize(attrs.Get(key)); over {
				clean = false
				break
			}
		}
		if clean {
			return attrs
		}
	}

	out := jsv.NewMapCap(len(keys) + 1)
	truncated := []any{}
	kept := 0
	for _, key := range keys {
		if key == TruncatedKey {
			continue
		}
		if kept >= n.MaxAttributes {
			truncated = append(truncated, key)
			continue
		}
		kept++
		value := attrs.Get(key)
		if text, over := n.oversize(value); over {
			out.Set(key, clipUTF8(text, n.MaxAttributeBytes))
			truncated = append(truncated, key)
		} else {
			out.Set(key, value)
		}
	}
	if len(truncated) > maxTruncatedNames {
		more := "+" + strconv.Itoa(len(truncated)-maxTruncatedNames) + " more"
		truncated = append(truncated[:maxTruncatedNames:maxTruncatedNames], more)
	}
	out.Set(TruncatedKey, truncated)
	return out
}

// oversize reports whether a value is past the byte cap, and the text it would be
// clipped from: the string itself, or an object/array's JSON.
func (n *Normalizer) oversize(value any) (string, bool) {
	switch v := value.(type) {
	case string:
		return v, len(v) > n.MaxAttributeBytes
	case *jsv.Map, []any:
		text, _ := jsv.Stringify(v)
		return text, len(text) > n.MaxAttributeBytes
	}
	return "", false
}

func clipUTF8(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	cut := text[:maxBytes]
	// drop the partial character a cut through a multi-byte sequence leaves behind
	for i := 0; i < utf8.UTFMax-1 && len(cut) > 0; i++ {
		if r, size := utf8.DecodeLastRuneInString(cut); r != utf8.RuneError || size != 1 {
			break
		}
		cut = cut[:len(cut)-1]
	}
	// the TS side strips trailing U+FFFD after decoding, which also takes a genuine one
	return strings.TrimRight(cut, "�")
}

// ---- environment -----------------------------------------------------------------------

var envAliases = map[string]string{
	"prod": "production", "prd": "production", "live": "production",
	"dev": "development", "devel": "development",
	"stg": "staging", "stage": "staging",
	"test": "testing", "qa": "qa",
}

// normalizeEnvironment folds common aliases so `prod` and `production` are one facet.
// Anything else is kept VERBATIM. Returns Undef where the TS returns undefined.
func normalizeEnvironment(raw any) any {
	text, ok := jsv.AsString(raw)
	if !ok {
		return jsv.Undef
	}
	value := jsv.Trim(text)
	if value == "" {
		return jsv.Undef
	}
	if alias, ok := envAliases[strings.ToLower(value)]; ok {
		return alias
	}
	return value
}

// ---- timestamps -------------------------------------------------------------------------

type coerced struct {
	iso  string
	late bool
	// the original value, kept only when a far-future stamp was clamped; Undef otherwise
	raw any
}

// coerceTimestamp accepts ISO strings, epoch seconds/millis/micros/nanos (magnitude
// decides), and numeric strings. A value further from `now` than MaxSkewMs is FLAGGED,
// not dropped; a far-FUTURE stamp is additionally clamped to ingest time, because
// leaving it would push every "last 15 minutes" view past the real data.
func (n *Normalizer) coerceTimestamp(raw any, now float64) coerced {
	ms, ok := toMillis(raw)
	if !ok {
		return coerced{iso: jsv.ISOString(now), raw: jsv.Undef}
	}
	skew := ms - now
	if skew > n.MaxSkewMs {
		return coerced{iso: jsv.ISOString(now), late: true, raw: raw}
	}
	if -skew > n.MaxSkewMs {
		return coerced{iso: jsv.ISOString(ms), late: true, raw: jsv.Undef}
	}
	return coerced{iso: jsv.ISOString(ms), raw: jsv.Undef}
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func toMillis(raw any) (float64, bool) {
	if text, ok := raw.(string); ok {
		if isDigits(text) {
			return toMillis(jsv.ToNumber(text))
		}
		return jsv.DateParse(text)
	}
	value, ok := raw.(float64)
	if !ok || !jsv.IsFinite(value) || value <= 0 {
		return 0, false
	}
	// magnitude decides the unit: seconds ≈ 1e9, millis ≈ 1e12, micros ≈ 1e15, nanos ≈ 1e18
	switch {
	case value < 1e11:
		return jsv.Round(value * 1000), true
	case value < 1e14:
		return jsv.Round(value), true
	case value < 1e17:
		return jsv.Round(value / 1000), true
	}
	return jsv.Round(value / 1e6), true
}

// nanosToMs: OTLP carries nanos as a string (int64 does not survive JSON).
func nanosToMs(value any) (float64, bool) {
	switch v := value.(type) {
	case string:
		if !isDigits(v) {
			return 0, false
		}
		if len(v) <= 18 {
			n, _ := strconv.ParseUint(v, 10, 64)
			return float64(n / 1_000_000), true
		}
		n, _ := new(big.Int).SetString(v, 10)
		f, _ := new(big.Float).SetInt(n.Quo(n, big.NewInt(1_000_000))).Float64()
		return f, true
	case float64:
		if jsv.IsFinite(v) {
			return jsv.Round(v / 1e6), true
		}
	}
	return 0, false
}

// ---- identity ---------------------------------------------------------------------------

// Resource-attribute key → document field. Keys not listed stay in `attributes`.
var identityFields = map[string]string{
	"service.name":         "service.name",
	"service.version":      "service.version",
	"host.name":            "host.name",
	"host.hostname":        "host.name",
	"container.name":       "container.name",
	"container.image":      "container.image",
	"container.image.name": "container.image",
	"k8s.cluster.name":     "k8s.cluster.name",
	"k8s.namespace.name":   "k8s.namespace.name",
	"k8s.pod.name":         "k8s.pod.name",
	"k8s.container.name":   "k8s.container.name",
}

// Fluent Bit's `kubernetes` filter attaches its metadata as one nested object, in ITS
// field names. This is the translation into the identity block.
var kubeFields = [][2]string{
	{"namespace_name", "k8s.namespace.name"},
	{"pod_name", "k8s.pod.name"},
	{"container_name", "k8s.container.name"},
	{"container_image", "container.image"},
	{"host", "host.name"},
}

var (
	// pod labels that name a workload, in the order a human would read them
	serviceLabels = []string{"app.kubernetes.io/name", "app", "k8s-app", "app.kubernetes.io/instance"}
	// pod labels that name an environment
	envLabels = []string{"ibrahim.io/environment", "environment", "env", "app.kubernetes.io/environment"}
	// the pod label the deploy path stamps on every workload an Application owns
	appIDLabels = []string{"ibrahim.io/app-id", "ibrahim.io/app_id"}

	envKeys   = map[string]bool{"deployment.environment": true, "deployment.environment.name": true, "environment": true, "env": true}
	appIDKeys = map[string]bool{"ibrahim.app_id": true, "ibrahim.appId": true, "app.id": true}

	uuidRE           = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	containerPathRE  = regexp.MustCompile(`/containers/([0-9a-f]{12,64})/`)
	hexRE            = regexp.MustCompile(`^[0-9a-fA-F]+$`)
	spanKindPrefix   = "SPAN_KIND_"
	podLabelPrefix   = "k8s.pod.label."
	spanKinds        = []string{"unspecified", "internal", "server", "client", "producer", "consumer"}
	kubeFromPipeline = map[string]string{
		"k8s.namespace.name":   "namespace_name",
		"k8s.pod.name":         "pod_name",
		"k8s.container.name":   "container_name",
		"k8s.pod.uid":          "pod_id",
		"container.id":         "docker_id",
		"container.image.name": "container_image",
		"k8s.node.name":        "host",
	}
)

type kubeMetadata struct {
	identity   *jsv.Map
	attributes *jsv.Map
	// derived from pod labels — used only when the collector config named nothing
	serviceName any
	environment any
}

// fromKubernetesMetadata splits the filter's `kubernetes` object into identity,
// attributes and the two derived hints. Labels are kept (prefixed) rather than
// dropped; annotations are not collected — unbounded free text on every record.
func fromKubernetesMetadata(raw any) *kubeMetadata {
	// `typeof raw === 'object'` is true of an array too; it then simply has none of the keys
	meta := jsv.AsMap(raw)
	if meta == nil {
		if jsv.AsArray(raw) == nil {
			return nil
		}
		meta = jsv.NewMap()
	}
	identity, attributes := jsv.NewMap(), jsv.NewMap()

	for _, field := range kubeFields {
		if value, ok := jsv.AsString(meta.Get(field[0])); ok && value != "" {
			identity.Set(field[1], value)
		}
	}
	// the container is the same thing under both names; `container.name` is what the
	// shipped Docker facets already use, so a k8s user and a Docker user filter alike
	if jsv.Truthy(identity.Get("k8s.container.name")) {
		identity.SetDefault("container.name", identity.Get("k8s.container.name"))
	}

	if id, ok := jsv.AsString(jsv.Coalesce(meta.Get("docker_id"), meta.Get("container_hash"))); ok && id != "" {
		if at := strings.LastIndex(id, "://"); at >= 0 {
			id = id[at+3:]
		}
		attributes.Set("container.id", id)
	}
	if podID, ok := jsv.AsString(meta.Get("pod_id")); ok {
		attributes.Set("k8s.pod.uid", podID)
	}

	labels := jsv.AsMap(meta.Get("labels"))
	labels.Each(func(key string, value any) {
		if text, ok := value.(string); ok {
			attributes.Set(podLabelPrefix+key, text)
		}
	})
	labelValue := func(keys []string) any {
		for _, key := range keys {
			if value, ok := jsv.AsString(labels.Get(key)); ok {
				if trimmed := jsv.Trim(value); trimmed != "" {
					return trimmed
				}
			}
		}
		return jsv.Undef
	}

	// correlation, not authorization — an unparseable label narrows nothing
	if appID, ok := labelValue(appIDLabels).(string); ok && uuidRE.MatchString(appID) {
		identity.Set("appId", appID)
	}

	return &kubeMetadata{
		identity:   identity,
		attributes: attributes,
		// a workload with no naming label is still a service — its container name is the
		// best answer available, and leaving it unnamed would hide it from discovery
		serviceName: jsv.Coalesce(labelValue(serviceLabels), identity.Get("k8s.container.name")),
		environment: labelValue(envLabels),
	}
}

// containerIDFromPath: `/var/lib/docker/containers/<id>/<id>-json.log` — the id is in the path.
func containerIDFromPath(path any) any {
	text, ok := jsv.AsString(path)
	if !ok {
		return jsv.Undef
	}
	if m := containerPathRE.FindStringSubmatch(text); m != nil {
		return m[1]
	}
	return jsv.Undef
}

// splitIdentity splits a flat attribute bag into the identity block and the leftovers.
// The leftovers are returned rather than dropped — that is the whole contract.
func splitIdentity(attrs *jsv.Map) (identity, rest *jsv.Map) {
	identity, rest = jsv.NewMap(), jsv.NewMapCap(attrs.Len())
	attrs.Each(func(key string, value any) {
		if jsv.IsNullish(value) || value == "" {
			return
		}
		text, isString := value.(string)
		if field, ok := identityFields[key]; ok && isString {
			// first writer wins: `host.name` should not be clobbered by `host.hostname`
			if !identity.Has(field) {
				identity.Set(field, text)
			}
			return
		}
		if envKeys[key] {
			identity.SetDefault("environment", normalizeEnvironment(value))
			if isString && identity.Get("environment") != value {
				rest.Set("rawEnvironment", value)
			}
			return
		}
		if appIDKeys[key] {
			// correlation, not authorization — an unparseable value narrows nothing
			if isString && uuidRE.MatchString(text) {
				identity.SetDefault("appId", text)
			}
			return
		}
		rest.Set(key, value)
	})
	return identity, rest
}

// ---- plain log batch ---------------------------------------------------------------------

// the keys normalizeRawLog destructures off a record; everything else is `extra`
var rawLogKnownKeys = map[string]bool{
	"body": true, "message": true, "log": true, "severity": true, "level": true, "source": true,
	"sourcePath": true, "trace_id": true, "span_id": true, "ibr_source_id": true,
	"ibr_service_name": true, "ibr_environment": true, "ibr_app_id": true, "ibr_format": true,
	"@timestamp": true, "timestamp": true, "time": true, "date": true,
}

// NormalizeRawLog handles `POST /telemetry/logs` — the Fluent Bit / bring-your-own-shipper
// path. The `ibr_*` keys are stamped by the rendered collector config and bind a line
// back to its configured source; everything else is parsed out of the message. `record`
// must have passed ValidRawLogRecord.
func (n *Normalizer) NormalizeRawLog(record *jsv.Map, ctx Context) *jsv.Map {
	body, message, logLine := record.Get("body"), record.Get("message"), record.Get("log")

	extra := jsv.NewMapCap(record.Len())
	record.Each(func(key string, value any) {
		// zod's passthrough drops `__proto__` on the TS side
		if !rawLogKnownKeys[key] && key != "__proto__" {
			extra.Set(key, value)
		}
	})

	rawBody, _ := jsv.Coalesce(body, message, logLine, "").(string)
	// a journald record carries its journal fields at the top level (Fluent Bit's `systemd`
	// input, and the pipeline's journald receiver once unwrapped): the line is MESSAGE, not
	// `log`. Without this the document's body was empty and PRIORITY never became a severity.
	var parsed ParsedLine
	_, hasMessage := extra.Get("MESSAGE").(string)
	if jsv.IsUndef(body) && jsv.IsUndef(message) && jsv.IsUndef(logLine) && hasMessage {
		// the TS round-trips `extra` through JSON here; a shallow copy is the same value
		parsed, _ = parseJournaldObject(extra.Clone())
	} else {
		format, _ := jsv.Coalesce(record.Get("ibr_format"), "auto").(string)
		parsed = parseLine(rawBody, format)
	}

	// the kubernetes filter's metadata is lifted out BEFORE the generic split, so its
	// own field names never leak into `attributes` as unmapped noise
	kube := fromKubernetesMetadata(extra.Get("kubernetes"))
	merged := jsv.NewMapCap(extra.Len() + parsed.Fields.Len())
	extra.Each(func(key string, value any) {
		if key != "kubernetes" {
			merged.Set(key, value)
		}
	})
	merged.Assign(parsed.Fields)
	identity, rest := splitIdentity(merged)
	if kube != nil {
		// Object.assign(identity, { ...kube.identity, ...identity }): the line's own
		// identity wins, kube fills the gaps
		kube.identity.Each(func(key string, value any) {
			if !identity.Has(key) {
				identity.Set(key, value)
			}
		})
		rest.Assign(kube.attributes)
	}

	resolvedPath := record.Get("sourcePath")
	if jsv.IsNullish(resolvedPath) {
		resolvedPath = jsv.Undef
		if path, ok := rest.Get("sourcePath").(string); ok {
			resolvedPath = path
		}
	}
	if containerID := jsv.Coalesce(rest.Get("container.id"), containerIDFromPath(resolvedPath)); jsv.Truthy(containerID) {
		rest.Set("container.id", containerID)
	}

	rawSeverity := jsv.Coalesce(record.Get("severity"), record.Get("level"), parsed.Severity)
	ts := n.coerceTimestamp(
		jsv.Coalesce(record.Get("@timestamp"), record.Get("timestamp"), record.Get("time"), record.Get("date"), parsed.Timestamp),
		ctx.ReceivedAt,
	)

	docBody := parsed.Body
	if docBody == "" {
		docBody = rawBody
	}
	parts := logParts{
		timestamp:   ts,
		identity:    identity,
		attributes:  rest,
		severity:    normalizeSeverity(rawSeverity),
		rawSeverity: rawSeverity,
		body:        docBody,
		source:      jsv.Coalesce(record.Get("source"), "file"),
		sourceID:    record.Get("ibr_source_id"),
		sourcePath:  resolvedPath,
		// a pod label is MORE specific than the environment chosen at install time, so it
		// wins here — the reverse would label every pod on the node identically
		environment: record.Get("ibr_environment"),
		// the collector config wins where it said something; on a kubernetes source it
		// deliberately says nothing about the service, because the pod's labels know
		serviceName: record.Get("ibr_service_name"),
		appID:       record.Get("ibr_app_id"),
		traceID:     normalizeID(record.Get("trace_id"), 32),
		spanID:      normalizeID(record.Get("span_id"), 16),
	}
	if kube != nil {
		parts.serviceName = jsv.Coalesce(parts.serviceName, kube.serviceName)
		parts.environment = jsv.Coalesce(kube.environment, parts.environment)
	}
	return n.finishLog(parts, ctx)
}

// ---- OTLP -----------------------------------------------------------------------------------

// anyValue: OTLP `AnyValue` → a plain value.
func anyValue(v any) any {
	o := jsv.AsMap(v)
	if o == nil {
		return v
	}
	switch {
	case o.Has("stringValue"):
		return o.Get("stringValue")
	case o.Has("boolValue"):
		return o.Get("boolValue")
	case o.Has("intValue"):
		if text, ok := o.Get("intValue").(string); ok {
			return jsv.ToNumber(text)
		}
		return o.Get("intValue")
	case o.Has("doubleValue"):
		return o.Get("doubleValue")
	case o.Has("bytesValue"):
		return o.Get("bytesValue")
	case o.Has("arrayValue"):
		values := jsv.AsArray(jsv.Field(o.Get("arrayValue"), "values"))
		out := make([]any, len(values))
		for i, value := range values {
			out[i] = anyValue(value)
		}
		return out
	case o.Has("kvlistValue"):
		return attributeBag(jsv.Field(o.Get("kvlistValue"), "values"))
	}
	return v
}

// attributeBag: OTLP `KeyValue[]` → a flat record.
func attributeBag(list any) *jsv.Map {
	entries := jsv.AsArray(list)
	out := jsv.NewMapCap(len(entries))
	for _, entry := range entries {
		kv := jsv.AsMap(entry)
		key, ok := kv.Get("key").(string)
		if !ok {
			continue
		}
		out.Set(key, anyValue(kv.Get("value")))
	}
	return out
}

func allZeros(s string) bool { return strings.Trim(s, "0") == "" }

// normalizeID: OTLP/JSON is specified to carry ids as hex, but proto-JSON emitters send
// base64. Both are accepted and stored as lowercase hex so a log and a span always
// join. nil where the TS returns null.
func normalizeID(value any, hexLength int) any {
	text, ok := jsv.AsString(value)
	if !ok || text == "" {
		return nil
	}
	if len(text) == hexLength && hexRE.MatchString(text) {
		if allZeros(text) {
			return nil
		}
		return strings.ToLower(text)
	}
	decoded := hex.EncodeToString(jsv.DecodeBase64Lenient(text))
	if len(decoded) != hexLength || allZeros(decoded) {
		return nil
	}
	return decoded
}

// eachObject visits the object elements of a JSON array, skipping anything else.
func eachObject(list any, fn func(*jsv.Map)) {
	for _, item := range jsv.AsArray(list) {
		if obj := jsv.AsMap(item); obj != nil {
			fn(obj)
		}
	}
}

// NormalizeOtlpLogs turns an ExportLogsServiceRequest (OTLP/JSON object shape) into log documents.
func (n *Normalizer) NormalizeOtlpLogs(payload any, ctx Context) []*jsv.Map {
	docs := []*jsv.Map{}
	eachObject(jsv.Field(payload, "resourceLogs"), func(entry *jsv.Map) {
		resource := attributeBag(jsv.Field(entry.Get("resource"), "attributes"))
		eachObject(entry.Get("scopeLogs"), func(scope *jsv.Map) {
			scopeName := jsv.Field(scope.Get("scope"), "name")
			eachObject(scope.Get("logRecords"), func(record *jsv.Map) {
				attrs := attributeBag(record.Get("attributes"))
				// A line the agent's pipeline tailed for a configured source. It is turned back
				// into the record Fluent Bit would have POSTed and normalized by the same
				// function, so a host on the pipeline and a host on Fluent Bit index the same
				// document. The `ibr_*` keys are trusted exactly as far as they are on that
				// route: correlation only, never tenancy. A record that route would refuse (a
				// malformed `ibr_app_id`) is not dropped here — it falls through and is kept as
				// a plain OTLP log.
				if _, ok := attrs.Get("ibr_source_id").(string); ok {
					if fromSource := rawRecordFromPipeline(resource, attrs, record); ValidRawLogRecord(fromSource) {
						docs = append(docs, n.NormalizeRawLog(fromSource, ctx))
						return
					}
				}
				merged := resource.Clone()
				merged.Assign(attrs)
				identity, rest := splitIdentity(merged)
				bodyValue := anyValue(record.Get("body"))
				bodyText, isString := bodyValue.(string)
				if !isString {
					bodyText, _ = jsv.Stringify(jsv.Coalesce(bodyValue, ""))
				}
				// an OTel SDK that ships a JSON string body still deserves its fields extracted
				parsed := parseLine(bodyText, "auto")
				rest.Assign(parsed.Fields)
				var millis any = jsv.Undef
				if ms, ok := nanosToMs(record.Get("timeUnixNano")); ok {
					millis = ms
				} else if ms, ok := nanosToMs(record.Get("observedTimeUnixNano")); ok {
					millis = ms
				}
				rawSeverity := jsv.Coalesce(record.Get("severityText"), record.Get("severityNumber"))
				if jsv.Truthy(scopeName) {
					rest.Set("scope.name", scopeName)
				}
				docBody := parsed.Body
				if docBody == "" {
					docBody = bodyText
				}
				docs = append(docs, n.finishLog(logParts{
					timestamp:   n.coerceTimestamp(millis, ctx.ReceivedAt),
					identity:    identity,
					attributes:  rest,
					severity:    normalizeSeverity(jsv.Coalesce(rawSeverity, parsed.Severity)),
					rawSeverity: rawSeverity,
					body:        docBody,
					source:      "otlp",
					sourceID:    jsv.Undef,
					sourcePath:  jsv.Undef,
					serviceName: jsv.Undef,
					environment: jsv.Undef,
					appID:       jsv.Undef,
					traceID:     normalizeID(record.Get("traceId"), 32),
					spanID:      normalizeID(record.Get("spanId"), 16),
				}, ctx))
			})
		})
	})
	return docs
}

// rawRecordFromPipeline: an agent-pipeline log record (resource + attributes + body) →
// the raw record Fluent Bit's rendered config produces for the same line. The collector's
// k8s names are folded back into a `kubernetes` object so fromKubernetesMetadata — service
// from pod labels, environment label, app id label, `container.name` — runs unchanged on
// both shapes.
func rawRecordFromPipeline(resource, attrs, record *jsv.Map) *jsv.Map {
	out, kube, labels := jsv.NewMap(), jsv.NewMap(), jsv.NewMap()
	isKube := attrs.Get("ibr_source_kind") == "kubernetes"

	// resource first, record attributes over it — the static resource block and the source
	// binding both land at the record's top level, as `record_modifier` put them
	merged := resource.Clone()
	merged.Assign(attrs)
	merged.Each(func(key string, value any) {
		if isKube {
			if kubeKey, ok := kubeFromPipeline[key]; ok {
				kube.Set(kubeKey, value)
				return
			}
			if strings.HasPrefix(key, podLabelPrefix) {
				labels.Set(key[len(podLabelPrefix):], value)
				return
			}
		}
		switch key {
		case "ibr_source_kind":
			out.Set("source", value)
		case "log.file.path":
			out.Set("sourcePath", value)
		// Fluent Bit's `cri`/`docker` multiline parsers name these `stream` and `_p`
		case "log.iostream":
			out.Set("stream", value)
		case "logtag":
			out.Set("_p", value)
		// path-derived bookkeeping Fluent Bit never had
		case "log.file.name", "k8s.container.restart_count":
		default:
			out.Set(key, value)
		}
	})
	if kube.Len() > 0 || labels.Len() > 0 {
		if labels.Len() > 0 {
			kube.Set("labels", labels)
		}
		out.Set("kubernetes", kube)
	}

	switch body := anyValue(record.Get("body")).(type) {
	case string:
		out.Set("log", body)
	case *jsv.Map:
		// journald / Windows event: the receiver's body is the record's field map. `__CURSOR`
		// and the other double-underscore journal addresses are not fields Fluent Bit ever emitted.
		body.Each(func(key string, value any) {
			if !strings.HasPrefix(key, "__") && !out.Has(key) {
				out.Set(key, value)
			}
		})
	}

	// Fluent Bit's `Json_date_key @timestamp`: the time the collector assigned the record
	millis, _ := nanosToMs(record.Get("timeUnixNano"))
	if millis == 0 {
		millis, _ = nanosToMs(record.Get("observedTimeUnixNano"))
	}
	if millis != 0 {
		out.Set("@timestamp", millis)
	}
	return out
}

func spanKind(value any) string {
	switch v := value.(type) {
	case float64:
		if v >= 0 && v < float64(len(spanKinds)) && v == math.Trunc(v) {
			return spanKinds[int(v)]
		}
	case string:
		if kind := strings.ToLower(strings.TrimPrefix(v, spanKindPrefix)); kind != "" {
			return kind
		}
	}
	return "unspecified"
}

func spanStatus(value any) (status string, message any) {
	s := jsv.AsMap(value)
	status = "unset"
	switch code := s.Get("code"); code {
	case float64(2), "STATUS_CODE_ERROR":
		status = "error"
	case float64(1), "STATUS_CODE_OK":
		status = "ok"
	}
	message = jsv.Undef
	if text, ok := s.Get("message").(string); ok && text != "" {
		message = text
	}
	return status, message
}

// NormalizeOtlpTraces turns an ExportTraceServiceRequest into span documents.
func (n *Normalizer) NormalizeOtlpTraces(payload any, ctx Context) []*jsv.Map {
	docs := []*jsv.Map{}
	eachObject(jsv.Field(payload, "resourceSpans"), func(entry *jsv.Map) {
		resource := attributeBag(jsv.Field(entry.Get("resource"), "attributes"))
		eachObject(entry.Get("scopeSpans"), func(scope *jsv.Map) {
			scopeName := jsv.Field(scope.Get("scope"), "name")
			eachObject(scope.Get("spans"), func(span *jsv.Map) {
				traceID := normalizeID(span.Get("traceId"), 32)
				spanID := normalizeID(span.Get("spanId"), 16)
				// a span without both ids cannot be assembled into a trace — nothing downstream
				// could ever find it, so this is the one place a record is genuinely dropped
				if traceID == nil || spanID == nil {
					return
				}
				merged := resource.Clone()
				merged.Assign(attributeBag(span.Get("attributes")))
				identity, rest := splitIdentity(merged)
				if jsv.Truthy(scopeName) {
					rest.Set("scope.name", scopeName)
				}
				startMs, ok := nanosToMs(span.Get("startTimeUnixNano"))
				if !ok {
					startMs = ctx.ReceivedAt
				}
				endMs, ok := nanosToMs(span.Get("endTimeUnixNano"))
				if !ok {
					endMs = startMs
				}
				ts := n.coerceTimestamp(startMs, ctx.ReceivedAt)
				status, message := spanStatus(span.Get("status"))

				doc := jsv.NewMapCap(20)
				doc.Set("@timestamp", ts.iso)
				doc.Set("workspaceId", ctx.WorkspaceID)
				doc.Set("nodeId", ctx.nodeID())
				doc.Assign(identity)
				doc.Set("trace_id", traceID)
				doc.Set("span_id", spanID)
				doc.Set("parent_span_id", normalizeID(span.Get("parentSpanId"), 16))
				name, _ := span.Get("name").(string)
				doc.Set("name", name)
				doc.Set("kind", spanKind(span.Get("kind")))
				doc.Set("startTime", jsv.ISOString(startMs))
				doc.Set("endTime", jsv.ISOString(endMs))
				doc.Set("durationMs", math.Max(0, endMs-startMs))
				doc.Set("status", status)
				if !jsv.IsUndef(message) {
					doc.Set("statusMessage", message)
				}
				if rawEvents, ok := span.Get("events").([]any); ok && len(rawEvents) > 0 {
					events := make([]any, 0, len(rawEvents))
					for _, raw := range rawEvents {
						e := jsv.AsMap(raw)
						event := jsv.NewMapCap(3)
						event.Set("name", e.Get("name"))
						event.Set("timeUnixNano", e.Get("timeUnixNano"))
						event.Set("attributes", attributeBag(e.Get("attributes")))
						events = append(events, event)
					}
					doc.Set("events", events)
				}
				if ts.late {
					doc.Set("late", true)
				}
				if !jsv.IsUndef(ts.raw) {
					rest.Set("rawTimestamp", ts.raw)
				}
				doc.Set("attributes", n.boundAttributes(rest))
				docs = append(docs, doc)
			})
		})
	})
	return docs
}

// NormalizeOtlpMetrics maps OTel metric points ONTO the shipped `ibrahim-metrics` shape so
// every chart, range helper and observe panel keeps working. `serviceId` is the enrolled
// node for agent-shipped metrics and the reporting service name for direct-OTLP
// applications.
func (n *Normalizer) NormalizeOtlpMetrics(payload any, ctx Context) []*jsv.Map {
	docs := []*jsv.Map{}
	eachObject(jsv.Field(payload, "resourceMetrics"), func(entry *jsv.Map) {
		resource := attributeBag(jsv.Field(entry.Get("resource"), "attributes"))
		identity, rest := splitIdentity(resource)
		serviceID := jsv.Coalesce(ctx.nodeID(), identity.Get("service.name"), "otlp")
		baseLabels := rest.Clone()
		baseLabels.Set("kind", "otlp")
		for _, pair := range [][2]string{{"service", "service.name"}, {"environment", "environment"}, {"host", "host.name"}} {
			if value := identity.Get(pair[1]); jsv.Truthy(value) {
				baseLabels.Set(pair[0], value)
			}
		}

		emit := func(metric string, value float64, point *jsv.Map) {
			var nanos any = jsv.Undef
			if ms, ok := nanosToMs(point.Get("timeUnixNano")); ok {
				nanos = ms
			}
			labels := baseLabels.Clone()
			labels.Assign(attributeBag(point.Get("attributes")))
			doc := jsv.NewMapCap(6)
			doc.Set("@timestamp", n.coerceTimestamp(nanos, ctx.ReceivedAt).iso)
			doc.Set("workspaceId", ctx.WorkspaceID)
			doc.Set("serviceId", serviceID)
			doc.Set("metric", metric)
			doc.Set("value", value)
			doc.Set("labels", n.boundAttributes(labels))
			docs = append(docs, doc)
		}

		eachObject(entry.Get("scopeMetrics"), func(scope *jsv.Map) {
			eachObject(scope.Get("metrics"), func(metric *jsv.Map) {
				name, ok := metric.Get("name").(string)
				if !ok || name == "" {
					return
				}
				gauge := jsv.Coalesce(metric.Get("gauge"), metric.Get("sum"))
				eachObject(jsv.Field(gauge, "dataPoints"), func(point *jsv.Map) {
					if value, ok := pointValue(point); ok {
						emit(name, value, point)
					}
				})
				// a histogram has no single value: count and sum are what the shipped
				// MetricPoint consumers can actually chart, so both are emitted by name
				buckets := jsv.Coalesce(metric.Get("histogram"), metric.Get("exponentialHistogram"), metric.Get("summary"))
				eachObject(jsv.Field(buckets, "dataPoints"), func(point *jsv.Map) {
					if count := jsv.ToNumber(point.Get("count")); jsv.IsFinite(count) {
						emit(name+".count", count, point)
					}
					if sum := jsv.ToNumber(point.Get("sum")); jsv.IsFinite(sum) {
						emit(name+".sum", sum, point)
					}
				})
			})
		})
	})
	return docs
}

func pointValue(point *jsv.Map) (float64, bool) {
	if value, ok := point.Get("asDouble").(float64); ok {
		return value, true
	}
	switch value := point.Get("asInt").(type) {
	case string:
		return jsv.ToNumber(value), true
	case float64:
		return value, true
	}
	return 0, false
}

// ---- shared log finisher ---------------------------------------------------------------------

// logParts: optional fields hold jsv.Undef where the TS field is undefined.
type logParts struct {
	timestamp   coerced
	identity    *jsv.Map
	attributes  *jsv.Map
	severity    string
	rawSeverity any
	body        string
	source      any
	sourceID    any
	sourcePath  any
	serviceName any
	environment any
	appID       any
	traceID     any
	spanID      any
}

// finishLog is the single place tenant fields are written. Collector-config values
// (`ibr_*`) win over anything parsed out of the line: the operator who configured the
// source is a better authority on its service name than a log format guess.
func (n *Normalizer) finishLog(parts logParts, ctx Context) *jsv.Map {
	attributes := parts.attributes.Clone()
	if !jsv.IsNullish(parts.rawSeverity) {
		attributes.Set("rawSeverity", parts.rawSeverity)
	}
	if !jsv.IsUndef(parts.timestamp.raw) {
		attributes.Set("rawTimestamp", parts.timestamp.raw)
	}
	attributes.Delete("sourcePath")

	environment := jsv.Coalesce(normalizeEnvironment(parts.environment), parts.identity.Get("environment"))
	trace := parts.traceID
	if trace == nil {
		trace = normalizeID(jsv.Coalesce(attributes.Get("trace_id"), attributes.Get("traceId")), 32)
	}
	span := parts.spanID
	if span == nil {
		span = normalizeID(jsv.Coalesce(attributes.Get("span_id"), attributes.Get("spanId")), 16)
	}

	doc := jsv.NewMapCap(16 + parts.identity.Len())
	doc.Set("@timestamp", parts.timestamp.iso)
	doc.Set("workspaceId", ctx.WorkspaceID)
	doc.Set("nodeId", ctx.nodeID())
	doc.Assign(parts.identity)
	setTruthy := func(key string, value any) {
		if jsv.Truthy(value) {
			doc.Set(key, value)
		}
	}
	setTruthy("service.name", parts.serviceName)
	setTruthy("environment", environment)
	setTruthy("appId", parts.appID)
	setTruthy("trace_id", trace)
	setTruthy("span_id", span)
	doc.Set("severity", parts.severity)
	doc.Set("body", parts.body)
	doc.Set("source", parts.source)
	setTruthy("sourceId", parts.sourceID)
	setTruthy("sourcePath", parts.sourcePath)
	if parts.timestamp.late {
		doc.Set("late", true)
	}
	doc.Set("attributes", n.boundAttributes(attributes))
	return doc
}
