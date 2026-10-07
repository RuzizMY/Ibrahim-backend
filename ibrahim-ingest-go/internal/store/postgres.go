// Package store is the ingest process's view of Postgres: five read-only lookups.
// The schema belongs to the TypeScript service (`src/db/schema`, drizzle migrations);
// nothing here writes, and nothing here migrates.
package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"ibrahim-ingest-go/internal/config"
)

// all app tables live in the `ibrahim` Postgres schema (drizzle's `pgSchema('ibrahim')`)
const schema = "ibrahim"

type Postgres struct{ pool *pgxpool.Pool }

func Open(ctx context.Context, cfg *config.Config) (*Postgres, error) {
	pc, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	// per process — see DB_POOL_MAX in src/config.ts for why this is small
	pc.MaxConns = int32(cfg.DBPoolMax)
	pc.MinConns = 0
	// give idle connections back: a pooler counts a client slot as taken whether or not
	// it is in use, and refuses the overflow rather than queuing it
	pc.MaxConnIdleTime = time.Duration(cfg.DBPoolIdleTimeout) * time.Second
	// recycle long-lived connections so a pooler restart cannot strand one forever
	pc.MaxConnLifetime = 30 * time.Minute
	pc.ConnConfig.ConnectTimeout = 15 * time.Second
	// no server-side prepared statements: they do not survive a transaction-mode pooler
	// (Supavisor / PgBouncer), and five tiny lookups gain nothing from them
	pc.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	pool, err := pgxpool.NewWithConfig(ctx, pc)
	if err != nil {
		return nil, err
	}
	return &Postgres{pool: pool}, nil
}

func (p *Postgres) Close() { p.pool.Close() }

func (p *Postgres) Ping(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var one int
	return p.pool.QueryRow(ctx, "SELECT 1").Scan(&one) == nil
}

// Node is the enrolled host an agent token identifies.
type Node struct {
	ID          string
	WorkspaceID string
}

