package telemetry

import (
	"container/list"
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// P1 — ingest credential → tenant cache, the port of `src/modules/telemetry/token-cache.ts`.
// Keyed by the token's SHA-256, positive answers live TELEMETRY_TOKEN_CACHE_TTL_MS and
// misses TELEMETRY_TOKEN_CACHE_NEGATIVE_TTL_MS. Revocations arrive on the same Redis
// channel, as the same JSON, as the Node processes use; the whole cache is cleared on
// every (re)subscribe, because a dropped connection may have missed one.

// TokenRevokeChannel must match INGEST_TOKEN_REVOKE_CHANNEL in token-cache.ts.
const TokenRevokeChannel = "ibrahim:ingest-token-revoke"

type cachedTenant struct {
	WorkspaceID string
	NodeID      string
	ExpiresAt   *time.Time
	IngestScope bool
}

type tokenRevocation struct {
	Hash        string `json:"hash,omitempty"`
	NodeID      string `json:"nodeId,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
}

type tokenEntry struct {
	hash    string
	value   *cachedTenant // nil = a cached miss
	expires time.Time
}

type tokenCache struct {
	ttl, negTTL time.Duration
	max         int

	mu    sync.Mutex
	order *list.List // front = most recent
	m     map[string]*list.Element
}

func newTokenCache(ttl, negTTL time.Duration, max int) *tokenCache {
	return &tokenCache{ttl: ttl, negTTL: negTTL, max: max, order: list.New(), m: map[string]*list.Element{}}
}

// get: found=false means look it up; found=true with nil value is a cached miss.
func (c *tokenCache) get(hash string) (value *cachedTenant, found bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.m[hash]
	if !ok {
		return nil, false
	}
	entry := el.Value.(*tokenEntry)
	if !entry.expires.After(time.Now()) {
		c.order.Remove(el)
		delete(c.m, hash)
		return nil, false
	}
	c.order.MoveToFront(el)
	return entry.value, true
}

func (c *tokenCache) set(hash string, value *cachedTenant) {
	ttl := c.ttl
	if value == nil {
		ttl = c.negTTL
	}
	if ttl <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.m[hash]; ok {
		c.order.Remove(el)
	}
	c.m[hash] = c.order.PushFront(&tokenEntry{hash: hash, value: value, expires: time.Now().Add(ttl)})
	for c.order.Len() > c.max {
		last := c.order.Back()
		c.order.Remove(last)
		delete(c.m, last.Value.(*tokenEntry).hash)
	}
}

func (c *tokenCache) evict(msg tokenRevocation) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for hash, el := range c.m {
		v := el.Value.(*tokenEntry).value
		hit := (msg.Hash != "" && hash == msg.Hash) ||
			(v != nil && msg.NodeID != "" && v.NodeID == msg.NodeID) ||
			(v != nil && msg.WorkspaceID != "" && v.WorkspaceID == msg.WorkspaceID)
		if hit {
			c.order.Remove(el)
			delete(c.m, hash)
			n++
		}
	}
	return n
}

func (c *tokenCache) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.order.Init()
	c.m = map[string]*list.Element{}
}

// RunTokenRevocations listens for revocations until ctx is cancelled. go-redis
// reconnects and re-subscribes by itself; every subscription confirmation (the first and
// each one after a reconnect) clears the cache, and so does any receive error.
func (s *Service) RunTokenRevocations(ctx context.Context) {
	if s.tokens == nil {
		return
	}
	ps := s.rdb.Subscribe(ctx, TokenRevokeChannel)
	defer ps.Close()
	for ctx.Err() == nil {
		msg, err := ps.Receive(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			s.tokens.clear()
			s.log.Warn("ingest token revocation subscriber error — cache cleared", "err", err.Error())
			sleepCtx(ctx, time.Second)
			continue
		}
		switch m := msg.(type) {
		case *redis.Subscription:
			if m.Kind == "subscribe" {
				s.tokens.clear()
			}
		case *redis.Message:
			var rev tokenRevocation
			if json.Unmarshal([]byte(m.Payload), &rev) == nil && (rev.Hash != "" || rev.NodeID != "" || rev.WorkspaceID != "") {
				s.tokens.evict(rev)
			}
		}
	}
}

func sleepCtx(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
