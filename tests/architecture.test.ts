/**
 * Source boundaries from docs/SUBSTRATE_AND_STACK.md §1.1, §1.2, §3.1 and docs/DESIGN.md §3.2 item 13 and §4.5.
 *
 * These are checked by scanning source text, not by a lint rule: the OAR adapters are
 * loaded with dynamic `import()` and computed specifiers, which import lint rules do not see.
 * The scan fails closed, so a boundary name inside a comment also counts.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync, Visitor, type Expression } from "oxc-parser";
import { describe, expect, it } from "vitest";

interface SourceFile {
  /** Repository-relative path with forward slashes. */
  readonly path: string;
  readonly source: string;
}

const OAR = "@botiverse/oar";
const OAR_HOME = "packages/daemon/src/runtime/";
const PROTOCOL_HOME = "packages/shared/src/protocol/";
const CLI_HOME = "packages/cli/";
const WEB_HOME = "packages/web/";
const WEB_SRC_HOME = "packages/web/src/";
const WEB_TIME_HOME = WEB_SRC_HOME + "time.ts";
const DESIGN_HOME = "packages/design/";
const DESIGN_SRC_HOME = DESIGN_HOME + "src/";
const DESIGN_SAMPLES_HOME = DESIGN_HOME + "samples/";
/** What the controls and their samples may import beside their own files. */
const DESIGN_IMPORT = /^(?:react(?:\/.+)?|@base-ui\/react(?:\/.+)?|@pier\/shared\/protocol)$/;

const EDITOR_SRC_HOME = "packages/editor/src/";
/** What the editor of a Doc may import beside its own files: React, CodeMirror and what reads Markdown. */
const EDITOR_IMPORT = /^(?:react(?:\/.+)?|@codemirror\/[\w-]+|unified|remark-parse|remark-gfm|micromark-util-decode-string)$/;
/** What a file imports, exports from elsewhere or loads later, as written. One that is not a plain string is given as its code in parentheses, so that a variable named `react` is not taken for the package. */
function importedBy(path: string, source: string): string[] {
  const { program, errors } = parseSync(path, source);
  if (errors.length > 0) throw new Error(`${path}: ${errors[0]!.message}`);
  const found: string[] = [];
  const take = (from: Expression | null) => {
    if (from) found.push(from.type === "Literal" && typeof from.value === "string" ? from.value : `(${source.slice(from.start, from.end)})`);
  };
  new Visitor({
    ImportDeclaration: (node) => take(node.source),
    ExportNamedDeclaration: (node) => take(node.source),
    ExportAllDeclaration: (node) => take(node.source),
    ImportExpression: (node) => take(node.source),
    TSImportType: (node) => take(node.source),
  }).visit(program);
  return found;
}

