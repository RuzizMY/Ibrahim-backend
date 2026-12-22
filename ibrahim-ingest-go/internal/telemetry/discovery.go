package telemetry

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/store"
)

// Service discovery — the port of the window and the flush in
// `src/modules/telemetry/discovery.ts`.
//
// "Stop asking users to register what we can already see." The worker records
// `(service.name, environment, signal, nodeId)` into a Redis window; a flush drains it
// every TELEMETRY_DISCOVERY_INTERVAL_MS and upserts `telemetry_services`.
//
// The window is the whole design. A Postgres write per document would put the database
// back in the hot path, so write volume is bounded by the number of DISTINCT services
// seen in a window, never by throughput. The keys and the field layout are the Node
// side's, so either runtime can fill a window the other drains.

const (
	// where the worker accumulates the current window
	discoveryPendingKey = "telemetry:discovery"
	// renamed-to key the flush reads from, so the writers never block on a drain
	discoveryStagingKey = "telemetry:discovery:flush"
	// held for one interval by whichever Go worker drains; keeps several from all waking
	// up to race for the same window
	discoveryLockKey = "telemetry:discovery:go-flush"
	// NUL — the one byte a service name, an environment or a uuid cannot contain
	fieldSep = "\x00"
	// telemetry with no environment at all — recorded honestly rather than guessed
	unknownEnvironment = "unknown"
	// hosts remembered per service. A service on 500 nodes is a service, not 500 facts.
	maxNodeIDs = 25
	// guard against a workspace whose `service.name` is really a request id
	maxServicesPerWorkspace = 500
	// fields in one window. Past this the window is already unrepresentative.
	maxPendingFields = 20_000
)

type discovery struct {
	rdb      redis.UniversalClient
	interval time.Duration

	mu sync.Mutex
	// per-process suppression: one service on one signal reaches Redis at most once per
	// window. Without it a busy host would issue an HSET per log line to restate a fact
	// that has not changed since the previous line.
	seen map[string]int64
}

func (d *discovery) suppressed(field string, now int64) bool {
	if last, ok := d.seen[field]; ok && now-last < d.interval.Milliseconds() {
		return true
	}
	// bounded by distinct services in practice; a full clear is cheaper than an LRU and
	// costs one redundant write per key when it does happen
	if len(d.seen) > maxPendingFields {
		d.seen = map[string]int64{}
	}
	d.seen[field] = now
	return false
}

type observed struct {
	name, environment, nodeID string
}

// observedIdentity pulls the identity out of whichever document shape the signal writes.
// Metric points keep the shipped `{ serviceId, metric, value, labels }` shape, so the
// service they belong to is a label rather than an identity field.
func observedIdentity(signal Signal, doc *jsv.Map) (observed, bool) {
	if doc == nil {
		return observed{}, false
	}
	if signal == Metrics {
		labels := jsv.AsMap(doc.Get("labels"))
		name, _ := labels.Get("service").(string)
		if name == "" {
			return observed{}, false
		}
		environment, ok := labels.Get("environment").(string)
		if !ok {
			environment = unknownEnvironment
		}
		// host metrics carry the enrolled node as their serviceId; direct-OTLP ones do not
		nodeID, _ := doc.Get("serviceId").(string)
		if !uuidRE.MatchString(nodeID) {
			nodeID = ""
		}
		return observed{name, environment, nodeID}, true
	}
	name, _ := doc.Get("service.name").(string)
	if name == "" {
		return observed{}, false
	}
	environment, _ := doc.Get("environment").(string)
	if environment == "" {
		environment = unknownEnvironment
	}
	nodeID, _ := doc.Get("nodeId").(string)
	return observed{name, environment, nodeID}, true
}

