// Package httpapi is the HTTP face of ingest: the plain log batch, OTLP/HTTP in JSON and
// protobuf, and the two health probes. The port of `src/ingest.ts` and the route half of
// `src/modules/telemetry/ingest-routes.ts`.
//
// Notably absent, as in the TypeScript entrypoint: cookies, sessions, workspace scoping,
// rate-limit plugins, swagger. Ingest authenticates with an agent token or a scoped API
// token and writes to a queue — anything more would be attack surface and a startup
// dependency for something ingest never does.
package httpapi

import (
	"compress/gzip"
	"compress/zlib"
	"context"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ibrahim-ingest-go/internal/config"
	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/otlp"
	"ibrahim-ingest-go/internal/store"
	"ibrahim-ingest-go/internal/telemetry"
)

type Pinger interface {
	Ping(ctx context.Context) bool
}

type Server struct {
	cfg *config.Config
	svc *telemetry.Service
	db  Pinger
	log *slog.Logger
}

func New(cfg *config.Config, svc *telemetry.Service, db Pinger, log *slog.Logger) *Server {
	return &Server{cfg: cfg, svc: svc, db: db, log: log}
}

// the routes, by exact path. `/api/v1` is the same prefix the API process uses, so one
// ingest URL shape serves an inline (dev) and a split (production) deployment; the bare
// `/v1/<signal>` set makes a dedicated ingest host a complete
// OTEL_EXPORTER_OTLP_ENDPOINT with no path at all.
var otlpRoutes = map[string]telemetry.Signal{
	"/api/v1/otlp/v1/logs":    telemetry.Logs,
	"/api/v1/otlp/v1/traces":  telemetry.Traces,
	"/api/v1/otlp/v1/metrics": telemetry.Metrics,
	"/v1/logs":                telemetry.Logs,
	"/v1/traces":              telemetry.Traces,
	"/v1/metrics":             telemetry.Metrics,
}

const plainLogsRoute = "/api/v1/telemetry/logs"

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	rec := &recorder{ResponseWriter: w, status: http.StatusOK}
	s.route(rec, r)

	// the probes are polled every few seconds and say nothing in a log
	if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" {
		return
	}
	level := slog.LevelInfo
	if rec.status >= 500 {
		level = slog.LevelError
	} else if rec.status >= 400 {
		level = slog.LevelWarn
	}
	s.log.Log(r.Context(), level, "request completed",
		"method", r.Method, "url", r.RequestURI, "statusCode", rec.status,
		"responseTime", float64(time.Since(started).Microseconds())/1000)
}

func (s *Server) route(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		switch path {
		case "/healthz":
			// Liveness is deliberately independent of Elasticsearch: ingest stays healthy
			// through an ES outage by design — the backlog is the queue's problem, not a
			// reason for an orchestrator to restart the process.
			writeJSON(w, http.StatusOK, `{"ok":true}`)
			return
		case "/readyz":
			s.readyz(w, r)
			return
		}
	case http.MethodPost:
		if path == plainLogsRoute {
			s.plainLogs(w, r)
			return
		}
		if signal, ok := otlpRoutes[path]; ok {
			s.otlp(w, r, signal)
			return
		}
	}
	writeError(w, &telemetry.AppError{Code: "not_found", Message: "Route " + r.Method + " " + r.RequestURI + " not found", Status: http.StatusNotFound})
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	dbOK := s.db.Ping(r.Context())
	depth, err := s.svc.QueueDepth(r.Context())
	if err != nil {
		depth = -1
	}
	status := http.StatusOK
	if !dbOK {
		status = http.StatusServiceUnavailable
	}
	// `saturated` is surfaced, not fatal: a saturated queue means shed-and-retry, not "take me out"
	writeJSON(w, status, `{"ready":`+strconv.FormatBool(dbOK)+`,"checks":{"db":`+strconv.FormatBool(dbOK)+
		`,"queueDepth":`+strconv.FormatInt(depth, 10)+`,"saturated":`+strconv.FormatBool(s.svc.Saturated(depth))+`}}`)
}

// ---- routes ----------------------------------------------------------------------------

