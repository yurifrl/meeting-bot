{{/* Prefer separate hosts. Never block database recovery when the remaining
     hosts lack the resources for an even spread. */}}
{{- define "meeting.spread" -}}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    nodeTaintsPolicy: Honor
    labelSelector:
      matchExpressions:
        - key: app
          operator: In
          values: [{{ .Release.Name }}-server, {{ .Release.Name }}-speech, {{ .Release.Name }}-postgres]
{{- end -}}