const RAW_WEB_DATE_TIME =
  /\bIntl\.DateTimeFormat\b|\.(?:toLocaleDateString|toLocaleTimeString|toDateString|toTimeString|getFullYear|getMonth|getDate|getDay|getHours|getMinutes|getSeconds)\s*\(|(?:new\s+Date\s*\([^)]*\)|\b(?:at|date|now|parsed|when|createdAt|updatedAt|startedAt|endedAt)\b)\s*\.toLocaleString\s*\(|\btoLocaleString\s*\(\s*undefined\b|\.toLocaleString\s*\([^)]*\b(?:hour|minute|second|month|day|year|weekday|dateStyle|timeStyle|timeZone)\s*:/;

const OAR_ROOT_ENTRY = /(['"`])@botiverse\/oar\1/;
const SHARED_ENTRY_OTHER_THAN_PROTOCOL = /@pier\/shared(?!\/protocol['"`])/;
const MODULE_SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(['"`])([^'"`]+)\1/g;

const SERVER_HOME = "packages/server/src/";
const PERMISSIONS = SERVER_HOME + "auth/permissions.ts";
// Match role operands in either order, including bracket access and destructured variables.
// An optional role in an update request may still be checked for presence.
const roleField = String.raw`(?:\brole\b|\[\s*["']role["']\s*\])`;
const equality = String.raw`(?:===?|!==?)(?!=)`;
const inlineRoleComparison = new RegExp([
  String.raw`${roleField}\s*${equality}\s*(?!(?:undefined|null)\b)\S`,
  String.raw`(?:["'\`](?:owner|admin|member)["'\`]|\b(?!(?:undefined|null)\b)[\w$]+)\s*${equality}\s*(?:[\w?.]+)?${roleField}`,
  String.raw`\b(?:eq|ne|inArray|notInArray|switch)\s*\(\s*(?:[\w?.]+)?${roleField}\s*[,)]`,
  String.raw`\.includes\s*\(\s*(?:[\w?.]+)?${roleField}\s*\)`,
].join("|"));

/**
 * What an event says is for people: the server goes by its metadata (docs/DESIGN.md §3.2 item 13). So no pattern is held
 * against the text of a message, in SQL or here, but in these files. A text put into a variable first is not seen.
 */
const READS_MESSAGE_TEXT: ReadonlyMap<string, string> = new Map([
  [SERVER_HOME + "tasks/taskFlow.ts", "changes to a Task from before they were kept in fields (T-2604)"],
  [SERVER_HOME + "conversations/threadDelete.ts", "finds what refers to a thread, wherever it is written"],
]);
const inSqlText = String.raw`\$\{\s*messages\.content\s*\}\s*(?:!?~~?\*?|(?:not\s+)?(?:i?like|similar\s+to)\b)`;
const matchedText = new RegExp([
  inSqlText,
  String.raw`\b(?:not)?i?like\s*\(\s*messages\.content\b`,
  String.raw`\b(?:event|message|row)\??\.content\)?\s*\.(?:match|matchAll|search|startsWith|endsWith|includes)\s*\(`,
  String.raw`\.(?:test|exec)\s*\(\s*(?:event|message|row)\??\.content\b`,
].join("|"), "i");

function findBoundaryViolations(files: readonly SourceFile[]): string[] {
  const violations: string[] = [];

  for (const { path, source } of files) {
    if (path.startsWith(SERVER_HOME) && !path.endsWith(".test.ts") && path !== PERMISSIONS && inlineRoleComparison.test(source)) {
      violations.push(`${path}: check workspace roles in ${PERMISSIONS}`);
    }

    if (path.startsWith(SERVER_HOME) && !path.endsWith(".test.ts") &&
        path !== SERVER_HOME + "admin.ts" && path !== SERVER_HOME + "main.ts" && /\bserverCommand\b/.test(source)) {
      violations.push(`${path}: only the local pier-server command can act without an authenticated actor`);
    }

    if (path.startsWith(SERVER_HOME) && !/\.(?:test|scenarios)\.ts$/.test(path) && !READS_MESSAGE_TEXT.has(path) && matchedText.test(source)) {
      violations.push(`${path}: decide by the metadata of a message, not by its words`);
    }

    if (source.includes(OAR)) {
      if (!path.startsWith(OAR_HOME)) {
        violations.push(`${path}: ${OAR} may appear only under ${OAR_HOME}`);
      } else if (OAR_ROOT_ENTRY.test(source)) {
        violations.push(`${path}: import an OAR adapter subpath, never the root entry`);
      }
    }

    if (path.startsWith(PROTOCOL_HOME)) {
      for (const [, , specifier] of source.matchAll(MODULE_SPECIFIER)) {
        if (specifier === undefined) continue;
        const target = posix.join(posix.dirname(path), specifier);
        if (!specifier.startsWith(".") || !target.startsWith(PROTOCOL_HOME)) {
          violations.push(`${path}: protocol must stay dependency-free, found "${specifier}"`);
        }
      }
    }

    if (path.startsWith(CLI_HOME) && SHARED_ENTRY_OTHER_THAN_PROTOCOL.test(source)) {
      violations.push(`${path}: the CLI may import only @pier/shared/protocol`);
    }

    // The core entry brings Zod along, into every browser that opens the page.
    if ((path.startsWith(WEB_HOME) || path.startsWith(DESIGN_HOME)) && SHARED_ENTRY_OTHER_THAN_PROTOCOL.test(source)) {
      violations.push(`${path}: the web page and its controls may import only @pier/shared/protocol`);
    }

    // The controls are to work in a page that is not Pier's, so nothing of the page comes into them (T-1974). A sample
    // shows no more than that, or a reader would try something the package does not have.
    const sample = path.startsWith(DESIGN_SAMPLES_HOME);
    if ((sample || path.startsWith(DESIGN_SRC_HOME)) && !path.endsWith(".test.ts")) {
      for (const [, , specifier] of source.matchAll(MODULE_SPECIFIER)) {
        if (specifier === undefined || SHARED_ENTRY_OTHER_THAN_PROTOCOL.test(specifier)) continue;
        const target = specifier.startsWith(".") ? posix.join(posix.dirname(path), specifier) : "";
        const own = target.startsWith(DESIGN_SRC_HOME) || (sample && target.startsWith(DESIGN_SAMPLES_HOME));
        if (!own && !DESIGN_IMPORT.test(specifier)) violations.push(`${path}: a control or its sample may not import "${specifier}"`);
      }
    }

    // The editor is to work in a page that is not Pier's: completion, saving and others' changes are passed in (T-2652).
    if (path.startsWith(EDITOR_SRC_HOME) && !path.endsWith(".test.ts")) {
      for (const specifier of importedBy(path, source)) {
        const own = specifier.startsWith(".") && posix.join(posix.dirname(path), specifier).startsWith(EDITOR_SRC_HOME);
        if (!own && !EDITOR_IMPORT.test(specifier)) violations.push(`${path}: the editor may not import "${specifier}"`);
      }
    }

    if (
      (path.startsWith(WEB_SRC_HOME) || path.startsWith(DESIGN_SRC_HOME) || path.startsWith(EDITOR_SRC_HOME)) &&
      !path.endsWith(".test.ts") &&
      !path.endsWith(".test.tsx") &&
      path !== WEB_TIME_HOME &&
      RAW_WEB_DATE_TIME.test(source)
    ) {
      violations.push(`${path}: format calendar dates and clocks through ${WEB_TIME_HOME}`);
    }
  }

  return violations;
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build", "coverage"]);

function readPackageSources(repositoryRoot: string): SourceFile[] {
  const files: SourceFile[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(fullPath);
      } else if (SOURCE_FILE.test(entry.name)) {
        files.push({
          path: relative(repositoryRoot, fullPath).split(sep).join("/"),
          source: readFileSync(fullPath, "utf8"),
        });
      }
    }
  };
  walk(join(repositoryRoot, "packages"));
  return files;
}

describe("source boundary detector", () => {
  const allowed: readonly (readonly [string, SourceFile])[] = [
    [
      "an OAR adapter subpath inside the daemon runtime directory",
      {
        path: "packages/daemon/src/runtime/oarAdapter.ts",
        source: 'const claude = await import("@botiverse/oar/runtimes/claude");',
      },
    ],
    [
      "a relative import that stays inside protocol",
      { path: "packages/shared/src/protocol/index.ts", source: 'export * from "./frames.ts";' },
    ],
    [
      "the CLI importing the protocol entry",
      { path: "packages/cli/src/main.ts", source: 'import { RUN_STATUSES } from "@pier/shared/protocol";' },
    ],
    [
      "the web page importing the protocol entry",
      { path: "packages/web/src/api/client.ts", source: 'import type { MeResponse } from "@pier/shared/protocol";' },
    ],
    [
      "a control importing React, Base UI, the protocol and its own files",
      {
        path: "packages/design/src/kit.tsx",
        source: 'import { useId } from "react";\nimport { Tooltip } from "@base-ui/react/tooltip";\nimport { portraitOf } from "@pier/shared/protocol";\nimport { Icon } from "./bits.tsx";',
      },
    ],
    [
      "the editor importing CodeMirror, what reads Markdown and its own files",
      { path: "packages/editor/src/passages.ts", source: 'import { keymap } from "@codemirror/view";\nimport remarkGfm from "remark-gfm";\nimport { docBlocks } from "./docBlocks.ts";' },
    ],
    [
      "the editor speaking of where something comes from",
      { path: "packages/editor/src/liveHalves.ts", source: 'const at = next("from", head);\nexport const said = `from "${name}"`;' },
    ],
    [
      "a sample importing the controls and another sample",
      { path: "packages/design/samples/controlSamples.tsx", source: 'import { FIELD } from "../src/bits.tsx";\nimport { ANSWER_SECTION } from "./answerSamples.tsx";' },
    ],
    [
      "the server importing the core entry",
      { path: "packages/server/src/app.ts", source: 'import { runStatusSchema } from "@pier/shared/core";' },
    ],
    [
      "number formatting with toLocaleString outside web/src/time.ts",
      {
        path: "packages/web/src/agents/runtimeUsage.ts",
        source: 'return value.toLocaleString("en", { maximumFractionDigits: 2 });',
      },
    ],
    [
      "Intl.DateTimeFormat inside web/src/time.ts",
      {
        path: "packages/web/src/time.ts",
        source: 'return new Intl.DateTimeFormat(undefined, { timeZone: tz }).format(at);',
      },
    ],
  ];

  it.each([
    'caller.role === "owner"',
    'role !== "admin"',
    '"owner" === caller.role',
    "wanted === actor.role",
    'actor["role"] === ADMIN',
    'eq(actors.role, "owner")',
    '["owner", "admin"].includes(caller.role)',
    'switch (caller.role) {}',
  ])("keeps the role check %s in the permission module", (source) => {
    expect(findBoundaryViolations([{ path: SERVER_HOME + "admin.ts", source }])).toHaveLength(1);
    expect(findBoundaryViolations([{ path: PERMISSIONS, source }])).toEqual([]);
  });

  it("allows checking whether a request supplied a role", () => {
    expect(findBoundaryViolations([{ path: SERVER_HOME + "http/app.ts", source: "if (role !== undefined) change(role);" }])).toEqual([]);
  });

  it.each([
    "sql`${messages.content} ~ '^answered: '`",
    "sql`${messages.content} NOT LIKE ${pattern}`",
    'like(messages.content, "approved%")',
    'event.content.startsWith("answered: ")',
    "row.content.match(CLOSED)",
    "CLOSED.exec(message.content)",
  ])("keeps the server from deciding by the words of a message: %s", (source) => {
    expect(findBoundaryViolations([{ path: SERVER_HOME + "tasks/answerTakenUp.ts", source }])).toHaveLength(1);
    expect(findBoundaryViolations([{ path: SERVER_HOME + "tasks/taskFlow.ts", source }])).toEqual([]);
    expect(findBoundaryViolations([{ path: SERVER_HOME + "tasks/answerTakenUp.test.ts", source }])).toEqual([]);
  });

  it("allows what is no pattern on a message's words", () => {
    for (const source of ["sql`${messages.content} AS \"content\"`", "doc.content.includes(quote)", 'event.content.split("\\n")', "sql`${messages.metadata} ->> 'key' LIKE 'feedback:%'`"]) {
      expect(findBoundaryViolations([{ path: SERVER_HOME + "tasks/answerTakenUp.ts", source }]), source).toEqual([]);
    }
  });

  it("keeps the local operator out of production API and Task call sites", () => {
    const source = "createChannel(tx, serverCommand, body)";
    for (const path of ["main.ts", "admin.ts", "admin.test.ts"]) {
      expect(findBoundaryViolations([{ path: SERVER_HOME + path, source }])).toEqual([]);
    }
    expect(findBoundaryViolations([{ path: SERVER_HOME + "tasks/waitingAction.ts", source }])).toHaveLength(1);
  });

  it.each(allowed)("allows %s", (_name, file) => {
    expect(findBoundaryViolations([file])).toEqual([]);
  });

  const rejected: readonly (readonly [string, SourceFile])[] = [
    [
      "a static OAR import outside the daemon",
      { path: "packages/server/src/runs.ts", source: 'import type { Session } from "@botiverse/oar/kernel";' },
    ],
    [
      "a dynamic OAR import with a computed specifier elsewhere in the daemon",
      {
        path: "packages/daemon/src/scheduler.ts",
        source: "const adapter = await import(`@botiverse/oar/runtimes/${runtime}`);",
      },
    ],
    [
      "OAR in a directory whose name only starts like the runtime directory",
      {
        path: "packages/daemon/src/runtime-helpers/kill.ts",
        source: 'import { orient } from "@botiverse/oar/observe";',
      },
    ],
    [
      "the OAR root entry, even inside the runtime directory",
      { path: "packages/daemon/src/runtime/oarAdapter.ts", source: 'import { registry } from "@botiverse/oar";' },
    ],
    [
      "a package import in protocol",
      { path: "packages/shared/src/protocol/frames.ts", source: 'import { z } from "zod";' },
    ],
    [
      "a Node builtin in protocol",
      { path: "packages/shared/src/protocol/ids.ts", source: 'import { randomUUID } from "node:crypto";' },
    ],
    [
      "a relative import that leaves protocol",
      { path: "packages/shared/src/protocol/index.ts", source: 'export * from "../core/index.ts";' },
    ],
    [
      "the CLI importing the core entry",
      { path: "packages/cli/src/main.ts", source: 'import { runStatusSchema } from "@pier/shared/core";' },
    ],
    [
      "the web page importing the core entry",
      { path: "packages/web/src/ui/Login.tsx", source: 'import { parseFrame } from "@pier/shared/core";' },
    ],
    [
      "a control importing the core entry",
      { path: "packages/design/src/bits.tsx", source: 'import { parseFrame } from "@pier/shared/core";' },
    ],
    [
      "a control importing a file of the page",
      { path: "packages/design/src/bits.tsx", source: 'import { formatTime } from "../../web/src/time.ts";' },
    ],
    [
      "a control importing another package",
      { path: "packages/design/src/kit.tsx", source: 'import { micromark } from "micromark";' },
    ],
    [
      "a sample importing a file of the page",
      { path: "packages/design/samples/statusSamples.tsx", source: 'import { Avatar } from "../../web/src/ui/Avatar.tsx";' },
    ],
    [
      "a control importing a sample",
      { path: "packages/design/src/kit.tsx", source: 'import { KIT_SECTIONS } from "../samples/sections.ts";' },
    ],
    [
      "the editor importing a file of the page",
      { path: "packages/editor/src/LiveEditor.tsx", source: 'import { useSession } from "../../web/src/ui/session.ts";' },
    ],
    [
      "the editor importing a control, in single quotes",
      { path: "packages/editor/src/LiveEditor.tsx", source: "import { PRIMARY_BUTTON } from '@pier/design/bits';" },
    ],
    [
      "the editor importing another package over several lines",
      { path: "packages/editor/src/slash.ts", source: "  import {\n    debounce,\n  }from 'lodash';" },
    ],
    [
      "the editor passing on what another package has",
      { path: "packages/editor/src/slash.ts", source: "export * from 'lodash';" },
    ],
    [
      "the editor importing a stylesheet of the page",
      { path: "packages/editor/src/LiveEditor.tsx", source: 'import"../../web/src/index.css";' },
    ],
    [
      "the editor lazily importing another package",
      { path: "packages/editor/src/slash.ts", source: "const more = await import( 'lodash');" },
    ],
    [
      "the editor importing a control, with a comment among the names",
      { path: "packages/editor/src/LiveEditor.tsx", source: 'import {\n  PRIMARY_BUTTON, // Save (primary)\n} from "@pier/design/bits";' },
    ],
    [
      "the editor passing on another package behind another statement",
      { path: "packages/editor/src/slash.ts", source: 'import "react"; export * from "lodash";' },
    ],
    [
      "the editor lazily importing another package, with a comment before its name",
      { path: "packages/editor/src/slash.ts", source: 'const more = await import(/* optional */ "lodash");' },
    ],
    [
      "the editor lazily importing what only runs show",
      { path: "packages/editor/src/slash.ts", source: "export const more = (name: string) => import(name);" },
    ],
    [
      "the editor lazily importing by a variable that has the name of a package it may use",
      { path: "packages/editor/src/slash.ts", source: 'const react = "@pier/design/bits";\nexport const load = () => import(react);' },
    ],
    [
      "the editor taking a type from another package in place",
      { path: "packages/editor/src/slash.ts", source: 'export type Doc = import("@pier/shared/protocol").DocDto;' },
    ],
    [
      "the editor importing Pier's types",
      { path: "packages/editor/src/LiveEditor.tsx", source: 'import type { DocDto } from "@pier/shared/protocol";' },
    ],
    [
      "raw toLocaleTimeString in a control",
      { path: "packages/design/src/bits.tsx", source: "const t = new Date(at).toLocaleTimeString();" },
    ],
    [
      "the CLI lazily importing the core entry",
      { path: "packages/cli/src/commands/send.ts", source: "const core = await import('@pier/shared/core');" },
    ],
    [
      "raw Intl.DateTimeFormat in web source outside time.ts",
      {
        path: "packages/web/src/ui/Runs.tsx",
        source: 'const fmt = new Intl.DateTimeFormat("en-US", { hour: "2-digit" });',
      },
    ],
    [
      "raw toLocaleTimeString in web source outside time.ts",
      {
        path: "packages/web/src/ui/Runs.tsx",
        source: 'const t = new Date(entry.at).toLocaleTimeString(undefined, { hour: "2-digit" });',
      },
    ],
    [
      "raw Date toLocaleString in web source outside time.ts",
      {
        path: "packages/web/src/ui/MessageList.tsx",
        source: 'const s = at.toLocaleString(undefined, { hour: "2-digit", minute: "2-digit" });',
      },
    ],
    [
      "raw local Date calendar getter in web source outside time.ts",
      {
        path: "packages/web/src/activityFeed.ts",
        source: "const y = parsed.getFullYear();",
      },
    ],
  ];

  it.each(rejected)("rejects %s", (_name, file) => {
    expect(findBoundaryViolations([file])).toHaveLength(1);
  });
});

describe("repository source boundaries", () => {
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
  const files = readPackageSources(repositoryRoot);

  it("scans the package sources", () => {
    expect(files.map((file) => file.path)).toEqual(expect.arrayContaining(["packages/shared/src/protocol/index.ts", "packages/design/src/bits.tsx", "packages/editor/src/LiveEditor.tsx"]));
  });

  it("has no violations", () => {
    expect(findBoundaryViolations(files)).toEqual([]);
  });

  it("lists no file as reading the words of messages that no longer does", () => {
    const reading = files.filter(({ path, source }) => READS_MESSAGE_TEXT.has(path) && matchedText.test(source)).map(({ path }) => path);
    expect(reading.toSorted()).toEqual([...READS_MESSAGE_TEXT.keys()].toSorted());
  });
});
