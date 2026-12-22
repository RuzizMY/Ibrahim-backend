#!/bin/sh
# Ibrahim — zero to running on ONE server, with Docker Compose.
#
#   curl -fsSL https://raw.githubusercontent.com/RuzizMY/Ibrahim-backend/main/install.sh | sudo sh
#   curl -fsSL …/install.sh | sudo sh -s -- --domain ibrahim.example.com --email you@example.com
#
# With --domain, the UI is https://<domain>, the API https://api.<domain> and object
# storage https://storage.<domain>, with certificates from Let's Encrypt (Caddy). Point
# those three names (or *.<domain>) at this server first. Without --domain, everything
# is plain HTTP on this server's address: UI :80, API :8080, storage :9000 — fine for a
# trial on a private network, not for the internet.
#
# Running it again UPGRADES: images are pulled again, the stack is recreated, and every
# generated secret (database, Redis, storage keys, VAULT_MASTER_KEY) is kept.
#
# Commands:
#   install (default)   install or upgrade
#   status              docker compose ps
#   logs [service]      follow logs
#   uninstall           stop and remove the containers (data volumes are KEPT)
#   uninstall --purge   also delete every data volume and the install directory
#
# Options (each also readable from the environment in brackets):
#   --domain NAME         [IBRAHIM_DOMAIN]   base domain → app / api. / storage.
#   --app-host NAME       [IBRAHIM_APP_HOST] UI host (default: the domain itself)
#   --api-host NAME       [IBRAHIM_API_HOST] API host (default: api.<domain>)
#   --storage-host NAME   [IBRAHIM_STORAGE_HOST] (default: storage.<domain>)
#   --email ADDRESS       [IBRAHIM_EMAIL]    Let's Encrypt account e-mail
#   --host ADDRESS        [IBRAHIM_HOST]     no-domain mode: the address browsers use
#                                            (default: this machine's primary IP)
#   --version TAG         [IBRAHIM_VERSION]  image tag (default: latest)
#   --dir PATH            [IBRAHIM_DIR]      install directory (default: /opt/ibrahim)
#   --signup on|off       [IBRAHIM_SIGNUP]   whether /register is open (default: on —
#                                            create your account, then rerun with off)
#   --build                                  build the images from source on this
#                                            server instead of pulling them
#   --yes                                    never prompt
#
# Air-gapped or preloaded images: IBRAHIM_SKIP_PULL=1 uses what `docker images` has.
#
# Private images: export GHCR_USER and GHCR_TOKEN (a token with read:packages) and the
# script logs in to ghcr.io before pulling.
#
# POSIX sh on purpose: minimal images have no bash.
set -eu

RAW_BASE="${IBRAHIM_RAW_BASE:-https://raw.githubusercontent.com/RuzizMY/Ibrahim-backend/main}"
GIT_BASE="${IBRAHIM_GIT_BASE:-https://github.com/RuzizMY}"

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok() { printf '\033[1;32m ✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# --- arguments -------------------------------------------------------------------------
CMD=install
DOMAIN="${IBRAHIM_DOMAIN:-}"
APP_HOST="${IBRAHIM_APP_HOST:-}"
API_HOST="${IBRAHIM_API_HOST:-}"
STORAGE_HOST="${IBRAHIM_STORAGE_HOST:-}"
EMAIL="${IBRAHIM_EMAIL:-}"
HOST_ADDR="${IBRAHIM_HOST:-}"
VERSION="${IBRAHIM_VERSION:-}"
DIR="${IBRAHIM_DIR:-/opt/ibrahim}"
SIGNUP="${IBRAHIM_SIGNUP:-}"
BUILD=0
YES=0
PURGE=0
LOG_SERVICE=""

case "${1:-}" in
  install|upgrade) CMD=install; shift ;;
  status|logs|uninstall) CMD="$1"; shift ;;
esac

