package telemetry

import (
	"context"
	"sync"
	"time"

	"ibrahim-ingest-go/internal/jsv"
)

// Enrichment that needs the database — the port of `src/modules/telemetry/enrich.ts`.
//
// It runs in the QUEUE WORKER, never in the HTTP ingest path: a database read per
// request is exactly what the queue exists to keep out of the door. Both lookups are
// cached per process for a minute, both mutate documents in place, and neither can fail
// a batch: an unreachable database costs a facet, not a document.

const (
	enrichTTL = 60 * time.Second
	// nodes remembered at once; a fleet larger than this simply re-reads more often
	maxCachedNodes = 500
	// workspaces cached at once, same reasoning
	maxCachedWorkspaces = 200
)

type containerInfo struct{ name, image string }

type nodeEntry struct {
	at   time.Time
	byID map[string]containerInfo
}

type appEntry struct {
	at     time.Time
	bySlug map[string]string
}

type enricher struct {
	db ConsumerDB

	mu    sync.Mutex
	nodes map[string]nodeEntry
	apps  map[string]appEntry
}

// indexContainers: the agent stores 12-char ids; a log path carries the full 64. Index both.
func indexContainers(raw []byte) map[string]containerInfo {
	byID := map[string]containerInfo{}
	parsed, err := jsv.Parse(raw)
	if err != nil {
		return byID
	}
	for _, item := range jsv.AsArray(parsed) {
		entry := jsv.AsMap(item)
		id, _ := entry.Get("id").(string)
		if id == "" {
			continue
		}
		var info containerInfo
		info.name, _ = entry.Get("name").(string)
		info.image, _ = entry.Get("image").(string)
		if info.name == "" && info.image == "" {
			continue
		}
		byID[id] = info
		byID[jsv.SliceUTF16(id, 12)] = info
	}
	return byID
}

func (e *enricher) loadNodes(ctx context.Context, nodeIDs []string) error {
	now := time.Now()
	e.mu.Lock()
	var stale []string
	for _, id := range nodeIDs {
		if entry, ok := e.nodes[id]; !ok || now.Sub(entry.at) >= enrichTTL {
			stale = append(stale, id)
		}
	}
	e.mu.Unlock()
	if len(stale) == 0 {
		return nil
	}
	rows, err := e.db.NodeContainers(ctx, stale)
	if err != nil {
		return err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.nodes)+len(rows) > maxCachedNodes {
		e.nodes = map[string]nodeEntry{}
	}
	for _, id := range stale {
		// a node with no heartbeat yet is cached as empty: re-reading it per batch would
		// cost more than the names are worth until its agent reports
		e.nodes[id] = nodeEntry{at: now, byID: indexContainers(rows[id])}
	}
	return nil
}

// containerNames fills `container.name` / `container.image` from the node's last
// heartbeat. A json-file log line knows the container's ID (it is in the path) and
// nothing else; the name and image live in the agent's heartbeat on the node row.
func (e *enricher) containerNames(ctx context.Context, docs []*jsv.Map) {
	type pending struct {
		doc                 *jsv.Map
		nodeID, containerID string
	}
	var todo []pending
	var nodeIDs []string
	seen := map[string]bool{}
	for _, doc := range docs {
		if jsv.Truthy(doc.Get("container.name")) && jsv.Truthy(doc.Get("container.image")) {
			continue
		}
		containerID, ok := jsv.Field(doc.Get("attributes"), "container.id").(string)
		nodeID, _ := doc.Get("nodeId").(string)
		if !ok || nodeID == "" {
			continue
		}
		todo = append(todo, pending{doc, nodeID, containerID})
		if !seen[nodeID] {
			seen[nodeID] = true
			nodeIDs = append(nodeIDs, nodeID)
		}
	}
	if len(todo) == 0 || e.loadNodes(ctx, nodeIDs) != nil {
		return
	}

	e.mu.Lock()
	defer e.mu.Unlock()
	for _, p := range todo {
		byID := e.nodes[p.nodeID].byID
		info, ok := byID[p.containerID]
		if !ok {
			if info, ok = byID[jsv.SliceUTF16(p.containerID, 12)]; !ok {
				continue
			}
		}
		if !jsv.Truthy(p.doc.Get("container.name")) && info.name != "" {
			p.doc.Set("container.name", info.name)
		}
		if !jsv.Truthy(p.doc.Get("container.image")) && info.image != "" {
			p.doc.Set("container.image", info.image)
		}
	}
}

func (e *enricher) loadApplications(ctx context.Context, workspaceID string) (map[string]string, error) {
	e.mu.Lock()
	cached, ok := e.apps[workspaceID]
	e.mu.Unlock()
	if ok && time.Since(cached.at) < enrichTTL {
		return cached.bySlug, nil
	}
	bySlug, err := e.db.ApplicationSlugs(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.apps) >= maxCachedWorkspaces {
		e.apps = map[string]appEntry{}
	}
	e.apps[workspaceID] = appEntry{at: time.Now(), bySlug: bySlug}
	return bySlug, nil
}

// candidateNames: the names a record can be recognised by, most specific first.
func candidateNames(doc *jsv.Map) []string {
	var names []string
	for _, key := range []string{"service.name", "k8s.container.name", "container.name"} {
		if name, ok := doc.Get(key).(string); ok && name != "" {
			names = append(names, name)
		}
	}
	return names
}

// applicationIdentity binds a record to the Application it came out of.
//
// A workload the platform deployed is stamped at deploy time, so most records arrive
// with `appId` already set and this does nothing. The case it exists for is the plain
// stdout line off a docker host: the only thing that identifies it is the container
// name, which is the app slug because our deploy script names it that.
//
// Slug match, workspace-scoped, never overwriting an id the record already carries.
func (e *enricher) applicationIdentity(ctx context.Context, workspaceID string, docs []*jsv.Map) {
	var todo []*jsv.Map
	for _, doc := range docs {
		if !jsv.Truthy(doc.Get("appId")) && len(candidateNames(doc)) > 0 {
			todo = append(todo, doc)
		}
	}
	if len(todo) == 0 {
		return
	}
	bySlug, err := e.loadApplications(ctx, workspaceID)
	if err != nil || len(bySlug) == 0 {
		return
	}
	for _, doc := range todo {
		for _, name := range candidateNames(doc) {
			appID, ok := bySlug[name]
			if !ok || appID == "" {
				continue
			}
			doc.Set("appId", appID)
			// the slug is also what the app reports as `service.name`, so a docker line
			// that only had a container name now joins the same service as its spans
			doc.SetDefault("service.name", name)
			break
		}
	}
}
