{{/* Balance the browser, speech model and database across eligible hosts.
     A single-node installation still has one valid scheduling domain. */}}
{{- define "meeting.spread" -}}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: DoNotSchedule
    nodeTaintsPolicy: Honor
    labelSelector:
      matchExpressions:
        - key: app
          operator: In
          values: [{{ .Release.Name }}-server, {{ .Release.Name }}-speech, {{ .Release.Name }}-postgres]
{{- end -}}
