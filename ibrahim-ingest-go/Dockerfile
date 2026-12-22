# The Go telemetry processes: one image, both binaries, under the names pm2 uses.
#
#   /usr/local/bin/ibrahim-ingest             (default) INGEST_PORT 4318, INGEST_GRPC_PORT 4317
#   /usr/local/bin/ibrahim-telemetry-worker   TELEMETRY_WORKER_HEALTH_PORT 3002 (/healthz)
#
# Build context is THIS directory:
#
#   docker build -t ibrahim-ingest-go ibrahim-service/ibrahim-ingest-go
#
# Config is the environment (internal/config skips .env once DATABASE_URL is set).

FROM golang:1.27-bookworm AS build
WORKDIR /src
# go.mod/go.sum first: dependencies re-resolve only when they actually change
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# no cgo anywhere in the module, so a static binary runs on distroless/static
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/ibrahim-ingest ./cmd/ingest \
 && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/ibrahim-telemetry-worker ./cmd/worker

# static: CA certificates and tzdata, no shell, no libc. :nonroot is uid 65532.
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ /usr/local/bin/
# production also makes HOST default to 0.0.0.0 (internal/config, as config.ts bindHost)
ENV NODE_ENV=production
USER nonroot:nonroot
EXPOSE 4318 4317 3002
# no HEALTHCHECK: distroless has nothing to run it with. k8s probes /healthz, /readyz.
ENTRYPOINT ["/usr/local/bin/ibrahim-ingest"]
