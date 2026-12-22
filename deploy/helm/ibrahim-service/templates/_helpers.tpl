{{- define "ibrahim-service.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "ibrahim-service.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else if contains (include "ibrahim-service.name" .) .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "ibrahim-service.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "ibrahim-service.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "ibrahim-service.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "ibrahim-service.selectorLabels" -}}
app.kubernetes.io/name: {{ include "ibrahim-service.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "ibrahim-service.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "ibrahim-service.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* The Secret every role takes its config from: the ExternalSecret's target, or one you made. */}}
{{- define "ibrahim-service.secretName" -}}
{{- if .Values.externalSecrets.enabled -}}
{{- default (include "ibrahim-service.fullname" .) .Values.externalSecrets.targetName -}}
{{- else -}}
{{- .Values.existingSecret -}}
{{- end -}}
{{- end -}}

{{- define "ibrahim-service.image" -}}
{{- $img := index .root.Values.images .kind -}}
{{- printf "%s:%s" $img.repository (default .root.Chart.AppVersion $img.tag) -}}
{{- end -}}

{{/*
What each role IS — fixed by the code, not tuned per install: the entrypoint, the env
var its port is read from, what its probes hit. values.yaml `roles.*` holds what IS tuned.

  api / runtime / ingest   /healthz liveness (process only), /readyz readiness (DB, drain)
  worker / telemetry       one /healthz that pings the DB — readiness only. As liveness
                           it would restart every worker on a DB blip; a TCP check on the
                           same listener catches a wedged process without that.
*/}}
{{- define "ibrahim-service.roleSpecs" -}}
{{- $r := .Values.roles -}}
api:
  name: api
  image: node
  command: ["node", "dist/server.js"]
  processRole: api
  service: true
  ports:
    - {name: http, port: {{ $r.api.port }}, env: PORT}
  liveness: {httpGet: {path: /healthz, port: http}}
  readiness: {httpGet: {path: /readyz, port: http}}
worker:
  name: worker
  image: node
  command: ["node", "dist/worker.js"]
  # the Go telemetry worker owns the telemetry role while it runs — never both, never
  # neither (ecosystem.config.cjs): nothing else consumes telemetry-ingest
  args: {{ if $r.telemetryWorker.enabled }}["--exclude", "telemetry"]{{ else }}[]{{ end }}
  processRole: worker
  service: false
  ports:
    - {name: health, port: {{ $r.worker.healthPort }}, env: WORKER_HEALTH_PORT}
  liveness: {tcpSocket: {port: health}}
  readiness: {httpGet: {path: /healthz, port: health}}
runtime:
  name: runtime
  image: node
  command: ["node", "dist/runtime.js"]
  processRole: runtime
  service: true
  ports:
    - {name: http, port: {{ $r.runtime.port }}, env: RUNTIME_PORT}
  liveness: {httpGet: {path: /healthz, port: http}}
  readiness: {httpGet: {path: /readyz, port: http}}
ingest:
  name: ingest
  image: go
  command: ["/usr/local/bin/ibrahim-ingest"]
  processRole: ingest
  service: true
  ports:
    - {name: http, port: {{ $r.ingest.port }}, env: INGEST_PORT}
    {{- if $r.ingest.grpcPort }}
    - {name: grpc, port: {{ $r.ingest.grpcPort }}, env: INGEST_GRPC_PORT}
    {{- end }}
  liveness: {httpGet: {path: /healthz, port: http}}
  readiness: {httpGet: {path: /readyz, port: http}}
ingestNode:
  name: ingest
  image: node
  command: ["node", "dist/ingest.js"]
  processRole: ingest
  service: true
  ports:
    - {name: http, port: {{ $r.ingestNode.port }}, env: INGEST_PORT}
    {{- if $r.ingestNode.grpcPort }}
    - {name: grpc, port: {{ $r.ingestNode.grpcPort }}, env: INGEST_GRPC_PORT}
    {{- end }}
  liveness: {httpGet: {path: /healthz, port: http}}
  readiness: {httpGet: {path: /readyz, port: http}}
telemetryWorker:
  name: telemetry-worker
  image: go
  command: ["/usr/local/bin/ibrahim-telemetry-worker"]
  processRole: worker
  service: false
  ports:
    - {name: health, port: {{ $r.telemetryWorker.healthPort }}, env: TELEMETRY_WORKER_HEALTH_PORT}
  liveness: {tcpSocket: {port: health}}
  readiness: {httpGet: {path: /healthz, port: health}}
{{- end -}}

{{/* Roles to render, in a stable order. Fails on the one combination that cannot work. */}}
{{- define "ibrahim-service.enabledRoles" -}}
{{- if and .Values.roles.ingest.enabled .Values.roles.ingestNode.enabled -}}
{{- fail "roles.ingest (Go) and roles.ingestNode are the same process on the same ports — enable one" -}}
{{- end -}}
{{- $out := list -}}
{{- range $key := list "api" "worker" "runtime" "ingest" "ingestNode" "telemetryWorker" -}}
{{- if (index $.Values.roles $key).enabled -}}{{- $out = append $out $key -}}{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}


{{/* http or https, from whether the ingress terminates TLS. */}}
{{- define "ibrahim-service.scheme" -}}
{{- if .Values.ingress.tls.enabled -}}https{{- else -}}http{{- end -}}
{{- end -}}

{{/*
Env that follows from the ingress hosts — the same fact stated once. YAML map; empty
when the ingress is off. .Values.env and a role's env are merged OVER this.
*/}}
{{- define "ibrahim-service.derivedEnv" -}}
{{- $h := .Values.ingress.hosts -}}
{{- $s := include "ibrahim-service.scheme" . -}}
{{- if .Values.ingress.enabled }}
{{- if $h.api }}
PUBLIC_URL: {{ printf "%s://%s" $s $h.api | quote }}
{{- end }}
{{- if $h.app }}
WEB_URL: {{ printf "%s://%s" $s $h.app | quote }}
CORS_ORIGINS: {{ printf "%s://%s" $s $h.app | quote }}
{{- end }}
{{- if $h.ingest }}
TELEMETRY_INGEST_URL: {{ printf "%s://%s" $s $h.ingest | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/* Backend origin the browser calls: frontend.apiUrl, else the ingress api host. */}}
{{- define "ibrahim-service.frontendApiUrl" -}}
{{- if .Values.frontend.apiUrl -}}
{{- .Values.frontend.apiUrl -}}
{{- else if and .Values.ingress.enabled .Values.ingress.hosts.api -}}
{{- printf "%s://%s" (include "ibrahim-service.scheme" .) .Values.ingress.hosts.api -}}
{{- else -}}
{{- fail "frontend.enabled needs frontend.apiUrl or ingress.hosts.api: the UI has to be told where the API is" -}}
{{- end -}}
{{- end -}}

{{- define "ibrahim-service.frontendSiteUrl" -}}
{{- if .Values.frontend.siteUrl -}}
{{- .Values.frontend.siteUrl -}}
{{- else if and .Values.ingress.enabled .Values.ingress.hosts.app -}}
{{- printf "%s://%s" (include "ibrahim-service.scheme" .) .Values.ingress.hosts.app -}}
{{- end -}}
{{- end -}}