need_arg() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) need_arg "$@"; DOMAIN="$2"; shift 2 ;;
    --app-host) need_arg "$@"; APP_HOST="$2"; shift 2 ;;
    --api-host) need_arg "$@"; API_HOST="$2"; shift 2 ;;
    --storage-host) need_arg "$@"; STORAGE_HOST="$2"; shift 2 ;;
    --email) need_arg "$@"; EMAIL="$2"; shift 2 ;;
    --host) need_arg "$@"; HOST_ADDR="$2"; shift 2 ;;
    --version) need_arg "$@"; VERSION="$2"; shift 2 ;;
    --dir) need_arg "$@"; DIR="$2"; shift 2 ;;
    --signup) need_arg "$@"; SIGNUP="$2"; shift 2 ;;
    --build) BUILD=1; shift ;;
    --yes|-y) YES=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,48p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) if [ "$CMD" = logs ] && [ -z "$LOG_SERVICE" ]; then LOG_SERVICE="$1"; shift; else die "unexpected argument: $1"; fi ;;
  esac
done

# --- helpers ---------------------------------------------------------------------------
have() { command -v "$1" >/dev/null 2>&1; }

# ask "question" default → answer. Reads the terminal even when the script is piped.
ask() {
  if [ "$YES" = 1 ] || [ ! -r /dev/tty ] || ! (: </dev/tty) 2>/dev/null; then printf '%s' "$2"; return; fi
  printf '%s [%s]: ' "$1" "$2" >/dev/tty
  read -r reply </dev/tty || reply=""
  printf '%s' "${reply:-$2}"
}

rand_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
rand_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

# prev KEY → the value in the existing .env, or nothing
prev() {
  [ -f "$DIR/.env" ] || return 0
  grep -E "^$1=" "$DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true
}
keep() { v="$(prev "$1")"; [ -n "$v" ] && printf '%s' "$v" || printf '%s' "$2"; }

compose() { (cd "$DIR" && docker compose "$@"); }

valid_host() {
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$' \
    || die "not a host name: $1"
}

# --- commands that need an existing install ------------------------------------------------
if [ "$CMD" != install ]; then
  [ -f "$DIR/docker-compose.yml" ] || die "no install found in $DIR (use --dir)"
  case "$CMD" in
    status) compose ps; exit 0 ;;
    logs) if [ -n "$LOG_SERVICE" ]; then compose logs -f --tail 200 "$LOG_SERVICE"; else compose logs -f --tail 100; fi; exit 0 ;;
    uninstall)
      if [ "$PURGE" = 1 ]; then
        warn "--purge deletes the database, every uploaded file, all telemetry and the vault key in $DIR. This cannot be undone."
        if [ "$YES" != 1 ]; then
          a="$(ask "Type 'delete everything' to continue" "")"
          [ "$a" = "delete everything" ] || die "aborted — nothing was removed"
        fi
        compose down -v --remove-orphans
        rm -rf "$DIR"
        ok "Ibrahim removed, data included"
      else
        compose down --remove-orphans
        ok "Containers removed. Data volumes and $DIR are kept — run install again to start, or uninstall --purge to delete them."
      fi
      exit 0 ;;
  esac
fi

# --- preflight -----------------------------------------------------------------------------
OS="$(uname -s)"
[ "$OS" = Linux ] || [ "$OS" = Darwin ] || die "unsupported OS: $OS (Linux, or macOS with Docker Desktop)"
if [ "$OS" = Linux ] && [ "$(id -u)" != 0 ]; then
  die "run as root: curl -fsSL …/install.sh | sudo sh"
fi
have curl || die "curl is required"

say "Checking Docker"
if ! have docker; then
  [ "$OS" = Linux ] || die "install Docker Desktop first: https://docs.docker.com/desktop/"
  a="$(ask "Docker is not installed. Install it now with get.docker.com?" "yes")"
  case "$a" in y|Y|yes|YES) ;; *) die "Docker is required" ;; esac
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker >/dev/null 2>&1 || true
fi
docker info >/dev/null 2>&1 || die "Docker is installed but not running (systemctl start docker)"
docker compose version >/dev/null 2>&1 || die "the Docker Compose v2 plugin is required (docker compose version)"
ok "$(docker --version)"