func (s *Server) plainLogs(w http.ResponseWriter, r *http.Request) {
	body, err := s.readBody(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	result, err := s.svc.Accept(r.Context(), telemetry.AcceptInput{
		Authorization: r.Header.Get("Authorization"),
		Signal:        telemetry.Logs,
		Bytes:         body.size,
		Build: func(ctx telemetry.Context) ([]*jsv.Map, int, error) {
			docs, received := s.svc.RawLogDocs(body.value(), ctx)
			return docs, received, nil
		},
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	reply202(w, result)
}

// The OTLP/HTTP routes. JSON keeps the platform's own answer — 202 with
// `{ accepted, dropped }`. Protobuf gets the OTLP answer: 200, `application/x-protobuf`,
// an `Export*ServiceResponse` that is zero bytes unless records were shaped away.
func (s *Server) otlp(w http.ResponseWriter, r *http.Request, signal telemetry.Signal) {
	body, err := s.readBody(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	result, err := s.svc.Accept(r.Context(), telemetry.AcceptInput{
		Authorization: r.Header.Get("Authorization"),
		Signal:        signal,
		Bytes:         body.size,
		Build: func(ctx telemetry.Context) ([]*jsv.Map, int, error) {
			payload := body.value()
			if body.kind == bodyProto {
				// decoded only now, after the credential and the queue were checked
				decoded, err := otlp.Decode(string(signal), body.raw)
				if err != nil {
					return nil, 0, protoError(err)
				}
				payload = decoded
			}
			docs, received := s.svc.OtlpDocs(signal, payload, ctx)
			return docs, received, nil
		},
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if body.kind != bodyProto {
		reply202(w, result)
		return
	}
	if result.Refused() {
		reply429(w, result)
		return
	}
	w.Header().Set("Content-Type", "application/x-protobuf")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(otlp.EncodeResponse(result.Dropped))
}

func protoError(err error) error {
	var invalid *otlp.InvalidError
	if !errors.As(err, &invalid) {
		return err
	}
	details := jsv.NewMap()
	details.Set("reason", invalid.Reason)
	return &telemetry.AppError{Code: "invalid_protobuf", Message: invalid.Message, Status: http.StatusBadRequest, Details: details}
}

// ---- body handling ---------------------------------------------------------------------

type bodyKind int

const (
	bodyNone  bodyKind = iota // no content type and no body
	bodyJSON                  // parsed
	bodyText                  // NDJSON / text, split by the route
	bodyProto                 // raw protobuf, decoded by the route after authenticating
)

type requestBody struct {
	kind   bodyKind
	raw    []byte
	parsed any
	// decoded (post-gzip) size — a gzipped body's Content-Length describes compressed bytes
	size int
}

// value is what a Fastify handler would see as `req.body`.
func (b requestBody) value() any {
	switch b.kind {
	case bodyJSON:
		return b.parsed
	case bodyText:
		return string(b.raw)
	}
	return jsv.Undef
}

func badRequest(status int, message string) *telemetry.AppError {
	return &telemetry.AppError{Code: "bad_request", Message: message, Status: status}
}

func (s *Server) readBody(r *http.Request) (requestBody, error) {
	limit := int64(s.cfg.BodyMaxBytes)
	kind := bodyNone
	contentType := r.Header.Get("Content-Type")
	if contentType != "" {
		media, _, err := mime.ParseMediaType(contentType)
		if err != nil {
			media = strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
		}
		switch media {
		case "application/json":
			kind = bodyJSON
		// NDJSON is the second shape every log shipper speaks
		case "application/x-ndjson", "application/ndjson", "text/plain":
			kind = bodyText
		// OTLP/protobuf is the OTel SDK default (`http/protobuf`)
		case "application/x-protobuf", "application/protobuf":
			kind = bodyProto
		default:
			return requestBody{}, badRequest(http.StatusUnsupportedMediaType, "Unsupported Media Type: "+contentType)
		}
	} else if r.ContentLength != 0 {
		return requestBody{}, badRequest(http.StatusUnsupportedMediaType, "Unsupported Media Type: undefined")
	}
	if kind == bodyNone {
		return requestBody{kind: bodyNone}, nil
	}
	if r.ContentLength > limit {
		return requestBody{}, badRequest(http.StatusRequestEntityTooLarge, "Request body is too large")
	}

	// gzip is the default for OTLP/HTTP and common for log shippers
	var reader io.Reader = http.MaxBytesReader(nil, r.Body, limit)
	switch strings.ToLower(r.Header.Get("Content-Encoding")) {
	case "gzip":
		inflated, err := gzip.NewReader(reader)
		if err != nil {
			return requestBody{}, readError(err)
		}
		defer inflated.Close()
		reader = inflated
	case "deflate":
		inflated, err := zlib.NewReader(reader)
		if err != nil {
			return requestBody{}, readError(err)
		}
		defer inflated.Close()
		reader = inflated
	}
	// the limit is on the INFLATED bytes: one byte past it is enough to know
	raw, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return requestBody{}, readError(err)
	}
	if int64(len(raw)) > limit {
		return requestBody{}, badRequest(http.StatusRequestEntityTooLarge, "Request body is too large")
	}

	body := requestBody{kind: kind, raw: raw, size: len(raw)}
	if kind == bodyJSON {
		if len(raw) == 0 {
			return requestBody{}, badRequest(http.StatusBadRequest, "Body cannot be empty when content-type is set to 'application/json'")
		}
		parsed, err := jsv.ParseStrict(raw)
		if err != nil {
			return requestBody{}, badRequest(http.StatusBadRequest, err.Error())
		}
		body.parsed = parsed
	}
	return body, nil
}

func readError(err error) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return badRequest(http.StatusRequestEntityTooLarge, "Request body is too large")
	}
	return badRequest(http.StatusBadRequest, "Request body could not be read: "+err.Error())
}

// ---- replies ---------------------------------------------------------------------------

type recorder struct {
	http.ResponseWriter
	status int
}

func (r *recorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

func writeJSON(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func writeError(w http.ResponseWriter, e *telemetry.AppError) {
	inner := jsv.NewMapCap(3)
	inner.Set("code", e.Code)
	inner.Set("message", e.Message)
	if e.Details != nil {
		inner.Set("details", e.Details)
	}
	envelope := jsv.NewMapCap(1)
	envelope.Set("error", inner)
	writeJSON(w, e.Status, string(jsv.AppendJSON(nil, envelope)))
}

// reply202: 202 with our counts on enqueue.
func reply202(w http.ResponseWriter, result telemetry.Result) {
	if result.Refused() {
		reply429(w, result)
		return
	}
	body := `{"accepted":` + strconv.Itoa(result.Accepted) + `,"dropped":` + strconv.Itoa(result.Dropped)
	if result.Sampled != 0 {
		body += `,"sampled":` + strconv.Itoa(result.Sampled)
	}
	writeJSON(w, http.StatusAccepted, body+"}")
}

// reply429: 429 + Retry-After for shedding and for a workspace limit. The header is the
// actionable half of the answer. The code says which: `ingest_overloaded` is the
// platform, `ingest_rate_limited` / `ingest_quota_exceeded` is this workspace. The same
// 429 answers a protobuf request — OTLP/HTTP specifies 429 + Retry-After as retryable,
// and exporters read the status.
func reply429(w http.ResponseWriter, result telemetry.Result) {
	e := &telemetry.AppError{Code: "ingest_overloaded", Message: "Ingest queue is saturated — retry shortly", Status: http.StatusTooManyRequests}
	retry := result.RetryAfterSeconds
	if result.Limited != nil {
		e.Code, e.Message, retry = result.Limited.Code, result.Limited.Message, result.Limited.RetryAfterSeconds
	}
	w.Header().Set("Retry-After", strconv.FormatInt(retry, 10))
	writeError(w, e)
}

// fail maps anything a handler returned to the error envelope.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var appErr *telemetry.AppError
	switch {
	case errors.As(err, &appErr):
		writeError(w, appErr)
	case errors.Is(err, context.Canceled):
		// the client went away mid-request; there is nobody to answer
		w.WriteHeader(499)
	case store.IsPoolExhausted(err):
		// The pooler is out of client slots. Nothing is wrong with the request and the
		// next attempt may well succeed — a 503 with a Retry-After, not an anonymous 500.
		w.Header().Set("Retry-After", "2")
		writeError(w, &telemetry.AppError{Code: "database_unavailable", Message: "The database connection pool is exhausted — retry in a moment", Status: http.StatusServiceUnavailable})
	default:
		s.log.Error("unhandled error", "err", err.Error(), "method", r.Method, "url", r.RequestURI)
		writeError(w, &telemetry.AppError{Code: "internal_error", Message: "Internal server error", Status: http.StatusInternalServerError})
	}
}
