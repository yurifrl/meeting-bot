FROM python:3.12-slim AS speech
WORKDIR /app
COPY desktop/requirements.txt .
ARG MODEL=base
ENV MODEL=$MODEL BIND=0.0.0.0 HF_HOME=/opt/models HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_XET=1
RUN pip install --no-cache-dir -r requirements.txt && python -c 'from faster_whisper import WhisperModel; import os; WhisperModel(os.environ["MODEL"],device="cpu",compute_type="int8")'
COPY desktop/speech.py .
ENV HF_HUB_OFFLINE=1
CMD ["python","speech.py"]

FROM oven/bun:1.4.4 AS tools
USER root
RUN bun install -g agent-browser@0.45.1 && install -m 0755 /root/.bun/install/global/node_modules/@agent-browser/cli-linux-*-gnu/bin/agent-browser /usr/local/bin/agent-browser

# One bot image, separate processes for the server, workers and offline Whisper.
FROM speech AS studio
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation tini pulseaudio pulseaudio-utils && rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 bun
COPY --from=tools /usr/local/bin/bun /usr/local/bin/agent-browser /usr/local/bin/
COPY *.js schema.sql package.json ./
COPY meet ./meet
COPY desktop/speech.js ./desktop/
COPY web ./web
COPY extension ./extension
RUN bun extension/build.js /tmp/folio-extension && cd /tmp/folio-extension && python -m zipfile -c /app/web/folio-extension.zip manifest.json worker.js content.js pair.js
COPY lab/peer.js lab/room.html ./lab/
ENV BIND=0.0.0.0 HOME=/home/bun
USER 1000:1000
RUN agent-browser --version && chromium --version && bun --version && pulseaudio --version && pactl --version
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["bun","server.js"]
