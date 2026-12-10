// ibrahimctl installs the Ibrahim control plane on Kubernetes and joins other
// clusters to it.
//
//	ibrahimctl plane install            ask the questions, then install or upgrade
//	ibrahimctl plane install --answers a.yaml --yes     no questions (CI)
//	ibrahimctl plane install --dry-run  write the plan, touch nothing
//	ibrahimctl kube join --url https://api.example.com/api/v1 --join-token ibrjoin_…
package main

import (
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"gopkg.in/yaml.v3"
)

var version = "dev"

func main() {
	args := os.Args[1:]
	cmd := strings.Join(firstN(args, 2), " ")
	var err error
	switch {
	case cmd == "plane install":
		err = planeInstall(args[2:])
	case cmd == "kube join":
		err = kubeJoin(args[2:])
	case len(args) > 0 && (args[0] == "version" || args[0] == "--version"):
		fmt.Println("ibrahimctl", version)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			fmt.Fprintf(os.Stderr, "\n\033[31merror:\033[0m %v\n", err)
		}
		os.Exit(1)
	}
}

const usage = `ibrahimctl — install the Ibrahim control plane on Kubernetes

  ibrahimctl plane install [--answers file.yaml] [--yes] [--dry-run] [--out dir]
                           [--namespace ibrahim] [--release ibrahim] [--kube-context ctx]
      Asks where the database, Redis, telemetry store and object storage run, then
      installs or upgrades. Run it again any time: answers are remembered and
      generated secrets are kept.

  ibrahimctl kube join --url https://<api-host>/api/v1 --join-token ibrjoin_…
                       [--cluster-name name] [--namespace ibrahim-agent] [--kube-context ctx]
                       [--journald] [--otlp] [--allow-script] [--allow-terminal]
      Installs the Ibrahim agent on another cluster so it reports to the plane.

  ibrahimctl version
`

func firstN(s []string, n int) []string {
	if len(s) < n {
		return s
	}
	return s[:n]
}

func say(format string, a ...any) { fmt.Printf("\033[1m==>\033[0m "+format+"\n", a...) }

func randomBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err) // no entropy: nothing generated here would be safe to use
	}
	return b
}

