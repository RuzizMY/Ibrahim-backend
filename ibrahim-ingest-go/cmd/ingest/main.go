// Command ingest is the telemetry ingest entrypoint — the Go port of `src/ingest.ts`.
//
// Same queue, same Postgres, same Redis keys, same HTTP and gRPC surface as the Node
// process it replaces; a *separate process* either way. That is the whole point of
// ingest being its own entrypoint: a telemetry flood costs this process and nothing
// else, and ingest scales independently because it already is independent.
//
// It produces jobs for the `telemetry-ingest` BullMQ queue. The Node worker
// (`src/worker.ts --role telemetry`) is still what writes them to Elasticsearch.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/bullmq"
	"ibrahim-ingest-go/internal/config"
	"ibrahim-ingest-go/internal/events"
	"ibrahim-ingest-go/internal/grpcapi"
	"ibrahim-ingest-go/internal/httpapi"
	"ibrahim-ingest-go/internal/store"
	"ibrahim-ingest-go/internal/telemetry"
)

// pino's level names → slog. `silent` is past anything this process logs.
func logLevel(name string) slog.Level {
	switch strings.ToLower(name) {
	case "trace", "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error", "fatal":
		return slog.LevelError
	case "silent":
		return slog.Level(100)
	}
	return slog.LevelInfo
}

func main() {
	config.LoadDotEnv()
	cfg, err := config.Load()
	if err != nil {
		slog.New(slog.NewJSONHandler(os.Stderr, nil)).Error(err.Error())
		os.Exit(1)
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: logLevel(cfg.LogLevel)})).With("name", "ingest")
	if err := run(cfg, log); err != nil {
		log.Error("ingest failed", "err", err.Error())
		os.Exit(1)
	}
}

func run(cfg *config.Config, log *slog.Logger) error {
	ctx := context.Background()

	db, err := store.Open(ctx, cfg)
	if err != nil {
		return err
	}
	defer db.Close()

	redisOpts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return err
	}
	redisOpts.ClientName = "ibrahim:ingest-go"
	rdb := redis.NewClient(redisOpts)
	defer rdb.Close()

	// QUEUE_REDIS_URL: the telemetry queue (and the memory it is shed on) may live on its own
	// Redis; the same URL reuses the one client
	qrdb := rdb
	if cfg.QueueRedisURL != cfg.RedisURL {
		queueOpts, err := redis.ParseURL(cfg.QueueRedisURL)
		if err != nil {
			return fmt.Errorf("QUEUE_REDIS_URL: %w", err)
		}
		queueOpts.ClientName = "ibrahim:ingest-go:queue"
		qrdb = redis.NewClient(queueOpts)
		defer qrdb.Close()
	}

	svc := telemetry.NewService(cfg, db, rdb, qrdb, log, events.NewEmitter(cfg.ESURL, log).Emit)
	prepareCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	if err := svc.Prepare(prepareCtx); err != nil {
		// not fatal: ingest must come up through a Redis blip, and the first enqueue
		// sends the script source itself
		log.Warn("could not preload the queue script", "err", err.Error())
	}
	cancel()

	// P1: token cache revocations pushed over Redis pub/sub
	revokeCtx, stopRevocations := context.WithCancel(ctx)
	defer stopRevocations()
	go svc.RunTokenRevocations(revokeCtx)

	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.IngestPort))
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           httpapi.New(cfg, svc, db, log),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       72 * time.Second,
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	log.Info("ibrahim ingest listening on "+listener.Addr().String(), "bullmq", bullmq.Version, "queuePrefix", cfg.BullMQPrefix)

	var otlpGRPC *grpcapi.Server
	if cfg.IngestGRPCEnabled {
		if otlpGRPC, err = grpcapi.Start(cfg, svc, log); err != nil {
			_ = server.Close()
			return err
		}
		log.Info("ibrahim otlp/grpc listening on " + net.JoinHostPort(cfg.Host, strconv.Itoa(otlpGRPC.Port)))
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	select {
	case sig := <-stop:
		log.Info("ingest shutting down", "signal", sig.String())
	case err := <-serveErr:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	}

	if otlpGRPC != nil {
		otlpGRPC.Close()
	}
	shutdownCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		_ = server.Close()
	}
	return nil
}
