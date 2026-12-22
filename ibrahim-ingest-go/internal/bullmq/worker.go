package bullmq

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	mrand "math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"ibrahim-ingest-go/internal/jsv"
)

// A consumer for a BullMQ queue — what `new Worker(name, processor, { concurrency })`
// is on the Node side, for the features the telemetry queue uses: standard jobs,
// attempts with backoff, removeOnComplete / removeOnFail, lock renewal and stalled-job
// recovery. Not implemented, and refused where it would matter: rate limiters, parent /
// child flows, job schedulers (repeatable jobs), sandboxed processors.
//
// Like the producer it runs BullMQ's own Lua scripts, copied verbatim from the installed
// package, so a Node worker and this one can consume the same queue side by side: every
// state transition either of them makes is made by the same script.

//go:embed moveToActive.lua
var moveToActiveLua string

//go:embed moveToFinished.lua
var moveToFinishedLua string

//go:embed moveToDelayed.lua
var moveToDelayedLua string

//go:embed extendLocks.lua
var extendLocksLua string

//go:embed moveStalledJobsToWait.lua
var moveStalledJobsToWaitLua string

var (
	moveToActiveScript          = redis.NewScript(moveToActiveLua)
	moveToFinishedScript        = redis.NewScript(moveToFinishedLua)
	moveToDelayedScript         = redis.NewScript(moveToDelayedLua)
	extendLocksScript           = redis.NewScript(extendLocksLua)
	moveStalledJobsToWaitScript = redis.NewScript(moveStalledJobsToWaitLua)
)

// ActiveJob is a job this worker holds the lock for.
type ActiveJob struct {
	ID   string
	Name string
	// the JSON document the producer stored — `job.data`
	Data []byte
	// `job.opts` as stored (attempts, backoff, removeOnComplete, removeOnFail, …)
	Opts *jsv.Map
	// finished attempts before this one
	AttemptsMade int

	token      string
	stacktrace []any
}

// Processor handles one job. The returned bytes are the job's JSON return value; an
// error fails the attempt, and BullMQ's retry rules (attempts + backoff on the job)
// decide whether it runs again.
type Processor func(ctx context.Context, job *ActiveJob) (returnValue []byte, err error)

type WorkerOptions struct {
	// jobs processed at once (BullMQ default 1)
	Concurrency int
	// how long a lock lives without renewal; renewed at half of it
	LockDuration time.Duration
	// how often unlocked active jobs are swept back to wait
	StalledInterval time.Duration
	// how many times a job may stall before it is failed
	MaxStalledCount int
	// longest idle block on the marker before polling again
	DrainDelay time.Duration
	Logger     *slog.Logger
}

// Worker consumes one queue.
type Worker struct {
	rdb    redis.UniversalClient
	prefix string // "bull:<name>:"
	name   string
	proc   Processor
	opts   WorkerOptions
	log    *slog.Logger

	id      string
	tokenNo atomic.Uint64

	mu      sync.Mutex
	tracked map[string]*trackedJob
}

type trackedJob struct {
	token string
	// when the lock was last taken or renewed
	at time.Time
}