func planeInstall(argv []string) error {
	fs := flag.NewFlagSet("plane install", flag.ContinueOnError)
	answersFile := fs.String("answers", "", "answers file (YAML); with --yes, no questions are asked")
	yes := fs.Bool("yes", false, "do not ask anything")
	dryRun := fs.Bool("dry-run", false, "write the plan to --out and change nothing")
	outDir := fs.String("out", "ibrahim-plan", "where --dry-run writes values.yaml and the Secret key lists")
	namespace := fs.String("namespace", "", "namespace (default ibrahim)")
	release := fs.String("release", "", "Helm release name (default ibrahim)")
	context := fs.String("kube-context", "", "kubeconfig context (default: current)")
	if err := fs.Parse(argv); err != nil {
		return err
	}

	var a Answers
	fromFile := false
	if *answersFile != "" {
		raw, err := os.ReadFile(*answersFile)
		if err != nil {
			return err
		}
		dec := yaml.NewDecoder(strings.NewReader(string(raw)))
		dec.KnownFields(true) // a misspelt key must not silently fall back to a default
		if err := dec.Decode(&a); err != nil {
			return fmt.Errorf("%s: %w", *answersFile, err)
		}
		fromFile = true
	}
	override := func(dst *string, v string) {
		if v != "" {
			*dst = v
		}
	}
	override(&a.Namespace, *namespace)
	override(&a.Release, *release)
	override(&a.KubeContext, *context)
	a.Defaults()

	k := kube{context: a.KubeContext, namespace: a.Namespace}
	var facts clusterFacts
	var prevEnv, prevBundled map[string]string
	installSecret := a.Release + "-install"

	if !*dryRun {
		if err := preflight(&k, *yes); err != nil {
			return err
		}
		say("Cluster: %s · namespace %s", k.currentContext(), a.Namespace)
		facts = clusterFacts{
			ingressClasses: k.names("ingressclass"),
			issuers:        k.names("clusterissuers.cert-manager.io"),
			storageClass:   k.defaultStorageClass(),
		}
		var err error
		if prevEnv, err = k.secret(a.Release + "-env"); err != nil {
			return err
		}
		if prevBundled, err = k.secret(a.Release + "-bundled"); err != nil {
			return err
		}
		// a re-run starts from what was answered last time
		if saved, _ := k.secret(installSecret); saved != nil && !fromFile {
			var prev Answers
			if yaml.Unmarshal([]byte(saved["answers.yaml"]), &prev) == nil {
				prev.Namespace, prev.Release, prev.KubeContext = a.Namespace, a.Release, a.KubeContext
				a = prev
				a.Defaults()
				say("Found a previous install — its answers are the defaults below")
			}
		}
	}

	var p *prompter
	if !*yes {
		var err error
		if p, err = newPrompter(); err != nil {
			return err
		}
		// Ask again on a bad set of answers rather than exit: everything typed so far
		// is kept as the defaults, so fixing one line costs one line.
		for {
			runWizard(p, &a, facts)
			errs := a.Validate()
			if len(errs) == 0 {
				break
			}
			fmt.Printf("\n  These answers cannot be installed:\n  - %s\n\n  Going through the questions again — press Enter to keep an answer.\n", strings.Join(errs, "\n  - "))
		}
	} else if errs := a.Validate(); len(errs) > 0 {
		return fmt.Errorf("these answers cannot be installed:\n  - %s", strings.Join(errs, "\n  - "))
	}

	// A released installer installs the images of its own version: the chart it embeds
	// and the migrations those images carry were built from the same commit. Applied
	// to the plan only — never saved with the answers, or the next version's installer
	// would find the old tag there and keep installing it.
	effective := a
	if effective.Images.Tag == "" && version != "dev" {
		effective.Images.Tag = version
	}
	plan := BuildPlan(effective, prevEnv, prevBundled, randomBytes)
	review(a, plan, prevEnv == nil)
	if *dryRun {
		return writePlan(*outDir, a, plan)
	}
	if err := needStorageClass(a, plan, facts); err != nil {
		return err
	}
	if p != nil && !p.confirm("Install now?", true) {
		return errors.New("nothing was changed")
	}
	return apply(k, a, plan, installSecret)
}

func needStorageClass(a Answers, plan Plan, facts clusterFacts) error {
	if plan.HasBundled() && a.StorageClass == "" && facts.storageClass == "" {
		return errors.New("the bundled data stores need disks, and this cluster has no default StorageClass — set `storageClass` in the answers file, or mark one as default")
	}
	return nil
}

// preflight makes sure there is a cluster to talk to, offering k3s on a bare Linux host.
func preflight(k *kube, yes bool) error {
	if !have("kubectl") || k.reachable() != nil {
		if runtime.GOOS == "linux" && os.Geteuid() == 0 && !yes {
			p, err := newPrompter()
			if err == nil && p.confirm("No Kubernetes cluster answers here. Install k3s (single-node Kubernetes) on this machine?", true) {
				// k3s's own installer; it brings kubectl, an ingress controller and a default StorageClass
				if err := stream("sh", "-c", "curl -sfL https://get.k3s.io | sh -"); err != nil {
					return err
				}
				os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
				if !have("kubectl") {
					return errors.New("k3s installed, but kubectl is not on PATH — open a new shell and run this again")
				}
			}
		}
		if !have("kubectl") {
			return errors.New("kubectl is not installed — install it and point it at the cluster to install into")
		}
		if err := k.reachable(); err != nil {
			return fmt.Errorf("cannot reach a Kubernetes cluster (%v) — check `kubectl get nodes`, or pass --kube-context", err)
		}
	}
	if !have("helm") {
		return errors.New("helm is not installed — see https://helm.sh/docs/intro/install/ , then run this again")
	}
	return nil
}

func where(mode, external string) string {
	if mode == modeBundled {
		return "in this cluster"
	}
	return external
}

