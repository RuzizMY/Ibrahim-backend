package telemetry

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/store"
)

// Ingest guards: rate limits, daily quotas, metric cardinality. The port of the ingest
// half of `src/modules/telemetry/guards.ts` — the Redis keys, the Lua script and the
// series hash are identical, because the Node API reads the same counters back for the
// settings page and a Node ingest may run beside this one.
//
// Three rules shape the file:
//   - Counters before enforcement. Everything is counted whether or not
//     TELEMETRY_ENFORCE_LIMITS is on; with it off, what WOULD have been refused is
//     tallied instead.
//   - Exact or stated. The rate limit and quota are exact (one Lua script, one round
//     trip, atomic). Cardinality is an HLL estimate, so it only ever WARNS.
//   - Fail open. A Redis error admits the batch. The queue it is about to be written to
//     is Redis too, so a guard outage that refused everything would turn a counting
//     problem into data loss.

const (
	CodeRateLimited   = "ingest_rate_limited"
	CodeQuotaExceeded = "ingest_quota_exceeded"
)

// Limits are a workspace's resolved limits; 0 means unlimited.
type Limits struct {
	BytesPerDay        int64
	RecordsPerSecond   int64
	BytesPerSecond     int64
	MetricSeriesPerDay int64
	LogRetentionTier   string
}

// resolveLimit: a null column defers to the env default; either way ≤ 0 is unlimited.
func resolveLimit(column *int64, fallback int64) int64 {
	value := fallback
	if column != nil {
		value = *column
	}
	if value > 0 {
		return value
	}
	return 0
}

func (s *Service) limits(ctx context.Context, workspaceID string) (Limits, error) {
	if hit, ok := s.limitCache.get(workspaceID); ok {
		return hit, nil
	}
	row, err := s.db.WorkspaceLimits(ctx, workspaceID)
	if err != nil {
		return Limits{}, err
	}
	if row == nil {
		row = &store.LimitsRow{}
	}
	value := Limits{
		BytesPerDay:      resolveLimit(row.BytesPerDay, s.cfg.DefaultBytesDay),
		RecordsPerSecond: resolveLimit(row.RecordsPerSecond, s.cfg.DefaultRecordsPS),
		// bytes/s has no per-workspace column: it protects the ingest process, not a plan
		BytesPerSecond:     resolveLimit(nil, s.cfg.DefaultBytesPS),
		MetricSeriesPerDay: resolveLimit(row.MetricSeriesPerDay, s.cfg.DefaultSeriesDay),
	}
	if row.LogRetentionTier != nil {
		value.LogRetentionTier = *row.LogRetentionTier
	}
	s.limitCache.set(workspaceID, value, s.cacheTTL())
	return value, nil
}

func (s *Service) cacheTTL() time.Duration {
	return time.Duration(s.cfg.LimitsCacheMs) * time.Millisecond
}

// ---- redis -------------------------------------------------------------------------------

func utcDay(ms int64) string { return time.UnixMilli(ms).UTC().Format("20060102") }

func secondsUntilUTCMidnight(ms int64) int64 {
	t := time.UnixMilli(ms).UTC()
	next := time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, time.UTC).UnixMilli()
	return max(1, int64(math.Ceil(float64(next-ms)/1000)))
}

const (
	// long enough for the rollup to finalize yesterday and for the 7-day usage view
	usageTTLSeconds       = 8 * 86_400
	cardinalityTTLSeconds = 2 * 86_400
	cardinalityTTL        = cardinalityTTLSeconds * time.Second
)

func usageKey(workspaceID, day string) string { return "tel:usage:" + workspaceID + ":" + day }

