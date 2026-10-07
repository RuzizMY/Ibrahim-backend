package telemetry

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/jsv"
)

// Live tail — the port of `src/modules/telemetry/tail.ts` and of `publishRealtimeEvent`
// in `src/realtime/hub.ts`.
//
// The tail is a VIEW, never the durable path. Documents reach Elasticsearch through the
// queue whether anyone is watching or not; this publishes a *sampled* copy onto the
// realtime hub for whoever has `/logs` open. That is why the rate cap is safe: dropping
// tail lines under load costs a watcher some scrollback, and the search behind it still
// returns everything.

const (
	realtimeStreamPrefix = "rt:stream:"
	realtimePubPrefix    = "rt:chan:"
	// resume buffer depth per channel
	realtimeResumeMaxLen = 1000
)

type tailBudget struct {
	windowStart int64
	sent        int
}

type tail struct {
	rdb          redis.UniversalClient
	maxPerSecond int

	mu      sync.Mutex
	budgets map[string]*tailBudget
}

// take spends one line of the workspace's per-second budget.
func (t *tail) take(workspaceID string, now int64) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	budget := t.budgets[workspaceID]
	if budget == nil || now-budget.windowStart >= 1000 {
		budget = &tailBudget{windowStart: now}
		t.budgets[workspaceID] = budget
	}
	if budget.sent >= t.maxPerSecond {
		return false
	}
	budget.sent++
	return true
}

// forTail trims the payload: a live view needs the line, not the whole document.
func forTail(doc *jsv.Map) *jsv.Map {
	out := jsv.NewMapCap(11)
	for _, key := range []string{"@timestamp", "severity", "body", "service.name", "host.name", "container.name", "environment", "nodeId"} {
		out.Set(key, doc.Get(key))
	}
	// `doc.trace_id ?? null`: always present, so a client can tell "no trace" from "not sent"
	if traceID := doc.Get("trace_id"); jsv.IsNullish(traceID) {
		out.Set("trace_id", nil)
	} else {
		out.Set("trace_id", traceID)
	}
	out.Set("source", doc.Get("source"))
	out.Set("sourceId", doc.Get("sourceId"))
	return out
}

// publish is fire-and-forget: a Redis hiccup must never fail the bulk write that already
// succeeded — the durable copy is in Elasticsearch by the time this runs.
func (t *tail) publish(workspaceID string, docs []*jsv.Map) {
	if t.maxPerSecond <= 0 || len(docs) == 0 {
		return
	}
	now := time.Now().UnixMilli()
	var lines [][]byte
	for _, doc := range docs {
		if !t.take(workspaceID, now) {
			break // budget spent for this second — drop the rest
		}
		lines = append(lines, jsv.AppendJSON(nil, forTail(doc)))
	}
	if len(lines) == 0 {
		return
	}
	channel := "telemetry-logs:" + workspaceID
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		for _, line := range lines {
			if publishRealtimeEvent(ctx, t.rdb, channel, line, "log") != nil {
				return
			}
		}
	}()
}

// publishRealtimeEvent: PUBLISH + append to the channel's resume stream. XADD first: the
// auto-generated stream ID becomes the SSE event id, so a message is never seen live
// without also being replayable.
func publishRealtimeEvent(ctx context.Context, rdb redis.UniversalClient, channel string, data []byte, kind string) error {
	id, err := rdb.XAdd(ctx, &redis.XAddArgs{
		Stream: realtimeStreamPrefix + channel,
		MaxLen: realtimeResumeMaxLen,
		Approx: true,
		Values: []any{"type", kind, "data", data},
	}).Result()
	if err != nil {
		return err
	}
	message := jsv.NewMapCap(3)
	message.Set("id", id)
	message.Set("type", kind)
	message.Set("data", string(data))
	return rdb.Publish(ctx, realtimePubPrefix+channel, jsv.AppendJSON(nil, message)).Err()
}
