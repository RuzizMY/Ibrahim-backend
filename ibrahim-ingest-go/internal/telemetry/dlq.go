package telemetry

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"regexp"
	"strconv"
	"time"

	"ibrahim-ingest-go/internal/jsv"
)

// The telemetry dead-letter queue — the port of `src/modules/telemetry/dlq.ts`. Same
// object layout and the same header line, so `npm run telemetry:dlq-replay` replays
// objects written by either worker:
//
//	<TELEMETRY_DLQ_PREFIX>/<signal>/<yyyy-mm-dd>/<workspace>/<jobId>-<ts>[-rejected].ndjson.gz
//
// line 1 `{"_dlq": header}`, then one document per line. Best-effort and loud: a failure
// to dead-letter is logged at error level, never returned to the caller.

// ObjectPutter is the one object-storage call the DLQ needs (objstore.Client).
type ObjectPutter interface {
	Put(ctx context.Context, key string, body []byte, contentType string) error
}

type dlqHeader struct {
	Version      int      `json:"version"`
	Kind         string   `json:"kind"`
	Signal       string   `json:"signal"`
	WorkspaceID  string   `json:"workspaceId"`
	Stream       string   `json:"stream,omitempty"`
	JobID        string   `json:"jobId"`
	AttemptsMade int      `json:"attemptsMade"`
	EnqueuedAt   string   `json:"enqueuedAt,omitempty"`
	FailedAt     string   `json:"failedAt"`
	Error        string   `json:"error"`
	Count        int      `json:"count"`
	Errors       []string `json:"errors,omitempty"`
}

var unsafeSegment = regexp.MustCompile(`[^a-zA-Z0-9._-]`)

func sanitizeSegment(s string) string { return unsafeSegment.ReplaceAllString(s, "_") }

func dlqKey(prefix string, h dlqHeader, at time.Time) string {
	ws := h.WorkspaceID
	if ws == "" {
		ws = "unknown"
	}
	job := h.JobID
	if job == "" {
		job = "nojob"
	}
	suffix := ""
	if h.Kind == "rejected" {
		suffix = "-rejected"
	}
	return prefix + "/" + sanitizeSegment(h.Signal) + "/" + at.UTC().Format("2006-01-02") + "/" +
		sanitizeSegment(ws) + "/" + sanitizeSegment(job) + "-" + strconv.FormatInt(at.UnixMilli(), 10) + suffix + ".ndjson.gz"
}

func encodeDLQ(h dlqHeader, docs []*jsv.Map) ([]byte, error) {
	headerJSON, err := json.Marshal(map[string]dlqHeader{"_dlq": h})
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	_, _ = zw.Write(headerJSON)
	_, _ = zw.Write([]byte{'\n'})
	line := make([]byte, 0, 1024)
	for _, doc := range docs {
		line = jsv.AppendJSON(line[:0], doc)
		line = append(line, '\n')
		_, _ = zw.Write(line)
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// deadLetter writes one DLQ object. Never fails the caller.
func (c *Consumer) deadLetter(ctx context.Context, h dlqHeader, docs []*jsv.Map) {
	if len(docs) == 0 {
		return
	}
	attrs := []any{"kind", h.Kind, "signal", h.Signal, "workspaceId", h.WorkspaceID, "jobId", h.JobID, "count", h.Count, "error", h.Error}
	if c.dlq == nil {
		c.log.Error("telemetry DLQ: S3 is not configured — dead-lettered documents are NOT persisted", attrs...)
		return
	}
	now := time.Now()
	h.Version = 1
	h.FailedAt = jsv.ISOString(float64(now.UnixMilli()))
	key := dlqKey(c.dlqPrefix, h, now)
	body, err := encodeDLQ(h, docs)
	if err == nil {
		// the job's own context may already be cancelled (shutdown); the write must still happen
		putCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 60*time.Second)
		err = c.dlq.Put(putCtx, key, body, "application/x-ndjson+gzip")
		cancel()
	}
	if err != nil {
		c.log.Error("telemetry DLQ write FAILED — documents lost", append(attrs, "key", key, "err", err.Error())...)
		return
	}
	c.log.Warn("telemetry batch dead-lettered to object storage", append(attrs, "key", key)...)
}
