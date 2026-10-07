// Package events writes platform events to the event store, as `emitEvent` in
// `src/events/index.ts` does.
//
// It deliberately does NOT port `bootstrapEventStore`: the index templates, mappings and
// retention lifecycles stay owned by the TypeScript API and worker, which both apply
// them at boot. A second copy of those mappings in another language is a copy that goes
// stale and then overwrites the real ones the next time this process starts.
package events

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/telemetry"
)

type Emitter struct {
	url    string
	client *http.Client
	log    *slog.Logger
}

func NewEmitter(esURL string, log *slog.Logger) *Emitter {
	return &Emitter{
		// op_type=create: the target is a data stream, which accepts nothing else
		url:    strings.TrimRight(esURL, "/") + "/ibrahim-events/_doc?op_type=create",
		client: &http.Client{Timeout: 10 * time.Second},
		log:    log,
	}
}

// Emit is fire-and-forget: an event-store failure must never fail or slow a caller.
func (e *Emitter) Emit(event telemetry.Event) {
	doc := jsv.NewMapCap(6)
	doc.Set("@timestamp", jsv.ISOString(float64(time.Now().UnixMilli())))
	doc.Set("workspaceId", event.WorkspaceID)
	doc.Set("kind", event.Kind)
	doc.Set("resourceType", event.ResourceType)
	doc.Set("resourceId", event.ResourceID)
	if event.Payload != nil {
		doc.Set("payload", event.Payload)
	}
	body := jsv.AppendJSON(nil, doc)

	go func() {
		if err := e.post(body); err != nil {
			e.log.Warn("event drop: es unreachable", "err", err.Error(), "kind", event.Kind)
		}
	}()
}

func (e *Emitter) post(body []byte) error {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, e.url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := e.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64*1024))
	if res.StatusCode >= 300 {
		return fmt.Errorf("elasticsearch answered %d", res.StatusCode)
	}
	return nil
}
