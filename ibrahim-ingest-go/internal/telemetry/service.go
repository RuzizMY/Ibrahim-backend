package telemetry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/bullmq"
	"ibrahim-ingest-go/internal/config"
	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/store"
)

// The write path — the port of the accept core in `src/modules/telemetry/ingest-routes.ts`
// and of the producer half of `queue.ts`.
//
// Everything here obeys three rules:
//   - Tenant fields are RESOLVED from the credential, never read from the payload.
//   - The answer is success the moment the batch is durable in the queue. Ingest never
//     waits on Elasticsearch, so an ES outage cannot surface as a 5xx.
//   - Over the queue ceiling the answer is "retry later", which the collector's on-disk
//     buffer turns into a delay instead of a loss.
//
// Every transport (plain batch, OTLP/HTTP JSON, OTLP/HTTP protobuf, OTLP/gRPC) goes
// through Accept, so each is authenticated, rate-limited, metered and
// cardinality-tracked identically.

const (
	// the `ingest:telemetry` scope on a workspace API token — for apps with no agent
	IngestScope      = "ingest:telemetry"
	agentTokenPrefix = "ibragent_"
	apiTokenPrefix   = "ibr_"
	queueName        = "telemetry-ingest"
	logIndex         = "ibrahim-logs"
)

// DB is what the accept path reads from Postgres.
type DB interface {
	NodeByAgentTokenHash(ctx context.Context, hash string) (*store.Node, error)
	APITokenByHash(ctx context.Context, hash string) (*store.APIToken, error)
	WorkspaceLimits(ctx context.Context, workspaceID string) (*store.LimitsRow, error)
	DropLabelRules(ctx context.Context, workspaceID string) ([]store.DropRule, error)
	TraceSamplePercent(ctx context.Context, workspaceID string) (*float64, error)
}

// Event is a platform event (`src/events/index.ts` PlatformEvent).
type Event struct {
	WorkspaceID  string
	Kind         string
	ResourceType string
	ResourceID   string
	Payload      *jsv.Map
}

// AppError maps to the error envelope: { error: { code, message, details } }.
type AppError struct {
	Code    string
	Message string
	Status  int
	Details *jsv.Map
}

func (e *AppError) Error() string { return e.Message }

func unauthorized(message string) *AppError {
	return &AppError{Code: "unauthorized", Message: message, Status: 401}
}

type Service struct {
	cfg *config.Config
	db  DB
	// rdb is the general Redis (guards, token revocations); qrdb is the queue Redis
	// (QUEUE_REDIS_URL) — the backlog and its memory live there. They may be one client.
	rdb   redis.UniversalClient
	qrdb  redis.UniversalClient
	queue *bullmq.Queue
	log   *slog.Logger
	emit  func(Event)
	Normalizer

	limitCache  ttlCache[Limits]
	dropCache   ttlCache[[]compiledDropRule]
	sampleCache ttlCache[*float64]

	refusalMu sync.Mutex
	refusals  map[string]recentRefusal

	softMu        sync.Mutex
	lastSoftCheck map[string]int64

	depthMu sync.Mutex
	depth   int64
	depthAt time.Time

	// P1: Redis memory, cached like depth
	memMu       sync.Mutex
	memOver     bool
	memAt       time.Time
	memErrorLog time.Time

	// P1: token hash → tenant; nil when TELEMETRY_TOKEN_CACHE_TTL_MS is 0
	tokens *tokenCache
}

