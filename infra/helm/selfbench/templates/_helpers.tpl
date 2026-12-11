{{- define "selfbench.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "selfbench.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "selfbench.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ include "selfbench.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "selfbench.selectorLabels" -}}
app.kubernetes.io/name: {{ include "selfbench.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "selfbench.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "selfbench.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "selfbench.image" -}}
{{- printf "%s:%s" .Values.image.repository .Values.image.tag -}}
{{- end -}}

{{- define "selfbench.temporalAddress" -}}
{{- if .Values.temporal.address -}}
{{- .Values.temporal.address -}}
{{- else if .Values.temporal.bundled.enabled -}}
{{- printf "%s-temporal:7233" (include "selfbench.fullname" .) -}}
{{- else -}}
{{- fail "Set temporal.address or enable temporal.bundled.enabled" -}}
{{- end -}}
{{- end -}}

{{- define "selfbench.sharedSecretName" -}}
{{- if .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else -}}
{{- printf "%s-shared" (include "selfbench.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "selfbench.apiSecretName" -}}
{{- if .Values.secrets.existingApiSecret -}}
{{- .Values.secrets.existingApiSecret -}}
{{- else -}}
{{- printf "%s-api" (include "selfbench.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "selfbench.workerSecretName" -}}
{{- if .Values.secrets.existingWorkerSecret -}}
{{- .Values.secrets.existingWorkerSecret -}}
{{- else if .Values.secrets.workerOnly.apiToken -}}
{{- printf "%s-worker" (include "selfbench.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "selfbench.temporalTlsVolumeMount" -}}
{{- if .Values.temporal.tls.existingSecret -}}
- name: temporal-tls
  mountPath: /etc/selfbench/temporal-tls
  readOnly: true
{{- end -}}
{{- end -}}

{{- define "selfbench.temporalTlsVolume" -}}
{{- if .Values.temporal.tls.existingSecret -}}
- name: temporal-tls
  secret:
    secretName: {{ .Values.temporal.tls.existingSecret | quote }}
{{- end -}}
{{- end -}}

{{- define "selfbench.localArtifactsVolumeMount" -}}
{{- if eq .Values.artifacts.backend "local" -}}
- name: artifacts
  mountPath: {{ .Values.artifacts.local.directory | quote }}
{{- end -}}
{{- end -}}

{{- define "selfbench.localArtifactsVolume" -}}
{{- if eq .Values.artifacts.backend "local" -}}
- name: artifacts
  persistentVolumeClaim:
    claimName: {{ required "artifacts.local.existingClaim (a ReadWriteMany PVC) is required when artifacts.backend is local" .Values.artifacts.local.existingClaim | quote }}
{{- end -}}
{{- end -}}
