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

FROM base AS desktop
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 sway swaybg dbus-daemon mousepad thunar fonts-dejavu-core adwaita-icon-theme tini \
 libx264-164 libxkbcommon0 libssl3t64 libpam0g libpipewire-0.3-0t64 libei1 && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/
COPY --from=native /src/build/tailremote /usr/local/bin/
COPY --from=native /src/LICENSE /src/THIRD_PARTY_LICENSES.md /usr/share/doc/tailremote/
RUN tailremote --version
ENV HOME=/home/ubuntu XDG_RUNTIME_DIR=/tmp/folio-runtime XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=sway \
 WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman GDK_BACKEND=wayland
WORKDIR /home/ubuntu
COPY --chmod=755 start-gateway.sh test.sh /opt/folio/
COPY boot.sh sway.conf gateway.js smoke.js /opt/folio/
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

FROM x11 AS agent-lab
USER root
COPY install-agents.sh /opt/folio/
RUN test "$(dpkg --print-architecture)" = amd64 && apt-get update && \
 DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 libnss3 libxss1 libgbm1 libpipewire-0.3-0t64 squashfs-tools && \
 bash /opt/folio/install-agents.sh && rm -rf /var/lib/apt/lists/*
USER ubuntu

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
