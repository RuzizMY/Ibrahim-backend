package main

import (
	"strings"
	"testing"
)

// a counter, not zeros: two generated values must never be equal by accident of the stub
func fakeRandom() func(int) []byte {
	next := byte(0)
	return func(n int) []byte {
		next++
		b := make([]byte, n)
		for i := range b {
			b[i] = next
		}
		return b
	}
}

func answers(mut func(*Answers)) Answers {
	var a Answers
	a.Hosts.App, a.Hosts.API = "app.example.com", "api.example.com"
	if mut != nil {
		mut(&a)
	}
	a.Defaults()
	return a
}

func TestDefaultsAreInstallable(t *testing.T) {
	a := answers(nil)
	if errs := a.Validate(); len(errs) > 0 {
		t.Fatalf("defaults rejected: %v", errs)
	}
	p := BuildPlan(a, nil, nil, fakeRandom())
	for _, key := range []string{"DATABASE_URL", "REDIS_URL", "ES_URL", "S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY", "VAULT_MASTER_KEY"} {
		if p.Env[key] == "" {
			t.Errorf("env %s is empty", key)
		}
	}
	if !strings.Contains(p.Env["DATABASE_URL"], p.Bundled["POSTGRES_PASSWORD"]) {
		t.Error("DATABASE_URL does not carry the password the bundled Postgres is started with")
	}
	if !strings.Contains(p.Bundled["s3.json"], p.Env["S3_SECRET_KEY"]) {
		t.Error("the SeaweedFS identity file and S3_SECRET_KEY disagree")
	}
}

// The rule the whole re-run story rests on.
func TestRerunKeepsEveryGeneratedSecret(t *testing.T) {
	a := answers(func(a *Answers) { a.Telemetry.Store = "clickhouse" })
	first := BuildPlan(a, nil, nil, fakeRandom())
	second := BuildPlan(a, first.Env, first.Bundled, fakeRandom())
	for key, v := range first.Env {
		if second.Env[key] != v {
			t.Errorf("env %s changed on re-run", key)
		}
	}
	for key, v := range first.Bundled {
		if second.Bundled[key] != v {
			t.Errorf("bundled %s changed on re-run", key)
		}
	}
}

func TestExternalStoresNeedNoBundledSecret(t *testing.T) {
	a := answers(func(a *Answers) {
		a.Postgres.Mode, a.Postgres.URL = modeExternal, "postgresql://u:p@db.example.com:5432/postgres"
		a.Redis.Mode, a.Redis.URL = modeExternal, "redis://r.example.com:6379"
		a.Telemetry.Mode, a.Telemetry.URL = modeExternal, "https://es.example.com:9200"
		a.ObjectStorage.Mode, a.ObjectStorage.Endpoint = modeExternal, "https://s3.example.com/"
		a.ObjectStorage.AccessKey, a.ObjectStorage.SecretKey = "AK", "SK"
	})
	if errs := a.Validate(); len(errs) > 0 {
		t.Fatalf("rejected: %v", errs)
	}
	p := BuildPlan(a, nil, nil, fakeRandom())
	if p.HasBundled() {
		t.Errorf("bundled secret has keys with nothing bundled: %v", sortedKeys(p.Bundled))
	}
	if p.Env["S3_ENDPOINT"] != "https://s3.example.com" {
		t.Errorf("S3_ENDPOINT = %q", p.Env["S3_ENDPOINT"])
	}
	bundled := p.Values["bundled"].(map[string]any)
	for _, store := range []string{"postgres", "redis", "elasticsearch", "clickhouse", "seaweedfs"} {
		if _, on := bundled[store]; on {
			t.Errorf("%s enabled in values", store)
		}
	}
}

