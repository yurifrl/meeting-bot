# TailRemote v2.5.1, plus the authenticated Folio stream mode.
FROM ubuntu:24.04 AS native
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 ca-certificates curl cmake ninja-build gcc libc6-dev pkg-config patch \
 libwayland-dev libdrm-dev wayland-protocols libssl-dev libpam0g-dev libx264-dev libsystemd-dev libpipewire-0.3-dev libei-dev
WORKDIR /src
ARG TAILREMOTE_REV=28e6ea60d7825843161a8447ddccc0a96d4c4b8b
RUN curl -fsSL --retry 3 "https://codeload.github.com/LewisOrton/tailremote/tar.gz/$TAILREMOTE_REV" -o /tmp/source.tar.gz && \
 echo "5048a0951587cbef4ffd0ca2959a6f7a9fb0418a4fe18e4afdb62066df0883b2  /tmp/source.tar.gz" | sha256sum -c - && \
 tar xzf /tmp/source.tar.gz --strip-components=1
COPY folio.patch .
COPY stream.c linux/src/
RUN patch -p1 < folio.patch && \
 cmake -S linux -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DTAILREMOTE_VERSION=2.5.1-folio -DBUILD_TESTING=OFF && \
 cmake --build build --target tailremote --parallel 3 && build/tailremote --version

FROM oven/bun:1.4.4 AS bun
FROM ubuntu:24.04 AS base
# Use the default Adwaita theme. Omit Ubuntu’s extra file-type icons.
RUN echo 'path-exclude=/usr/share/icons/Humanity/*' > /etc/dpkg/dpkg.cfg.d/folio-icons

FROM scratch AS freefall-source
ADD --checksum=sha256:69aee1d64dd06882d5d44098fb7bec14122875d0f43bcfa56da27fb7dc80bf2f \
 https://codeload.github.com/walidboulanouar/freefall/tar.gz/refs/tags/v0.3.2 /freefall.tar.gz

FROM base AS freefall-python
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 ca-certificates python3-venv && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY --from=freefall-source /freefall.tar.gz /tmp/
RUN tar xzf /tmp/freefall.tar.gz --strip-components=1 && \
 python3 -m venv /usr/local/lib/freefall/python && \
 /usr/local/lib/freefall/python/bin/python3 -I -m pip install --no-cache-dir --no-compile \
 --only-binary=:all: --no-binary=freefall .

# Use the same offline engine in the desktop gateway and the standalone Listener.
FROM freefall-python AS voice
ARG MODEL=base
ENV HF_HOME=/opt/models HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_XET=1
COPY requirements.txt /tmp/speech.txt
RUN /usr/local/lib/freefall/python/bin/python3 -I -m pip install --no-cache-dir --no-compile --only-binary=:all: -r /tmp/speech.txt && \
    /usr/local/lib/freefall/python/bin/python3 -I -c 'import os; from faster_whisper import WhisperModel; WhisperModel(os.environ["MODEL"],device="cpu",compute_type="int8")'