// NewService takes the general Redis and the queue Redis separately; pass the same client
// twice when QUEUE_REDIS_URL is not set apart.
func NewService(cfg *config.Config, db DB, rdb, qrdb redis.UniversalClient, log *slog.Logger, emit func(Event)) *Service {
	return &Service{
		cfg:   cfg,
		db:    db,
		rdb:   rdb,
		qrdb:  qrdb,
		queue: bullmq.New(qrdb, cfg.BullMQPrefix, queueName),
		log:   log,
		emit:  emit,
		Normalizer: Normalizer{
			MaxSkewMs:         float64(cfg.MaxSkewMs),
			MaxAttributes:     cfg.MaxAttributes,
			MaxAttributeBytes: cfg.MaxAttributeSize,
		},
		refusals:      map[string]recentRefusal{},
		lastSoftCheck: map[string]int64{},
		tokens:        tokenCacheFor(cfg),
	}
}

func tokenCacheFor(cfg *config.Config) *tokenCache {
	if cfg.TokenCacheTTLMs <= 0 {
		return nil
	}
	return newTokenCache(time.Duration(cfg.TokenCacheTTLMs)*time.Millisecond, time.Duration(cfg.TokenCacheNegTTLMs)*time.Millisecond, cfg.TokenCacheMax)
}

// Prepare loads the queue script into Redis. Not fatal when Redis is down at boot: the
// first enqueue falls back to sending the source.
func (s *Service) Prepare(ctx context.Context) error { return s.queue.Load(ctx) }

// ---- credentials -----------------------------------------------------------------------

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// Auth resolves a credential. Two are accepted, with one resolved shape: an agent token
// identifies a host and therefore stamps `nodeId`; a workspace token identifies only a
// tenant and leaves it empty. Nothing else about the caller is trusted.
//
// Takes the raw `authorization` value, so an HTTP header and a gRPC metadata entry are
// the same input.
func (s *Service) Auth(ctx context.Context, authorization string) (Context, error) {
	token, ok := strings.CutPrefix(authorization, "Bearer ")
	if !ok || token == "" {
		return Context{}, unauthorized("Ingest credential required")
	}

	if strings.HasPrefix(token, agentTokenPrefix) {
		tenant, err := s.cachedTenant(token, func() (*cachedTenant, error) {
			node, err := s.db.NodeByAgentTokenHash(ctx, hashToken(token))
			if err != nil || node == nil {
				return nil, err
			}
			return &cachedTenant{WorkspaceID: node.WorkspaceID, NodeID: node.ID, IngestScope: true}, nil
		})
		if err != nil {
			return Context{}, err
		}
		if tenant == nil {
			return Context{}, unauthorized("Invalid agent token")
		}
		return Context{WorkspaceID: tenant.WorkspaceID, NodeID: tenant.NodeID, ReceivedAt: nowMs()}, nil
	}

	if strings.HasPrefix(token, apiTokenPrefix) {
		tenant, err := s.cachedTenant(token, func() (*cachedTenant, error) {
			row, err := s.db.APITokenByHash(ctx, hashToken(token))
			if err != nil || row == nil {
				return nil, err
			}
			scoped := false
			for _, scope := range row.Scopes {
				if scope == IngestScope {
					scoped = true
				}
			}
			return &cachedTenant{WorkspaceID: row.WorkspaceID, ExpiresAt: row.ExpiresAt, IngestScope: scoped}, nil
		})
		if err != nil {
			return Context{}, err
		}
		if tenant == nil {
			return Context{}, unauthorized("Invalid token")
		}
		if tenant.ExpiresAt != nil && tenant.ExpiresAt.Before(time.Now()) {
			return Context{}, unauthorized("Token expired")
		}
		if !tenant.IngestScope {
			return Context{}, &AppError{Code: "insufficient_role", Message: "Token missing scope " + IngestScope, Status: 403}
		}
		return Context{WorkspaceID: tenant.WorkspaceID, ReceivedAt: nowMs()}, nil
	}

	return Context{}, unauthorized("Unrecognised ingest credential")
}

// cachedTenant is the P1 token cache in front of a Postgres lookup. A lookup error is
// never cached.
func (s *Service) cachedTenant(token string, load func() (*cachedTenant, error)) (*cachedTenant, error) {
	if s.tokens == nil {
		return load()
	}
	hash := hashToken(token)
	if value, found := s.tokens.get(hash); found {
		return value, nil
	}
	value, err := load()
	if err != nil {
		return nil, err
	}
	s.tokens.set(hash, value)
	return value, nil
}