func review(a Answers, plan Plan, first bool) {
	scheme := "http"
	if *a.Ingress.TLS {
		scheme = "https"
	}
	host := func(raw string) string {
		if i := strings.LastIndex(raw, "@"); i >= 0 {
			raw = raw[i+1:]
		}
		return strings.TrimPrefix(strings.TrimPrefix(raw, "https://"), "http://")
	}
	fmt.Printf("\n\033[1mReview\033[0m\n")
	fmt.Printf("  Web UI           %s://%s\n", scheme, a.Hosts.App)
	fmt.Printf("  API              %s://%s\n", scheme, a.Hosts.API)
	if a.Hosts.Ingest != "" {
		fmt.Printf("  Telemetry ingest %s://%s\n", scheme, a.Hosts.Ingest)
	}
	fmt.Printf("  Size             %s\n", a.Size)
	fmt.Printf("  Database         %s\n", where(a.Postgres.Mode, host(a.Postgres.URL)))
	fmt.Printf("  Redis            %s\n", where(a.Redis.Mode, host(a.Redis.URL)))
	engine := map[string]string{"es": "Elasticsearch", "clickhouse": "ClickHouse"}[a.Telemetry.Store]
	fmt.Printf("  Telemetry store  %s, %s\n", engine, where(a.Telemetry.Mode, host(a.Telemetry.URL)))
	fmt.Printf("  Object storage   %s\n", where(a.ObjectStorage.Mode, host(a.ObjectStorage.Endpoint)+" / "+a.ObjectStorage.Bucket))
	mods := "all"
	if len(a.Modules) > 0 {
		mods = strings.Join(a.Modules, ", ")
	}
	fmt.Printf("  Modules          %s\n", mods)
	if len(plan.Warnings) > 0 {
		fmt.Println("\n  Worth knowing:")
		for _, w := range plan.Warnings {
			fmt.Printf("  ! %s\n", w)
		}
	}
	if first {
		fmt.Printf("\n  A new encryption key (VAULT_MASTER_KEY) will be generated into Secret %s.\n", plan.EnvSecret)
		fmt.Println("  Every stored credential is encrypted with it. Losing it loses them all — back it up.")
	}
	fmt.Println()
}

// writePlan is --dry-run: everything that WOULD be applied, with secret values left out.
func writePlan(dir string, a Answers, plan Plan) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	values, _ := yaml.Marshal(plan.Values)
	if err := os.WriteFile(filepath.Join(dir, "values.yaml"), values, 0o644); err != nil {
		return err
	}
	keys := fmt.Sprintf("Secret %s:\n  %s\n", plan.EnvSecret, strings.Join(sortedKeys(plan.Env), "\n  "))
	if plan.HasBundled() {
		keys += fmt.Sprintf("\nSecret %s:\n  %s\n", plan.BundledSecret, strings.Join(sortedKeys(plan.Bundled), "\n  "))
	}
	if err := os.WriteFile(filepath.Join(dir, "secret-keys.txt"), []byte(keys), 0o644); err != nil {
		return err
	}
	if err := extract(filepath.Join(dir, "files")); err != nil {
		return err
	}
	chart := filepath.Join(dir, "files", "helm", "ibrahim-service")
	if have("helm") {
		args := []string{"template", a.Release, chart, "--namespace", a.Namespace, "--values", filepath.Join(dir, "values.yaml")}
		for key, path := range plan.SetFiles {
			args = append(args, "--set-file", key+"="+filepath.Join(dir, "files", path))
		}
		out, err := capture(nil, "helm", args...)
		if err != nil {
			return fmt.Errorf("the chart refuses this plan: %w", err)
		}
		if err := os.WriteFile(filepath.Join(dir, "rendered.yaml"), []byte(out), 0o644); err != nil {
			return err
		}
	}
	say("Dry run: nothing was changed. Plan written to %s/ (values.yaml, secret-keys.txt, rendered.yaml)", dir)
	return nil
}