FROM base AS desktop
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 sway swaybg grim wtype ca-certificates dbus-daemon fuzzel mousepad thunar netsurf-gtk galculator drawing \
 wl-clipboard fonts-dejavu-core adwaita-icon-theme tini python3 python3-gi python3-gi-cairo gir1.2-gtk-3.0 \
 libx264-164 libxkbcommon0 libssl3t64 libpam0g libpipewire-0.3-0t64 libei1 && rm -rf /var/lib/apt/lists/*
# Fuzzel searches only these packaged desktop entries. The search string is
# never a command. Restore the normal data paths for each launched application.
RUN <<'EOF'
set -eu
mkdir -p /opt/folio/applications
application() {
    binary=$(command -v "$1")
    printf '[Desktop Entry]\nType=Application\nName=%s\nGenericName=%s\nExec=%s\n' \
        "$2" "$3" "$binary${4:+ $4}" > "/opt/folio/applications/$1.desktop"
}
application netsurf-gtk Browser 'NetSurf Web Browser' about:blank
application galculator Calculator 'Scientific Calculator'
application drawing Drawing 'Image Editor'
application thunar Files 'File Manager'
application mousepad 'Text Editor' 'Notes'
application python3 'Speech Debugger' 'Record, play and transcribe audio' '/opt/folio/debugger.py'
EOF
COPY <<'EOF' /opt/folio/fuzzel.ini
[main]
launch-prefix=/usr/bin/env -u XDG_DATA_HOME -u XDG_DATA_DIRS
layer=overlay
# The Wayland seat can briefly lose focus between virtual input devices.
exit-on-keyboard-focus-loss=no
prompt="Apps  "
font=DejaVu Sans:size=12
icons-enabled=no
lines=6
horizontal-pad=20
vertical-pad=12
inner-pad=6

[colors]
background=fcfdfbff
text=18362eff
match=126444ff
selection=1d5745ff
selection-text=ffffffff
selection-match=b9f2d6ff
border=83c9aaff
EOF
COPY --from=bun /usr/local/bin/bun /usr/local/bin/
COPY --from=native /src/build/tailremote /usr/local/bin/
COPY --from=native /src/LICENSE /src/THIRD_PARTY_LICENSES.md /usr/share/doc/tailremote/
COPY --from=voice /usr/local/lib/freefall /usr/local/lib/freefall
COPY --from=voice /opt/models /opt/models
COPY --from=freefall-python /src/LICENSE /usr/share/doc/freefall/LICENSE
RUN tailremote --version
ENV HOME=/home/ubuntu XDG_RUNTIME_DIR=/tmp/folio-runtime XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=sway \
 WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman GDK_BACKEND=wayland
WORKDIR /home/ubuntu
COPY --chmod=755 start-gateway.sh test.sh /opt/folio/
COPY debugger.py test_debugger.py debug-audio.js debug-audio.test.js /opt/folio/
COPY boot.sh sway.conf gateway.js speech.js speech.py test_speech.py agent.py test_agent.py intake.py test_intake.py smoke.js /opt/folio/
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["bash","/opt/folio/boot.sh"]

# The local labs share an X11 desktop and virtual meeting audio.
FROM base AS x11
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 ca-certificates curl openbox xvfb python3-tk fonts-dejavu-core \
 dbus-x11 pulseaudio pulseaudio-utils libasound2-plugins libxdo3 libxtst6 libxrandr2 libxkbcommon-x11-0 \
 libxcb-shape0 libxcb-xfixes0 libxcb-randr0 libxcb-shm0 libxcb-xtest0 libxi6 libgl1 libegl1 libgtk-3-0t64 \
 xterm mousepad thunar netsurf-gtk xdotool tini && apt-get clean && rm -rf /var/lib/apt/lists/*
ENV DISPLAY=:99 XDG_SESSION_TYPE=x11 XDG_RUNTIME_DIR=/tmp/folio-runtime HOME=/home/ubuntu
USER 1000:1000
WORKDIR /home/ubuntu
COPY --chown=ubuntu board.py version lab.sh /opt/folio/
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["dbus-run-session","--","bash","/opt/folio/lab.sh"]

FROM x11 AS agent-runtime
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 libnss3 libxss1 libgbm1 libpipewire-0.3-0t64 && rm -rf /var/lib/apt/lists/*
USER ubuntu

# Freefall v0.3.2 ships an x86-only AppImage. Build both halves natively
# for ARM64, retaining its Linux launcher and loopback-only server defaults.
FROM rust:1.98.1-slim-bookworm AS freefall-client
RUN test "$(dpkg --print-architecture)" = arm64 && apt-get update && \
 apt-get install -y --no-install-recommends libpipewire-0.3-dev clang pkg-config && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY --from=freefall-source /freefall.tar.gz /tmp/
RUN tar xzf /tmp/freefall.tar.gz --strip-components=1 && \
 cargo build --release --locked --jobs 2 --manifest-path clients/Cargo.toml -p freefall-linux --features pipewire && \
 install -D -s clients/target/release/freefall-linux /out/usr/bin/freefall-linux && \
 install -m 755 clients/linux/packaging/AppRun /out/AppRun && \
 install -Dm644 LICENSE /out/LICENSE && mkdir -p /out/usr/share/freefall && touch /out/usr/share/freefall/needs-libpipewire

FROM agent-runtime AS freefall-arm64
COPY --from=freefall-python /usr/local/lib/freefall /usr/local/lib/freefall
COPY --from=freefall-client /out/ /usr/local/lib/freefall/
USER root
RUN ln -s /usr/local/lib/freefall/AppRun /usr/local/bin/freefall
USER ubuntu
RUN freefall brain --help >/dev/null
# The upstream client prints usage and exits 2 on --help.
RUN freefall client --help 2>&1 | grep -q '^usage:'

FROM agent-runtime AS agent-lab-amd64
USER root
COPY install-agents.sh /opt/folio/
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends squashfs-tools && \
 bash /opt/folio/install-agents.sh && rm -rf /var/lib/apt/lists/*
USER ubuntu

# Package the locked Linux app with the ARM64 version of its Electron runtime.
FROM node:24-bookworm-slim AS opensky-build
RUN test "$(dpkg --print-architecture)" = arm64 && apt-get update && \
 apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
WORKDIR /out/resources/app
ADD --checksum=sha256:db8ae3de4b691f7640b6be8e71bd178fa5e480d4cc7bbb66e5f9344a7f177a12 \
 https://codeload.github.com/saadkamal/opensky/tar.gz/refs/tags/v0.9.18 /tmp/opensky.tar.gz
RUN tar xzf /tmp/opensky.tar.gz --strip-components=1 opensky-0.9.18/app opensky-0.9.18/assets \
 opensky-0.9.18/.npmrc opensky-0.9.18/package.json opensky-0.9.18/package-lock.json opensky-0.9.18/LICENSE \
 opensky-0.9.18/packaging/omarchy/opensky.lua && \
 npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && \
 rm -rf node_modules/koffi node_modules/@koromix node_modules/@tesseract.js-data/eng/4.0.0 && \
 cp LICENSE assets/icon.png packaging/omarchy/opensky.lua /out/resources/
ADD --checksum=sha256:34f0aa414768e9703a00dc64fcd9e318ed4a65fa182e4ccac5e6b2e86c1121a8 \
 https://github.com/electron/electron/releases/download/v45.7.0/electron-v45.7.0-linux-arm64.zip /tmp/electron.zip
RUN unzip -q /tmp/electron.zip -d /out && mv /out/electron /out/opensky && rm /out/resources/default_app.asar

FROM agent-runtime AS opensky-arm64
COPY --from=opensky-build /out/ /usr/local/lib/opensky/
USER root
RUN ln -s /usr/local/lib/opensky/opensky /usr/local/bin/opensky
USER ubuntu
RUN ELECTRON_RUN_AS_NODE=1 opensky -e 'if (process.arch !== "arm64") process.exit(1)'

FROM opensky-arm64 AS agent-lab-arm64
COPY --from=freefall-arm64 /usr/local/lib/freefall /usr/local/lib/freefall
USER root
RUN ln -s /usr/local/lib/freefall/AppRun /usr/local/bin/freefall
USER ubuntu

FROM agent-lab-${TARGETARCH} AS agent-lab

FROM x11 AS lab
USER root
RUN case "$(uname -m)" in \
 aarch64) digest=a779def48c5e4b6a57bf46b86e6bbbeb66deb7ae17766f47674a1f1da9d5843c ;; \
 x86_64) digest=6c64b9d9e853a53164dc81fe7acb91f263c5de068c850fa8fd3ecc34d60ca0ec ;; \
 *) exit 1 ;; esac && \
 curl -fsSL "https://github.com/lymvista/DeskDive/releases/download/v0.4.2/deskdive-$(uname -m)-unknown-linux-gnu.tar.gz" -o /tmp/dd.tar.gz && \
 echo "$digest  /tmp/dd.tar.gz" | sha256sum -c - && mkdir /tmp/dd && tar xzf /tmp/dd.tar.gz -C /tmp/dd && \
 install "$(find /tmp/dd -type f -name deskdive | head -1)" /usr/local/bin/deskdive && deskdive --version
USER ubuntu