// Two token buckets (records, bytes) and the daily byte quota, decided and counted in
// one atomic script. Returns `{admitted, code, retryAfterSeconds}`.
//
// A batch larger than a whole bucket is admitted from a FULL bucket and leaves debt —
// otherwise a single big export could never be admitted at any rate. With enforcement
// off an over-limit batch is admitted, counted, and tallied under `would_refuse:`, and
// its debt is capped at one bucket so the tally stops shortly after the load does.
//
// The same script as GUARD_LUA in guards.ts: a Node ingest and this one may both be
// admitting for a workspace, and they have to agree on what the bucket state means.
var guardScript = redis.NewScript(`
local now = tonumber(ARGV[1])
local records = tonumber(ARGV[2])
local bytes = tonumber(ARGV[3])
local rRate, rCap = tonumber(ARGV[4]), tonumber(ARGV[5])
local bRate, bCap = tonumber(ARGV[6]), tonumber(ARGV[7])
local quota = tonumber(ARGV[8])
local enforce = ARGV[9] == '1'
local signal = ARGV[10]
local ttl = tonumber(ARGV[11])
local untilMidnight = tonumber(ARGV[12])

local function level(key, rate, cap)
  if rate <= 0 then return nil end
  local state = redis.call('HMGET', key, 'tokens', 'ts')
  local tokens, ts = tonumber(state[1]), tonumber(state[2])
  if tokens == nil or ts == nil then return cap end
  return math.min(cap, tokens + math.max(0, now - ts) / 1000 * rate)
end

local function wait(tokens, rate, cap, need)
  if tokens == nil then return 0 end
  local want = math.min(need, cap)
  if tokens >= want then return 0 end
  return math.max(1, math.ceil((want - tokens) / rate))
end

local rTokens = level(KEYS[1], rRate, rCap)
local bTokens = level(KEYS[2], bRate, bCap)
local rWait = wait(rTokens, rRate, rCap, records)
local bWait = wait(bTokens, bRate, bCap, bytes)
local used = tonumber(redis.call('HGET', KEYS[3], 'bytes') or '0')

local code, retry = '', 0
if quota > 0 and used + bytes > quota then
  code, retry = 'ingest_quota_exceeded', untilMidnight
elseif rWait > 0 or bWait > 0 then
  code, retry = 'ingest_rate_limited', math.max(rWait, bWait)
end

if code ~= '' and enforce then
  redis.call('HINCRBY', KEYS[3], 'refused:' .. code .. ':' .. signal, 1)
  redis.call('EXPIRE', KEYS[3], ttl)
  return {0, code, retry}
end

local function spend(key, tokens, rate, cap, need)
  if tokens == nil then return end
  redis.call('HSET', key, 'tokens', tostring(math.max(-cap, tokens - need)), 'ts', tostring(now))
  redis.call('PEXPIRE', key, math.ceil(cap / rate * 2000) + 60000)
end
spend(KEYS[1], rTokens, rRate, rCap, records)
spend(KEYS[2], bTokens, bRate, bCap, bytes)

redis.call('HINCRBY', KEYS[3], signal .. ':bytes', bytes)
redis.call('HINCRBY', KEYS[3], signal .. ':records', records)
redis.call('HINCRBY', KEYS[3], 'bytes', bytes)
if code ~= '' then
  redis.call('HINCRBY', KEYS[3], 'would_refuse:' .. code .. ':' .. signal, 1)
end
redis.call('EXPIRE', KEYS[3], ttl)
return {1, code, retry}
`)

// ---- admission ---------------------------------------------------------------------------

// Refusal is an over-limit answer for one workspace; other workspaces are unaffected.
type Refusal struct {
	Code              string
	RetryAfterSeconds int64
	Message           string
}

type recentRefusal struct {
	until int64 // epoch millis
	Refusal
}

// refusedRecently: the last refusal per workspace+signal, so a shipper hammering a closed
// door is refused BEFORE its body is decoded. Held for at most 5s: an operator raising a
// quota should not wait out a cached "no" for hours.
func (s *Service) refusedRecently(workspaceID string, signal Signal, now int64) *Refusal {
	if !s.cfg.EnforceLimits {
		return nil
	}
	key := workspaceID + ":" + string(signal)
	s.refusalMu.Lock()
	defer s.refusalMu.Unlock()
	hit, ok := s.refusals[key]
	if !ok {
		return nil
	}
	if hit.until <= now {
		delete(s.refusals, key)
		return nil
	}
	remaining := int64(math.Ceil(float64(hit.until-now) / 1000))
	if remaining == 0 {
		remaining = 1
	}
	out := hit.Refusal
	out.RetryAfterSeconds = max(1, min(hit.RetryAfterSeconds, remaining))
	return &out
}

