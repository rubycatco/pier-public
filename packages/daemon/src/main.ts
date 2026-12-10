// The `pier-daemon` process from a checkout: `pnpm --filter @pier/daemon start [command]`, and what
// deploy/launchd/pier-daemon.sh installs. Without a command it runs the daemon. In the npm package
// the same commands are `pier daemon …`.
import { daemonCommand } from "./command.ts";

const args = process.argv.slice(2);
process.exitCode = await daemonCommand(args.length === 0 ? ["run"] : args, process.env);
