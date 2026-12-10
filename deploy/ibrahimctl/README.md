# ibrahimctl

Installs the Ibrahim control plane on Kubernetes, and joins other clusters to it.

```sh
# the control plane — asks eight questions, then installs
curl -fsSL https://<release-host>/install.sh | sh -s -- plane install

# another cluster, once the plane is up (token: Fleet Agents → Connect)
curl -fsSL https://<release-host>/install.sh | sh -s -- kube join \
  --url https://api.example.com/api/v1 --join-token ibrjoin_…
```

Needs `kubectl` and `helm` on the machine, pointed at the cluster. On a bare Linux host
run as root with no cluster, it offers to install k3s first.

## While the repositories are private

Release files and images both need a GitHub login until the repositories are public.

```sh
# 1. the installer — release assets of a private repository are not downloadable anonymously
gh release download v1.2.0 -R nurhaqimkamaruddin/Ibrahim-backend -D ibrahimctl-dist
IBRAHIMCTL_DIST_DIR=ibrahimctl-dist sh ibrahimctl-dist/install.sh

# 2. a pull secret for the images (a token with read:packages), in the install namespace
kubectl create namespace ibrahim
kubectl -n ibrahim create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io --docker-username=<github-user> --docker-password=<token>

# 3. install, naming the secret
ibrahimctl plane install --answers answers.yaml     # answers.yaml: images: { pullSecret: ghcr-pull }
```

Going public: make both repositories and the four ghcr.io packages public (Packages →
Package settings → Change visibility). Then the one-line `curl … | sh` works and steps
1–2 go away; nothing in the installer changes.

## What `plane install` asks

| Step | Choice |
|---|---|
| Size | `small` (one copy of each role) or `ha` (two, autoscaled) |
| Web addresses | UI, API, telemetry ingest hostnames; ingress controller; HTTPS + cert-manager issuer |
| Database | in the cluster, or your own PostgreSQL (needs `vector` + `pg_trgm`) |
| Redis | in the cluster, or your own (optionally a second one for queues) |
| Object storage | in the cluster (SeaweedFS, with its own hostname), or your own S3 / R2 / MinIO |
| Telemetry store | Elasticsearch or ClickHouse; in the cluster or your own |
| Features | which modules to enable |
| Sign-up | whether the register page is open |

Then, in order: namespace and Secrets → the in-cluster data stores (waited on) → a
database check that creates the schema and extensions → the control plane, with
migrations as a Helm hook → wait for the API and the web UI.

## Running it again

Safe, and the way to change an answer or upgrade. Answers are stored in Secret
`<release>-install` and offered as defaults. **Generated secrets are never regenerated**:
`VAULT_MASTER_KEY` and every bundled-store password are read back from the cluster.

## Without questions

```sh
ibrahimctl plane install --answers answers.yaml --yes
ibrahimctl plane install --answers answers.yaml --yes --dry-run --out plan/
```

`--dry-run` touches nothing: it writes `values.yaml`, the Secret key names (no values)
and the rendered manifests. An unknown key in the answers file is an error.

```yaml
size: small                    # small | ha
hosts:
  app: app.example.com
  api: api.example.com
  ingest: ingest.example.com   # optional
  storage: storage.example.com # bundled object storage only
ingress: { className: nginx, clusterIssuer: letsencrypt }
postgres: { mode: external, url: postgresql://user:pass@host:5432/db }
redis: { mode: bundled }
telemetry: { store: es, mode: bundled }      # store: es | clickhouse
objectStorage:
  mode: external
  endpoint: https://s3.ap-southeast-1.amazonaws.com
  region: ap-southeast-1
  bucket: my-bucket
  accessKey: …
  secretKey: …
```

## What it does not do

- **Bundled stores are a quick start**: one replica, one volume, no backups.
- **Pipeline builds** need a Docker daemon the workers can reach, or a Fleet Agent host.
- It does not register the plane's own cluster under Kubernetes in the UI.
- It does not install an ingress controller or cert-manager.

## Releasing

```sh
git tag v1.2.0 && git push origin v1.2.0      # backend AND frontend, same tag
```

CI then pushes images tagged `1.2.0` (amd64 + arm64) and publishes `ibrahimctl-*`,
`checksums.txt` and `install.sh` as the GitHub release. An installer built as 1.2.0
installs images tagged 1.2.0 unless the answers file names another tag — so the
frontend must be tagged with the same version, or its image will not be found.

By hand: `VERSION=1.2.0 IBRAHIMCTL_BASE_URL=https://<release-host> ./build.sh` → `dist/`.
The charts are embedded from `../helm`, so a binary installs the chart of its own commit.
