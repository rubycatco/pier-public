## Before you upgrade

- Scripts your agents wrote for themselves that read `PIER_RUN_TOKEN` stop working in the Runs an upgraded computer starts. Have
  your agents look for that name in their notes and scripts, and get the change below ready.
- On a computer that runs from a checkout, end its Runs before you update it: "Running a computer from a checkout" in
  `docs/computers.md` has the steps. Computers with the installed service need nothing.

## Changed

- A Run's commands are no longer given `PIER_RUN_TOKEN`. `pier` works as before. A script that calls the API itself takes the
  `Authorization` header from the file `authorization` in the Run's directory, as in
  `curl -H "@$PIER_STATE_DIR/authorization" "$PIER_PROXY_URL/api/inbox"`.