if [ "$OS" = Linux ]; then
  # Elasticsearch refuses to start below this
  cur="$(sysctl -n vm.max_map_count 2>/dev/null || echo 0)"
  if [ "$cur" -lt 262144 ]; then
    sysctl -w vm.max_map_count=262144 >/dev/null
    printf 'vm.max_map_count=262144\n' >/etc/sysctl.d/99-ibrahim.conf
    ok "vm.max_map_count set to 262144 (Elasticsearch)"
  fi
  mem_kb="$(awk '/MemTotal/ { print $2 }' /proc/meminfo)"
  mem_gb=$((mem_kb / 1024 / 1024))
  if [ "$mem_kb" -lt 3800000 ]; then
    warn "this machine has about ${mem_gb} GB of RAM; Ibrahim needs 4 GB at least (8 GB recommended)"
  fi
  if [ "$mem_kb" -lt 7000000 ]; then ES_HEAP_DEFAULT=512m; else ES_HEAP_DEFAULT=1g; fi
  case "$(uname -m)" in
    x86_64|amd64) ;;
    *) [ "$BUILD" = 1 ] || [ -n "$VERSION" ] || warn "$(uname -m): the 'latest' images are amd64 only; use a release tag (--version 1.2.0) or --build" ;;
  esac
else
  ES_HEAP_DEFAULT=1g
fi

# --- addresses -----------------------------------------------------------------------------
PREV_DOMAIN="$(prev IBRAHIM_DOMAIN)"
# --host alone switches an HTTPS install back to plain HTTP; otherwise keep the domain
[ -n "$DOMAIN" ] || [ -n "$HOST_ADDR" ] || DOMAIN="$PREV_DOMAIN"
if [ -z "$DOMAIN" ] && [ -z "$HOST_ADDR" ] && [ ! -f "$DIR/.env" ]; then
  DOMAIN="$(ask "Domain for HTTPS (blank = plain HTTP on this server's IP)" "")"
fi

if [ -n "$DOMAIN" ]; then
  MODE=https
  valid_host "$DOMAIN"
  if [ "$DOMAIN" = "$PREV_DOMAIN" ]; then
    APP_HOST="${APP_HOST:-$(keep IBRAHIM_APP_HOST "$DOMAIN")}"
    API_HOST="${API_HOST:-$(keep IBRAHIM_API_HOST "api.$DOMAIN")}"
    STORAGE_HOST="${STORAGE_HOST:-$(keep IBRAHIM_STORAGE_HOST "storage.$DOMAIN")}"
  else
    APP_HOST="${APP_HOST:-$DOMAIN}"
    API_HOST="${API_HOST:-api.$DOMAIN}"
    STORAGE_HOST="${STORAGE_HOST:-storage.$DOMAIN}"
  fi
  for h in "$APP_HOST" "$API_HOST" "$STORAGE_HOST"; do valid_host "$h"; done
  EMAIL="${EMAIL:-$(prev IBRAHIM_EMAIL)}"
  [ -n "$EMAIL" ] || EMAIL="$(ask "E-mail for Let's Encrypt expiry notices (optional)" "")"
  APP_URL="https://$APP_HOST"
  API_URL="https://$API_HOST"
  S3_URL="https://$STORAGE_HOST"
else
  MODE=http
  HOST_ADDR="${HOST_ADDR:-$(prev IBRAHIM_HOST)}"
  if [ -z "$HOST_ADDR" ]; then
    if [ "$OS" = Linux ] && have ip; then
      HOST_ADDR="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1) }' | head -n 1)"
    fi
    HOST_ADDR="${HOST_ADDR:-localhost}"
    HOST_ADDR="$(ask "Address browsers will use to reach this server" "$HOST_ADDR")"
  fi
  case "$HOST_ADDR" in
    localhost|127.*) warn "$HOST_ADDR only works from this machine, and the backend cannot reach storage through it from inside its container — pass --host <this server's IP>" ;;
  esac
  API_PORT="$(keep API_HTTP_PORT 8080)"
  S3_PORT="$(keep STORAGE_HTTP_PORT 9000)"
  APP_URL="http://$HOST_ADDR"
  API_URL="http://$HOST_ADDR:$API_PORT"
  S3_URL="http://$HOST_ADDR:$S3_PORT"
  STORAGE_HOST=""
fi

VERSION="${VERSION:-$(keep IBRAHIM_VERSION latest)}"
case "${SIGNUP:-$(keep IBRAHIM_SIGNUP on)}" in
  on|1|yes) SIGNUP=on; ALLOW_REGISTRATION=1 ;;
  off|0|no) SIGNUP=off; ALLOW_REGISTRATION=0 ;;
  *) die "--signup takes on or off" ;;
esac

# --- files ---------------------------------------------------------------------------------
say "Writing $DIR"
mkdir -p "$DIR"
chmod 700 "$DIR"

