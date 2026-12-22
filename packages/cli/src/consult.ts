/**
 * `pier consult` (T-1386): an agent asks its channel's advisors, other models that see only what it sends, for a
 * second opinion, and waits for their answers. Only an agent's Run may ask; the Run's conversation decides the channel.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

import {
  consultRunLine,
  formatMinute,
  PANEL_LIMITS,
  QUOTE_GUTTER,
  type ConsultFileDto,
  type ConsultRequestBody,
  type PanelResponse,
} from "@pier/shared/protocol";

import { UsageError } from "./api.ts";
import { parseArgs } from "./arguments.ts";
import { postWithIdempotentRetry, waitForPanel, type PanelCliContext } from "./panels.ts";

const USAGE =
  'pier consult [--advisor <name>]... [--all] [--new] [--file <path>|-]... "<question>", or pier consult --panel <id> to wait for one already asked.';

async function standardInputText(): Promise<string> {
  if (process.stdin.isTTY) throw new UsageError("--file - reads the file from standard input, and nothing is piped in.");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function readFiles(paths: readonly string[]): Promise<ConsultFileDto[]> {
  if (paths.filter((path) => path === "-").length > 1) throw new UsageError("Standard input can be read once: give --file - at most once.");
  const files: ConsultFileDto[] = [];
  for (const path of paths) {
    if (path === "-") {
      // oxlint-disable-next-line no-await-in-loop -- At most one file comes from standard input.
      files.push({ name: "stdin", text: await standardInputText() });
      continue;
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      throw new UsageError(`Cannot read ${path}: ${(error as Error).message}`);
    }
    files.push({ name: basename(path), text });
  }
  return files;
}

const gutter = (text: string): string =>
  text
    .split("\n")
    .map((line) => QUOTE_GUTTER + line)
    .join("\n");

/** Each advisor's line, then its answer or why it gave none. */
export function formatConsult({ panel, replayed }: PanelResponse): string {
  if (panel.status === "running") {
    return `Consult ${panel.id}${replayed === true ? " (asked before)" : ""} is still running; its answers come by ${formatMinute(panel.deadline_at)}. Wait for them: pier consult --panel ${panel.id}`;
  }
  const blocks = panel.models.map((run) => {
    const line = consultRunLine(run);
    return run.status === "completed" && run.body != null && run.body !== "" ? `${line}\n${gutter(run.body.trimEnd())}` : line;
  });
  return blocks.join("\n\n");
}

const answered = (response: PanelResponse): boolean => response.panel.models.some((run) => run.status === "completed");

export async function consultCommand({ client, show }: PanelCliContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      advisor: { type: "string", multiple: true, default: [] },
      all: { type: "boolean", default: false },
      new: { type: "boolean", default: false },
      file: { type: "string", multiple: true, default: [] },
      panel: { type: "string" },
    },
  });

  if (values.panel !== undefined) {
    if (positionals.length > 0 || values.advisor.length > 0 || values.all || values.new || values.file.length > 0) {
      throw new UsageError(`--panel waits for a consult already asked; it takes nothing else. ${USAGE}`);
    }
    const response = await waitForPanel(client, await client.get<PanelResponse>(`/api/panels/${encodeURIComponent(values.panel)}?wait=25`));
    show(response, formatConsult);
    return answered(response) ? 0 : 1;
  }

  const question = positionals.join(" ").trim();
  if (question === "") throw new UsageError(`Ask a question: ${USAGE}`);
  if (values.all && values.advisor.length > 0) throw new UsageError("--all asks every advisor; leave out --advisor, or name each one you want.");
  const files = await readFiles(values.file);
  const length = question.length + files.reduce((sum, file) => sum + file.name.length + file.text.length, 0);
  if (length > PANEL_LIMITS.consultQuestionLength) {
    throw new UsageError(
      `The question and its files come to ${length} characters; an advisor takes at most ${PANEL_LIMITS.consultQuestionLength}. Send the parts that matter.`,
    );
  }

  const body: ConsultRequestBody = {
    question,
    idempotency_key: randomUUID(),
    ...(files.length === 0 ? {} : { files }),
    ...(values.advisor.length === 0 ? {} : { advisors: values.advisor }),
    ...(values.all ? { all: true } : {}),
    ...(values.new ? { new: true } : {}),
  };
  const started = await postWithIdempotentRetry<PanelResponse>(client, "/api/consult", body as unknown as Record<string, unknown>);
  if (started.panel.status === "running") {
    process.stderr.write(
      `Asked ${started.panel.models.map((run) => run.advisor ?? run.runtime).join(", ")} in ${started.panel.conversation.target}; the answers come by ${formatMinute(started.panel.deadline_at)}. ` +
        `If this command is cut off, wait for them with pier consult --panel ${started.panel.id}\n`,
    );
  }
  const response = await waitForPanel(client, started);
  show(response, formatConsult);
  return answered(response) ? 0 : 1;
}
