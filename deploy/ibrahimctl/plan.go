package main

// The pure half of the installer: answers in, a plan out. Nothing here touches a
// cluster, so every rule about what gets written is testable without one.

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
)

const (
	modeBundled  = "bundled"
	modeExternal = "external"
)

// Answers is everything a person decides. It is also the --answers file format and
// what a re-run reads back from the cluster to prefill the questions.
type Answers struct {
	Namespace   string `yaml:"namespace"`
	Release     string `yaml:"release"`
	KubeContext string `yaml:"kubeContext,omitempty"`
	// small = one replica per role, no autoscaling (a single node, a k3s box);
	// ha = the chart's defaults (two replicas, HPA, disruption budgets)
	Size string `yaml:"size"`

	Hosts struct {
		App      string `yaml:"app"`
		API      string `yaml:"api"`
		Ingest   string `yaml:"ingest,omitempty"`
		OTLPGrpc string `yaml:"otlpGrpc,omitempty"`
		Storage  string `yaml:"storage,omitempty"`
	} `yaml:"hosts"`

	Ingress struct {
		ClassName     string `yaml:"className,omitempty"`
		TLS           *bool  `yaml:"tls,omitempty"`
		ClusterIssuer string `yaml:"clusterIssuer,omitempty"`
	} `yaml:"ingress"`

	StorageClass string `yaml:"storageClass,omitempty"`

	Postgres struct {
		Mode string `yaml:"mode"`
		URL  string `yaml:"url,omitempty"`
		// direct/session connection for migrations when `url` is a transaction pooler
		MigrationURL string `yaml:"migrationUrl,omitempty"`
	} `yaml:"postgres"`

	Redis struct {
		Mode     string `yaml:"mode"`
		URL      string `yaml:"url,omitempty"`
		QueueURL string `yaml:"queueUrl,omitempty"`
	} `yaml:"redis"`

	Telemetry struct {
		Store string `yaml:"store"` // es | clickhouse
		Mode  string `yaml:"mode"`
		URL   string `yaml:"url,omitempty"`
		// external ClickHouse only: the server's CLICKHOUSE_ADMIN_PASSWORD
		AdminPassword string `yaml:"adminPassword,omitempty"`
	} `yaml:"telemetry"`

	ObjectStorage struct {
		Mode      string `yaml:"mode"`
		Endpoint  string `yaml:"endpoint,omitempty"`
		Region    string `yaml:"region,omitempty"`
		Bucket    string `yaml:"bucket,omitempty"`
		AccessKey string `yaml:"accessKey,omitempty"`
		SecretKey string `yaml:"secretKey,omitempty"`
	} `yaml:"objectStorage"`

	Modules           []string `yaml:"modules,omitempty"`
	AllowRegistration *bool    `yaml:"allowRegistration,omitempty"`

	Images struct {
		Tag        string `yaml:"tag,omitempty"`
		PullSecret string `yaml:"pullSecret,omitempty"`
	} `yaml:"images,omitempty"`
}

func boolPtr(b bool) *bool { return &b }

// Defaults fills what was left blank. Bundled is the default everywhere because the
// first thing an installer has to do is work; the review step says what that costs.
func (a *Answers) Defaults() {
	def := func(s *string, v string) {
		if strings.TrimSpace(*s) == "" {
			*s = v
		}
	}
	def(&a.Namespace, "ibrahim")
	def(&a.Release, "ibrahim")
	def(&a.Size, "small")
	def(&a.Postgres.Mode, modeBundled)
	def(&a.Redis.Mode, modeBundled)
	def(&a.Telemetry.Store, "es")
	def(&a.Telemetry.Mode, modeBundled)
	def(&a.ObjectStorage.Mode, modeBundled)
	def(&a.ObjectStorage.Bucket, "ibrahim")
	def(&a.ObjectStorage.Region, "us-east-1")
	if a.Ingress.TLS == nil {
		a.Ingress.TLS = boolPtr(true)
	}
	if a.AllowRegistration == nil {
		a.AllowRegistration = boolPtr(true)
	}
}

var (
	hostRe = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
	nameRe = regexp.MustCompile(`^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$`)
	// chart values.yaml → ENABLED_MODULES; an unknown key fails backend startup
	knownModules = []string{"apps", "observe", "alerts", "remediation", "fleet", "kubernetes", "cloud",
		"cloudflare", "workflows", "data", "dashboards", "api", "models", "assistant", "support",
		"pages", "security", "testing"}
)

