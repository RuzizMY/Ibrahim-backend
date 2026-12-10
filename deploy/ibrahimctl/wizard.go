package main

// The questions. Each step states what it is deciding and offers a default, so
// pressing Enter eight times is a working install.

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

type prompter struct {
	in  *bufio.Reader
	tty *os.File
}

// newPrompter reads from the terminal, not stdin: under `curl … | sh` stdin is the
// script itself.
func newPrompter() (*prompter, error) {
	if tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0); err == nil {
		return &prompter{in: bufio.NewReader(tty), tty: tty}, nil
	}
	if fi, err := os.Stdin.Stat(); err == nil && fi.Mode()&os.ModeCharDevice != 0 {
		return &prompter{in: bufio.NewReader(os.Stdin)}, nil
	}
	return nil, fmt.Errorf("no terminal to ask questions on — pass --answers <file> --yes")
}

// line reads one answer. A closed terminal ends the run: every loop below re-asks on
// a bad answer, and re-asking a terminal that is gone would spin forever.
func (p *prompter) line() string {
	s, err := p.in.ReadString('\n')
	if err != nil && s == "" {
		fmt.Fprintln(os.Stderr, "\nerror: the terminal closed before the questions were answered — nothing was changed")
		os.Exit(1)
	}
	return strings.TrimSpace(s)
}

// askHost re-asks until it has a hostname. "-" (where allowed) means none.
func (p *prompter) askHost(label, def string, optional bool) string {
	for {
		v := strings.ToLower(p.ask(label, def))
		if optional && (v == "-" || v == "") {
			return ""
		}
		v = strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(v, "https://"), "http://"), "/")
		if hostRe.MatchString(v) {
			return v
		}
		fmt.Println("    A hostname like app.example.com — no path, no port.")
	}
}

func (p *prompter) ask(label, def string) string {
	if def != "" {
		fmt.Printf("  %s [%s]: ", label, def)
	} else {
		fmt.Printf("  %s: ", label)
	}
	if v := p.line(); v != "" {
		return v
	}
	return def
}

// askSecret turns terminal echo off while a credential is typed. Best effort: without
// stty the value is still read, just visibly.
func (p *prompter) askSecret(label string, has bool) string {
	hint := ""
	if has {
		hint = " [keep current]"
	}
	fmt.Printf("  %s%s: ", label, hint)
	stty := func(arg string) {
		if p.tty == nil {
			return
		}
		cmd := exec.Command("stty", arg)
		cmd.Stdin = p.tty
		_ = cmd.Run()
	}
	stty("-echo")
	v := p.line()
	stty("echo")
	fmt.Println()
	return v
}

func (p *prompter) confirm(label string, def bool) bool {
	d := "y/N"
	if def {
		d = "Y/n"
	}
	for {
		fmt.Printf("  %s [%s]: ", label, d)
		switch strings.ToLower(p.line()) {
		case "":
			return def
		case "y", "yes":
			return true
		case "n", "no":
			return false
		}
	}
}

type option struct{ value, label string }

func (p *prompter) choose(label string, opts []option, def string) string {
	fmt.Printf("  %s\n", label)
	defIdx := 1
	for i, o := range opts {
		if o.value == def {
			defIdx = i + 1
		}
		fmt.Printf("    %d) %s\n", i+1, o.label)
	}
	for {
		fmt.Printf("  Choose [%d]: ", defIdx)
		v := p.line()
		if v == "" {
			return opts[defIdx-1].value
		}
		if n, err := strconv.Atoi(v); err == nil && n >= 1 && n <= len(opts) {
			return opts[n-1].value
		}
		for _, o := range opts {
			if o.value == v {
				return v
			}
		}
	}
}

func step(n, total int, title string) {
	fmt.Printf("\n\033[1mStep %d of %d — %s\033[0m\n", n, total, title)
}

var whereOpts = func(inCluster, external string) []option {
	return []option{{modeBundled, inCluster}, {modeExternal, external}}
}

// cluster facts the wizard offers as choices instead of asking a person to recall them
type clusterFacts struct {
	ingressClasses []string
	issuers        []string
	storageClass   string
}

