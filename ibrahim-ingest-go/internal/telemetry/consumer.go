package telemetry

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/bullmq"
	"ibrahim-ingest-go/internal/config"
	"ibrahim-ingest-go/internal/es"
	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/store"
)

// The queue → Elasticsearch half — the port of `processTelemetryIngest` in
// `src/modules/telemetry/queue.ts` and of `bulkWrite` / `recordIngestMetrics` in
// `store.ts`. This is the ONLY writer into the telemetry data streams.
//
// The queue is the whole reason ingest cannot take the API down: an Elasticsearch outage
// becomes a growing queue plus a 429 at the door. So the one thing this must do is fail a
// job when the write as a whole failed — and only then — so BullMQ's backoff retries it.

const (
	QueueName   = queueName
	traceIndex  = "ibrahim-traces"
	metricIndex = "ibrahim-metrics"
)

// ConsumerDB is what the worker reads and writes in Postgres.
type ConsumerDB interface {
	NodeContainers(ctx context.Context, nodeIDs []string) (map[string][]byte, error)
	ApplicationSlugs(ctx context.Context, workspaceID string) (map[string]string, error)
	DetectedServices(ctx context.Context, workspaceID string, names []string) ([]store.DetectedService, error)
	CountDetectedServices(ctx context.Context, workspaceID string) (int, error)
	UpsertDetectedService(ctx context.Context, workspaceID, name, environment string, signals, nodeIDs []byte, lastSeenAt string) error
}

// BulkWriter is Elasticsearch's `_bulk` with `create` actions.
type BulkWriter interface {
	Create(ctx context.Context, index string, docs []byte, count int) (es.BulkResult, error)
}

type Consumer struct {
	id  string
	db  ConsumerDB
	rdb redis.UniversalClient
	es  BulkWriter
	log *slog.Logger

	enrich    enricher
	tail      tail
	discovery discovery
}

func NewConsumer(cfg *config.Config, db ConsumerDB, rdb redis.UniversalClient, bulk BulkWriter, log *slog.Logger) *Consumer {
	return &Consumer{
		id:        store.NewID(),
		db:        db,
		rdb:       rdb,
		es:        bulk,
		log:       log,
		enrich:    enricher{db: db, nodes: map[string]nodeEntry{}, apps: map[string]appEntry{}},
		tail:      tail{rdb: rdb, maxPerSecond: cfg.TailMaxPerSecond, budgets: map[string]*tailBudget{}},
		discovery: discovery{rdb: rdb, interval: time.Duration(cfg.DiscoveryIntervalMs) * time.Millisecond, seen: map[string]int64{}},
	}
}

var createAction = []byte("{\"create\":{}}\n")

// indexFor is where a batch is written. A log retention tier stream is chosen at accept
// time and travels with the job; it is only ever an `ibrahim-logs-*` name.
func indexFor(signal Signal, stream string) (string, bool) {
	switch signal {
	case Logs:
		if strings.HasPrefix(stream, logIndex+"-") {
			return stream, true
		}
		return logIndex, true
	case Traces:
		return traceIndex, true
	case Metrics:
		// OTel metrics are normalized INTO the shipped shape — they get no store of their own
		return metricIndex, true
	}
	return "", false
}

// Process is the bulk-flush job. It returns an error on a whole-batch failure so BullMQ
// retries with backoff; per-document rejections are counted in the return value instead.
func (c *Consumer) Process(ctx context.Context, job *bullmq.ActiveJob) ([]byte, error) {
	parsed, err := jsv.Parse(job.Data)
	if err != nil {
		return nil, errors.New("job data is not JSON: " + err.Error())
	}
	data := jsv.AsMap(parsed)
	signal := Signal(asString(data.Get("signal")))
	stream := asString(data.Get("stream"))
	workspaceID := asString(jsv.Field(data.Get("meta"), "workspaceId"))
	index, ok := indexFor(signal, stream)
	if !ok {
		return nil, errors.New("unknown telemetry signal " + strconv.Quote(string(signal)))
	}
	var docs []*jsv.Map
	for _, item := range jsv.AsArray(data.Get("docs")) {
		if doc := jsv.AsMap(item); doc != nil {
			docs = append(docs, doc)
		}
	}
	started := time.Now()

	// docker lines know their container ID and nothing else — the name lives in the
	// agent's heartbeat. Joined here, in the worker, so the HTTP path stays DB-free.
	if signal == Logs {
		c.enrich.containerNames(ctx, docs)
	}
	// bind logs and spans to their Application. Deployed workloads arrive already stamped;
	// this catches the docker stdout line, whose only clue is the container name our
	// deploy script gave it.
	if signal == Logs || signal == Traces {
		c.enrich.applicationIdentity(ctx, workspaceID, docs)
	}

	body := make([]byte, 0, len(job.Data)+len(docs)*len(createAction))
	for _, doc := range docs {
		body = append(body, createAction...)
		body = jsv.AppendJSON(body, doc)
		body = append(body, '\n')
	}
	result, err := c.es.Create(ctx, index, body, len(docs))
	if err != nil {
		return nil, err
	}
	if result.Failed > 0 {
		c.log.Warn("telemetry bulk write partially rejected", "index", index, "failed", result.Failed, "firstError", result.FirstError)
	}

	// live tail — AFTER the durable write, so a watcher never sees a line that then
	// failed to land. Sampled and fire-and-forget.
	if signal == Logs {
		c.tail.publish(workspaceID, docs)
	}
	// service discovery — also after the write, and also fire-and-forget: what the rollup
	// records is what actually landed, and the window is rebuilt every interval
	c.discovery.record(workspaceID, signal, docs)
	c.recordIngestMetrics(workspaceID, signal, result, len(docs), time.Since(started))

	return []byte(`{"indexed":` + strconv.Itoa(result.Indexed) + `,"failed":` + strconv.Itoa(result.Failed) + `}`), nil
}

func asString(v any) string {
	s, _ := v.(string)
	return s
}

// recordIngestMetrics is self-observability riding the SHIPPED metric path, so ingest
// health shows up on the existing charts and alert conditions for free. Best-effort by
// construction: a failure to record how ingest is doing must never fail ingest.
func (c *Consumer) recordIngestMetrics(workspaceID string, signal Signal, result es.BulkResult, batchSize int, took time.Duration) {
	at := jsv.ISOString(float64(time.Now().UnixMilli()))
	points := []struct {
		name  string
		value float64
	}{
		{"documents", float64(result.Indexed)},
		{"rejected", float64(result.Failed)},
		{"batchSize", float64(batchSize)},
		{"bulkLatencyMs", float64(took.Milliseconds())},
	}
	var body []byte
	for _, point := range points {
		labels := jsv.NewMapCap(2)
		labels.Set("kind", "ingest")
		labels.Set("signal", string(signal))
		doc := jsv.NewMapCap(6)
		doc.Set("@timestamp", at)
		doc.Set("workspaceId", workspaceID)
		doc.Set("serviceId", "telemetry-ingest")
		doc.Set("metric", "telemetry.ingest."+point.name)
		doc.Set("value", point.value)
		doc.Set("labels", labels)
		body = append(body, createAction...)
		body = jsv.AppendJSON(body, doc)
		body = append(body, '\n')
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if _, err := c.es.Create(ctx, metricIndex, body, len(points)); err != nil {
			c.log.Debug("ingest self-metric dropped", "err", err.Error())
		}
	}()
}