func oneOf(v string, allowed ...string) bool {
	for _, x := range allowed {
		if v == x {
			return true
		}
	}
	return false
}

func checkURL(label, raw string, schemes ...string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || !oneOf(u.Scheme, schemes...) {
		return fmt.Sprintf("%s must be a %s URL", label, strings.Join(schemes, ":// or ")+"://")
	}
	return ""
}

// Validate returns every problem at once: a wizard that reports one mistake per run
// teaches people to stop reading.
func (a *Answers) Validate() []string {
	var errs []string
	add := func(msg string) {
		if msg != "" {
			errs = append(errs, msg)
		}
	}
	if !nameRe.MatchString(a.Namespace) {
		add("namespace must be lowercase letters, digits and dashes")
	}
	if !nameRe.MatchString(a.Release) {
		add("release must be lowercase letters, digits and dashes")
	}
	if !oneOf(a.Size, "small", "ha") {
		add("size must be small or ha")
	}

	hosts := map[string]string{"hosts.app": a.Hosts.App, "hosts.api": a.Hosts.API, "hosts.ingest": a.Hosts.Ingest,
		"hosts.otlpGrpc": a.Hosts.OTLPGrpc, "hosts.storage": a.Hosts.Storage}
	seen := map[string]string{}
	for _, key := range []string{"hosts.app", "hosts.api", "hosts.ingest", "hosts.otlpGrpc", "hosts.storage"} {
		h := hosts[key]
		if h == "" {
			if key == "hosts.app" || key == "hosts.api" {
				add(key + " is required")
			}
			continue
		}
		if !hostRe.MatchString(h) {
			add(fmt.Sprintf("%s: %q is not a hostname (lowercase, no scheme, no port)", key, h))
			continue
		}
		// one host, one backend: the UI's /api/* pages and the API's /api/v1 cannot share a name
		if other, dup := seen[h]; dup {
			add(fmt.Sprintf("%s and %s are both %q — each needs its own hostname", other, key, h))
		}
		seen[h] = key
	}

	if !oneOf(a.Postgres.Mode, modeBundled, modeExternal) {
		add("postgres.mode must be bundled or external")
	} else if a.Postgres.Mode == modeExternal {
		add(checkURL("postgres.url", a.Postgres.URL, "postgres", "postgresql"))
		if a.Postgres.MigrationURL != "" {
			add(checkURL("postgres.migrationUrl", a.Postgres.MigrationURL, "postgres", "postgresql"))
		}
	}
	if !oneOf(a.Redis.Mode, modeBundled, modeExternal) {
		add("redis.mode must be bundled or external")
	} else if a.Redis.Mode == modeExternal {
		add(checkURL("redis.url", a.Redis.URL, "redis", "rediss"))
		if a.Redis.QueueURL != "" {
			add(checkURL("redis.queueUrl", a.Redis.QueueURL, "redis", "rediss"))
		}
	}
	if !oneOf(a.Telemetry.Store, "es", "clickhouse") {
		add("telemetry.store must be es or clickhouse")
	}
	if !oneOf(a.Telemetry.Mode, modeBundled, modeExternal) {
		add("telemetry.mode must be bundled or external")
	} else if a.Telemetry.Mode == modeExternal {
		add(checkURL("telemetry.url", a.Telemetry.URL, "http", "https"))
		if a.Telemetry.Store == "clickhouse" && a.Telemetry.AdminPassword == "" {
			add("telemetry.adminPassword is required for an external ClickHouse (the server's CLICKHOUSE_ADMIN_PASSWORD)")
		}
	}
	if !oneOf(a.ObjectStorage.Mode, modeBundled, modeExternal) {
		add("objectStorage.mode must be bundled or external")
	} else if a.ObjectStorage.Mode == modeExternal {
		add(checkURL("objectStorage.endpoint", a.ObjectStorage.Endpoint, "http", "https"))
		if a.ObjectStorage.AccessKey == "" || a.ObjectStorage.SecretKey == "" {
			add("objectStorage.accessKey and objectStorage.secretKey are required")
		}
		if a.Hosts.Storage != "" {
			add("hosts.storage only applies to the bundled object store")
		}
	}
	for _, m := range a.Modules {
		if !oneOf(m, knownModules...) {
			add(fmt.Sprintf("modules: %q is not a module (%s)", m, strings.Join(knownModules, ", ")))
		}
	}
	return errs
}