// NodeByAgentTokenHash returns nil when no node holds that token.
func (p *Postgres) NodeByAgentTokenHash(ctx context.Context, hash string) (*Node, error) {
	var n Node
	err := p.pool.QueryRow(ctx,
		`SELECT id::text, workspace_id::text FROM `+schema+`.infra_nodes WHERE agent_token_hash = $1 LIMIT 1`, hash,
	).Scan(&n.ID, &n.WorkspaceID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &n, nil
}

type APIToken struct {
	WorkspaceID string
	Scopes      []string
	ExpiresAt   *time.Time
}

// APITokenByHash returns nil when the token is unknown or revoked.
func (p *Postgres) APITokenByHash(ctx context.Context, hash string) (*APIToken, error) {
	var t APIToken
	err := p.pool.QueryRow(ctx,
		`SELECT workspace_id::text, scopes, expires_at FROM `+schema+`.api_tokens WHERE token_hash = $1 AND revoked_at IS NULL LIMIT 1`, hash,
	).Scan(&t.WorkspaceID, &t.Scopes, &t.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// LimitsRow is a workspace's `workspace_limits` row; a nil column defers to the env default.
type LimitsRow struct {
	BytesPerDay        *int64
	RecordsPerSecond   *int64
	MetricSeriesPerDay *int64
	LogRetentionTier   *string
}

// WorkspaceLimits returns nil when the workspace has no row.
func (p *Postgres) WorkspaceLimits(ctx context.Context, workspaceID string) (*LimitsRow, error) {
	var r LimitsRow
	err := p.pool.QueryRow(ctx,
		`SELECT telemetry_bytes_per_day, telemetry_records_per_second::bigint, metric_series_per_day::bigint, log_retention_tier
		   FROM `+schema+`.workspace_limits WHERE workspace_id = $1::uuid LIMIT 1`, workspaceID,
	).Scan(&r.BytesPerDay, &r.RecordsPerSecond, &r.MetricSeriesPerDay, &r.LogRetentionTier)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

type DropRule struct {
	Metric string
	Label  string
}

func (p *Postgres) DropLabelRules(ctx context.Context, workspaceID string) ([]DropRule, error) {
	rows, err := p.pool.Query(ctx,
		`SELECT metric_pattern, label_key FROM `+schema+`.telemetry_drop_labels
		  WHERE workspace_id = $1::uuid ORDER BY metric_pattern ASC, label_key ASC`, workspaceID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (DropRule, error) {
		var r DropRule
		return r, row.Scan(&r.Metric, &r.Label)
	})
}

// TraceSamplePercent returns nil when the workspace has no sampling row (keep everything).
func (p *Postgres) TraceSamplePercent(ctx context.Context, workspaceID string) (*float64, error) {
	var percent float64
	err := p.pool.QueryRow(ctx,
		`SELECT trace_percent FROM `+schema+`.telemetry_sampling WHERE workspace_id = $1::uuid LIMIT 1`, workspaceID,
	).Scan(&percent)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &percent, nil
}

// ---- telemetry worker ----------------------------------------------------------------------

// NodeContainers returns each node's last heartbeat container list (raw jsonb). A node
// that does not exist is simply absent.
func (p *Postgres) NodeContainers(ctx context.Context, nodeIDs []string) (map[string][]byte, error) {
	rows, err := p.pool.Query(ctx, `SELECT id::text, containers::text FROM `+schema+`.infra_nodes WHERE id = ANY($1::uuid[])`, nodeIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]byte{}
	for rows.Next() {
		var id, containers string
		if err := rows.Scan(&id, &containers); err != nil {
			return nil, err
		}
		out[id] = []byte(containers)
	}
	return out, rows.Err()
}

// ApplicationSlugs maps a workspace's live application slugs to their ids.
func (p *Postgres) ApplicationSlugs(ctx context.Context, workspaceID string) (map[string]string, error) {
	rows, err := p.pool.Query(ctx,
		`SELECT id::text, slug FROM `+schema+`.applications WHERE workspace_id = $1::uuid AND archived_at IS NULL LIMIT 1000`, workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, slug string
		if err := rows.Scan(&id, &slug); err != nil {
			return nil, err
		}
		out[slug] = id
	}
	return out, rows.Err()
}

// DetectedService is the part of a `telemetry_services` row a discovery flush merges into.
type DetectedService struct {
	Name        string
	Environment string
	Signals     []byte // jsonb object: signal → last-seen ISO instant
	NodeIDs     []byte // jsonb array
}

func (p *Postgres) DetectedServices(ctx context.Context, workspaceID string, names []string) ([]DetectedService, error) {
	rows, err := p.pool.Query(ctx,
		`SELECT name, environment, signals::text, node_ids::text FROM `+schema+`.telemetry_services
		  WHERE workspace_id = $1::uuid AND name = ANY($2::text[])`, workspaceID, names)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (DetectedService, error) {
		var d DetectedService
		var signals, nodeIDs string
		err := row.Scan(&d.Name, &d.Environment, &signals, &nodeIDs)
		d.Signals, d.NodeIDs = []byte(signals), []byte(nodeIDs)
		return d, err
	})
}

func (p *Postgres) CountDetectedServices(ctx context.Context, workspaceID string) (int, error) {
	var n int
	err := p.pool.QueryRow(ctx, `SELECT count(*)::int FROM `+schema+`.telemetry_services WHERE workspace_id = $1::uuid`, workspaceID).Scan(&n)
	return n, err
}

// UpsertDetectedService writes one detected service. The identity is
// (workspace, name, environment); `first_seen_at` is only ever set by the insert.
func (p *Postgres) UpsertDetectedService(ctx context.Context, workspaceID, name, environment string, signals, nodeIDs []byte, lastSeenAt string) error {
	_, err := p.pool.Exec(ctx,
		`INSERT INTO `+schema+`.telemetry_services (id, workspace_id, name, environment, signals, node_ids, first_seen_at, last_seen_at)
		 VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6::jsonb, $7::timestamptz, $7::timestamptz)
		 ON CONFLICT (workspace_id, name, environment)
		 DO UPDATE SET signals = EXCLUDED.signals, node_ids = EXCLUDED.node_ids, last_seen_at = EXCLUDED.last_seen_at, updated_at = now()`,
		NewID(), workspaceID, name, environment, string(signals), string(nodeIDs), lastSeenAt)
	return err
}

// NewID is a UUID v7 — time-ordered, as `src/lib/ids.ts` mints them for every row.
func NewID() string {
	var b [16]byte
	ms := uint64(time.Now().UnixMilli())
	b[0], b[1], b[2], b[3], b[4], b[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
	_, _ = rand.Read(b[6:])
	b[6] = b[6]&0x0f | 0x70
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// IsPoolExhausted: Supavisor/PgBouncer refusing a connection because every client slot
// is taken. Postgres reports it as a generic XX000, so the marker is in the message.
func IsPoolExhausted(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "XX000" {
		return false
	}
	m := pgErr.Message
	return strings.Contains(m, "EMAXCONNSESSION") || strings.Contains(m, "max clients reached") || strings.Contains(m, "no more connections allowed")
}