func nowMs() float64 { return float64(time.Now().UnixMilli()) }

// ---- accept core -----------------------------------------------------------------------

// Result is one of three answers. With neither Shed nor Limited set the batch was
// enqueued: Dropped counts records the normalizer could not shape, and Sampled counts
// spans left out by the workspace's sampling policy — a choice, not a failure, so it is
// never reported as dropped (OTLP's partial_success would make every exporter warn).
type Result struct {
	Accepted int
	Dropped  int
	Sampled  int

	// the queue is saturated — the platform is asking everyone to back off
	Shed bool
	// this workspace is over its own limit; other workspaces are unaffected
	Limited *Refusal
	// seconds, for Shed
	RetryAfterSeconds int64
}

// Refused reports whether the batch was turned away (shed or limited).
func (r Result) Refused() bool { return r.Shed || r.Limited != nil }

// Build shapes a request body into documents once the caller is known. `received` is
// how many records the payload held — the denominator for `dropped`.
type Build func(ctx Context) (docs []*jsv.Map, received int, err error)

type AcceptInput struct {
	Authorization string
	Signal        Signal
	// decoded (post-gzip) body bytes — what the quota and the bytes bucket measure
	Bytes int
	Build Build
}

// Accept enqueues, sheds, or refuses.
//
// Order matters: credential, then queue pressure, then a cached recent refusal — all
// before Build. A protobuf body is decoded inside Build, so an unauthenticated caller,
// any caller while the queue is full, or a workspace that was just refused never gets to
// spend this process's CPU on a 16 MB decode. The exact rate/quota decision needs the
// record count, so it runs after Build and before anything is queued.
func (s *Service) Accept(ctx context.Context, in AcceptInput) (Result, error) {
	signal := in.Signal
	caller, err := s.Auth(ctx, in.Authorization)
	if err != nil {
		return Result{}, err
	}
	if depth, shed := s.backpressure(ctx); shed {
		s.log.Warn("telemetry ingest shedding", "depth", depth, "signal", string(signal))
		return Result{Shed: true, RetryAfterSeconds: 15}, nil
	}
	if early := s.refusedRecently(caller.WorkspaceID, signal, time.Now().UnixMilli()); early != nil {
		return Result{Limited: early}, nil
	}

	limits, err := s.limits(ctx, caller.WorkspaceID)
	if err != nil {
		return Result{}, err
	}
	docs, received, err := in.Build(caller)
	if err != nil {
		return Result{}, err
	}

	// before the guard, so a sampled-away span is never counted against the quota as
	// records or stored. Agentless traces are sampled here; an agent's were tail-sampled
	// on its host and are only stamped, since sampling them twice would multiply the rates.
	sampled := 0
	if signal == Traces {
		if caller.NodeID == "" {
			if percent, ok := s.traceSamplePercent(ctx, caller.WorkspaceID); ok {
				docs, sampled = sampleDirectTraces(docs, percent)
			}
		} else {
			stampAgentSampleRate(docs)
		}
	}

	// drop rules run before the guard counts and before cardinality is recorded, so a
	// dropped label never reaches a counter, an estimate or a document
	if signal == Metrics {
		rules, err := s.dropRules(ctx, caller.WorkspaceID)
		if err != nil {
			return Result{}, err
		}
		applyDropLabels(docs, rules)
	}

	now := time.Now().UnixMilli()
	if refusal := s.admit(ctx, caller.WorkspaceID, signal, in.Bytes, len(docs), limits, now); refusal != nil {
		return Result{Limited: refusal}, nil
	}

	// the retention tier is read here, from limits this request already loaded, and
	// travels with the job; the worker never looks it up again
	stream := ""
	if signal == Logs {
		stream = s.logStream(limits.LogRetentionTier)
	}
	if err := s.enqueue(ctx, caller.WorkspaceID, signal, docs, stream); err != nil {
		return Result{}, err
	}
	// after the enqueue: tracking is best-effort and must never cost a document
	if signal == Metrics {
		s.recordCardinality(ctx, caller.WorkspaceID, docs, limits, now)
	}
	return Result{Accepted: len(docs), Dropped: max(0, received-len(docs)-sampled), Sampled: sampled}, nil
}

