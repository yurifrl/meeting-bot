FROM python:3.12-slim AS speech
WORKDIR /app
COPY requirements.txt .
ARG MODEL=tiny
ENV MODEL=$MODEL BIND=0.0.0.0 HF_HUB_DISABLE_TELEMETRY=1
RUN pip install --no-cache-dir -r requirements.txt && python -c 'from faster_whisper import WhisperModel; import os; WhisperModel(os.environ["MODEL"],device="cpu",compute_type="int8")'
COPY speech.py .
ENV HF_HUB_OFFLINE=1
CMD ["python","speech.py"]

FROM oven/bun:1.4.4 AS studio
USER root
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation && rm -rf /var/lib/apt/lists/* && bun install -g agent-browser@0.45.1
# The global Bun install lives under /root. Expose only the native CLI to bun.
RUN install -m 0755 /root/.bun/install/global/node_modules/@agent-browser/cli-linux-*-gnu/bin/agent-browser /usr/local/bin/agent-browser
WORKDIR /app
COPY chat.js board.js runtime.js db.js media.js server.js stream.js worker.js tools.js schema.sql package.json ./
COPY meet ./meet
COPY web ./web
COPY lab/peer.js lab/room.html ./lab/
ENV BIND=0.0.0.0 HOME=/home/bun
USER bun
RUN agent-browser --version && chromium --version
CMD ["bun","server.js"]
