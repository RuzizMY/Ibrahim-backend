package main

// Everything that touches a cluster. The installer drives `kubectl` and `helm` rather
// than linking their libraries: the person's own binaries already carry their
// kubeconfig, auth plugins and proxy settings, and a 3 MB installer stays auditable.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	deploy "ibrahim.dev/deploy"
)

type kube struct {
	context   string
	namespace string
	verbose   bool
}

func (k kube) kubectlArgs(args ...string) []string {
	out := []string{}
	if k.context != "" {
		out = append(out, "--context", k.context)
	}
	if k.namespace != "" {
		out = append(out, "--namespace", k.namespace)
	}
	return append(out, args...)
}

// capture runs a command quietly and returns stdout; stderr is folded into the error.
func capture(stdin []byte, name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = err.Error()
		}
		return out.String(), fmt.Errorf("%s %s: %s", name, firstWords(args), msg)
	}
	return out.String(), nil
}

// stream runs a command with its output shown, for steps a person waits on.
func stream(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s: %w", name, firstWords(args), err)
	}
	return nil
}

// firstWords names a command in an error without echoing its whole argument list.
func firstWords(args []string) string {
	var words []string
	for _, a := range args {
		if strings.HasPrefix(a, "-") {
			continue
		}
		words = append(words, a)
		if len(words) == 3 {
			break
		}
	}
	return strings.Join(words, " ")
}

func (k kube) get(args ...string) (string, error) {
	return capture(nil, "kubectl", k.kubectlArgs(args...)...)
}

func (k kube) reachable() error {
	_, err := capture(nil, "kubectl", k.kubectlArgs("version", "--request-timeout=10s", "-o", "json")...)
	return err
}

func (k kube) currentContext() string {
	if k.context != "" {
		return k.context
	}
	out, _ := capture(nil, "kubectl", "config", "current-context")
	return strings.TrimSpace(out)
}

// apply sends one object as JSON on stdin, so no secret value is ever an argument
// (arguments are visible to every user on the machine through `ps`).
func (k kube) apply(obj map[string]any) error {
	body, err := json.Marshal(obj)
	if err != nil {
		return err
	}
	_, err = capture(body, "kubectl", k.kubectlArgs("apply", "-f", "-")...)
	return err
}

func (k kube) ensureNamespace() error {
	if _, err := capture(nil, "kubectl", k.kubectlArgs("get", "namespace", k.namespace)...); err == nil {
		return nil
	}
	_, err := capture(nil, "kubectl", k.kubectlArgs("create", "namespace", k.namespace)...)
	return err
}

// secret reads a Secret's data, decoded. A missing Secret is (nil, nil).
func (k kube) secret(name string) (map[string]string, error) {
	out, err := k.get("get", "secret", name, "-o", "json", "--ignore-not-found")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(out) == "" {
		return nil, nil
	}
	var obj struct {
		Data map[string]string `json:"data"`
	}
	if err := json.Unmarshal([]byte(out), &obj); err != nil {
		return nil, err
	}
	data := map[string]string{}
	for key, v := range obj.Data {
		raw, err := base64.StdEncoding.DecodeString(v)
		if err != nil {
			return nil, fmt.Errorf("secret %s key %s: %w", name, key, err)
		}
		data[key] = string(raw)
	}
	return data, nil
}

func (k kube) applySecret(name string, data map[string]string) error {
	return k.apply(map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"metadata": map[string]any{
			"name":      name,
			"namespace": k.namespace,
			"labels":    map[string]string{"app.kubernetes.io/managed-by": "ibrahimctl"},
		},
		"type":       "Opaque",
		"stringData": data,
	})
}

// names lists resources of a kind (cluster-scoped kinds ignore the namespace).
func (k kube) names(kind string) []string {
	out, err := k.get("get", kind, "-o", "jsonpath={range .items[*]}{.metadata.name}{\"\\n\"}{end}")
	if err != nil {
		return nil
	}
	return strings.Fields(out)
}

func (k kube) defaultStorageClass() string {
	out, err := k.get("get", "storageclass", "-o", "json")
	if err != nil {
		return ""
	}
	var list struct {
		Items []struct {
			Metadata struct {
				Name        string            `json:"name"`
				Annotations map[string]string `json:"annotations"`
			} `json:"metadata"`
		} `json:"items"`
	}
	if json.Unmarshal([]byte(out), &list) != nil {
		return ""
	}
	for _, sc := range list.Items {
		if sc.Metadata.Annotations["storageclass.kubernetes.io/is-default-class"] == "true" {
			return sc.Metadata.Name
		}
	}
	return ""
}

func (k kube) helmArgs(args ...string) []string {
	out := append([]string{}, args...)
	if k.context != "" {
		out = append(out, "--kube-context", k.context)
	}
	return append(out, "--namespace", k.namespace)
}