// record notes what a written batch just proved exists. Fire-and-forget: the durable
// copy is in Elasticsearch by the time this runs, and losing a tick costs one interval of
// freshness on a list, never a document.
func (d *discovery) record(workspaceID string, signal Signal, docs []*jsv.Map) {
	if len(docs) == 0 {
		return
	}
	now := time.Now().UnixMilli()
	at := jsv.ISOString(float64(now))
	fields := map[string]bool{}
	var values []any
	d.mu.Lock()
	for _, doc := range docs {
		seen, ok := observedIdentity(signal, doc)
		if !ok {
			continue
		}
		field := strings.Join([]string{workspaceID, seen.name, seen.environment, string(signal), seen.nodeID}, fieldSep)
		if fields[field] || d.suppressed(field, now) {
			continue
		}
		fields[field] = true
		values = append(values, field, at)
		if len(fields) >= maxPendingFields {
			break
		}
	}
	d.mu.Unlock()
	if len(values) == 0 {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = d.rdb.HSet(ctx, discoveryPendingKey, values...).Err()
	}()
}

// ---- the flush --------------------------------------------------------------------------

type aggregated struct {
	workspaceID, name, environment string
	signals                        map[string]string
	nodeIDs                        []string // distinct, first-seen order
	lastSeenAt                     string
}

// aggregateWindow folds raw window fields into one entry per (workspace, name, environment).
func aggregateWindow(entries map[string]string) []*aggregated {
	// a Redis hash has no order worth keeping; sorting makes the result deterministic
	fields := make([]string, 0, len(entries))
	for field := range entries {
		fields = append(fields, field)
	}
	sort.Strings(fields)

	byKey := map[string]*aggregated{}
	var out []*aggregated
	for _, field := range fields {
		at := entries[field]
		parts := strings.Split(field, fieldSep)
		if len(parts) < 4 || parts[0] == "" || parts[1] == "" || parts[2] == "" || parts[3] == "" {
			continue
		}
		key := strings.Join(parts[:3], fieldSep)
		entry := byKey[key]
		if entry == nil {
			entry = &aggregated{workspaceID: parts[0], name: parts[1], environment: parts[2], signals: map[string]string{}, lastSeenAt: at}
			byKey[key] = entry
			out = append(out, entry)
		}
		// ISO instants in one format order as strings
		if entry.signals[parts[3]] < at {
			entry.signals[parts[3]] = at
		}
		if entry.lastSeenAt < at {
			entry.lastSeenAt = at
		}
		if len(parts) > 4 && parts[4] != "" && !contains(entry.nodeIDs, parts[4]) {
			entry.nodeIDs = append(entry.nodeIDs, parts[4])
		}
	}
	return out
}

func contains(list []string, item string) bool {
	for _, x := range list {
		if x == item {
			return true
		}
	}
	return false
}

// mergeDetected: existing row + this window → what to write.
func mergeDetected(existing *store.DetectedService, entry *aggregated) (signals *jsv.Map, nodeIDs []string) {
	signals = jsv.NewMap()
	if existing != nil {
		if parsed, err := jsv.Parse(existing.Signals); err == nil {
			jsv.AsMap(parsed).Each(func(signal string, at any) {
				if text, ok := at.(string); ok {
					signals.Set(signal, text)
				}
			})
		}
	}
	names := make([]string, 0, len(entry.signals))
	for signal := range entry.signals {
		names = append(names, signal)
	}
	sort.Strings(names)
	for _, signal := range names {
		at := entry.signals[signal]
		if current, _ := signals.Get(signal).(string); current < at {
			signals.Set(signal, at)
		}
	}
	// hosts seen in this window first, so the cap drops the ones that went quiet
	nodeIDs = append(nodeIDs, entry.nodeIDs...)
	if existing != nil {
		if parsed, err := jsv.Parse(existing.NodeIDs); err == nil {
			for _, item := range jsv.AsArray(parsed) {
				if id, ok := item.(string); ok && !contains(nodeIDs, id) {
					nodeIDs = append(nodeIDs, id)
				}
			}
		}
	}
	if len(nodeIDs) > maxNodeIDs {
		nodeIDs = nodeIDs[:maxNodeIDs]
	}
	return signals, nodeIDs
}