# the compose assets: next to this script when run from a checkout, else downloaded
SELF_DIR=""
case "$0" in */install.sh) SELF_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)" ;; esac
for f in docker-compose.yml postgres-init.sql; do
  if [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/deploy/compose/$f" ]; then
    cp "$SELF_DIR/deploy/compose/$f" "$DIR/$f"
  else
    curl -fsSL "$RAW_BASE/deploy/compose/$f" -o "$DIR/$f.tmp" || die "download failed: $RAW_BASE/deploy/compose/$f"
    mv "$DIR/$f.tmp" "$DIR/$f"
  fi
done

POSTGRES_PASSWORD="$(keep POSTGRES_PASSWORD "$(rand_hex 24)")"
REDIS_PASSWORD="$(keep REDIS_PASSWORD "$(rand_hex 24)")"
S3_ACCESS_KEY="$(keep S3_ACCESS_KEY "$(rand_hex 10)")"
S3_SECRET_KEY="$(keep S3_SECRET_KEY "$(rand_hex 24)")"
VAULT_MASTER_KEY="$(keep VAULT_MASTER_KEY "$(rand_b64 32)")"
METRICS_TOKEN="$(keep METRICS_TOKEN "$(rand_hex 24)")"
ES_HEAP="$(keep ES_HEAP "$ES_HEAP_DEFAULT")"

BACKEND_IMAGE="$(keep IBRAHIM_BACKEND_IMAGE ghcr.io/ruzizmy/ibrahim-backend)"
MIGRATE_IMAGE="$(keep IBRAHIM_MIGRATE_IMAGE ghcr.io/ruzizmy/ibrahim-backend-migrate)"
FRONTEND_IMAGE="$(keep IBRAHIM_FRONTEND_IMAGE ghcr.io/ruzizmy/ibrahim-frontend)"
# an install built from source is upgraded by building again
[ "$BACKEND_IMAGE" != ibrahim-local/backend ] || BUILD=1
if [ "$BUILD" = 1 ]; then
  BACKEND_IMAGE=ibrahim-local/backend
  MIGRATE_IMAGE=ibrahim-local/backend-migrate
  FRONTEND_IMAGE=ibrahim-local/frontend
  VERSION=local
fi

# keys this script owns; anything else already in .env is carried over untouched
MANAGED="IBRAHIM_DOMAIN IBRAHIM_APP_HOST IBRAHIM_API_HOST IBRAHIM_STORAGE_HOST IBRAHIM_EMAIL IBRAHIM_HOST
IBRAHIM_VERSION IBRAHIM_SIGNUP IBRAHIM_BACKEND_IMAGE IBRAHIM_MIGRATE_IMAGE IBRAHIM_FRONTEND_IMAGE
POSTGRES_PASSWORD REDIS_PASSWORD ES_HEAP API_URL APP_URL STORAGE_HOST API_HTTP_PORT STORAGE_HTTP_PORT HTTP_ONLY_BIND
NODE_ENV DATABASE_URL DB_SCHEMA REDIS_URL ES_URL S3_ENDPOINT S3_ACCESS_KEY S3_SECRET_KEY S3_BUCKET S3_REGION
VAULT_MASTER_KEY METRICS_TOKEN PUBLIC_URL WEB_URL PORTAL_URL CORS_ORIGINS COOKIE_SAME_SITE COOKIE_SECURE
ALLOW_REGISTRATION INGEST_INLINE RUNTIME_INLINE DEPLOYMENT_MODE DB_POOL_MAX"

EXTRA=""
if [ -f "$DIR/.env" ]; then
  cp "$DIR/.env" "$DIR/.env.bak"
  EXTRA="$(awk -v managed="$(printf '%s' "$MANAGED" | tr '\n' ' ')" '
    BEGIN { n = split(managed, m, /[ \n]+/); for (i = 1; i <= n; i++) own[m[i]] = 1 }
    /^[A-Za-z_][A-Za-z0-9_]*=/ { k = $0; sub(/=.*/, "", k); if (!(k in own)) print }
  ' "$DIR/.env")"
fi

umask 077
cat >"$DIR/.env.new" <<EOF
# Ibrahim — written by install.sh. Keys below the "your settings" line are kept on
# upgrade; the rest is rewritten from the install options. Secrets are generated once
# and never regenerated: back this file up — VAULT_MASTER_KEY decrypts every stored secret.

# --- install options
IBRAHIM_DOMAIN=$DOMAIN
IBRAHIM_APP_HOST=$( [ "$MODE" = https ] && printf '%s' "$APP_HOST" )
IBRAHIM_API_HOST=$( [ "$MODE" = https ] && printf '%s' "$API_HOST" )
IBRAHIM_STORAGE_HOST=$STORAGE_HOST
IBRAHIM_EMAIL=$EMAIL
IBRAHIM_HOST=$( [ "$MODE" = http ] && printf '%s' "$HOST_ADDR" )
IBRAHIM_VERSION=$VERSION
IBRAHIM_SIGNUP=$SIGNUP
IBRAHIM_BACKEND_IMAGE=$BACKEND_IMAGE
IBRAHIM_MIGRATE_IMAGE=$MIGRATE_IMAGE
IBRAHIM_FRONTEND_IMAGE=$FRONTEND_IMAGE

# --- compose
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
REDIS_PASSWORD=$REDIS_PASSWORD
ES_HEAP=$ES_HEAP
API_URL=$API_URL
APP_URL=$APP_URL
STORAGE_HOST=${STORAGE_HOST:-storage.invalid}
API_HTTP_PORT=${API_PORT:-8080}
STORAGE_HTTP_PORT=${S3_PORT:-9000}
HTTP_ONLY_BIND=$( [ "$MODE" = http ] && printf 0.0.0.0 || printf 127.0.0.1 )

# --- backend
NODE_ENV=production
DEPLOYMENT_MODE=selfhosted
DATABASE_URL=postgresql://ibrahim:$POSTGRES_PASSWORD@postgres:5432/ibrahim
DB_SCHEMA=ibrahim
DB_POOL_MAX=10
REDIS_URL=redis://:$REDIS_PASSWORD@redis:6379
ES_URL=http://elasticsearch:9200
S3_ENDPOINT=$S3_URL
S3_ACCESS_KEY=$S3_ACCESS_KEY
S3_SECRET_KEY=$S3_SECRET_KEY
S3_BUCKET=ibrahim
S3_REGION=us-east-1
VAULT_MASTER_KEY=$VAULT_MASTER_KEY
METRICS_TOKEN=$METRICS_TOKEN
PUBLIC_URL=$API_URL
WEB_URL=$APP_URL
PORTAL_URL=$APP_URL
CORS_ORIGINS=$APP_URL
COOKIE_SAME_SITE=lax
COOKIE_SECURE=$( [ "$MODE" = http ] && printf 0 || printf 1 )
ALLOW_REGISTRATION=$ALLOW_REGISTRATION
INGEST_INLINE=1
RUNTIME_INLINE=1

# --- your settings (kept on upgrade; any key from the backend's .env.example)
EOF
[ -z "$EXTRA" ] || printf '%s\n' "$EXTRA" >>"$DIR/.env.new"
mv "$DIR/.env.new" "$DIR/.env"
chmod 600 "$DIR/.env"

cat >"$DIR/seaweedfs-s3.json" <<EOF
{
  "identities": [
    {
      "name": "ibrahim",
      "credentials": [{ "accessKey": "$S3_ACCESS_KEY", "secretKey": "$S3_SECRET_KEY" }],
      "actions": ["Admin", "Read", "List", "Tagging", "Write"]
    }
  ]
}
EOF
chmod 644 "$DIR/seaweedfs-s3.json" "$DIR/docker-compose.yml" "$DIR/postgres-init.sql"

{
  printf '# written by install.sh — rerun it to change hosts\n'
  if [ "$MODE" = https ]; then
    [ -z "$EMAIL" ] || printf '{\n\temail %s\n}\n\n' "$EMAIL"
    printf '%s {\n\tencode zstd gzip\n\treverse_proxy web:3003\n}\n\n' "$APP_HOST"
    printf '%s {\n\tencode zstd gzip\n\treverse_proxy api:3000\n}\n\n' "$API_HOST"
    # S3 signatures cover the Host header: pass it through unchanged (Caddy's default)
    printf '%s {\n\trequest_body {\n\t\tmax_size 5GB\n\t}\n\treverse_proxy seaweedfs:9000\n}\n' "$STORAGE_HOST"
  else
    printf '{\n\tauto_https off\n}\n\n'
    printf 'http://:80 {\n\tencode zstd gzip\n\treverse_proxy web:3003\n}\n\n'
    printf 'http://:8080 {\n\tencode zstd gzip\n\treverse_proxy api:3000\n}\n\n'
    printf 'http://:9000 {\n\treverse_proxy seaweedfs:9000\n}\n'
  fi
} >"$DIR/Caddyfile"
chmod 644 "$DIR/Caddyfile"
umask 022
ok "configuration written ($MODE)"

if [ "$MODE" = https ] && have getent; then
  for h in "$APP_HOST" "$API_HOST" "$STORAGE_HOST"; do
    getent hosts "$h" >/dev/null 2>&1 || warn "$h does not resolve yet — add a DNS record pointing at this server, or its certificate cannot be issued"
  done
fi

# --- images --------------------------------------------------------------------------------
if [ -n "${GHCR_TOKEN:-}" ]; then
  printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "${GHCR_USER:-token}" --password-stdin >/dev/null \
    || die "docker login ghcr.io failed"
  ok "logged in to ghcr.io"
fi

if [ "$BUILD" = 1 ]; then
  have git || die "--build needs git"
  SRC="$DIR/src"
  for r in backend frontend; do
    if [ -d "$SRC/Ibrahim-$r/.git" ]; then
      say "Updating Ibrahim-$r source"
      git -C "$SRC/Ibrahim-$r" pull --ff-only
    else
      say "Cloning Ibrahim-$r"
      mkdir -p "$SRC"
      git clone --depth 1 "$GIT_BASE/Ibrahim-$r.git" "$SRC/Ibrahim-$r"
    fi
  done
  say "Building images (10-30 minutes on a small server)"
  docker build -t "$BACKEND_IMAGE:local" "$SRC/Ibrahim-backend"
  docker build --target migrate -t "$MIGRATE_IMAGE:local" "$SRC/Ibrahim-backend"
  docker build -t "$FRONTEND_IMAGE:local" "$SRC/Ibrahim-frontend"
elif [ "${IBRAHIM_SKIP_PULL:-0}" = 1 ]; then
  say "Using images already on this machine (IBRAHIM_SKIP_PULL=1)"
else
  say "Pulling images ($VERSION)"
  if ! compose pull --quiet; then
    die "pulling the images failed. If the ghcr.io packages are private, export GHCR_USER and GHCR_TOKEN (read:packages) and run again — or add --build to build them on this server."
  fi
fi

# --- start ---------------------------------------------------------------------------------
say "Starting Ibrahim"
compose up -d --remove-orphans

say "Waiting for the API (first start runs every database migration — a few minutes)"
i=0
while :; do
  cid="$(compose ps -q api 2>/dev/null || true)"
  st=""
  [ -z "$cid" ] || st="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
  [ "$st" = healthy ] && break
  mig="$(compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' 2>/dev/null | awk '$1 == "migrate" && $2 == "exited" && $3 != 0')"
  if [ -n "$mig" ]; then
    compose logs --tail 40 migrate >&2 || true
    die "the database migration failed (log above)"
  fi
  i=$((i + 1))
  if [ "$i" -gt 120 ]; then
    compose ps >&2 || true
    compose logs --tail 40 api >&2 || true
    die "the API did not become healthy in 10 minutes (log above). Inspect with: sh install.sh logs api --dir $DIR"
  fi
  sleep 5
done
ok "API healthy"

printf '\n\033[1;32mIbrahim is running.\033[0m\n\n'
printf '  Web app   %s\n' "$APP_URL"
printf '  API       %s\n' "$API_URL"
printf '  Storage   %s\n' "$S3_URL"
printf '  Files     %s  (back up .env — VAULT_MASTER_KEY decrypts every stored secret)\n\n' "$DIR"
if [ "$SIGNUP" = on ]; then
  printf 'Next: open %s/register and create your account. Then close sign-up:\n' "$APP_URL"
  printf '  curl -fsSL %s/install.sh | sudo sh -s -- --signup off\n\n' "$RAW_BASE"
fi
if [ "$MODE" = http ]; then
  printf 'Plain HTTP: anyone on the network path can read sessions. Use --domain for anything public.\n'
fi
printf 'Upgrade: run the same command again.  Logs: cd %s && docker compose logs -f api\n' "$DIR"
