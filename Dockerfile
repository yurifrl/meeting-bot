FROM python:3.12-slim AS speech
WORKDIR /app
COPY requirements.txt .
ARG MODEL=tiny
ENV MODEL=$MODEL BIND=0.0.0.0 HF_HOME=/opt/models HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_XET=1
RUN pip install --no-cache-dir -r requirements.txt && python -c 'from faster_whisper import WhisperModel; import os; WhisperModel(os.environ["MODEL"],device="cpu",compute_type="int8")'
COPY speech.py .
ENV HF_HUB_OFFLINE=1
CMD ["python","speech.py"]

FROM oven/bun:1.4.4 AS tools
USER root
RUN bun install -g agent-browser@0.45.1 && install -m 0755 /root/.bun/install/global/node_modules/@agent-browser/cli-linux-*-gnu/bin/agent-browser /usr/local/bin/agent-browser

# Keep Freefall's pinned dependencies separate from Whisper's.
FROM python:3.12-slim AS planner
ADD --checksum=sha256:69aee1d64dd06882d5d44098fb7bec14122875d0f43bcfa56da27fb7dc80bf2f \
 https://codeload.github.com/walidboulanouar/freefall/tar.gz/refs/tags/v0.3.2 /tmp/freefall.tar.gz
WORKDIR /src
RUN tar xzf /tmp/freefall.tar.gz --strip-components=1 && \
 python -m venv /opt/freefall && \
 /opt/freefall/bin/python -m pip install --no-cache-dir --no-compile --only-binary=:all: --no-binary=freefall .

# One bot image, separate processes for the server, workers and offline Whisper.
FROM speech AS studio
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation tini && rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 bun
COPY --from=tools /usr/local/bin/bun /usr/local/bin/agent-browser /usr/local/bin/
COPY --from=planner /opt/freefall /opt/freefall
COPY *.js schema.sql package.json ./
COPY meet ./meet
COPY web ./web
COPY lab/peer.js lab/room.html ./lab/
ENV BIND=0.0.0.0 HOME=/home/bun
USER 1000:1000
RUN agent-browser --version && chromium --version && bun --version
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["bun","server.js"]