func apply(k kube, a Answers, plan Plan, installSecret string) error {
	work, err := os.MkdirTemp("", "ibrahimctl-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	if err := extract(work); err != nil {
		return err
	}
	chart := filepath.Join(work, "helm", "ibrahim-service")
	setFiles := map[string]string{}
	for key, path := range plan.SetFiles {
		setFiles[key] = filepath.Join(work, path)
	}
	writeValues := func(name string, v map[string]any) (string, error) {
		raw, err := yaml.Marshal(v)
		if err != nil {
			return "", err
		}
		path := filepath.Join(work, name)
		return path, os.WriteFile(path, raw, 0o600)
	}

	say("Namespace and secrets")
	if err := k.ensureNamespace(); err != nil {
		return err
	}
	if err := k.applySecret(plan.EnvSecret, plan.Env); err != nil {
		return err
	}
	if plan.HasBundled() {
		if err := k.applySecret(plan.BundledSecret, plan.Bundled); err != nil {
			return err
		}
	}
	saved, _ := yaml.Marshal(a)
	if err := k.applySecret(installSecret, map[string]string{"answers.yaml": string(saved)}); err != nil {
		return err
	}

	// Phase one: the data stores, waited on. The migration that follows is a single
	// attempt, so it must not be the thing that discovers Postgres is still starting.
	//
	// Only when a store is actually missing. On an install that is already serving,
	// the deps-only values would REMOVE every platform Deployment until phase two put
	// them back — an outage on every re-run, for stores that were there all along.
	if missing := k.missingStores(a.Release, plan.Values); len(missing) > 0 {
		phase := DepsOnlyValues(plan.Values)
		if k.exists("deployment", a.Release+"-api") {
			// adding a store to a running install: keep the platform up, hold migrations
			phase = WithoutMigrations(plan.Values)
		}
		say("Data stores: %s (first start pulls images; this can take a few minutes)", strings.Join(missing, ", "))
		deps, err := writeValues("values-deps.yaml", phase)
		if err != nil {
			return err
		}
		if err := k.helmUpgrade(a.Release, chart, deps, setFiles, true, "15m"); err != nil {
			return fmt.Errorf("%w\n  see what is stuck: kubectl -n %s get pods,pvc", err, a.Namespace)
		}
	}

	say("Database check")
	if err := k.dbInit(a.Release, plan.EnvSecret); err != nil {
		return err
	}

	// Phase two: everything. Not --wait: the migration is a post-install hook, and
	// helm would wait for pods that cannot be ready until it has run.
	say("Control plane (migrations run first)")
	full, err := writeValues("values.yaml", plan.Values)
	if err != nil {
		return err
	}
	if err := k.helmUpgrade(a.Release, chart, full, setFiles, false, "20m"); err != nil {
		return fmt.Errorf("%w\n  migration output: kubectl -n %s logs job/%s-migrate", err, a.Namespace, a.Release)
	}
	say("Waiting for the API and the web UI")
	for _, d := range []string{"api", "frontend"} {
		if err := stream("kubectl", k.kubectlArgs("rollout", "status", "deployment/"+a.Release+"-"+d, "--timeout=10m")...); err != nil {
			return fmt.Errorf("%w\n  why: kubectl -n %s describe deployment/%s-%s", err, a.Namespace, a.Release, d)
		}
	}

	scheme := "http"
	if *a.Ingress.TLS {
		scheme = "https"
	}
	fmt.Printf("\n\033[1mIbrahim is installed.\033[0m\n\n")
	fmt.Printf("  1. Point DNS for %s at this cluster's ingress, if it is not already.\n", strings.Join(hostList(a), ", "))
	fmt.Printf("  2. Open %s://%s/register and create the first account.\n", scheme, a.Hosts.App)
	fmt.Printf("  3. Back up the encryption key:\n       kubectl -n %s get secret %s -o jsonpath='{.data.VAULT_MASTER_KEY}' | base64 -d\n", a.Namespace, plan.EnvSecret)
	fmt.Printf("  4. Add another cluster: create a join token in Fleet Agents → Connect, then on that cluster run\n")
	fmt.Printf("       ibrahimctl kube join --url %s://%s/api/v1 --join-token <token>\n\n", scheme, a.Hosts.API)
	fmt.Println("  Change an answer or upgrade later: run `ibrahimctl plane install` again.")
	return nil
}

