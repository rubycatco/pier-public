# A clean Linux computer for deploy/install-check/check.ts: Ubuntu with systemd and a user session, and no Node.js.
FROM ubuntu:24.04
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session curl ca-certificates procps \
  && rm -rf /var/lib/apt/lists/*
# Lingering on, as `loginctl enable-linger pat` leaves it: pat's service manager starts with the computer.
RUN useradd --create-home --shell /bin/bash pat && mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/pat
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