// NewWorker binds a consumer. The defaults are BullMQ's own.
func NewWorker(rdb redis.UniversalClient, prefix, name string, proc Processor, opts WorkerOptions) *Worker {
	if opts.Concurrency <= 0 {
		opts.Concurrency = 1
	}
	if opts.LockDuration <= 0 {
		opts.LockDuration = 30 * time.Second
	}
	if opts.StalledInterval <= 0 {
		opts.StalledInterval = 30 * time.Second
	}
	if opts.MaxStalledCount < 0 {
		opts.MaxStalledCount = 1
	}
	if opts.DrainDelay <= 0 {
		opts.DrainDelay = 5 * time.Second
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	return &Worker{
		rdb:     rdb,
		prefix:  prefix + ":" + name + ":",
		name:    name,
		proc:    proc,
		opts:    opts,
		log:     opts.Logger.With("queue", name),
		id:      newUUID(),
		tracked: map[string]*trackedJob{},
	}
}

func (w *Worker) key(suffix string) string { return w.prefix + suffix }

// Run consumes until ctx is cancelled, then waits for the jobs in hand to finish. A job
// that outlives the grace period is abandoned with its lock; the lock expires and the
// stalled check of any live worker puts the job back in the queue.
func (w *Worker) Run(ctx context.Context, grace time.Duration) {
	// jobs in hand must be able to reach Redis after ctx is cancelled
	jobCtx, cancelJobs := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelJobs()
	background, stopBackground := context.WithCancel(jobCtx)

	var helpers sync.WaitGroup
	helpers.Add(2)
	go func() { defer helpers.Done(); w.renewLocks(background) }()
	go func() { defer helpers.Done(); w.checkStalled(background) }()

	var slots sync.WaitGroup
	for i := 0; i < w.opts.Concurrency; i++ {
		slots.Add(1)
		go func() { defer slots.Done(); w.slot(ctx, jobCtx) }()
	}

	<-ctx.Done()
	done := make(chan struct{})
	go func() { slots.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(grace):
		w.log.Warn("worker closing with jobs still running — they will be recovered as stalled", "active", w.activeCount())
		cancelJobs()
		<-done
	}
	stopBackground()
	helpers.Wait()
}

func (w *Worker) activeCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.tracked)
}

// slot is one unit of concurrency: fetch, process, settle, repeat.
func (w *Worker) slot(ctx, jobCtx context.Context) {
	var blockUntil int64 // epoch millis of the next delayed job, when known
	for ctx.Err() == nil {
		job, delayUntil, err := w.moveToActive(ctx)
		if err != nil {
			if ctx.Err() == nil {
				w.log.Error("could not fetch the next job", "err", err.Error())
				sleep(ctx, time.Second)
			}
			continue
		}
		if job != nil {
			w.run(jobCtx, job)
			blockUntil = 0
			continue
		}
		if delayUntil > 0 {
			blockUntil = delayUntil
		}
		blockUntil = w.waitForJob(ctx, blockUntil)
	}
}

// waitForJob blocks on the marker until a producer signals a job, the next delayed job
// is due, or the drain delay passes. Markers only wake workers up — the job itself is
// always taken by moveToActive. Returns the next known delayed timestamp.
func (w *Worker) waitForJob(ctx context.Context, blockUntil int64) int64 {
	timeout := w.opts.DrainDelay
	if blockUntil > 0 {
		wait := time.Until(time.UnixMilli(blockUntil))
		if wait <= 0 {
			return 0
		}
		// capped so a reconnect or a clock change is never slept through for long
		timeout = min(wait, 10*time.Second)
	}
	res, err := w.rdb.BZPopMin(ctx, timeout, w.key("marker")).Result()
	if err != nil {
		if !errors.Is(err, redis.Nil) && ctx.Err() == nil {
			w.log.Warn("blocking wait failed", "err", err.Error())
			sleep(ctx, time.Second)
		}
		return 0
	}
	// the score of a delay marker is when the next delayed job is due; a plain "job
	// added" marker scores 0
	due := int64(res.Score)
	if due <= time.Now().UnixMilli() {
		return 0
	}
	if blockUntil > 0 && due > blockUntil {
		due = blockUntil
	}
	sleep(ctx, min(time.Until(time.UnixMilli(due)), 10*time.Second))
	return 0
}

