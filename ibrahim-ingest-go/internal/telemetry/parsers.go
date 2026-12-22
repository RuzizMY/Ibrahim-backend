package telemetry

import (
	"math"
	"regexp"
	"strings"

	"ibrahim-ingest-go/internal/jsv"
)

// Line parsers — the port of `src/modules/telemetry/parsers.ts`. Each turns one raw
// line into `{ timestamp, severity, body, fields }`; everything a parser extracts but
// cannot map lands in `fields` and from there in the document's `attributes`.
//
// A parser never fails and never drops a line: the worst outcome is `{ body: raw }`,
// which is still searchable.

// ParsedLine mirrors the TS interface. Timestamp is a string, a float64 or jsv.Undef;
// Severity is a string or jsv.Undef.
type ParsedLine struct {
	Timestamp any
	Severity  any
	Body      string
	Fields    *jsv.Map
}

func bare(raw string) ParsedLine {
	return ParsedLine{Timestamp: jsv.Undef, Severity: jsv.Undef, Body: raw, Fields: jsv.NewMap()}
}

// syslog numeric priority → the name the severity normalizer understands
var syslogSeverity = [8]string{"FATAL", "FATAL", "FATAL", "ERROR", "WARN", "INFO", "INFO", "DEBUG"}

const (
	sp    = jsv.Space
	nonSp = `[^` + jsv.Space + `]`
	// JS `.`: anything but a line terminator
	dot = `[^\n\r\x{2028}\x{2029}]`
)

var (
	// level word embedded in a plain line: `... ERROR ...` / `[warn]` / `level=info`
	levelRE = regexp.MustCompile(`(?i)(?:^|[` + sp + `\[(|=])(trace|debug|info|notice|warn(?:ing)?|error|err|fatal|critical|crit|alert|emerg|panic)(?:[` + sp + `\])|:,]|$)`)
	// leading timestamp of a plain line: ISO-8601, or `2026-08-18 04:11:02[,.]481`
	leadTSRE = regexp.MustCompile(`^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\]?`)
	syslogRE = regexp.MustCompile(`^<(\d{1,3})>1 (` + nonSp + `+) (` + nonSp + `+) (` + nonSp + `+) (` + nonSp + `+) (` + nonSp + `+) (?:(-|\[` + dot + `*?\])) ?((?s:.*))$`)
	nginxRE  = regexp.MustCompile(`^(` + nonSp + `+) (` + nonSp + `+) (` + nonSp + `+) \[([^\]]+)\] "(` + nonSp + `+) (` + nonSp + `+) ([^"]*)" (\d{3}) (\d+|-)(?: "([^"]*)" "([^"]*)")?`)
	criRE    = regexp.MustCompile(`^(` + nonSp + `+) (stdout|stderr) ([FP]) ((?s:.*))$`)
	clfRE    = regexp.MustCompile(`^(\d{2})/(\w{3})/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{4})$`)
)

// ---- individual formats ---------------------------------------------------------------

// Docker json-file driver: {"log":"…\n","stream":"stdout","time":"…"}
func parseDocker(raw string) (ParsedLine, bool) {
	obj := asObject(raw)
	if obj == nil {
		return ParsedLine{}, false
	}
	line, ok := jsv.AsString(obj.Get("log"))
	if !ok {
		return ParsedLine{}, false
	}
	stream := obj.Get("stream")
	inner := parsePlain(strings.TrimSuffix(line, "\n"))

	out := ParsedLine{Timestamp: inner.Timestamp, Severity: inner.Severity, Body: inner.Body, Fields: jsv.NewMap()}
	if t, ok := jsv.AsString(obj.Get("time")); ok {
		out.Timestamp = t
	}
	if jsv.IsUndef(out.Severity) && stream == "stderr" {
		out.Severity = "ERROR"
	}
	obj.Each(func(key string, v any) {
		if key != "log" && key != "time" && key != "stream" {
			out.Fields.Set(key, v)
		}
	})
	if jsv.Truthy(stream) {
		out.Fields.Set("stream", stream)
	}
	return out, true
}

// journald JSON export: MESSAGE / PRIORITY / _SYSTEMD_UNIT / __REALTIME_TIMESTAMP. The
// underscore-prefixed keys are journald's trusted fields — kept verbatim.
func parseJournald(raw string) (ParsedLine, bool) {
	return parseJournaldObject(asObject(raw))
}

