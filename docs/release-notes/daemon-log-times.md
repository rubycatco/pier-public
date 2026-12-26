## Changed

- Each line of a computer's daemon log, `~/.pier/daemon.log` or `pier daemon logs`, now begins with when it was written, in UTC,
  such as `2026-12-25T09:05:07.040Z`. A script that matches the beginning of a line has to allow for it. Update each computer to
  get it. `pier daemon run` in a terminal prints as before.
