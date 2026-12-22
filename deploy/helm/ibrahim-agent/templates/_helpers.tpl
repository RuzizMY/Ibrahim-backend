{{- define "ibrahim-agent.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "ibrahim-agent.fullname" -}}
{{- printf "%s-%s" .Release.Name (include "ibrahim-agent.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "ibrahim-agent.labels" -}}
app.kubernetes.io/name: {{ include "ibrahim-agent.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/component: telemetry-agent
{{- end -}}

{{- define "ibrahim-agent.selectorLabels" -}}
app.kubernetes.io/name: {{ include "ibrahim-agent.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "ibrahim-agent.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "ibrahim-agent.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "ibrahim-agent.secretName" -}}
{{- if .Values.ibrahim.existingSecret -}}
{{- .Values.ibrahim.existingSecret -}}
{{- else -}}
{{- include "ibrahim-agent.fullname" . -}}
{{- end -}}
{{- end -}}
