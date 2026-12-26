FROM python:3.12-slim AS speech
WORKDIR /app
COPY requirements.txt .
ARG MODEL=tiny
ENV MODEL=$MODEL BIND=0.0.0.0 HF_HOME=/opt/models HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_XET=1
RUN pip install --no-cache-dir -r requirements.txt && python -c 'from faster_whisper import WhisperModel; import os; WhisperModel(os.environ["MODEL"],device="cpu",compute_type="int8")'
COPY speech.py .
ENV HF_HUB_OFFLINE=1
CMD ["python","speech.py"]

FROM oven/bun:1.4.4 AS assets
USER root
RUN bun install -g agent-browser@0.45.1 && install -m 0755 /root/.bun/install/global/node_modules/@agent-browser/cli-linux-*-gnu/bin/agent-browser /usr/local/bin/agent-browser
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY web/vnc.js web/vnc.js
RUN bun build web/vnc.js --target browser --outdir /assets

# One bot image, separate processes for the server, workers and offline Whisper.
FROM speech AS studio
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation tini && rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 bun
COPY --from=assets /usr/local/bin/bun /usr/local/bin/agent-browser /usr/local/bin/
COPY --from=assets /assets ./assets
COPY *.js schema.sql package.json ./
COPY meet ./meet
COPY web ./web
COPY lab/peer.js lab/room.html ./lab/
ENV BIND=0.0.0.0 HOME=/home/bun
USER 1000:1000
RUN agent-browser --version && chromium --version && bun --version
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["bun","server.js"]