// Drain empties the window into `telemetry_services`.
//
// The window is RENAMED before it is read, so the writers keep filling a fresh key while
// the flush works and nothing observed mid-drain is lost. A staging key left by a crashed
// flush is picked up first, for the same reason.
func (c *Consumer) Drain(ctx context.Context) (services, observations int, err error) {
	rdb := c.rdb
	merged := map[string]string{}
	take := func() error {
		batch, err := rdb.HGetAll(ctx, discoveryStagingKey).Result()
		if err != nil {
			return err
		}
		observations += len(batch)
		for field, at := range batch {
			merged[field] = at
		}
		return rdb.Del(ctx, discoveryStagingKey).Err()
	}

	if err := take(); err != nil {
		return 0, 0, err
	}
	if err := rdb.Rename(ctx, discoveryPendingKey, discoveryStagingKey).Err(); err != nil {
		// an empty window surfaces as "no such key" — nothing happened, not a fault
		if !strings.Contains(strings.ToLower(err.Error()), "no such key") {
			return 0, 0, err
		}
	} else if err := take(); err != nil {
		return 0, 0, err
	}

	entries := aggregateWindow(merged)
	if len(entries) == 0 {
		return 0, 0, nil
	}
	var workspaces []string
	byWorkspace := map[string][]*aggregated{}
	for _, entry := range entries {
		if _, ok := byWorkspace[entry.workspaceID]; !ok {
			workspaces = append(workspaces, entry.workspaceID)
		}
		byWorkspace[entry.workspaceID] = append(byWorkspace[entry.workspaceID], entry)
	}
	for _, workspaceID := range workspaces {
		written, err := c.upsertWorkspace(ctx, workspaceID, byWorkspace[workspaceID])
		services += written
		if err != nil {
			return services, observations, err
		}
	}
	c.log.Debug("discovery window flushed", "services", services, "observations", observations)
	return services, observations, nil
}

func (c *Consumer) upsertWorkspace(ctx context.Context, workspaceID string, entries []*aggregated) (int, error) {
	var names []string
	for _, entry := range entries {
		if !contains(names, entry.name) {
			names = append(names, entry.name)
		}
	}
	existing, err := c.db.DetectedServices(ctx, workspaceID, names)
	if err != nil {
		return 0, err
	}
	byKey := map[string]*store.DetectedService{}
	for i := range existing {
		byKey[existing[i].Name+fieldSep+existing[i].Environment] = &existing[i]
	}

	// at the cap a workspace keeps refreshing what it already knows and stops recording
	// new names: a bounded, logged failure rather than a table that grows with traffic
	count, err := c.db.CountDetectedServices(ctx, workspaceID)
	if err != nil {
		return 0, err
	}
	room := maxServicesPerWorkspace - count
	written, skipped := 0, 0
	for _, entry := range entries {
		current := byKey[entry.name+fieldSep+entry.environment]
		if current == nil && room <= 0 {
			skipped++
			continue
		}
		signals, nodeIDs := mergeDetected(current, entry)
		ids := make([]any, len(nodeIDs))
		for i, id := range nodeIDs {
			ids[i] = id
		}
		err := c.db.UpsertDetectedService(ctx, workspaceID, entry.name, entry.environment,
			jsv.AppendJSON(nil, signals), jsv.AppendJSON(nil, ids), entry.lastSeenAt)
		if err != nil {
			return written, err
		}
		if current == nil {
			room--
		}
		written++
	}
	if skipped > 0 {
		c.log.Warn("discovery cardinality cap reached", "workspaceId", workspaceID, "skipped", skipped, "cap", maxServicesPerWorkspace)
	}
	return written, nil
}

// RunDiscovery drains the window every TELEMETRY_DISCOVERY_INTERVAL_MS until ctx ends.
//
// On the Node side this is a BullMQ job scheduler on the `telemetry-discovery` queue.
// Here it is a timer and a Redis lock: the job only ever meant "one drain per interval,
// fleet-wide", and a lock says that without a second queue protocol to keep in step.
// A Node worker that still has its telemetry role may drain too — whoever renames the
// window first has it, and the other finds nothing.
func (c *Consumer) RunDiscovery(ctx context.Context) {
	interval := c.discovery.interval
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		// released by expiry just before the next tick, so the same process is not
		// favoured and a crashed holder costs one interval at most
		acquired, err := c.rdb.SetNX(ctx, discoveryLockKey, c.id, interval-interval/10).Result()
		if err != nil || !acquired {
			continue
		}
		if _, _, err := c.Drain(ctx); err != nil && ctx.Err() == nil {
			c.log.Error("discovery flush failed", "err", err.Error())
		}
	}
}
