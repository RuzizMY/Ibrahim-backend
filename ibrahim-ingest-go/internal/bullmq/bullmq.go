// Package bullmq is a producer for a BullMQ queue: it adds jobs the Node workers
// (`src/worker.ts`) consume, and reads the queue depth. Nothing else — no worker, no
// scheduler, no events.
//
// There is no official Go client, so this speaks BullMQ's Redis protocol directly:
// `addStandardJob.lua` is the script BullMQ itself runs, copied verbatim from the
// installed package (bullmq 5.79.2, `dist/cjs/scripts/addStandardJob-9.js`, MIT), and
// the arguments are packed exactly as `Scripts.addJob` packs them.
//
// That script is the contract. When `bullmq` is upgraded in package.json, re-extract it
// (README, "Upgrading BullMQ") and re-run the e2e check, or a newer worker may meet
// jobs written in an older layout.
package bullmq

import (
	"context"
	_ "embed"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

//go:embed addStandardJob.lua
var addStandardJobLua string

// Version is the BullMQ release the embedded script was taken from.
const Version = "5.79.2"

type Queue struct {
	rdb    redis.UniversalClient
	prefix string // "bull:<name>:"
	script *redis.Script
}

// New binds a queue. prefix is BullMQ's key prefix (`bull` unless a Queue was created with one).
func New(rdb redis.UniversalClient, prefix, name string) *Queue {
	return &Queue{rdb: rdb, prefix: prefix + ":" + name + ":", script: redis.NewScript(addStandardJobLua)}
}

func (q *Queue) key(suffix string) string { return q.prefix + suffix }

// Load caches the script in Redis so AddBulk can pipeline EVALSHA.
func (q *Queue) Load(ctx context.Context) error {
	return q.script.Load(ctx, q.rdb).Err()
}

// Job is one job to add. Data is the JSON document a worker reads back as `job.data`.
type Job struct {
	Name string
	Data []byte
	Opts Opts
}

// Opts is the subset of BullMQ JobsOptions the ingest path sets.
type Opts struct {
	Attempts         int
	BackoffType      string
	BackoffDelayMs   int
	RemoveOnComplete bool
	// keep failed jobs for at most this long / this many
	RemoveOnFailAge   int
	RemoveOnFailCount int
}

// AddBulk is `queue.addBulk(jobs)`: one pipeline, one script call per job, ids
// assigned by Redis. It fails on the first job Redis refused, as BullMQ does.
func (q *Queue) AddBulk(ctx context.Context, jobs []Job) error {
	if len(jobs) == 0 {
		return nil
	}
	keys := []string{
		q.key("wait"), q.key("paused"), q.key("meta"), q.key("id"), q.key("completed"),
		q.key("delayed"), q.key("active"), q.key("events"), q.key("marker"),
	}
	timestamp := float64(time.Now().UnixMilli())
	argv := make([][]any, len(jobs))
	for i, job := range jobs {
		argv[i] = []any{packArgs(q.prefix, job.Name, timestamp), job.Data, packOpts(job.Opts)}
	}

	pipe := q.rdb.Pipeline()
	cmds := make([]*redis.Cmd, len(jobs))
	for i := range jobs {
		cmds[i] = pipe.EvalSha(ctx, q.script.Hash(), keys, argv[i]...)
	}
	// per-command errors are read below; Exec's own error is the first of them
	_, _ = pipe.Exec(ctx)

	for i, cmd := range cmds {
		err := cmd.Err()
		// Redis restarted or was flushed since Load: only the script is gone, so this job
		// was not added — run it again with the source
		if err != nil && strings.HasPrefix(err.Error(), "NOSCRIPT") {
			cmd = q.script.Eval(ctx, q.rdb, keys, argv[i]...)
			err = cmd.Err()
		}
		if err != nil {
			return fmt.Errorf("bullmq: add job to %s: %w", q.prefix, err)
		}
		// a job id on success, a negative code where the script refused the job
		if code, isCode := cmd.Val().(int64); isCode && code < 0 {
			return fmt.Errorf("bullmq: add job to %s: script returned %d", q.prefix, code)
		}
	}
	return nil
}

// Depth is `getWaitingCount() + getDelayedCount()`. BullMQ counts a paused queue's
// jobs as waiting, so both lists are read.
func (q *Queue) Depth(ctx context.Context) (int64, error) {
	pipe := q.rdb.Pipeline()
	wait := pipe.LLen(ctx, q.key("wait"))
	paused := pipe.LLen(ctx, q.key("paused"))
	delayed := pipe.ZCard(ctx, q.key("delayed"))
	if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, redis.Nil) {
		return 0, err
	}
	return wait.Val() + paused.Val() + delayed.Val(), nil
}

// ---- msgpack -------------------------------------------------------------------------------
//
// The script reads ARGV[1] and ARGV[3] with cmsgpack. Only the handful of shapes below
// are ever sent, so they are encoded by hand rather than through a dependency.

// packArgs is the 9-element array `Scripts.addJob` builds: key prefix, custom id (blank —
// Redis assigns one), name, timestamp, then parentKey, parentDependenciesKey, parent,
// repeatJobKey and deduplicationKey, all absent.
func packArgs(prefix, name string, timestamp float64) []byte {
	b := []byte{0x99}
	b = packString(b, prefix)
	b = packString(b, "")
	b = packString(b, name)
	b = append(b, 0xcb)
	b = binary.BigEndian.AppendUint64(b, math.Float64bits(timestamp))
	return append(b, 0xc0, 0xc0, 0xc0, 0xc0, 0xc0)
}

func packOpts(o Opts) []byte {
	b := []byte{0x84}
	b = packUint(packString(b, "attempts"), o.Attempts)
	b = append(packString(b, "removeOnComplete"), packBool(o.RemoveOnComplete))
	b = append(packString(b, "removeOnFail"), 0x82)
	b = packUint(packString(b, "age"), o.RemoveOnFailAge)
	b = packUint(packString(b, "count"), o.RemoveOnFailCount)
	b = append(packString(b, "backoff"), 0x82)
	b = packString(packString(b, "type"), o.BackoffType)
	b = packUint(packString(b, "delay"), o.BackoffDelayMs)
	return b
}

func packBool(v bool) byte {
	if v {
		return 0xc3
	}
	return 0xc2
}

func packString(b []byte, s string) []byte {
	switch n := len(s); {
	case n < 32:
		b = append(b, 0xa0|byte(n))
	case n < 256:
		b = append(b, 0xd9, byte(n))
	default:
		b = append(b, 0xda)
		b = binary.BigEndian.AppendUint16(b, uint16(n))
	}
	return append(b, s...)
}

func packUint(b []byte, v int) []byte {
	switch {
	case v < 0:
		v = 0
		fallthrough
	case v < 128:
		return append(b, byte(v))
	case v < 1<<16:
		return binary.BigEndian.AppendUint16(append(b, 0xcd), uint16(v))
	}
	return binary.BigEndian.AppendUint32(append(b, 0xce), uint32(v))
}