func sleep(ctx context.Context, d time.Duration) {
	if d <= 0 {
		return
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

// moveToActive takes the next job (promoting due delayed jobs on the way), locks it with
// a fresh token and returns its stored fields.
func (w *Worker) moveToActive(ctx context.Context) (job *ActiveJob, delayUntil int64, err error) {
	token := w.id + ":" + strconv.FormatUint(w.tokenNo.Add(1), 10)
	opts := packMap(
		"token", token,
		"lockDuration", w.opts.LockDuration.Milliseconds(),
		"limiter", nil,
		"name", nil,
	)
	res, err := moveToActiveScript.Run(ctx, w.rdb,
		[]string{
			w.key("wait"), w.key("active"), w.key("prioritized"), w.key("events"), w.key("stalled"),
			w.key("limiter"), w.key("delayed"), w.key("paused"), w.key("meta"), w.key("pc"), w.key("marker"),
		},
		w.prefix, time.Now().UnixMilli(), opts,
	).Slice()
	if err != nil {
		return nil, 0, err
	}
	// {jobFields | 0, jobId | 0, rateLimitDelay, delayUntil}
	if len(res) < 4 {
		return nil, 0, fmt.Errorf("moveToActive: unexpected reply %v", res)
	}
	delayUntil, _ = res[3].(int64)
	fields, ok := res[0].([]any)
	if !ok {
		return nil, delayUntil, nil
	}
	id := fmt.Sprint(res[1])
	job = &ActiveJob{ID: id, token: token, Opts: jsv.NewMap()}
	for i := 0; i+1 < len(fields); i += 2 {
		field, _ := fields[i].(string)
		value, _ := fields[i+1].(string)
		switch field {
		case "name":
			job.Name = value
		case "data":
			job.Data = []byte(value)
		case "opts":
			if parsed, err := jsv.Parse([]byte(value)); err == nil {
				if m := jsv.AsMap(parsed); m != nil {
					job.Opts = m
				}
			}
		case "atm":
			job.AttemptsMade, _ = strconv.Atoi(value)
		case "stacktrace":
			if parsed, err := jsv.Parse([]byte(value)); err == nil {
				job.stacktrace = jsv.AsArray(parsed)
			}
		}
	}
	w.mu.Lock()
	w.tracked[id] = &trackedJob{token: token, at: time.Now()}
	w.mu.Unlock()
	return job, 0, nil
}

func (w *Worker) untrack(id string) {
	w.mu.Lock()
	delete(w.tracked, id)
	w.mu.Unlock()
}

// run processes one job and settles it. A panic in the processor is a failed attempt,
// not a dead worker.
func (w *Worker) run(ctx context.Context, job *ActiveJob) {
	defer w.untrack(job.ID)
	returnValue, err := w.process(ctx, job)

	settle := func() error {
		if err != nil {
			return w.fail(ctx, job, err)
		}
		return w.complete(ctx, job, returnValue)
	}
	// Settling needs Redis. Through an outage it is retried for as long as the lock can
	// still be ours; past that the stalled check has the job and settling would be refused.
	deadline := time.Now().Add(w.opts.LockDuration)
	for attempt := 0; ; attempt++ {
		settleErr := settle()
		if settleErr == nil {
			return
		}
		var refused *scriptError
		if errors.As(settleErr, &refused) || time.Now().After(deadline) || ctx.Err() != nil {
			w.log.Error("could not settle job", "jobId", job.ID, "err", settleErr.Error())
			return
		}
		sleep(ctx, time.Duration(min(attempt+1, 5))*time.Second)
	}
}

func (w *Worker) process(ctx context.Context, job *ActiveJob) (returnValue []byte, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	return w.proc(ctx, job)
}

// scriptError is a negative reply from a BullMQ script: the transition was refused.
type scriptError struct {
	command string
	code    int64
}

func (e *scriptError) Error() string {
	reason := map[int64]string{
		-1: "missing key for job", -2: "missing lock for job", -3: "job is not in the active state",
		-4: "job has pending children", -6: "lock mismatch for job", -9: "job has failed children",
	}[e.code]
	if reason == "" {
		reason = "unknown code"
	}
	return fmt.Sprintf("%s: %s (%d)", e.command, reason, e.code)
}

func scriptResult(command string, res any, err error) error {
	if err != nil && !errors.Is(err, redis.Nil) {
		return err
	}
	if code, ok := res.(int64); ok && code < 0 {
		return &scriptError{command: command, code: code}
	}
	return nil
}

func (w *Worker) finishKeys(target, jobID string) []string {
	return []string{
		w.key("wait"), w.key("active"), w.key("prioritized"), w.key("events"), w.key("stalled"),
		w.key("limiter"), w.key("delayed"), w.key("paused"), w.key("meta"), w.key("pc"),
		w.key(target), w.key(jobID), w.key("metrics:" + target), w.key("marker"),
	}
}

// keepJobs is `Scripts.getKeepJobs`: how a job's removeOnComplete / removeOnFail option
// reads as a retention rule.
func keepJobs(option any) any {
	switch v := option.(type) {
	case *jsv.Map:
		return v
	case float64:
		return packable{"count", v}
	case bool:
		if v {
			return packable{"count", 0}
		}
	}
	return packable{"count", -1}
}

func (w *Worker) finishOpts(job *ActiveJob, keep any) []byte {
	attempts := job.Opts.Get("attempts")
	if jsv.IsUndef(attempts) {
		attempts = nil
	}
	return packMap(
		"token", job.token,
		"name", nil,
		"keepJobs", keep,
		"limiter", nil,
		"lockDuration", w.opts.LockDuration.Milliseconds(),
		"attempts", attempts,
		"maxMetricsSize", "",
		"fpof", jsv.Truthy(job.Opts.Get("failParentOnFailure")),
		"cpof", jsv.Truthy(job.Opts.Get("continueParentOnFailure")),
		"idof", jsv.Truthy(job.Opts.Get("ignoreDependencyOnFailure")),
		"rdof", jsv.Truthy(job.Opts.Get("removeDependencyOnFailure")),
	)
}

func (w *Worker) complete(ctx context.Context, job *ActiveJob, returnValue []byte) error {
	if len(returnValue) == 0 {
		returnValue = []byte("null")
	}
	res, err := moveToFinishedScript.Run(ctx, w.rdb, w.finishKeys("completed", job.ID),
		job.ID, time.Now().UnixMilli(), "returnvalue", returnValue, "completed",
		0, // fetch next: the slot loop calls moveToActive itself
		w.prefix, w.finishOpts(job, keepJobs(job.Opts.Get("removeOnComplete"))), "",
	).Result()
	return scriptResult("moveToFinished", res, err)
}

// CappedExponential is the telemetry queue's custom backoff type (Node registers it as the
// worker's backoffStrategy). Shared by name so either worker retries either producer's jobs.
const CappedExponential = "cappedExponential"

// IsFinalAttempt reports whether a failure now would exhaust the job's attempts.
func (j *ActiveJob) IsFinalAttempt() bool {
	attempts := jsv.ToNumber(j.Opts.Get("attempts"))
	return !(float64(j.AttemptsMade+1) < attempts)
}

// retryDelay is `Job.shouldRetryJob` with BullMQ's built-in backoff strategies.
func retryDelay(job *ActiveJob) (retry bool, delay int64) {
	attempts := jsv.ToNumber(job.Opts.Get("attempts"))
	if !(float64(job.AttemptsMade+1) < attempts) {
		return false, 0
	}
	backoff := job.Opts.Get("backoff")
	base, kind, maxDelay := 0.0, "fixed", 0.0
	switch b := backoff.(type) {
	case float64:
		base = b
	case *jsv.Map:
		base = jsv.ToNumber(b.Get("delay"))
		kind, _ = b.Get("type").(string)
		maxDelay = jsv.ToNumber(b.Get("maxDelay"))
	default:
		return true, 0
	}
	if !jsv.IsFinite(base) || base < 0 {
		base = 0
	}
	switch kind {
	case "exponential":
		base = math.Pow(2, float64(job.AttemptsMade)) * base
	case CappedExponential:
		// the telemetry queue's custom type — `telemetryBackoffStrategy` in
		// src/modules/telemetry/queue.ts: exponential, capped, 80–100% jitter
		base = math.Pow(2, float64(job.AttemptsMade)) * base
		if jsv.IsFinite(maxDelay) && maxDelay > 0 && base > maxDelay {
			base = maxDelay
		}
		base *= 0.8 + 0.2*mrand.Float64()
	}
	return true, int64(jsv.Round(base))
}

func (w *Worker) fail(ctx context.Context, job *ActiveJob, cause error) error {
	reason := cause.Error()
	// Node stores the JS stack of each failed attempt; the closest thing here is the message
	stack, _ := jsv.Stringify(append(job.stacktrace, "Error: "+reason))
	fields := packArray("failedReason", reason, "stacktrace", stack)
	now := time.Now().UnixMilli()

	if retry, delay := retryDelay(job); retry {
		// delay 0 is "retry immediately"; moveToDelayed with a zero delay does exactly that
		// on the next promotion pass, without a second script to keep in step
		res, err := moveToDelayedScript.Run(ctx, w.rdb,
			[]string{
				w.key("marker"), w.key("active"), w.key("prioritized"), w.key("delayed"), w.key(job.ID),
				w.key("events"), w.key("meta"), w.key("stalled"), w.key("wait"), w.key("limiter"),
				w.key("paused"), w.key("pc"),
			},
			w.prefix, now, job.ID, job.token, delay, "0", fields, 0, "",
		).Result()
		return scriptResult("moveToDelayed", res, err)
	}

	res, err := moveToFinishedScript.Run(ctx, w.rdb, w.finishKeys("failed", job.ID),
		job.ID, now, "failedReason", reason, "failed", 0,
		w.prefix, w.finishOpts(job, keepJobs(job.Opts.Get("removeOnFail"))), fields,
	).Result()
	return scriptResult("moveToFinished", res, err)
}

// renewLocks extends the lock of every job in hand at half the lock duration, so a job
// that runs longer than one lock is not taken for stalled.
func (w *Worker) renewLocks(ctx context.Context) {
	renewEvery := w.opts.LockDuration / 2
	ticker := time.NewTicker(renewEvery / 2)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		now := time.Now()
		var ids, tokens []any
		w.mu.Lock()
		for id, job := range w.tracked {
			if job.at.Add(renewEvery / 2).Before(now) {
				job.at = now
				ids = append(ids, id)
				tokens = append(tokens, job.token)
			}
		}
		w.mu.Unlock()
		if len(ids) == 0 {
			continue
		}
		failed, err := extendLocksScript.Run(ctx, w.rdb, []string{w.key("stalled")},
			w.prefix, packArray(tokens...), packArray(ids...), w.opts.LockDuration.Milliseconds(),
		).Slice()
		if err != nil {
			if ctx.Err() == nil {
				w.log.Error("could not renew job locks", "err", err.Error())
			}
			continue
		}
		for _, id := range failed {
			w.log.Error("could not renew lock for job", "jobId", fmt.Sprint(id))
		}
	}
}

// checkStalled sweeps active jobs whose lock expired — their worker died — back to wait.
// Every worker on the queue runs it; the script lets one through per interval.
func (w *Worker) checkStalled(ctx context.Context) {
	for {
		stalled, err := moveStalledJobsToWaitScript.Run(ctx, w.rdb,
			[]string{
				w.key("stalled"), w.key("wait"), w.key("active"), w.key("stalled-check"), w.key("meta"),
				w.key("paused"), w.key("marker"), w.key("events"), w.key("repeat"),
			},
			w.opts.MaxStalledCount, w.prefix, time.Now().UnixMilli(), w.opts.StalledInterval.Milliseconds(),
		).Slice()
		if err != nil && ctx.Err() == nil && !errors.Is(err, redis.Nil) {
			w.log.Error("stalled check failed", "err", err.Error())
		}
		for _, id := range stalled {
			w.log.Warn("job stalled — moved back to wait", "jobId", fmt.Sprint(id))
		}
		sleep(ctx, w.opts.StalledInterval)
		if ctx.Err() != nil {
			return
		}
	}
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return strings.Join([]string{h[:8], h[8:12], h[12:16], h[16:20], h[20:]}, "-")
}