func parseJournaldObject(obj *jsv.Map) (ParsedLine, bool) {
	if obj == nil {
		return ParsedLine{}, false
	}
	message, ok := jsv.AsString(obj.Get("MESSAGE"))
	if !ok {
		return ParsedLine{}, false
	}
	out := ParsedLine{Timestamp: jsv.Undef, Severity: jsv.Undef, Body: message, Fields: obj}
	if micros := jsv.ToNumber(obj.Get("__REALTIME_TIMESTAMP")); jsv.IsFinite(micros) {
		out.Timestamp = jsv.Round(micros / 1000)
	}
	if priority := jsv.ToNumber(obj.Get("PRIORITY")); jsv.IsFinite(priority) {
		// a fractional priority indexes nothing, exactly as it does in the TS table
		if clamped := math.Min(7, math.Max(0, priority)); clamped == math.Trunc(clamped) {
			out.Severity = syslogSeverity[int(clamped)]
		}
	}
	return out, true
}

// RFC5424: `<34>1 2026-08-18T04:11:02.481Z host app 1234 ID47 [sd] message`
func parseSyslog(raw string) (ParsedLine, bool) {
	m := syslogRE.FindStringSubmatch(raw)
	if m == nil {
		return ParsedLine{}, false
	}
	priority := int(jsv.ToNumber(m[1]))
	out := ParsedLine{Timestamp: jsv.Undef, Severity: syslogSeverity[priority%8], Body: m[8], Fields: jsv.NewMap()}
	if m[2] != "-" {
		out.Timestamp = m[2]
	}
	out.Fields.Set("facility", float64(priority/8))
	// an absent field is an explicit `undefined` in the TS object, and that matters: spread
	// over a record it erases a same-named key the record carried
	for i, key := range []string{"host.name", "appname", "procid", "msgid", "structuredData"} {
		out.Fields.Set(key, orUndef(m[3+i], "-"))
	}
	return out, true
}

// nginx/apache combined: `ip - user [date] "GET /x HTTP/1.1" 200 123 "ref" "ua"`
func parseNginx(raw string) (ParsedLine, bool) {
	m := nginxRE.FindStringSubmatch(raw)
	if m == nil {
		return ParsedLine{}, false
	}
	ip, user, date, method, path, proto, statusText, bytes, referer, agent := m[1], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]
	status := jsv.ToNumber(statusText)
	// an access log has no level: the status code IS the level
	severity := "INFO"
	if status >= 500 {
		severity = "ERROR"
	} else if status >= 400 {
		severity = "WARN"
	}
	out := ParsedLine{Timestamp: clfDate(date), Severity: severity, Body: raw, Fields: jsv.NewMap()}
	out.Fields.Set("client.ip", ip)
	out.Fields.Set("user.name", orUndef(user, "-"))
	out.Fields.Set("http.request.method", method)
	out.Fields.Set("url.path", path)
	out.Fields.Set("http.version", proto)
	out.Fields.Set("http.response.status_code", status)
	if bytes == "-" {
		out.Fields.Set("http.response.body.size", float64(0))
	} else {
		out.Fields.Set("http.response.body.size", jsv.ToNumber(bytes))
	}
	out.Fields.Set("http.request.referrer", orUndef(referer, ""))
	out.Fields.Set("user_agent.original", orUndef(agent, ""))
	return out, true
}

// JSON application log — the common keys are mapped, the rest survive as fields.
func parseJSON(raw string) (ParsedLine, bool) {
	obj := asObject(raw)
	if obj == nil {
		return ParsedLine{}, false
	}
	body, ok := firstString(obj, "message", "msg", "body", "log", "event", "text")
	if !ok {
		body, _ = jsv.Stringify(obj)
	}
	out := ParsedLine{Timestamp: jsv.Undef, Severity: jsv.Undef, Body: body, Fields: obj}
	for _, key := range []string{"@timestamp", "timestamp", "time", "ts", "date"} {
		v := obj.Get(key)
		if _, isString := v.(string); isString {
			out.Timestamp = v
			break
		}
		if _, isNumber := v.(float64); isNumber {
			out.Timestamp = v
			break
		}
	}
	if severity, ok := firstString(obj, "severity", "level", "levelname", "log.level", "lvl", "severityText"); ok {
		out.Severity = severity
	}
	return out, true
}