// Plan is what gets written: two Secrets and one values file.
type Plan struct {
	EnvSecret     string
	BundledSecret string
	Env           map[string]string
	Bundled       map[string]string // empty = no bundled store, no Secret
	Values        map[string]any
	// helm --set-file: values key → path inside the embedded files
	SetFiles map[string]string
	Warnings []string
}

func (p Plan) HasBundled() bool { return len(p.Bundled) > 0 }

// BuildPlan turns answers into a plan. prevEnv / prevBundled are the Secrets already
// in the cluster (nil on a first install): every GENERATED value is taken from them
// when present. Regenerating VAULT_MASTER_KEY on a re-run would make every stored
// credential undecryptable, and regenerating a database password would lock the
// installer out of a volume initialised with the old one.
func BuildPlan(a Answers, prevEnv, prevBundled map[string]string, random func(n int) []byte) Plan {
	rel := a.Release
	p := Plan{
		EnvSecret:     rel + "-env",
		BundledSecret: rel + "-bundled",
		Env:           map[string]string{},
		Bundled:       map[string]string{},
		SetFiles:      map[string]string{},
	}
	keep := func(prev map[string]string, key string, gen func() string) string {
		if v := prev[key]; v != "" {
			return v
		}
		return gen()
	}
	password := func() string { return hex.EncodeToString(random(24)) }
	scheme := "http"
	if *a.Ingress.TLS {
		scheme = "https"
	}

	env := p.Env
	env["DB_SCHEMA"] = "ibrahim"
	env["COOKIE_SAME_SITE"] = "lax"
	env["VAULT_MASTER_KEY"] = keep(prevEnv, "VAULT_MASTER_KEY", func() string {
		return base64.StdEncoding.EncodeToString(random(32))
	})
	env["METRICS_TOKEN"] = keep(prevEnv, "METRICS_TOKEN", password)
	env["ALLOW_REGISTRATION"] = "1"
	if !*a.AllowRegistration {
		env["ALLOW_REGISTRATION"] = "0"
	}
	if len(a.Modules) > 0 {
		env["ENABLED_MODULES"] = strings.Join(a.Modules, ",")
	}

	bundled := map[string]any{"existingSecret": p.BundledSecret}
	if a.StorageClass != "" {
		bundled["storageClass"] = a.StorageClass
	}

	// --- Postgres
	if a.Postgres.Mode == modeBundled {
		pw := keep(prevBundled, "POSTGRES_PASSWORD", password)
		p.Bundled["POSTGRES_PASSWORD"] = pw
		env["DATABASE_URL"] = fmt.Sprintf("postgresql://ibrahim:%s@%s-postgres:5432/ibrahim", pw, rel)
		bundled["postgres"] = map[string]any{"enabled": true}
	} else {
		env["DATABASE_URL"] = a.Postgres.URL
		if a.Postgres.MigrationURL != "" {
			env["MIGRATION_DATABASE_URL"] = a.Postgres.MigrationURL
		} else if u, err := url.Parse(a.Postgres.URL); err == nil && u.Port() == "6543" {
			p.Warnings = append(p.Warnings, "postgres.url is on port 6543 (a transaction pooler): migrations need a direct or session connection — set postgres.migrationUrl")
		}
	}

	// --- Redis
	if a.Redis.Mode == modeBundled {
		pw := keep(prevBundled, "REDIS_PASSWORD", password)
		p.Bundled["REDIS_PASSWORD"] = pw
		env["REDIS_URL"] = fmt.Sprintf("redis://:%s@%s-redis:6379", pw, rel)
		bundled["redis"] = map[string]any{"enabled": true}
	} else {
		env["REDIS_URL"] = a.Redis.URL
		if a.Redis.QueueURL != "" {
			env["QUEUE_REDIS_URL"] = a.Redis.QueueURL
		} else {
			p.Warnings = append(p.Warnings, "queues and cache share one Redis: it must run maxmemory-policy noeviction, or set redis.queueUrl to a second one")
		}
	}

	// --- Object storage (before telemetry: a bundled ClickHouse puts its cold volume here)
	var s3Endpoint, s3Access, s3Secret string
	if a.ObjectStorage.Mode == modeBundled {
		s3Access = keep(prevBundled, "S3_ACCESS_KEY", func() string { return hex.EncodeToString(random(10)) })
		s3Secret = keep(prevBundled, "S3_SECRET_KEY", password)
		p.Bundled["S3_ACCESS_KEY"] = s3Access
		p.Bundled["S3_SECRET_KEY"] = s3Secret
		identities, _ := json.Marshal(map[string]any{"identities": []any{map[string]any{
			"name":        "ibrahim",
			"credentials": []any{map[string]string{"accessKey": s3Access, "secretKey": s3Secret}},
			"actions":     []string{"Admin", "Read", "List", "Tagging", "Write"},
		}}})
		p.Bundled["s3.json"] = string(identities)
		internal := fmt.Sprintf("http://%s-seaweedfs:9000", rel)
		s3Endpoint = internal
		if a.Hosts.Storage != "" {
			s3Endpoint = scheme + "://" + a.Hosts.Storage
		} else {
			p.Warnings = append(p.Warnings, "no hosts.storage: download and upload links (file transfer, backups, build artifacts, screenshots) will only open from inside the cluster")
		}
		bundled["seaweedfs"] = map[string]any{"enabled": true, "buckets": []string{a.ObjectStorage.Bucket}}
		env["S3_REGION"] = "us-east-1"
		// ClickHouse talks to the store inside the cluster whatever the public name is
		a.ObjectStorage.Endpoint = internal
	} else {
		s3Endpoint, s3Access, s3Secret = strings.TrimRight(a.ObjectStorage.Endpoint, "/"), a.ObjectStorage.AccessKey, a.ObjectStorage.SecretKey
		env["S3_REGION"] = a.ObjectStorage.Region
	}
	env["S3_ENDPOINT"] = s3Endpoint
	env["S3_ACCESS_KEY"] = s3Access
	env["S3_SECRET_KEY"] = s3Secret
	env["S3_BUCKET"] = a.ObjectStorage.Bucket

	// --- Telemetry store
	if a.Telemetry.Store == "es" {
		if a.Telemetry.Mode == modeBundled {
			env["ES_URL"] = fmt.Sprintf("http://%s-elasticsearch:9200", rel)
			bundled["elasticsearch"] = map[string]any{"enabled": true}
		} else {
			env["ES_URL"] = a.Telemetry.URL
		}
	} else {
		env["TELEMETRY_STORE"] = "clickhouse"
		env["CLICKHOUSE_DATABASE"] = "telemetry"
		env["CLICKHOUSE_WRITER_PASSWORD"] = keep(prevEnv, "CLICKHOUSE_WRITER_PASSWORD", password)
		env["CLICKHOUSE_READER_PASSWORD"] = keep(prevEnv, "CLICKHOUSE_READER_PASSWORD", password)
		if a.Telemetry.Mode == modeBundled {
			admin := keep(prevBundled, "CLICKHOUSE_ADMIN_PASSWORD", password)
			p.Bundled["CLICKHOUSE_ADMIN_PASSWORD"] = admin
			p.Bundled["CLICKHOUSE_COLD_S3_ACCESS_KEY_ID"] = s3Access
			p.Bundled["CLICKHOUSE_COLD_S3_SECRET_ACCESS_KEY"] = s3Secret
			env["CLICKHOUSE_URL"] = fmt.Sprintf("http://%s-clickhouse:8123", rel)
			env["CLICKHOUSE_ADMIN_PASSWORD"] = admin
			cold := map[string]any{"region": env["S3_REGION"]}
			base := strings.TrimRight(a.ObjectStorage.Endpoint, "/")
			if a.ObjectStorage.Mode == modeBundled {
				// its own bucket: ClickHouse owns deletion there
				cold["endpoint"] = base + "/ibrahim-telemetry-cold/clickhouse/"
				cold["seaweedBucket"] = "ibrahim-telemetry-cold"
			} else {
				cold["endpoint"] = fmt.Sprintf("%s/%s/clickhouse-cold/", base, a.ObjectStorage.Bucket)
				p.Warnings = append(p.Warnings, fmt.Sprintf("ClickHouse keeps cold data under %s/clickhouse-cold/ — that prefix must have no expiring lifecycle rule", a.ObjectStorage.Bucket))
			}
			bundled["clickhouse"] = map[string]any{"enabled": true, "cold": cold}
			p.SetFiles["bundled.clickhouse.configXml"] = "clickhouse/config.d/ibrahim.xml"
			p.SetFiles["bundled.clickhouse.usersXml"] = "clickhouse/users.d/ibrahim.xml"
		} else {
			env["CLICKHOUSE_URL"] = a.Telemetry.URL
			env["CLICKHOUSE_ADMIN_PASSWORD"] = a.Telemetry.AdminPassword
		}
	}

	if len(p.Bundled) > 0 {
		p.Warnings = append(p.Warnings, "bundled data stores are one replica on one volume, with no backups: fine to start with, not where to keep data you cannot lose")
	}
	if !*a.Ingress.TLS {
		p.Warnings = append(p.Warnings, "without HTTPS nobody can sign in from a browser: the session cookie is marked Secure, and a browser will not store one from a plain-http page. Fine for a smoke test with curl; turn HTTPS on for people")
	}
	if a.Hosts.Ingest == "" {
		p.Warnings = append(p.Warnings, "no hosts.ingest: agents and OTLP senders have no public endpoint to ship telemetry to")
	}
	if registrable(a.Hosts.App) != registrable(a.Hosts.API) {
		p.Warnings = append(p.Warnings, fmt.Sprintf("%s and %s look like different sites: the session cookie is SameSite=Lax and a browser will not send it across sites — login would succeed and the next request fail", a.Hosts.App, a.Hosts.API))
	}
	p.Warnings = append(p.Warnings, "pipeline build jobs need a Docker daemon the workers can reach (DOCKER_HOST) or a Fleet Agent host to run on — this install sets up neither")

	// --- Helm values
	hosts := map[string]any{"app": a.Hosts.App, "api": a.Hosts.API}
	for k, v := range map[string]string{"ingest": a.Hosts.Ingest, "otlpGrpc": a.Hosts.OTLPGrpc, "storage": a.Hosts.Storage} {
		if v != "" {
			hosts[k] = v
		}
	}
	ingress := map[string]any{
		"enabled": true,
		"hosts":   hosts,
		"tls":     map[string]any{"enabled": *a.Ingress.TLS, "clusterIssuer": a.Ingress.ClusterIssuer},
	}
	if a.Ingress.ClassName != "" {
		ingress["className"] = a.Ingress.ClassName
	}
	values := map[string]any{
		"fullnameOverride": rel,
		"existingSecret":   p.EnvSecret,
		"frontend":         map[string]any{"enabled": true},
		"ingress":          ingress,
		"migrations":       map[string]any{"enabled": true},
		"bundled":          bundled,
	}
	if a.Size == "small" {
		one := func(hpa bool) map[string]any {
			m := map[string]any{"replicas": 1, "pdb": map[string]any{"enabled": false}}
			if hpa {
				m["hpa"] = map[string]any{"enabled": false}
			}
			return m
		}
		values["roles"] = map[string]any{
			"api": one(true), "runtime": one(true), "ingest": one(true),
			"worker": one(false), "telemetryWorker": one(false),
		}
		values["frontend"] = map[string]any{"enabled": true, "replicas": 1}
	}
	if a.Images.Tag != "" {
		images := map[string]any{}
		for _, kind := range []string{"node", "go", "migrate", "web"} {
			images[kind] = map[string]any{"tag": a.Images.Tag}
		}
		values["images"] = images
	}
	if a.Images.PullSecret != "" {
		values["imagePullSecrets"] = []any{map[string]string{"name": a.Images.PullSecret}}
	}
	p.Values = values
	return p
}