func TestBundledClickHouseColdVolume(t *testing.T) {
	a := answers(func(a *Answers) { a.Telemetry.Store = "clickhouse"; a.Hosts.Storage = "storage.example.com" })
	p := BuildPlan(a, nil, nil, fakeRandom())
	cold := p.Values["bundled"].(map[string]any)["clickhouse"].(map[string]any)["cold"].(map[string]any)
	// inside the cluster, whatever the public storage hostname is
	if cold["endpoint"] != "http://ibrahim-seaweedfs:9000/ibrahim-telemetry-cold/clickhouse/" {
		t.Errorf("cold endpoint = %v", cold["endpoint"])
	}
	if p.Env["S3_ENDPOINT"] != "https://storage.example.com" {
		t.Errorf("S3_ENDPOINT = %q, want the public storage host", p.Env["S3_ENDPOINT"])
	}
	if p.Env["TELEMETRY_STORE"] != "clickhouse" || p.Env["ES_URL"] != "" {
		t.Error("ClickHouse install must not also configure Elasticsearch")
	}
	if p.Bundled["CLICKHOUSE_ADMIN_PASSWORD"] != p.Env["CLICKHOUSE_ADMIN_PASSWORD"] {
		t.Error("server and client disagree on the ClickHouse admin password")
	}
	if len(p.SetFiles) != 2 {
		t.Errorf("want the two server config files, got %v", p.SetFiles)
	}
}

func TestValidateRefuses(t *testing.T) {
	cases := map[string]func(*Answers){
		"each needs its own hostname": func(a *Answers) { a.Hosts.API = a.Hosts.App },
		"is not a hostname":           func(a *Answers) { a.Hosts.App = "https://app.example.com" },
		"postgres.url":                func(a *Answers) { a.Postgres.Mode = modeExternal },
		"is not a module":             func(a *Answers) { a.Modules = []string{"billing"} },
		"telemetry.adminPassword": func(a *Answers) {
			a.Telemetry.Store, a.Telemetry.Mode, a.Telemetry.URL = "clickhouse", modeExternal, "http://ch:8123"
		},
	}
	for want, mut := range cases {
		a := answers(mut)
		if got := strings.Join(a.Validate(), "\n"); !strings.Contains(got, want) {
			t.Errorf("want an error containing %q, got %q", want, got)
		}
	}
}

func TestDepsOnlyRunsNoPlatformRole(t *testing.T) {
	p := BuildPlan(answers(nil), nil, nil, fakeRandom())
	deps := DepsOnlyValues(p.Values)
	for _, key := range []string{"frontend", "ingress", "migrations"} {
		if deps[key].(map[string]any)["enabled"] != false {
			t.Errorf("%s still enabled in phase one", key)
		}
	}
	if p.Values["migrations"].(map[string]any)["enabled"] != true {
		t.Error("DepsOnlyValues changed the full plan")
	}
}

func TestCrossSiteHostsWarn(t *testing.T) {
	p := BuildPlan(answers(func(a *Answers) { a.Hosts.API = "api.other.io" }), nil, nil, fakeRandom())
	if !strings.Contains(strings.Join(p.Warnings, "\n"), "SameSite") {
		t.Error("no warning for UI and API on different sites")
	}
}

func TestPlainHTTPWarnsAboutSignIn(t *testing.T) {
	p := BuildPlan(answers(func(a *Answers) { a.Ingress.TLS = boolPtr(false) }), nil, nil, fakeRandom())
	if !strings.Contains(strings.Join(p.Warnings, "\n"), "Secure") {
		t.Error("no warning that sign-in needs HTTPS")
	}
}

func TestBundledStoresFollowsThePlan(t *testing.T) {
	p := BuildPlan(answers(func(a *Answers) { a.Redis.Mode, a.Redis.URL = modeExternal, "redis://r:6379" }), nil, nil, fakeRandom())
	if got := strings.Join(BundledStores(p.Values), ","); got != "postgres,elasticsearch,seaweedfs" {
		t.Errorf("bundled stores = %s", got)
	}
	if WithoutMigrations(p.Values)["frontend"].(map[string]any)["enabled"] != true {
		t.Error("WithoutMigrations must leave the platform running")
	}
}
