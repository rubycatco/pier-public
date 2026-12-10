#!/usr/bin/env node
// Model a machine with verbose output enabled. Only the side-question settings can override it.
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("2.1.337 (Claude Code)");
} else if (args.includes("--fork-session")) {
  const settings = JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}");
  const result = {
    type: "result", subtype: "success", is_error: false, result: "CI is running.",
    session_id: args[args.indexOf("--session-id") + 1],
    usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 7 },
  };
  console.log(JSON.stringify(settings.verbose === false && settings.disableAllHooks === true ? result : [result]));
}