// clearInterrupted removes the record of a Helm operation that never finished. A run
// that was killed (closed laptop, Ctrl-C, lost connection) leaves the release
// "pending", and Helm then refuses every later operation with "another operation is
// in progress" — so the one thing a person does next, run the installer again, fails.
// Only the unfinished revision's record goes: the objects it created stay and carry
// Helm's ownership marks, so the next upgrade adopts them, and an earlier finished
// revision becomes the current one again.
func (k kube) clearInterrupted(release string) error {
	selector := "owner=helm,name=" + release + ",status in (pending-install,pending-upgrade,pending-rollback)"
	stuck := strings.Fields(mustOut(k.get("get", "secret", "-l", selector, "-o", "name")))
	if len(stuck) == 0 {
		return nil
	}
	say("An earlier run was interrupted — clearing its unfinished Helm operation")
	_, err := k.get(append([]string{"delete"}, stuck...)...)
	return err
}

func mustOut(out string, _ error) string { return out }

// helmUpgrade installs or upgrades. wait=true only where nothing in the release needs
// a post-install hook to become ready.
func (k kube) helmUpgrade(release, chartDir, valuesFile string, setFiles map[string]string, wait bool, timeout string) error {
	if err := k.clearInterrupted(release); err != nil {
		return err
	}
	args := k.helmArgs("upgrade", "--install", release, chartDir, "--values", valuesFile, "--timeout", timeout)
	for key, path := range setFiles {
		args = append(args, "--set-file", key+"="+path)
	}
	if wait {
		args = append(args, "--wait")
	}
	return stream("helm", args...)
}

// extract writes the embedded files under dir and returns it.
func extract(dir string) error {
	return fs.WalkDir(deploy.Files, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		target := filepath.Join(dir, path)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		data, err := deploy.Files.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o644)
	})
}

// dbInit proves the database is usable BEFORE helm runs the migration hook, where the
// same failure would surface as a timed-out release with the reason buried in a
// deleted Job. It makes the schema and the two extensions the migrations expect.
func (k kube) dbInit(release, envSecret string) error {
	name := release + "-db-init"
	_, _ = k.get("delete", "job", name, "--ignore-not-found", "--wait=true")
	script := `set -e
url="${MIGRATION_DATABASE_URL:-$DATABASE_URL}"
psql "$url" -v ON_ERROR_STOP=1 -q \
  -c "CREATE SCHEMA IF NOT EXISTS ${DB_SCHEMA:-ibrahim}" \
  -c "CREATE EXTENSION IF NOT EXISTS pg_trgm" \
  -c "CREATE EXTENSION IF NOT EXISTS vector"
echo "database ready"`
	job := map[string]any{
		"apiVersion": "batch/v1",
		"kind":       "Job",
		"metadata":   map[string]any{"name": name, "namespace": k.namespace},
		"spec": map[string]any{
			"backoffLimit":            4,
			"activeDeadlineSeconds":   240,
			"ttlSecondsAfterFinished": 600,
			"template": map[string]any{
				"spec": map[string]any{
					"restartPolicy":                "OnFailure",
					"automountServiceAccountToken": false,
					"securityContext": map[string]any{
						"runAsNonRoot": true, "runAsUser": 999, "runAsGroup": 999,
						"seccompProfile": map[string]string{"type": "RuntimeDefault"},
					},
					"containers": []any{map[string]any{
						"name":    "psql",
						"image":   "pgvector/pgvector:pg16",
						"command": []string{"sh", "-c", script},
						"envFrom": []any{map[string]any{"secretRef": map[string]string{"name": envSecret}}},
						"securityContext": map[string]any{
							"allowPrivilegeEscalation": false,
							"capabilities":             map[string]any{"drop": []string{"ALL"}},
						},
					}},
				},
			},
		},
	}
	if err := k.apply(job); err != nil {
		return err
	}
	if _, err := k.get("wait", "--for=condition=complete", "job/"+name, "--timeout=250s"); err != nil {
		logs, _ := k.get("logs", "job/"+name, "--tail=20")
		return fmt.Errorf("the database refused setup:\n%s\n"+
			"On a managed database, CREATE EXTENSION needs an elevated role — enable `vector` and `pg_trgm` in the provider's console, then run this again", strings.TrimSpace(logs))
	}
	return nil
}

func (k kube) exists(kind, name string) bool {
	out, err := k.get("get", kind, name, "-o", "name", "--ignore-not-found")
	return err == nil && strings.TrimSpace(out) != ""
}

// missingStores names the bundled stores the plan wants that are not ready yet.
func (k kube) missingStores(release string, values map[string]any) []string {
	var missing []string
	for _, store := range BundledStores(values) {
		ready, err := k.get("get", "statefulset", release+"-"+store, "--ignore-not-found", "-o", "jsonpath={.status.readyReplicas}")
		if err != nil || strings.TrimSpace(ready) == "" || strings.TrimSpace(ready) == "0" {
			missing = append(missing, store)
		}
	}
	return missing
}

func have(bin string) bool {
	_, err := exec.LookPath(bin)
	return err == nil
}