func refusalMessage(code string, signal Signal, retryAfterSeconds int64) string {
	if code == CodeQuotaExceeded {
		return "Daily telemetry quota for this workspace is used up — it resets at 00:00 UTC"
	}
	return "Ingest rate limit for " + string(signal) + " reached — retry in " + jsv.NumberString(float64(retryAfterSeconds)) + "s"
}

// admit runs the guard script. A nil result means the batch is admitted.
func (s *Service) admit(ctx context.Context, workspaceID string, signal Signal, bytes, records int, limits Limits, now int64) *Refusal {
	burst := s.cfg.RateBurstSeconds
	bucket := "tel:rl:" + workspaceID + ":" + string(signal)
	enforce := "0"
	if s.cfg.EnforceLimits {
		enforce = "1"
	}
	res, err := guardScript.Run(ctx, s.rdb,
		[]string{bucket + ":records", bucket + ":bytes", usageKey(workspaceID, utcDay(now))},
		now, records, bytes,
		limits.RecordsPerSecond, limits.RecordsPerSecond*burst,
		limits.BytesPerSecond, limits.BytesPerSecond*burst,
		limits.BytesPerDay, enforce, string(signal), usageTTLSeconds, secondsUntilUTCMidnight(now),
	).Slice()
	if err != nil || len(res) != 3 {
		s.log.Warn("ingest guard unavailable — admitting", "err", errString(err), "workspaceId", workspaceID)
		return nil
	}
	admitted, _ := res[0].(int64)
	code, _ := res[1].(string)
	if admitted == 1 || code == "" {
		return nil
	}
	retry, _ := res[2].(int64)
	refusal := Refusal{Code: code, RetryAfterSeconds: max(1, retry)}
	refusal.Message = refusalMessage(code, signal, refusal.RetryAfterSeconds)

	s.refusalMu.Lock()
	s.refusals[workspaceID+":"+string(signal)] = recentRefusal{
		until:   now + min(refusal.RetryAfterSeconds, 5)*1000,
		Refusal: refusal,
	}
	s.refusalMu.Unlock()
	return &refusal
}

func errString(err error) string {
	if err == nil {
		return "unexpected guard reply"
	}
	return err.Error()
}

// ---- drop rules --------------------------------------------------------------------------

type compiledDropRule struct {
	label   string
	matcher *regexp.Regexp
}

// globToRegexp: `*` any run of characters, `?` exactly one; everything else literal.
func globToRegexp(glob string) *regexp.Regexp {
	var b strings.Builder
	b.WriteByte('^')
	for _, ch := range glob {
		switch ch {
		case '*':
			b.WriteString(dot + "*")
		case '?':
			b.WriteString(dot)
		default:
			b.WriteString(regexp.QuoteMeta(string(ch)))
		}
	}
	b.WriteByte('$')
	return regexp.MustCompile(b.String())
}

