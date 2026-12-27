FROM ubuntu:24.04 AS desktop
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
 ca-certificates curl openbox python3-tk fonts-dejavu-core \
 dbus-x11 pulseaudio pulseaudio-utils libasound2-plugins libxdo3 libxtst6 libxrandr2 libxkbcommon-x11-0 \
 libxcb-shape0 libxcb-xfixes0 libxcb-randr0 libxcb-shm0 libxcb-xtest0 libxi6 libgl1 libegl1 libgtk-3-0t64 \
 xterm mousepad thunar netsurf-gtk xdotool tini && apt-get clean && rm -rf /var/lib/apt/lists/*
ENV DISPLAY=:99 XDG_SESSION_TYPE=x11 XDG_RUNTIME_DIR=/tmp/folio-runtime HOME=/home/ubuntu
USER 1000:1000
WORKDIR /home/ubuntu
COPY --chown=ubuntu . /opt/folio/
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["dbus-run-session","--","bash","/opt/folio/boot.sh"]

# Only the local desktop lab needs the automation driver.
FROM desktop AS lab
USER root
RUN apt-get update && apt-get install -y --no-install-recommends xvfb && rm -rf /var/lib/apt/lists/*
RUN case "$(uname -m)" in \
 aarch64) digest=a779def48c5e4b6a57bf46b86e6bbbeb66deb7ae17766f47674a1f1da9d5843c ;; \
 x86_64) digest=6c64b9d9e853a53164dc81fe7acb91f263c5de068c850fa8fd3ecc34d60ca0ec ;; \
 *) exit 1 ;; esac && \
 curl -fsSL "https://github.com/lymvista/DeskDive/releases/download/v0.4.2/deskdive-$(uname -m)-unknown-linux-gnu.tar.gz" -o /tmp/dd.tar.gz && \
 echo "$digest  /tmp/dd.tar.gz" | sha256sum -c - && mkdir /tmp/dd && tar xzf /tmp/dd.tar.gz -C /tmp/dd && \
 install "$(find /tmp/dd -type f -name deskdive | head -1)" /usr/local/bin/deskdive && deskdive --version
USER ubuntu
