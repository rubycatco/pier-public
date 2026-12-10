/** Reading, writing and removing the service's files, whichever manager runs it (serviceManager.ts). */

import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { plistEnvironment, plistProgram, renderPlist, systemLaunchd } from "./launchd.ts";
import { SERVICE_MARK, type InstalledService, type ServiceManager, type ServiceSpec } from "./serviceManager.ts";
import { environmentFileOf, parseEnvironmentFile, renderEnvironmentFile, renderUnit, systemSystemd, unitProgram } from "./systemd.ts";

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The service as its file has it, or undefined when there is none. */
export async function readService(service: ServiceManager): Promise<InstalledService | undefined> {
  const text = await readText(service.path);
  if (text === undefined) return undefined;
  const ours = text.includes(SERVICE_MARK);
  if (service.kind === "launchd") {
    return { ours, program: plistProgram(text), environment: plistEnvironment(text) };
  }
  const environment = ours ? parseEnvironmentFile((await readText(environmentFileOf(service.path))) ?? "") : {};
  return { ours, program: unitProgram(text), environment };
}

/** Writes the service's files, readable by their owner only, and checks them. */
export async function writeService(service: ServiceManager, label: string, spec: ServiceSpec): Promise<void> {
  await mkdir(dirname(service.path), { recursive: true });
  await mkdir(spec.pierHome, { recursive: true, mode: 0o700 });
  const files: [string, string][] = [];
  if (service.kind === "launchd") {
    files.push([service.path, renderPlist({ label, ...spec })]);
  } else {
    const environmentFile = environmentFileOf(service.path);
    // The variables first: the unit names them.
    files.push([environmentFile, renderEnvironmentFile(spec.environment)], [service.path, renderUnit({ ...spec, environmentFile })]);
  }
  for (const [path, text] of files) {
    await writeFile(path, text, { mode: 0o600 });
    await chmod(path, 0o600);
  }
  await service.lint();
}

/** Removes the service's files; the service must be booted out first. */
export async function removeServiceFiles(service: ServiceManager): Promise<void> {
  await rm(service.path, { force: true });
  if (service.kind === "systemd") {
    await rm(environmentFileOf(service.path), { force: true });
  }
}

/** This platform's service manager, or undefined where Pier has none. */
export function systemService(platform: NodeJS.Platform): ServiceManager | undefined {
  if (platform === "darwin") return systemLaunchd();
  if (platform === "linux") return systemSystemd();
  return undefined;
}