func (s *Service) dropRules(ctx context.Context, workspaceID string) ([]compiledDropRule, error) {
	if hit, ok := s.dropCache.get(workspaceID); ok {
		return hit, nil
	}
	rows, err := s.db.DropLabelRules(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	rules := make([]compiledDropRule, len(rows))
	for i, row := range rows {
		rules[i] = compiledDropRule{label: row.Label, matcher: globToRegexp(row.Metric)}
	}
	s.dropCache.set(workspaceID, rules, s.cacheTTL())
	return rules, nil
}

// applyDropLabels strips matching labels in place, before the point is counted or queued.
func applyDropLabels(docs []*jsv.Map, rules []compiledDropRule) int {
	if len(rules) == 0 {
		return 0
	}
	removed := 0
	perMetric := map[string][]string{}
	for _, doc := range docs {
		metric, _ := doc.Get("metric").(string)
		keys, seen := perMetric[metric]
		if !seen {
			for _, rule := range rules {
				if rule.matcher.MatchString(metric) {
					keys = append(keys, rule.label)
				}
			}
			perMetric[metric] = keys
		}
		labels := jsv.AsMap(doc.Get("labels"))
		if len(keys) == 0 || labels == nil {
			continue
		}
		for _, key := range keys {
			if labels.Delete(key) {
				removed++
			}
		}
	}
	return removed
}

// ---- cardinality -------------------------------------------------------------------------

const (
	overflowMetric = "__overflow__"
	samplePerBatch = 3
	sampleKeep     = 10
	maxValueChars  = 256
)

func labelValue(value any) string {
	text, ok := value.(string)
	if !ok {
		if text, ok = jsv.Stringify(value); !ok {
			text = "undefined"
		}
	}
	return jsv.SliceUTF16(text, maxValueChars)
}

// SeriesID: one series = one metric name + one exact label set, order-independent.
// The separators are the 0x00 / 0x01 bytes guards.ts hashes — the HLLs are shared with
// the Node side, so the ids have to be the same ids.
func SeriesID(metric string, labels *jsv.Map) string {
	h := sha1.New()
	h.Write([]byte(metric))
	h.Write([]byte{0})
	keys := append([]string(nil), labels.Keys()...)
	sort.Slice(keys, func(i, j int) bool { return jsv.LessUTF16(keys[i], keys[j]) })
	for _, key := range keys {
		h.Write([]byte(key))
		h.Write([]byte{'='})
		h.Write([]byte(labelValue(labels.Get(key))))
		h.Write([]byte{1})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

func cardBase(workspaceID, day string) string { return "tel:card:" + workspaceID + ":" + day }

type labelStats struct {
	values []any // distinct, first-seen order
	seen   map[string]bool
	sample []any
}

type metricStats struct {
	series     []any
	seenSeries map[string]bool
	labelKeys  []string
	labels     map[string]*labelStats
}

// recordCardinality keeps HyperLogLogs per workspace per UTC day: one over every series,
// one per metric, one per metric+label over that label's values, plus a few sampled
// values per label so a reviewer can see WHAT the values look like. Metric names past
// TELEMETRY_CARDINALITY_MAX_METRICS share one `__overflow__` estimate, so a workspace
// minting a metric name per request cannot mint Redis keys without bound either.
//
// Best-effort: runs after the enqueue and must never cost a document.
func (s *Service) recordCardinality(ctx context.Context, workspaceID string, docs []*jsv.Map, limits Limits, now int64) {
	if len(docs) == 0 {
		return
	}
	day := utcDay(now)
	base := cardBase(workspaceID, day)

	var names []string
	byMetric := map[string]*metricStats{}
	var allSeries []any
	seenAll := map[string]bool{}
	for _, doc := range docs {
		metric, _ := doc.Get("metric").(string)
		labels := jsv.AsMap(doc.Get("labels"))
		id := SeriesID(metric, labels)
		if !seenAll[id] {
			seenAll[id] = true
			allSeries = append(allSeries, id)
		}
		entry := byMetric[metric]
		if entry == nil {
			entry = &metricStats{seenSeries: map[string]bool{}, labels: map[string]*labelStats{}}
			byMetric[metric] = entry
			names = append(names, metric)
		}
		if !entry.seenSeries[id] {
			entry.seenSeries[id] = true
			entry.series = append(entry.series, id)
		}
		labels.Each(func(key string, raw any) {
			label := entry.labels[key]
			if label == nil {
				label = &labelStats{seen: map[string]bool{}}
				entry.labels[key] = label
				entry.labelKeys = append(entry.labelKeys, key)
			}
			value := labelValue(raw)
			if label.seen[value] {
				return
			}
			label.seen[value] = true
			label.values = append(label.values, value)
			if len(label.sample) < samplePerBatch {
				label.sample = append(label.sample, value)
			}
		})
	}

	fail := func(err error) {
		s.log.Warn("cardinality tracking unavailable", "err", err.Error(), "workspaceId", workspaceID)
	}

	members := make([]any, len(names))
	for i, name := range names {
		members[i] = name
	}
	probe := s.rdb.Pipeline()
	knownCmd := probe.SMIsMember(ctx, base+":metrics", members...)
	trackedCmd := probe.SCard(ctx, base+":metrics")
	if _, err := probe.Exec(ctx); err != nil {
		fail(err)
		return
	}
	known := knownCmd.Val()
	tracked := trackedCmd.Val()

	writes := s.rdb.Pipeline()
	var overflowSeries []any
	for i, name := range names {
		entry := byMetric[name]
		if i >= len(known) || !known[i] {
			if tracked >= int64(s.cfg.CardMaxMetrics) {
				overflowSeries = append(overflowSeries, entry.series...)
				continue
			}
			tracked++
		}
		writes.SAdd(ctx, base+":metrics", name)
		writes.PFAdd(ctx, base+":m:"+name, entry.series...)
		writes.Expire(ctx, base+":m:"+name, cardinalityTTL)
		if len(entry.labelKeys) > 0 {
			keys := make([]any, len(entry.labelKeys))
			for j, key := range entry.labelKeys {
				keys[j] = key
			}
			writes.SAdd(ctx, base+":l:"+name, keys...)
			writes.Expire(ctx, base+":l:"+name, cardinalityTTL)
		}
		for _, key := range entry.labelKeys {
			label := entry.labels[key]
			valuesKey := base + ":v:" + name + ":" + key
			writes.PFAdd(ctx, valuesKey, label.values...)
			writes.Expire(ctx, valuesKey, cardinalityTTL)
			if len(label.sample) > 0 {
				sampleKey := base + ":s:" + name + ":" + key
				writes.LPush(ctx, sampleKey, label.sample...)
				writes.LTrim(ctx, sampleKey, 0, sampleKeep-1)
				writes.Expire(ctx, sampleKey, cardinalityTTL)
			}
		}
	}
	if len(overflowSeries) > 0 {
		writes.SAdd(ctx, base+":metrics", overflowMetric)
		writes.PFAdd(ctx, base+":m:"+overflowMetric, overflowSeries...)
		writes.Expire(ctx, base+":m:"+overflowMetric, cardinalityTTL)
	}
	writes.Expire(ctx, base+":metrics", cardinalityTTL)
	writes.PFAdd(ctx, base+":all", allSeries...)
	writes.Expire(ctx, base+":all", cardinalityTTL)
	if _, err := writes.Exec(ctx); err != nil {
		fail(err)
		return
	}

	// soft limit: warn once per workspace per day, checked at most once a minute
	limit := limits.MetricSeriesPerDay
	if limit == 0 {
		return
	}
	s.softMu.Lock()
	recent := now-s.lastSoftCheck[workspaceID] < 60_000
	if !recent {
		s.lastSoftCheck[workspaceID] = now
	}
	s.softMu.Unlock()
	if recent {
		return
	}
	estimate, err := s.rdb.PFCount(ctx, base+":all").Result()
	if err != nil {
		fail(err)
		return
	}
	if estimate <= limit {
		return
	}
	first, err := s.rdb.SetArgs(ctx, base+":exceeded", estimate, redis.SetArgs{Mode: "NX", TTL: cardinalityTTL}).Result()
	if err != nil && err != redis.Nil {
		fail(err)
		return
	}
	if first == "OK" {
		payload := jsv.NewMap()
		payload.Set("day", day)
		payload.Set("estimate", float64(estimate))
		payload.Set("limit", float64(limit))
		s.emit(Event{
			WorkspaceID:  workspaceID,
			Kind:         "telemetry.cardinality_exceeded",
			ResourceType: "workspace",
			ResourceID:   workspaceID,
			Payload:      payload,
		})
	}
}