// DepsOnlyValues is phase one: the same release with only the bundled stores, so the
// database exists before anything tries to migrate or connect to it.
func DepsOnlyValues(full map[string]any) map[string]any {
	off := map[string]any{"enabled": false}
	out := map[string]any{}
	for k, v := range full {
		out[k] = v
	}
	out["roles"] = map[string]any{"api": off, "worker": off, "runtime": off, "ingest": off, "ingestNode": off, "telemetryWorker": off}
	out["frontend"] = off
	out["ingress"] = off
	out["migrations"] = off
	return out
}

// WithoutMigrations is the full plan minus the migration hook.
func WithoutMigrations(full map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range full {
		out[k] = v
	}
	out["migrations"] = map[string]any{"enabled": false}
	return out
}

// BundledStores lists the stores the plan runs in the cluster, in a stable order.
func BundledStores(values map[string]any) []string {
	bundled, _ := values["bundled"].(map[string]any)
	var out []string
	for _, store := range []string{"postgres", "redis", "elasticsearch", "clickhouse", "seaweedfs"} {
		if m, ok := bundled[store].(map[string]any); ok && m["enabled"] == true {
			out = append(out, store)
		}
	}
	return out
}

// registrable approximates the registrable domain as the last two labels. Wrong for
// suffixes like .co.uk — which is why it only ever produces a warning.
func registrable(host string) string {
	parts := strings.Split(host, ".")
	if len(parts) <= 2 {
		return host
	}
	return strings.Join(parts[len(parts)-2:], ".")
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
