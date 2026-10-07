// Package store is the ingest process's view of Postgres: five read-only lookups.
// The schema belongs to the TypeScript service (`src/db/schema`, drizzle migrations);
// nothing here writes, and nothing here migrates.
package store

import (
	"context"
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
