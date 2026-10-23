package telemetry

import (
	"bytes"
	"compress/gzip"
	"io"
	"strings"
	"testing"
	"time"

	"ibrahim-ingest-go/internal/jsv"
)

func TestTokenCacheEvictAndNegative(t *testing.T) {
	c := newTokenCache(time.Minute, time.Minute, 2)
	c.set("a", &cachedTenant{WorkspaceID: "w1", NodeID: "n1"})
	c.set("b", &cachedTenant{WorkspaceID: "w2"})
	c.set("miss", nil)
	if _, ok := c.get("a"); ok {
		t.Fatal("LRU should have dropped the oldest entry")
	}
	if v, ok := c.get("miss"); !ok || v != nil {
		t.Fatal("negative entry should be cached as nil")
	}
	c.set("a", &cachedTenant{WorkspaceID: "w1", NodeID: "n1"})
	if n := c.evict(tokenRevocation{NodeID: "n1"}); n != 1 {
		t.Fatalf("evict by node: %d", n)
	}
	c.set("c", &cachedTenant{WorkspaceID: "w2"})
	if n := c.evict(tokenRevocation{WorkspaceID: "w2"}); n != 1 {
		t.Fatalf("evict by workspace: %d", n)
	}
}

func TestMemoryLimit(t *testing.T) {
	used, max := parseRedisMemory("# Memory\r\nused_memory:900\r\nused_memory_human:900B\r\nmaxmemory:1000\r\n")
	if used != 900 || max != 1000 {
		t.Fatalf("parse: %d %d", used, max)
	}
	if memoryLimit(1000, 0.8, 0) != 800 || memoryLimit(0, 0.8, 500) != 500 || memoryLimit(0, 0.8, 0) != 0 {
		t.Fatal("memoryLimit")
	}
}

func TestDLQEncoding(t *testing.T) {
	at := time.Date(2026, 10, 23, 1, 2, 3, 0, time.UTC)
	h := dlqHeader{Kind: "rejected", Signal: "logs", WorkspaceID: "ws/1", JobID: "42"}
	key := dlqKey("telemetry-dlq", h, at)
	if key != "telemetry-dlq/logs/2026-10-23/ws_1/42-"+"1792717323000"+"-rejected.ndjson.gz" {
		t.Fatalf("key %s", key)
	}
	doc := jsv.NewMap()
	doc.Set("message", "hi")
	body, err := encodeDLQ(h, []*jsv.Map{doc})
	if err != nil {
		t.Fatal(err)
	}
	zr, _ := gzip.NewReader(bytes.NewReader(body))
	out, _ := io.ReadAll(zr)
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], `"_dlq"`) || lines[1] != `{"message":"hi"}` {
		t.Fatalf("body %q", out)
	}
}
