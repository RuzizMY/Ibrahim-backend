package bullmq

import (
	"testing"

	"ibrahim-ingest-go/internal/jsv"
)

func TestCappedExponential(t *testing.T) {
	backoff := jsv.NewMap()
	backoff.Set("type", CappedExponential)
	backoff.Set("delay", float64(2000))
	backoff.Set("maxDelay", float64(60000))
	opts := jsv.NewMap()
	opts.Set("attempts", float64(200))
	opts.Set("backoff", backoff)
	for _, tc := range []struct {
		made     int
		min, max int64
	}{{0, 1600, 2000}, {3, 12800, 16000}, {50, 48000, 60000}} {
		job := &ActiveJob{Opts: opts, AttemptsMade: tc.made}
		retry, delay := retryDelay(job)
		if !retry || delay < tc.min || delay > tc.max {
			t.Fatalf("attempt %d: retry=%v delay=%d", tc.made, retry, delay)
		}
	}
	if (&ActiveJob{Opts: opts, AttemptsMade: 199}).IsFinalAttempt() != true {
		t.Fatal("199 made of 200 should be final")
	}
}