// CRI (containerd / CRI-O), what every non-Docker Kubernetes node writes:
//
//	2026-08-18T04:11:02.481Z stdout F the message
//
// A partial (`P`) line is kept as a line of its own rather than dropped.
func parseCri(raw string) (ParsedLine, bool) {
	m := criRE.FindStringSubmatch(raw)
	if m == nil {
		return ParsedLine{}, false
	}
	ts, stream, flag, message := m[1], m[2], m[3], m[4]
	inner := parsePlain(message)
	out := ParsedLine{Timestamp: ts, Severity: inner.Severity, Body: inner.Body, Fields: jsv.NewMap()}
	if jsv.IsUndef(out.Severity) && stream == "stderr" {
		out.Severity = "ERROR"
	}
	out.Fields.Set("stream", stream)
	if flag == "P" {
		out.Fields.Set("partial", true)
	}
	return out, true
}

// Anything else: sniff a leading timestamp and an embedded level word.
func parsePlain(raw string) ParsedLine {
	out := bare(raw)
	if m := leadTSRE.FindStringSubmatch(raw); m != nil {
		out.Timestamp = m[1]
	}
	if m := levelRE.FindStringSubmatch(raw); m != nil {
		out.Severity = m[1]
	}
	return out
}

// ---- dispatcher -------------------------------------------------------------------------

var namedParsers = map[string]func(string) (ParsedLine, bool){
	"docker":   parseDocker,
	"journald": parseJournald,
	"syslog":   parseSyslog,
	"nginx":    parseNginx,
	"json":     parseJSON,
	"cri":      parseCri,
}

// parseLine: `auto` tries the shape-specific parsers in cost order and falls back to
// plain. A named format that does not match still falls back rather than failing — a
// mislabelled source should cost field extraction, not the line.
func parseLine(raw string, format string) ParsedLine {
	if raw == "" {
		return bare("")
	}
	if format == "plain" {
		return parsePlain(raw)
	}
	if named, ok := namedParsers[format]; ok {
		if parsed, ok := named(raw); ok {
			return parsed
		}
		return parsePlain(raw)
	}
	if raw[0] == '<' {
		if parsed, ok := parseSyslog(raw); ok {
			return parsed
		}
	}
	if raw[0] == '{' {
		for _, parser := range []func(string) (ParsedLine, bool){parseDocker, parseJournald, parseJSON} {
			if parsed, ok := parser(raw); ok {
				return parsed
			}
		}
		return parsePlain(raw)
	}
	// CRI is cheap to rule out and is what every containerd node writes, so it is tried
	// before the nginx access-log shape
	if parsed, ok := parseCri(raw); ok {
		return parsed
	}
	if parsed, ok := parseNginx(raw); ok {
		return parsed
	}
	return parsePlain(raw)
}

// ---- helpers ------------------------------------------------------------------------------

// orUndef is `value === absent ? undefined : value`.
func orUndef(value, absent string) any {
	if value == absent {
		return jsv.Undef
	}
	return value
}

func asObject(raw string) *jsv.Map {
	if !strings.HasPrefix(raw, "{") {
		return nil
	}
	v, err := jsv.Parse([]byte(raw))
	if err != nil {
		return nil
	}
	return jsv.AsMap(v)
}

func firstString(obj *jsv.Map, keys ...string) (string, bool) {
	for _, key := range keys {
		if s, ok := jsv.AsString(obj.Get(key)); ok && s != "" {
			return s, true
		}
	}
	return "", false
}

var months = map[string]string{
	"Jan": "01", "Feb": "02", "Mar": "03", "Apr": "04", "May": "05", "Jun": "06",
	"Jul": "07", "Aug": "08", "Sep": "09", "Oct": "10", "Nov": "11", "Dec": "12",
}

// clfDate: `18/Aug/2026:04:11:02 +0000` → ISO. Undef when it is not CLF.
func clfDate(value string) any {
	m := clfRE.FindStringSubmatch(value)
	if m == nil {
		return jsv.Undef
	}
	month, ok := months[m[2]]
	if !ok {
		return jsv.Undef
	}
	zone := m[5]
	return m[3] + "-" + month + "-" + m[1] + "T" + m[4] + zone[:3] + ":" + zone[3:]
}