func runWizard(p *prompter, a *Answers, facts clusterFacts) {
	const total = 8

	step(1, total, "Size")
	a.Size = p.choose("How big is this install?", []option{
		{"small", "Small — one copy of each service (a single node, a k3s box)"},
		{"ha", "Highly available — two copies, autoscaling (needs 2+ nodes)"},
	}, a.Size)

	step(2, total, "Web addresses")
	fmt.Println("  Each needs its own hostname, with DNS pointing at this cluster's ingress.")
	fmt.Println("  Keep them under one domain (app.example.com, api.example.com) so sign-in works.")
	a.Hosts.App = p.askHost("Web UI hostname", a.Hosts.App, false)
	suggest := func(current, prefix string) string {
		if current != "" {
			return current
		}
		if i := strings.Index(a.Hosts.App, "."); i > 0 {
			return prefix + a.Hosts.App[i:]
		}
		return ""
	}
	a.Hosts.API = p.askHost("API hostname", suggest(a.Hosts.API, "api"), false)
	a.Hosts.Ingest = p.askHost("Telemetry ingest hostname (agents send logs and traces here; - for none)", suggest(a.Hosts.Ingest, "ingest"), true)
	if len(facts.ingressClasses) > 1 {
		opts := []option{}
		for _, c := range facts.ingressClasses {
			opts = append(opts, option{c, c})
		}
		a.Ingress.ClassName = p.choose("Which ingress controller?", opts, a.Ingress.ClassName)
	} else if len(facts.ingressClasses) == 1 && a.Ingress.ClassName == "" {
		a.Ingress.ClassName = facts.ingressClasses[0]
		fmt.Printf("  Ingress controller: %s\n", a.Ingress.ClassName)
	}
	a.Ingress.TLS = boolPtr(p.confirm("Serve over HTTPS?", *a.Ingress.TLS))
	if *a.Ingress.TLS {
		if len(facts.issuers) > 0 {
			opts := []option{}
			for _, i := range facts.issuers {
				opts = append(opts, option{i, "cert-manager issuer " + i})
			}
			opts = append(opts, option{"", "I will provide the certificate Secret myself"})
			a.Ingress.ClusterIssuer = p.choose("Where do certificates come from?", opts, a.Ingress.ClusterIssuer)
		} else {
			fmt.Printf("  No cert-manager issuer found: put a certificate in Secret %s-tls, or install cert-manager and run this again.\n", a.Release)
		}
	}

	step(3, total, "Database (PostgreSQL)")
	a.Postgres.Mode = p.choose("Where does the database run?", whereOpts(
		"In this cluster — quick start, one copy, no backups",
		"My own PostgreSQL (Supabase, RDS, …) — needs the vector and pg_trgm extensions"), a.Postgres.Mode)
	if a.Postgres.Mode == modeExternal {
		if v := p.askSecret("Connection URL (postgresql://user:password@host:5432/db)", a.Postgres.URL != ""); v != "" {
			a.Postgres.URL = v
		}
		if strings.Contains(a.Postgres.URL, ":6543") && a.Postgres.MigrationURL == "" {
			fmt.Println("  Port 6543 is a transaction pooler; migrations need a direct or session connection.")
			a.Postgres.MigrationURL = p.askSecret("Direct connection URL for migrations", false)
		}
	}

	step(4, total, "Redis (queues, sessions, cache)")
	a.Redis.Mode = p.choose("Where does Redis run?", whereOpts(
		"In this cluster — one copy, saved to disk",
		"My own Redis"), a.Redis.Mode)
	if a.Redis.Mode == modeExternal {
		if v := p.askSecret("Connection URL (redis://:password@host:6379)", a.Redis.URL != ""); v != "" {
			a.Redis.URL = v
		}
		fmt.Println("  Queues must never lose a key. A second Redis for them is recommended in production.")
		if v := p.askSecret("Separate queue Redis URL (Enter to share the one above)", a.Redis.QueueURL != ""); v != "" {
			a.Redis.QueueURL = v
		}
	}

	step(5, total, "Object storage (S3)")
	a.ObjectStorage.Mode = p.choose("Where are files kept?", whereOpts(
		"In this cluster (SeaweedFS) — one copy, no backups",
		"My own S3-compatible storage (AWS S3, R2, MinIO, Wasabi)"), a.ObjectStorage.Mode)
	if a.ObjectStorage.Mode == modeExternal {
		a.ObjectStorage.Endpoint = p.ask("Endpoint (https://s3.<region>.amazonaws.com, https://<account>.r2.cloudflarestorage.com)", a.ObjectStorage.Endpoint)
		a.ObjectStorage.Region = p.ask("Region", a.ObjectStorage.Region)
		a.ObjectStorage.Bucket = p.ask("Bucket (must already exist)", a.ObjectStorage.Bucket)
		a.ObjectStorage.AccessKey = p.ask("Access key", a.ObjectStorage.AccessKey)
		if v := p.askSecret("Secret key", a.ObjectStorage.SecretKey != ""); v != "" {
			a.ObjectStorage.SecretKey = v
		}
		a.Hosts.Storage = ""
	} else {
		fmt.Println("  Download and upload links are opened by browsers and agents outside the cluster,")
		fmt.Println("  so the store needs a public hostname of its own.")
		a.Hosts.Storage = p.askHost("Storage hostname (- for cluster-only links)", suggest(a.Hosts.Storage, "storage"), true)
	}

	step(6, total, "Logs, traces and metrics store")
	a.Telemetry.Store = p.choose("Which engine holds telemetry?", []option{
		{"es", "Elasticsearch — the default"},
		{"clickhouse", "ClickHouse — cheaper at volume; cold data moves to object storage"},
	}, a.Telemetry.Store)
	a.Telemetry.Mode = p.choose("Where does it run?", whereOpts(
		"In this cluster — one copy, at least 2 GB of memory",
		"My own cluster"), a.Telemetry.Mode)
	if a.Telemetry.Mode == modeExternal {
		a.Telemetry.URL = p.ask("URL (http[s]://host:9200 for Elasticsearch, :8123 for ClickHouse)", a.Telemetry.URL)
		if a.Telemetry.Store == "clickhouse" {
			fmt.Println("  The server must already carry deploy/clickhouse/config.d and users.d from this repository.")
			if v := p.askSecret("ClickHouse admin password", a.Telemetry.AdminPassword != ""); v != "" {
				a.Telemetry.AdminPassword = v
			}
		}
	}

	step(7, total, "Features")
	fmt.Printf("  Modules: %s\n", strings.Join(knownModules, ", "))
	current := strings.Join(a.Modules, ",")
	if current == "" {
		current = "all"
	}
	mods := p.ask("Which to enable (comma list, or all)", current)
	a.Modules = nil
	if mods != "all" {
		for _, m := range strings.Split(mods, ",") {
			if m = strings.TrimSpace(m); m != "" {
				a.Modules = append(a.Modules, m)
			}
		}
	}

	step(8, total, "Sign-up")
	a.AllowRegistration = boolPtr(p.confirm("Let people create accounts on the sign-up page? (needed for the first account; can be closed later)", *a.AllowRegistration))
}
