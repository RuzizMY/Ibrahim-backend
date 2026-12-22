// Command worker is the telemetry role of the worker — the Go port of what
// `src/worker.ts --role telemetry` runs: the `telemetry-ingest` consumer (the only writer
// into the telemetry data streams) and the service-discovery flush.
//
// Every other worker role stays in the Node process. The two can also share the
// `telemetry-ingest` queue: both drive it through BullMQ's own scripts, so running this
// beside a Node worker that still has its telemetry role is safe, and is the way to try it.
package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/bullmq"
	"ibrahim-ingest-go/internal/config"
	"ibrahim-ingest-go/internal/es"
	"ibrahim-ingest-go/internal/objstore"
	"ibrahim-ingest-go/internal/store"
	"ibrahim-ingest-go/internal/telemetry"
)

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
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: logLevel(cfg.LogLevel)})).With("name", "telemetry-worker")
	if err := run(cfg, log); err != nil {
		log.Error("worker failed", "err", err.Error())
		os.Exit(1)
	}
}

func run(cfg *config.Config, log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	db, err := store.Open(ctx, cfg)
	if err != nil {
		return err
	}
	defer db.Close()

	redisOpts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return err
	}
	redisOpts.ClientName = "ibrahim:telemetry-worker-go"
	// every idle slot holds a connection in a blocking wait
	redisOpts.PoolSize = cfg.WorkerConcurrency + 16
	rdb := redis.NewClient(redisOpts)
	defer rdb.Close()

	// QUEUE_REDIS_URL: the BullMQ worker reads the queue Redis; tail, discovery and the
	// realtime stream stay on REDIS_URL, where the Node side reads them
	qrdb := rdb
	if cfg.QueueRedisURL != cfg.RedisURL {
		queueOpts, err := redis.ParseURL(cfg.QueueRedisURL)
		if err != nil {
			return fmt.Errorf("QUEUE_REDIS_URL: %w", err)
		}
		queueOpts.ClientName = "ibrahim:telemetry-worker-go:queue"
		queueOpts.PoolSize = cfg.WorkerConcurrency + 16
		qrdb = redis.NewClient(queueOpts)
		defer qrdb.Close()
	}

	consumer := telemetry.NewConsumer(cfg, db, rdb, es.New(cfg.ESURL), log)
	// P1 DLQ: final failures and per-document rejects go to the platform bucket
	if objects, err := objstore.New(cfg); err != nil {
		return err
	} else if objects != nil {
		consumer.WithDLQ(objects)
	} else {
		log.Error("S3 is not configured — telemetry dead letters cannot be persisted (set S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY)")
	}
	worker := bullmq.NewWorker(qrdb, cfg.BullMQPrefix, telemetry.QueueName, consumer.Process, bullmq.WorkerOptions{
		// each job is one bulk request, so the limit here is ES's bulk queue, not ours, and
		// a shallow pool is how an ingest burst turns into a backlog instead of throughput
		Concurrency:     cfg.WorkerConcurrency,
		LockDuration:    time.Duration(cfg.LockDurationMs) * time.Millisecond,
		StalledInterval: time.Duration(cfg.StalledIntervalMs) * time.Millisecond,
		MaxStalledCount: 1,
		Logger:          log,
	})

	// own /healthz: liveness independent of the api service and of the Node worker
	var health *http.Server
	if cfg.WorkerHealthPort > 0 {
		listener, err := net.Listen("tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.WorkerHealthPort)))
		if err != nil {
			return err
		}
		health = &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/healthz" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			dbUp := db.Ping(r.Context())
			status, code := "ok", http.StatusOK
			if !dbUp {
				status, code = "degraded", http.StatusServiceUnavailable
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			_, _ = fmt.Fprintf(w, `{"status":%q,"role":"telemetry","db":%t}`, status, dbUp)
		})}
		go func() { _ = health.Serve(listener) }()
		log.Info("worker healthz up", "port", cfg.WorkerHealthPort)
	}

	log.Info("worker up", "role", "telemetry", "concurrency", cfg.WorkerConcurrency, "bullmq", bullmq.Version, "queuePrefix", cfg.BullMQPrefix)

	var running sync.WaitGroup
	running.Add(2)
	go func() { defer running.Done(); worker.Run(ctx, 30*time.Second) }()
	go func() { defer running.Done(); consumer.RunDiscovery(ctx) }()
	<-ctx.Done()
	log.Info("worker shutting down")
	running.Wait()
	if health != nil {
		_ = health.Close()
	}
	return nil
}
