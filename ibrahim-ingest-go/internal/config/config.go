// Package config reads the same environment the TypeScript service does
// (`src/config.ts`) — same names, same defaults, same bounds — so one `.env` drives
// both and a setting cannot mean two things depending on which process read it.
// Only the keys the ingest process uses are here.
package config

import (
	"bufio"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

type Config struct {
	NodeEnv  string
	Host     string // resolved bind interface
	LogLevel string

	DatabaseURL       string
	DBPoolMax         int
	DBPoolIdleTimeout int // seconds
	RedisURL          string
	// QueueRedisURL is where the BullMQ telemetry queue lives (config.ts QUEUE_REDIS_URL).
	// Blank = RedisURL, so a one-Redis deployment is unchanged.
	QueueRedisURL string
	ESURL         string

	IngestPort        int
	IngestGRPCEnabled bool
	IngestGRPCPort    int
	IngestGRPCTLSCert string
	IngestGRPCTLSKey  string

	// BullMQ key prefix. `bull` is BullMQ's default and what the Node worker listens
	// on; anything else is for a test that must not feed a real worker.
	BullMQPrefix string

	QueueMax         int
	BatchMaxDocs     int
	BodyMaxBytes     int
	MaxSkewMs        int64
	EnforceLimits    bool
	DefaultBytesDay  int64
	DefaultRecordsPS int64
	DefaultBytesPS   int64
	DefaultSeriesDay int64
	RateBurstSeconds int64
	MaxAttributes    int
	MaxAttributeSize int
	CardMaxMetrics   int
	LimitsCacheMs    int64
	LogRetentionTier []string

	// ---- P1 durability (same names/defaults as src/config.ts) ----
	JobAttempts          int
	JobBackoffMs         int
	JobBackoffMaxMs      int
	DLQPrefix            string
	RedisMemoryShedRatio float64
	RedisMaxBytes        int64
	TokenCacheTTLMs      int64
	TokenCacheNegTTLMs   int64
	TokenCacheMax        int

	// platform object storage (S3_*), for the telemetry DLQ; blank endpoint = not configured
	S3Endpoint  string
	S3AccessKey string
	S3SecretKey string
	S3Bucket    string
	S3Region    string

	// ---- telemetry worker (cmd/worker) ----
	// jobs written to Elasticsearch at once; the Node worker's telemetry role uses 20
	WorkerConcurrency int
	// 0 disables the worker's own /healthz listener
	WorkerHealthPort    int
	TailMaxPerSecond    int
	DiscoveryIntervalMs int64
	// BullMQ's worker defaults (30s each). Only a test has a reason to shorten them.
	LockDurationMs    int64
	StalledIntervalMs int64
}

// LoadDotEnv mirrors `process.loadEnvFile()` as config.ts calls it: skipped under
// test and when DATABASE_URL is already exported, a missing file is not an error, and
// a variable already in the environment always wins over the file.
func LoadDotEnv() {
	if os.Getenv("NODE_ENV") == "test" || os.Getenv("DATABASE_URL") != "" {
		return
	}
	path := os.Getenv("ENV_FILE")
	if path == "" {
		path = ".env"
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		key, value, ok := parseEnvLine(sc.Text())
		if !ok {
			continue
		}
		if _, set := os.LookupEnv(key); !set {
			os.Setenv(key, value)
		}
	}
}

func parseEnvLine(line string) (key, value string, ok bool) {
	line = strings.TrimSpace(line)
	if line == "" || line[0] == '#' {
		return "", "", false
	}
	line = strings.TrimSpace(strings.TrimPrefix(line, "export "))
	eq := strings.IndexByte(line, '=')
	if eq <= 0 {
		return "", "", false
	}
	key = strings.TrimSpace(line[:eq])
	value = strings.TrimSpace(line[eq+1:])
	if len(value) >= 2 && (value[0] == '"' || value[0] == '\'' || value[0] == '`') {
		quote := value[0]
		if end := strings.IndexByte(value[1:], quote); end >= 0 {
			value = value[1 : end+1]
			if quote == '"' {
				value = strings.ReplaceAll(value, `\n`, "\n")
			}
			return key, value, true
		}
	}
	// an unquoted value ends at an inline comment
	if hash := strings.Index(value, " #"); hash >= 0 {
		value = strings.TrimSpace(value[:hash])
	}
	return key, value, true
}

var flagOn = regexp.MustCompile(`(?i)^(1|true|yes|on)$`)

type loader struct{ errs []string }

func (l *loader) str(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}

// flag is config.ts's `envFlag`: unset or blank means the fallback.
func (l *loader) flag(key string, fallback bool) bool {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	return flagOn.MatchString(v)
}

func (l *loader) int(key string, fallback, min, max int64) int64 {
	raw, ok := os.LookupEnv(key)
	if !ok {
		return fallback
	}
	// z.coerce.number() is Number(raw): a blank string is 0
	var n int64
	if s := strings.TrimSpace(raw); s != "" {
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || f != float64(int64(f)) {
			l.errs = append(l.errs, fmt.Sprintf("%s: expected an integer, got %q", key, raw))
			return fallback
		}
		n = int64(f)
	}
	if n < min || n > max {
		l.errs = append(l.errs, fmt.Sprintf("%s: %d is outside %d..%d", key, n, min, max))
		return fallback
	}
	return n
}

const noMax = int64(1) << 62

// float is `z.coerce.number().min(min).max(max)`.
func (l *loader) float(key string, fallback, min, max float64) float64 {
	raw, ok := os.LookupEnv(key)
	if !ok {
		return fallback
	}
	var f float64
	if s := strings.TrimSpace(raw); s != "" {
		v, err := strconv.ParseFloat(s, 64)
		if err != nil {
			l.errs = append(l.errs, fmt.Sprintf("%s: expected a number, got %q", key, raw))
			return fallback
		}
		f = v
	}
	if f < min || f > max {
		l.errs = append(l.errs, fmt.Sprintf("%s: %v is outside %v..%v", key, f, min, max))
		return fallback
	}
	return f
}

var retentionRE = regexp.MustCompile(`^\d+(d|h|m|s)$`)

func Load() (*Config, error) {
	l := &loader{}
	c := &Config{
		NodeEnv:           l.str("NODE_ENV", "development"),
		LogLevel:          l.str("LOG_LEVEL", "info"),
		DatabaseURL:       l.str("DATABASE_URL", "postgres://localhost:5432/ibrahim"),
		DBPoolMax:         int(l.int("DB_POOL_MAX", 4, 1, noMax)),
		DBPoolIdleTimeout: int(l.int("DB_POOL_IDLE_TIMEOUT", 20, 1, noMax)),
		RedisURL:          l.str("REDIS_URL", "redis://localhost:6379"),
		QueueRedisURL:     os.Getenv("QUEUE_REDIS_URL"),
		ESURL:             l.str("ES_URL", "http://localhost:9200"),
		IngestPort:        int(l.int("INGEST_PORT", 4318, 0, 65535)),
		IngestGRPCEnabled: l.flag("INGEST_GRPC_ENABLED", true),
		IngestGRPCPort:    int(l.int("INGEST_GRPC_PORT", 4317, 0, 65535)),
		IngestGRPCTLSCert: os.Getenv("INGEST_GRPC_TLS_CERT"),
		IngestGRPCTLSKey:  os.Getenv("INGEST_GRPC_TLS_KEY"),
		BullMQPrefix:      l.str("BULLMQ_PREFIX", "bull"),
		QueueMax:          int(l.int("TELEMETRY_QUEUE_MAX", 50_000, 100, noMax)),
		BatchMaxDocs:      int(l.int("TELEMETRY_BATCH_MAX_DOCS", 5_000, 100, noMax)),
		BodyMaxBytes:      int(l.int("TELEMETRY_BODY_MAX_BYTES", 16*1024*1024, 1024, noMax)),
		MaxSkewMs:         l.int("TELEMETRY_MAX_SKEW_MS", 24*3600_000, 60_000, noMax),
		EnforceLimits:     l.flag("TELEMETRY_ENFORCE_LIMITS", false),
		DefaultBytesDay:   l.int("TELEMETRY_DEFAULT_BYTES_PER_DAY", 10*1024*1024*1024, 0, noMax),
		DefaultRecordsPS:  l.int("TELEMETRY_DEFAULT_RECORDS_PER_SECOND", 20_000, 0, noMax),
		DefaultBytesPS:    l.int("TELEMETRY_DEFAULT_BYTES_PER_SECOND", 32*1024*1024, 0, noMax),
		DefaultSeriesDay:  l.int("TELEMETRY_DEFAULT_METRIC_SERIES_PER_DAY", 100_000, 0, noMax),
		RateBurstSeconds:  l.int("TELEMETRY_RATE_BURST_SECONDS", 10, 1, 3600),
		MaxAttributes:     int(l.int("TELEMETRY_MAX_ATTRIBUTES", 128, 8, noMax)),
		MaxAttributeSize:  int(l.int("TELEMETRY_MAX_ATTRIBUTE_BYTES", 8*1024, 64, noMax)),
		CardMaxMetrics:    int(l.int("TELEMETRY_CARDINALITY_MAX_METRICS", 2_000, 10, noMax)),
		LimitsCacheMs:     l.int("TELEMETRY_LIMITS_CACHE_MS", 30_000, 0, noMax),

		JobAttempts:          int(l.int("TELEMETRY_JOB_ATTEMPTS", 200, 1, 10_000)),
		JobBackoffMs:         int(l.int("TELEMETRY_JOB_BACKOFF_MS", 2_000, 100, noMax)),
		JobBackoffMaxMs:      int(l.int("TELEMETRY_JOB_BACKOFF_MAX_MS", 60_000, 1_000, noMax)),
		DLQPrefix:            l.str("TELEMETRY_DLQ_PREFIX", "telemetry-dlq"),
		RedisMemoryShedRatio: l.float("TELEMETRY_REDIS_MEMORY_SHED_RATIO", 0.8, 0, 1),
		RedisMaxBytes:        l.int("TELEMETRY_REDIS_MAX_BYTES", 0, 0, noMax),
		TokenCacheTTLMs:      l.int("TELEMETRY_TOKEN_CACHE_TTL_MS", 30_000, 0, noMax),
		TokenCacheNegTTLMs:   l.int("TELEMETRY_TOKEN_CACHE_NEGATIVE_TTL_MS", 5_000, 0, noMax),
		TokenCacheMax:        int(l.int("TELEMETRY_TOKEN_CACHE_MAX", 10_000, 1, noMax)),

		S3Endpoint:  os.Getenv("S3_ENDPOINT"),
		S3AccessKey: os.Getenv("S3_ACCESS_KEY"),
		S3SecretKey: os.Getenv("S3_SECRET_KEY"),
		S3Bucket:    l.str("S3_BUCKET", "ibrahim"),
		S3Region:    os.Getenv("S3_REGION"),

		WorkerConcurrency:   int(l.int("TELEMETRY_WORKER_CONCURRENCY", 20, 1, 1000)),
		WorkerHealthPort:    int(l.int("TELEMETRY_WORKER_HEALTH_PORT", 3002, 0, 65535)),
		TailMaxPerSecond:    int(l.int("TELEMETRY_TAIL_MAX_PER_SECOND", 50, 0, noMax)),
		DiscoveryIntervalMs: l.int("TELEMETRY_DISCOVERY_INTERVAL_MS", 30_000, 5_000, noMax),
		LockDurationMs:      l.int("BULLMQ_LOCK_DURATION_MS", 30_000, 1_000, noMax),
		StalledIntervalMs:   l.int("BULLMQ_STALLED_INTERVAL_MS", 30_000, 1_000, noMax),
	}

	switch c.NodeEnv {
	case "development", "test", "production":
	default:
		l.errs = append(l.errs, fmt.Sprintf("NODE_ENV: %q is not development, test or production", c.NodeEnv))
	}

	// HOST unset means loopback in dev and 0.0.0.0 in production (config.ts `bindHost`)
	if host, ok := os.LookupEnv("HOST"); ok {
		c.Host = host
	} else if c.NodeEnv == "production" {
		c.Host = "0.0.0.0"
	} else {
		c.Host = "127.0.0.1"
	}

	// `events/retention.ts` configuredLogTiers(): trimmed, blanks dropped, de-duplicated
	seen := map[string]bool{}
	for _, tier := range strings.Split(l.str("TELEMETRY_LOG_RETENTION_TIERS", "7d,30d,90d"), ",") {
		tier = strings.TrimSpace(tier)
		if tier == "" {
			continue
		}
		if !retentionRE.MatchString(tier) {
			l.errs = append(l.errs, "TELEMETRY_LOG_RETENTION_TIERS: tiers are ES durations, e.g. 7d,30d,90d")
			break
		}
		if !seen[tier] {
			seen[tier] = true
			c.LogRetentionTier = append(c.LogRetentionTier, tier)
		}
	}

	if strings.TrimSpace(c.QueueRedisURL) == "" {
		c.QueueRedisURL = c.RedisURL
	}
	if (c.IngestGRPCTLSCert == "") != (c.IngestGRPCTLSKey == "") {
		l.errs = append(l.errs, "INGEST_GRPC_TLS_CERT and INGEST_GRPC_TLS_KEY must be set together")
	}
	if len(l.errs) > 0 {
		return nil, fmt.Errorf("invalid environment:\n  %s", strings.Join(l.errs, "\n  "))
	}
	return c, nil
}

func (c *Config) HasLogTier(tier string) bool {
	for _, t := range c.LogRetentionTier {
		if t == tier {
			return true
		}
	}
	return false
}
