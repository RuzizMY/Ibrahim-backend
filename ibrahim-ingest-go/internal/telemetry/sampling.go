package telemetry

import (
	"context"

	"ibrahim-ingest-go/internal/jsv"
)

// Trace sampling on the plane — the port of `src/modules/telemetry/sampling.ts`.
//
// Two senders, two answers:
//   - Direct OTLP (a workspace token, no node) is sampled HERE, probabilistically by
//     `hash(trace_id)`, so every ingest process — Node or Go — makes the same call for
//     every span of a trace and a kept trace arrives whole. A span with `status: error`
//     is always kept.
//   - Agent-shipped spans were already tail-sampled by the host's collector; sampling
//     them again would multiply the rates, so they are only stamped.
//
// `attributes.sample_rate` is the probability the span was kept, written only where it
// is KNOWN, so a count can be re-weighted on read (Σ 1/sample_rate) without guessing.

const (
	sampleRateKey = "sample_rate"
	// stamped by the agent's `attributes/ibrahim-sampling` processor
	agentPercentKey = "ibrahim.sampling.percent"
	agentSlowKey    = "ibrahim.sampling.slow_ms"
)

// traceHash: FNV-1a over the trace id, scaled to [0, 1). A hash rather than the id's own
// leading bytes: not every SDK generates random ids (X-Ray puts a timestamp first), and a
// time-shaped prefix would sample by clock instead of by chance.
func traceHash(traceID string) float64 {
	h := uint32(0x811c9dc5)
	// trace ids are lowercase hex by the time they get here, so bytes are UTF-16 units
	for i := 0; i < len(traceID); i++ {
		h ^= uint32(traceID[i])
		h *= 0x01000193
	}
	return float64(h) / 0x1_0000_0000
}

func traceKept(traceID string, percent float64) bool {
	switch {
	case percent >= 100:
		return true
	case percent <= 0:
		return false
	}
	return traceHash(traceID)*100 < percent
}

// sampleDirectTraces returns the spans to store; `sampled` counts what was left out on
// purpose (not "dropped").
func sampleDirectTraces(docs []*jsv.Map, percent float64) (kept []*jsv.Map, sampled int) {
	if percent >= 100 {
		return docs, 0
	}
	rate := percent / 100
	kept = make([]*jsv.Map, 0, len(docs))
	for _, doc := range docs {
		attributes := jsv.AsMap(doc.Get("attributes"))
		traceID, _ := doc.Get("trace_id").(string)
		if doc.Get("status") == "error" {
			attributes.Set(sampleRateKey, float64(1))
			kept = append(kept, doc)
		} else if traceKept(traceID, percent) {
			attributes.Set(sampleRateKey, rate)
			kept = append(kept, doc)
		}
	}
	return kept, len(docs) - len(kept)
}

// stampAgentSampleRate: an agent's collector keeps a trace if ANY policy matches and does
// not say which. A span that is itself an error, or itself at least `slow_ms` long, proves
// its trace matched an always-keep policy, so its rate is exactly 1. Every other span was
// kept at `percent` OR at 1 — unknowable from one span — so it gets no `sample_rate`
// rather than a wrong one.
func stampAgentSampleRate(docs []*jsv.Map) {
	for _, doc := range docs {
		attributes := jsv.AsMap(doc.Get("attributes"))
		percent := attributes.Get(agentPercentKey)
		if jsv.IsUndef(percent) || !jsv.IsFinite(jsv.ToNumber(percent)) {
			continue
		}
		slow := jsv.ToNumber(attributes.Get(agentSlowKey))
		duration, _ := doc.Get("durationMs").(float64)
		if doc.Get("status") == "error" || (slow > 0 && duration >= slow) {
			attributes.Set(sampleRateKey, float64(1))
		}
	}
}

// traceSamplePercent is the workspace's direct-OTLP keep percentage; ok is false when
// there is no row — keep everything.
func (s *Service) traceSamplePercent(ctx context.Context, workspaceID string) (percent float64, ok bool) {
	if hit, cached := s.sampleCache.get(workspaceID); cached {
		if hit == nil {
			return 0, false
		}
		return *hit, true
	}
	row, err := s.db.TraceSamplePercent(ctx, workspaceID)
	if err != nil {
		// keep everything: a sampling lookup failing must never turn into data loss
		s.log.Warn("sampling policy unavailable — keeping every span", "err", err.Error(), "workspaceId", workspaceID)
		return 0, false
	}
	s.sampleCache.set(workspaceID, row, s.cacheTTL())
	if row == nil {
		return 0, false
	}
	return *row, true
}