// logStream is where a workspace's logs are written, or "" for the default stream. A
// tier the deployment does not define writes to the default stream rather than minting a
// stream nobody configured a retention for.
func (s *Service) logStream(tier string) string {
	if tier == "" || !s.cfg.HasLogTier(tier) {
		return ""
	}
	return logIndex + "-" + tier
}

// ---- queue -----------------------------------------------------------------------------

// the batch is already durable in Redis; retries exist to ride out an ES restart, and the
// backoff is what stops a retry storm from being the outage. A job here CARRIES its
// documents, so a kept job is megabytes, not a status row: a written batch is dropped at
// once, and only a handful of failures stay to be looked at.
//
// P1: many attempts with a capped exponential backoff (`cappedExponential`, implemented
// by both workers), so an ES outage of hours is ridden out; exhausted, the worker
// dead-letters the batch to object storage.
func (s *Service) jobOpts() bullmq.Opts {
	return bullmq.Opts{
		Attempts:          s.cfg.JobAttempts,
		BackoffType:       bullmq.CappedExponential,
		BackoffDelayMs:    s.cfg.JobBackoffMs,
		BackoffMaxDelayMs: s.cfg.JobBackoffMaxMs,
		RemoveOnComplete:  true,
		RemoveOnFailAge:   24 * 3600,
		RemoveOnFailCount: 50,
	}
}

// enqueue splits a request into jobs of at most TELEMETRY_BATCH_MAX_DOCS. One giant job
// would hold a worker slot for the length of one bulk write and lose everything on a retry.
func (s *Service) enqueue(ctx context.Context, workspaceID string, signal Signal, docs []*jsv.Map, stream string) error {
	if len(docs) == 0 {
		return nil
	}
	meta := jsv.NewMapCap(2)
	meta.Set("workspaceId", workspaceID)
	meta.Set("enqueuedAt", jsv.ISOString(nowMs()))

	size := s.cfg.BatchMaxDocs
	jobOpts := s.jobOpts()
	jobs := make([]bullmq.Job, 0, (len(docs)+size-1)/size)
	for i := 0; i < len(docs); i += size {
		data := jsv.NewMapCap(4)
		data.Set("meta", meta)
		data.Set("signal", string(signal))
		data.Set("docs", docs[i:min(i+size, len(docs))])
		// omitted for the default stream so old jobs and new look alike
		if stream != "" {
			data.Set("stream", stream)
		}
		jobs = append(jobs, bullmq.Job{Name: string(signal), Data: jsv.AppendJSON(nil, data), Opts: jobOpts})
	}
	return s.queue.AddBulk(ctx, jobs)
}

const depthTTL = time.Second

// QueueDepth is the queue depth, cached for a second. Reading Redis once per ingest
// request would make the backpressure check the most expensive thing in the hot path; a
// one-second-stale depth is plenty when the threshold is tens of thousands of jobs.
func (s *Service) QueueDepth(ctx context.Context) (int64, error) {
	s.depthMu.Lock()
	if time.Since(s.depthAt) < depthTTL {
		depth := s.depth
		s.depthMu.Unlock()
		return depth, nil
	}
	s.depthMu.Unlock()

	depth, err := s.queue.Depth(ctx)
	if err != nil {
		return 0, err
	}
	s.depthMu.Lock()
	s.depth, s.depthAt = depth, time.Now()
	s.depthMu.Unlock()
	return depth, nil
}