func hostList(a Answers) []string {
	var out []string
	for _, h := range []string{a.Hosts.App, a.Hosts.API, a.Hosts.Ingest, a.Hosts.OTLPGrpc, a.Hosts.Storage} {
		if h != "" {
			out = append(out, h)
		}
	}
	return out
}

func kubeJoin(argv []string) error {
	fs := flag.NewFlagSet("kube join", flag.ContinueOnError)
	apiURL := fs.String("url", os.Getenv("IBRAHIM_URL"), "plane API base, including /api/v1")
	token := fs.String("join-token", os.Getenv("IBRAHIM_JOIN_TOKEN"), "join token from Fleet Agents → Connect (or IBRAHIM_JOIN_TOKEN)")
	clusterName := fs.String("cluster-name", "", "how this cluster is named on the plane")
	environment := fs.String("environment", "production", "environment label")
	namespace := fs.String("namespace", "ibrahim-agent", "namespace for the agent")
	context := fs.String("kube-context", "", "kubeconfig context (default: current)")
	image := fs.String("image", "", "agent image repository (default: the chart's)")
	imageTag := fs.String("image-tag", "", "agent image tag (default: the chart's)")
	journald := fs.Bool("journald", false, "collect the nodes' systemd journal")
	otlp := fs.Bool("otlp", false, "accept OTLP from workloads on each node (hostPort 4317/4318)")
	allowScript := fs.Bool("allow-script", false, "let the plane run scripts on the nodes")
	allowTerminal := fs.Bool("allow-terminal", false, "let the plane open a terminal on the nodes")
	if err := fs.Parse(argv); err != nil {
		return err
	}
	if err := checkURL("--url", *apiURL, "http", "https"); err != "" {
		return errors.New(err + ", e.g. https://api.example.com/api/v1")
	}
	if *token == "" {
		return errors.New("--join-token is required (Fleet Agents → Connect on the plane)")
	}
	k := kube{context: *context, namespace: *namespace}
	if !have("kubectl") || !have("helm") {
		return errors.New("kubectl and helm are both required")
	}
	if err := k.reachable(); err != nil {
		return fmt.Errorf("cannot reach a Kubernetes cluster (%v)", err)
	}
	if *clusterName == "" {
		*clusterName = k.currentContext()
	}
	say("Joining cluster %s to %s", *clusterName, *apiURL)
	if err := k.ensureNamespace(); err != nil {
		return err
	}
	// the token goes into a Secret, not a Helm value: values are kept in release history
	const joinSecret = "ibrahim-agent-join"
	if err := k.applySecret(joinSecret, map[string]string{"joinToken": *token}); err != nil {
		return err
	}
	values := map[string]any{
		"ibrahim": map[string]any{
			"url": strings.TrimRight(*apiURL, "/"), "existingSecret": joinSecret, "existingSecretKey": "joinToken",
			"clusterName": *clusterName, "environment": *environment,
			"otlp": map[string]any{"enabled": *otlp},
		},
		"journald":      map[string]any{"enabled": *journald},
		"allowScript":   *allowScript,
		"allowTerminal": *allowTerminal,
	}
	img := map[string]any{}
	if *image != "" {
		img["repository"] = *image
	}
	if *imageTag != "" {
		img["tag"] = *imageTag
	}
	if len(img) > 0 {
		values["image"] = img
	}
	work, err := os.MkdirTemp("", "ibrahimctl-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	if err := extract(work); err != nil {
		return err
	}
	raw, _ := yaml.Marshal(values)
	valuesFile := filepath.Join(work, "agent-values.yaml")
	if err := os.WriteFile(valuesFile, raw, 0o600); err != nil {
		return err
	}
	if err := k.helmUpgrade("ibrahim-agent", filepath.Join(work, "helm", "ibrahim-agent"), valuesFile, nil, true, "10m"); err != nil {
		return fmt.Errorf("%w\n  see why: kubectl -n %s get pods", err, *namespace)
	}
	say("Agents are running. The cluster's nodes appear under Fleet Agents on the plane within a minute.")
	return nil
}