// backpressure: the agent-side disk buffer is what makes shedding safe — "retry later"
// tells a collector to hold its chunk on disk and come back, which is strictly better
// than accepting a batch we cannot write and dropping it silently. A depth that cannot
// be read counts as zero.
func (s *Service) backpressure(ctx context.Context) (depth int64, shed bool) {
	depth, _ = s.QueueDepth(ctx)
	if depth >= int64(s.cfg.QueueMax) {
		return depth, true
	}
	// P1: depth counts jobs, not bytes — shed on Redis memory too, before an OOM stalls
	// every BullMQ queue on the instance. That is the QUEUE Redis: the backlog lives there.
	return depth, s.redisMemoryOver(ctx)
}

const memoryTTL = 2 * time.Second

// redisMemoryOver reads INFO memory (cached ~2s). A read failure is logged (throttled)
// and treated as "not over": an INFO hiccup must not become a 429 storm.
func (s *Service) redisMemoryOver(ctx context.Context) bool {
	s.memMu.Lock()
	defer s.memMu.Unlock()
	if time.Since(s.memAt) < memoryTTL {
		return s.memOver
	}
	s.memAt = time.Now()
	info, err := s.qrdb.Info(ctx, "memory").Result()
	if err != nil {
		s.memOver = false
		if time.Since(s.memErrorLog) > time.Minute {
			s.memErrorLog = time.Now()
			s.log.Error("could not read Redis memory for backpressure — not shedding on memory", "err", err.Error())
		}
		return false
	}
	used, max := parseRedisMemory(info)
	limit := memoryLimit(max, s.cfg.RedisMemoryShedRatio, s.cfg.RedisMaxBytes)
	s.memOver = limit > 0 && used >= limit
	if s.memOver {
		s.log.Warn("telemetry ingest shedding: Redis memory past threshold", "used", used, "limit", limit)
	}
	return s.memOver
}

// parseRedisMemory reads used_memory and maxmemory out of `INFO memory`.
func parseRedisMemory(info string) (used, max int64) {
	for _, line := range strings.Split(info, "\n") {
		line = strings.TrimSpace(line)
		if v, ok := strings.CutPrefix(line, "used_memory:"); ok {
			used, _ = strconv.ParseInt(v, 10, 64)
		} else if v, ok := strings.CutPrefix(line, "maxmemory:"); ok {
			max, _ = strconv.ParseInt(v, 10, 64)
		}
	}
	return used, max
}

// memoryLimit mirrors queue.ts memoryVerdict: a fraction of maxmemory, or the absolute
// TELEMETRY_REDIS_MAX_BYTES when Redis has no maxmemory. 0 = no limit.
func memoryLimit(max int64, ratio float64, absolute int64) int64 {
	if max > 0 {
		if ratio > 0 {
			return int64(float64(max) * ratio)
		}
		return 0
	}
	return absolute
}

// Saturated reports whether depth is at the shedding threshold (for /readyz).
func (s *Service) Saturated(depth int64) bool { return depth >= int64(s.cfg.QueueMax) }

// ---- per-process caches ----------------------------------------------------------------

// ttlCache holds one value per workspace for TELEMETRY_LIMITS_CACHE_MS. A process only
// sees its own copy; a change made through the API converges within that window.
type ttlCache[T any] struct {
	mu sync.Mutex
	m  map[string]ttlEntry[T]
}

type ttlEntry[T any] struct {
	expires time.Time
	value   T
}

func (c *ttlCache[T]) get(key string) (T, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.m[key]
	if !ok || !entry.expires.After(time.Now()) {
		var zero T
		return zero, false
	}
	return entry.value, true
}

func (c *ttlCache[T]) set(key string, value T, ttl time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]ttlEntry[T]{}
	}
	c.m[key] = ttlEntry[T]{expires: time.Now().Add(ttl), value: value}
}
