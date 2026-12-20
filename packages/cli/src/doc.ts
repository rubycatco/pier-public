/** `pier doc ...`: Docs, read whole and changed by quoting what to replace. */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import {
  docStructure,
  DOC_REF_PATTERN,
  findSection,
  sectionText,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  UUID_PATTERN,
  type ApiErrorResponse,
  type CreateDocBody,
  type CreateDocCommentBody,
  type DocCommentResponse,
  type DocCommentsResponse,
  type DocConflictDetails,
  type DocContentResponse,
  type DocEditRefusedDetails,
  type DocPublicationStateResponse,
  type PublicDocRefDto,
  type PublicLinkingPageDto,
  type DocSettledDetails,
  type DocDto,
  type DocResponse,
  type DocsResponse,
  type EditDocBody,
  type EditDocResponse,
  type OverwritesOthersDetails,
  type PublishDocReviewResponse,
  type SaveDocPublicationDraftBody,
  type SubmitDocBody,
  type SubmitDocResponse,
  type TaskResponse,
  type UpdateDocBody,
  type UpdateTaskBody,
  type PierVerb,
  PIER_COMMANDS,
  verbOf,
} from "@pier/shared/protocol";

import { ApiError, UsageError, type Client } from "./api.ts";
import { atMost, conversationTarget } from "./arguments.ts";
import {
  formatAudience,
  formatComment,
  formatComments,
  formatDoc,
  formatDocConflicts,
  formatDocEdit,
  formatDocOutline,
  formatDocSection,
  formatDocSubmission,
  formatOverwrites,
  formatRefusedEdits,
  formatSectionNotFound,
  withNotWoken,
} from "./format.ts";
import { formatDocs } from "./docList.ts";
import { formatOutcomeProgress, readOutcomeTasks } from "./outcomeProgress.ts";
import { formatTaskViews, readTaskViews } from "./taskViews.ts";

export const DOC_HELP = `Usage: pier doc <command> [options]

  create <title...>              Make a Doc. Its conversation is D-<number>
      --home <target>              whoever sees this conversation sees the Doc
      --everyone                   everyone sees the Doc
                                   (neither: in a Run, whoever sees the conversation its session is in; otherwise everyone)
      --folder <folder>            put it in this folder, such as pier/release (default: none)
      --file <path|->              its first text (default: standard input, or empty)
  list [folder]                  Docs you can see, by folder, newest first in each; archived ones left out
                                   (with a folder: only that folder and the folders under it)
      --home <target>              only those whose Home is this channel or direct conversation
      --archived                   only archived ones
  show <D-n>                     A Doc's text as it is now, its open comments, the Tasks each
                                 pier-view block in it selects (pier manual task-views), and how far
                                 the Tasks labelled outcome=<the Doc> have got
      --blame                      who last changed each block, and in which version
      --outline                    only its opening, its numbered sections and its Tasks' progress
      --section <n|heading>        only that section, its subsections included, as written
  edit <D-n>                     Change a Doc by quoting the text to replace
      --old <text> --new <text>    one Quote-Replace; repeat both for more, applied in order
      --summary <text>             what the change is, in a line
      --reopen                     the Doc is settled: change it anyway, and it is working again
  edit <D-n> --file <path|->     Write the whole Doc; what others changed since --base is merged in
      --base <version>             the version your text was made from (pier doc show prints it)
      --keep-others                leave as they are the blocks others wrote that your text changes
      --summary <text>, --reopen   as above
  comment <D-n> <text...>        Comment on the Doc
      --quote <text>               on this text of it, which must occur once (default: the whole Doc)
      --reply <number>             answer a comment's thread instead
      --draft                      keep it to publish with others: pier doc review
  comments <D-n>                 All its comments, resolved ones too, with your drafts
  review <D-n>                   Publish your draft comments together
  resolve <D-n> <number>         Resolve a comment's thread; --reopen opens it again
  settle <D-n>                   Mark the Doc agreed on at its current version
  reopen <D-n>                   Put a settled Doc back to working
  mv <D-n...> <folder>           Move Docs to a folder: no new version, and nobody is told
      --root                       out of any folder instead of into one
  archive <D-n...>               Archive Docs: kept, out of pier doc list and the page's Active list
  unarchive <D-n...>             Make archived Docs working again; others stay as they are
  preview <D-n>                  Inspect the Doc's public preview draft, preflight findings, and live status
      --html                       print the exact static visitor HTML of the draft (or live edition)
  preview-draft <D-n>            Save a public preview draft for review and run server preflight
      --file <path|->              Markdown body for the draft (default: standard input)
      --base <revision>            draft revision your edits start from (0 for a new draft; pier doc preview prints it)
      --title <text>               public title (default: the Doc's current title)
      --byline <text>              optional public byline (empty string clears it)
      --source-version <v>         source Doc version this draft was selected from
  publish <D-n...> --task <T-n>  Ask the owner to publish these Docs' saved drafts, all or none (at most 20)
      --why <text>                 why, added to the request; name no private Doc in it

Each --old must occur exactly once in the Doc. An edit that does not is refused on its
own; the others still apply. When none applies, the Doc is printed as it is: quote from it.
Text that starts with a dash, such as a list item, goes after an equals sign: --old='- docs'.
A folder is only a name to sort Docs by: it decides nothing about who sees them, and none
exists without a Doc in it. Folders are kept in lower case, their parts joined by /.
Talk about a Doc in its conversation: pier read D-12, pier send D-12 "..."`;

type StandardInput = AsyncIterable<Buffer | string> & { readonly isTTY?: boolean };

interface DocContext {
  readonly client: Client;
  readonly env: NodeJS.ProcessEnv;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
  /** True when the response is printed as JSON: what only the text adds need not be fetched. */
  readonly json?: boolean;
  readonly stdin?: StandardInput;
}

const EXIT = { done: 0, failed: 1 } as const;
const multiple = { type: "string", multiple: true } as const;

const docPath = (reference: string | undefined): string => {
  if (reference === undefined || !(DOC_REF_PATTERN.test(reference) || UUID_PATTERN.test(reference))) {
    throw new UsageError("Name a Doc as D-<number>.");
  }
  return `/api/docs/${reference}`;
};

async function standardInputOrEmpty(stdin: StandardInput = process.stdin): Promise<string> {
  if (stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function create({ client, env, show, stdin }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { home: { type: "string" }, everyone: { type: "boolean", default: false }, folder: { type: "string" }, file: { type: "string" } },
  });
  const title = positionals.join(" ").trim();
  if (title === "") throw new UsageError("Give the Doc a title.");
  const home = values.home;
  if (values.everyone && home !== undefined) throw new UsageError("Use --home or --everyone, not both.");
  const body: CreateDocBody = {
    title,
    content: values.file === undefined || values.file === "-" ? await standardInputOrEmpty(stdin) : readFileSync(values.file, "utf8"),
    ...(home === undefined ? {} : { home: conversationTarget(home) }),
    ...(values.everyone ? { home: null } : {}),
    ...(values.folder === undefined ? {} : { folder: values.folder }),
  };
  const inherited = env.PIER_PROXY_URL !== undefined && home === undefined && !values.everyone;
  show(
    await client.post<DocResponse>("/api/docs", body),
    ({ doc }) => `Created ${doc.ref}  ${doc.title}${doc.folder == null ? "" : `  in ${doc.folder}/`}\n${formatAudience("Doc", doc.home, inherited)}`,
  );
  return EXIT.done;
}

async function list({ client, show }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { home: { type: "string" }, archived: { type: "boolean", default: false } },
  });
  atMost(1, positionals, "Name one folder: pier doc list [folder].");
  const query = new URLSearchParams({ status: values.archived ? "archived" : "active" });
  if (values.home !== undefined) query.set("home", conversationTarget(values.home));
  if (positionals[0] !== undefined) query.set("folder", positionals[0]);
  show(await client.get<DocsResponse>(`/api/docs?${query.toString()}`), (response) =>
    formatDocs(response, { archived: values.archived, folder: positionals[0] }),
  );
  return EXIT.done;
}

/** The Docs a command names, at least one, each as D-<n>. */
function docsNamed(references: readonly string[], usage: string): string[] {
  if (references.length === 0) throw new UsageError(usage);
  for (const reference of references) docPath(reference);
  return [...references];
}

/**
 * Makes the same change to each Doc in turn, one request each, and says how each went. One that fails is
 * reported and the rest are still changed; then the command fails, so that the failed ones can be run again.
 */
async function eachDoc(
  { client, show }: DocContext,
  references: readonly string[],
  body: UpdateDocBody,
  done: (doc: DocDto) => string,
): Promise<number> {
  const results: DocChangeResult[] = [];
  for (const reference of references) {
    try {
      const { doc } = await client.patch<DocResponse>(docPath(reference), body);
      results.push({ ref: doc.ref, doc });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ ref: reference.toUpperCase(), error: error.message });
    }
  }
  show({ results }, (response) =>
    response.results.map((result) => ("doc" in result ? done(result.doc) : `${result.ref}  not changed: ${result.error}`)).join("\n"),
  );
  return results.some((result) => "error" in result) ? EXIT.failed : EXIT.done;
}

type DocChangeResult = { readonly ref: string; readonly doc: DocDto } | { readonly ref: string; readonly error: string };

async function move(context: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { root: { type: "boolean", default: false } } });
  const usage = "Say which Docs go where: pier doc mv <D-n...> <folder>, or pier doc mv <D-n...> --root.";
  const folder = values.root ? null : positionals.at(-1);
  if (folder === undefined) throw new UsageError(usage);
  const references = docsNamed(values.root ? positionals : positionals.slice(0, -1), usage);
  if (folder !== null && DOC_REF_PATTERN.test(folder)) throw new UsageError(`${usage} ${folder} is a Doc, not a folder.`);
  return eachDoc(context, references, { folder }, (doc) => `${doc.ref}  → ${doc.folder == null ? "(no folder)" : `${doc.folder}/`}  ${doc.title}`);
}

function setArchived(archived: boolean) {
  return async (context: DocContext, args: string[]): Promise<number> => {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    const references = docsNamed(positionals, `Name the Docs: pier doc ${archived ? "archive" : "unarchive"} <D-n...>.`);
    return eachDoc(context, references, { archived }, (doc) => `${doc.ref}  ${doc.status}  ${doc.title}`);
  };
}

async function showOne({ client, show, json = false }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { blame: { type: "boolean", default: false }, outline: { type: "boolean", default: false }, section: { type: "string" } },
  });
  atMost(1, positionals, "Name one Doc: pier doc show D-<n>.");
  if (values.outline && values.section !== undefined) throw new UsageError("Use --outline or --section, not both.");
  if (values.outline && values.blame) throw new UsageError("--blame shows text: use it with --section or on the whole Doc.");
  const path = docPath(positionals[0]);
  const doc = await client.get<DocContentResponse>(path);
  // The whole Doc and its outline end with how far its Tasks have got; JSON stays the Doc's own, so it is not read then.
  const progress = async (): Promise<string> =>
    json || values.section !== undefined ? "" : formatOutcomeProgress(doc.doc.ref, await readOutcomeTasks(client, doc.doc.ref));
  if (!values.outline && values.section === undefined) {
    const [{ comments }, views, outcome] = await Promise.all([
      // Which version it shows, so the server counts the Doc's versions as seen up to that one and no further.
      client.get<DocCommentsResponse>(`${path}/comments`, {
        [SEEN_DOC_VERSION_HEADER]: String(doc.doc.version),
        [SEEN_DOC_STATUS_HEADER]: doc.doc.status,
      }),
      readTaskViews(client, doc.content),
      progress(),
    ]);
    show({ ...doc, comments, ...(views.length === 0 ? {} : { views }) }, (response) => {
      const open = formatComments(response.comments, { openOnly: true });
      return [formatDoc(response, values.blame), open, formatTaskViews(views), outcome].filter((part) => part !== "").join("\n\n");
    });
    return EXIT.done;
  }
  // A part of the Doc says only how many comment threads are open, and does not fetch them: they stay unseen, so an
  // edit that touches text with comments not yet read is still held back until they are.
  const threads = doc.doc.open_comments;
  const structure = docStructure(doc.content);
  if (values.outline) {
    const outcome = await progress();
    show({ ...doc, outline: structure, open_comment_threads: threads }, (response) =>
      [formatDocOutline(response, threads), outcome].filter((part) => part !== "").join("\n\n"),
    );
    return EXIT.done;
  }
  const name = values.section ?? "";
  const found = findSection(structure, name);
  if (found.found === null) throw new UsageError(formatSectionNotFound(doc.doc.ref, name, doc.content, found.candidates));
  const section = found.found;
  const text = sectionText(doc.content, section);
  const views = await readTaskViews(client, text, doc.content.slice(0, section.start).split("\n").length);
  show({ doc: doc.doc, section, text, open_comment_threads: threads, ...(views.length === 0 ? {} : { views }) }, () =>
    [formatDocSection(doc, section, values.blame, threads), formatTaskViews(views)].filter((part) => part !== "").join("\n\n"),
  );
  return EXIT.done;
}

const settled = (refusal: ApiErrorResponse & DocSettledDetails): string =>
  `Nothing changed. ${refusal.error.message.replace("send the change again with reopen", "run the same command with --reopen")}`;

async function edit(context: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      old: multiple,
      new: multiple,
      summary: { type: "string" },
      reopen: { type: "boolean", default: false },
      file: { type: "string" },
      base: { type: "string" },
      "keep-others": { type: "boolean", default: false },
    },
  });
  atMost(1, positionals, "Name one Doc, and give the change with options: pier doc edit D-<n> --old <text> --new <text>.");
  if (values.file !== undefined) {
    if (values.old !== undefined || values.new !== undefined) throw new UsageError("Use --file or --old/--new, not both.");
    return submit(context, positionals[0], {
      file: values.file,
      base: values.base,
      summary: values.summary,
      keepOthers: values["keep-others"],
      reopen: values.reopen,
    });
  }
  if (values.base !== undefined || values["keep-others"]) throw new UsageError("--base and --keep-others go with --file.");
  const { client, show } = context;
  const olds = values.old ?? [];
  const news = values.new ?? [];
  if (olds.length === 0 || olds.length !== news.length) {
    throw new UsageError("Give each change as --old <text> --new <text>, as many --new as --old.");
  }
  const body: EditDocBody = {
    edits: olds.map((old, index) => ({ old_text: old, new_text: news[index] ?? "" })),
    ...(values.summary === undefined ? {} : { summary: values.summary }),
    ...(values.reopen ? { reopen: true } : {}),
  };
  try {
    show(await client.post<EditDocResponse>(`${docPath(positionals[0])}/edits`, body), formatDocEdit);
    return EXIT.done;
  } catch (error) {
    if (error instanceof ApiError && error.code === "DOC_SETTLED") {
      show(error.body as ApiErrorResponse & DocSettledDetails, settled);
      return EXIT.failed;
    }
    if (error instanceof ApiError && error.code === "UNREAD_COMMENTS") return unreadComments(context, positionals[0], error);
    if (!(error instanceof ApiError) || error.code !== "DOC_EDIT_REFUSED") throw error;
    show(error.body as ApiErrorResponse & DocEditRefusedDetails, (refusal) =>
      [
        `Nothing changed. ${formatRefusedEdits(refusal.refused)}`,
        "",
        `Version ${refusal.version} as it is now:`,
        ...refusal.content.split("\n").map((line) => `│ ${line}`),
      ].join("\n"),
    );
    return EXIT.failed;
  }
}

/** `pier doc edit --file`: the whole Doc, merged with what changed since its base. */
async function submit(
  { client, show, stdin }: DocContext,
  reference: string | undefined,
  options: {
    readonly file: string;
    readonly base: string | undefined;
    readonly summary: string | undefined;
    readonly keepOthers: boolean;
    readonly reopen: boolean;
  },
): Promise<number> {
  const base = Number(options.base);
  if (options.base === undefined || !Number.isInteger(base) || base < 1) {
    throw new UsageError("Say which version your text was made from with --base <version>; pier doc show prints it.");
  }
  const body: SubmitDocBody = {
    base_version: base,
    content: options.file === "-" ? await standardInputOrEmpty(stdin) : readFileSync(options.file, "utf8"),
    ...(options.summary === undefined ? {} : { summary: options.summary }),
    ...(options.keepOthers ? { keep_others: true } : {}),
    ...(options.reopen ? { reopen: true } : {}),
  };
  const path = `${docPath(reference)}/content`;
  try {
    show(await client.put<SubmitDocResponse>(path, body), (submitted) => withNotWoken(formatDocSubmission(submitted), submitted));
    return EXIT.done;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "DOC_CONFLICT") {
      show(error.body as ApiErrorResponse & DocConflictDetails, formatDocConflicts);
    } else if (error.code === "OVERWRITES_OTHERS") {
      show(error.body as ApiErrorResponse & OverwritesOthersDetails, formatOverwrites);
    } else if (error.code === "DOC_SETTLED") {
      show(error.body as ApiErrorResponse & DocSettledDetails, settled);
    } else if (error.code === "UNREAD_COMMENTS") {
      return unreadComments({ client, show }, reference, error);
    } else {
      throw error;
    }
    return EXIT.failed;
  }
}

/**
 * Fetching the comments makes the server count every one of them as seen, so
 * all of them are shown, not only those on the text this change touched.
 */
async function unreadComments({ client, show }: Pick<DocContext, "client" | "show">, reference: string | undefined, error: ApiError): Promise<number> {
  const threads = (error.body as ApiErrorResponse & DocCommentsResponse).comments.map((held) => `[${held.reply_to ?? held.number}]`);
  show(await client.get<DocCommentsResponse>(`${docPath(reference)}/comments`), (fetched) =>
    [
      `Nothing changed: you had not seen ${[...new Set(threads)].join(", ")} on the text you are changing. Here are all the comments;`,
      "take them into account, then run the same command again.",
      "",
      formatComments(fetched.comments, { openOnly: false }),
    ].join("\n"),
  );
  return EXIT.failed;
}

async function comment({ client, show }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { quote: { type: "string" }, reply: { type: "string" }, draft: { type: "boolean", default: false } },
  });
  const text = positionals.slice(1).join(" ").trim();
  if (text === "") throw new UsageError("Say what the comment is: pier doc comment D-12 [--quote <text>] <text...>.");
  const replyTo = values.reply === undefined ? undefined : Number(values.reply);
  if (replyTo !== undefined && (!Number.isSafeInteger(replyTo) || replyTo < 1)) throw new UsageError("--reply takes a comment's number.");
  const body: CreateDocCommentBody = {
    body: text,
    ...(values.quote === undefined ? {} : { quote: values.quote }),
    ...(replyTo === undefined ? {} : { reply_to: replyTo }),
    ...(values.draft ? { draft: true } : {}),
  };
  show(await client.post<DocCommentResponse>(`${docPath(positionals[0])}/comments`, body), (made) =>
    made.comment.state === "draft"
      ? `Kept comment [${made.comment.number}] as a draft. pier doc review ${positionals[0]} publishes your drafts.`
      : withNotWoken(`Commented as [${made.comment.number}].`, made),
  );
  return EXIT.done;
}

async function listComments({ client, show }: DocContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  atMost(1, positionals, "Name one Doc: pier doc comments D-<n>.");
  show(await client.get<DocCommentsResponse>(`${docPath(positionals[0])}/comments`), (response) =>
    response.comments.length === 0 ? "No comments." : formatComments(response.comments, { openOnly: false }),
  );
  return EXIT.done;
}

async function review({ client, show }: DocContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  atMost(1, positionals, "Name one Doc: pier doc review D-<n>.");
  show(await client.post<PublishDocReviewResponse>(`${docPath(positionals[0])}/review`, {}), (published) =>
    withNotWoken(`Published ${published.comments.length === 1 ? "1 comment" : `${published.comments.length} comments`}.`, published),
  );
  return EXIT.done;
}

async function resolveComment({ client, show }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { reopen: { type: "boolean", default: false } } });
  atMost(2, positionals, "Name the Doc and one comment: pier doc resolve D-12 7.");
  const number = Number(positionals[1]);
  if (!Number.isSafeInteger(number) || number < 1) throw new UsageError("Name the comment by its number: pier doc resolve D-12 7.");
  show(
    await client.patch<DocCommentResponse>(`${docPath(positionals[0])}/comments/${number}`, { resolved: !values.reopen }),
    (changed) => formatComment(changed.comment),
  );
  return EXIT.done;
}

function setStatus(status: "settled" | "working") {
  return async ({ client, show }: DocContext, args: string[]): Promise<number> => {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    atMost(1, positionals, `Name one Doc: pier doc ${status === "settled" ? "settle" : "reopen"} D-<n>.`);
    show(await client.patch<DocResponse>(docPath(positionals[0]), { status }), ({ doc }) =>
      doc.status === "settled"
        ? `${doc.ref} is settled at version ${doc.settled_version}.${
            doc.open_comments === 0 ? "" : ` ${doc.open_comments === 1 ? "1 comment is" : `${doc.open_comments} comments are`} still open.`
          }`
        : `${doc.ref} is ${doc.status}.`,
    );
    return EXIT.done;
  };
}

function formatPublicationState(state: DocPublicationStateResponse, includeHtml: boolean): string {
  if (includeHtml) {
    const html = state.draft?.preview_html ?? state.published?.preview_html;
    return html ?? `No public preview draft or live edition for ${state.doc_ref}.`;
  }
  const lines: string[] = [
    `${state.doc_ref} public preview (source v${state.doc_version})`,
    state.public_link !== null && state.published !== null
      ? `  live     edition #${state.published.publication_number} (from v${state.published.source_version}, approved by @${state.published.approved_by})` +
        (state.public_link.path === null ? "" : `  ${state.public_link.path}`)
      : "  live     none",
  ];
  // The live public pages that name this Doc and so link to it once it is published (T-702); a server before it sends none.
  const linkedFrom = (state as { readonly linked_from?: readonly PublicLinkingPageDto[] }).linked_from;
  if (linkedFrom !== undefined) {
    lines.push(
      `  linked from  ${linkedFrom.length === 0 ? "no live public page you can see" : linkedFrom.map((page) => `${page.ref} “${page.title}”`).join(", ")}`,
      "    (anyone who can open a public page that names this Doc can open it from there, also after it is revoked and published again)",
    );
  }
  if (state.draft === null) {
    lines.push("  draft    none");
    return lines.join("\n");
  }
  const { draft } = state;
  lines.push(
    `  draft    rev #${draft.revision}  sha256:${draft.content_sha256.slice(0, 12)}  from v${draft.source_version}  by @${draft.updated_by}`,
    `  title    ${draft.title}`,
  );
  if (draft.byline !== null) lines.push(`  byline   ${draft.byline}`);
  const blocks = draft.preflight.findings.filter((item) => item.severity === "block");
  const warns = draft.preflight.findings.filter((item) => item.severity === "warn");
  lines.push(`  preflight  ${blocks.length} blocking, ${warns.length} warning(s)`);
  for (const finding of draft.preflight.findings) {
    const at = finding.line === null ? finding.field : `${finding.field}:L${finding.line}`;
    lines.push(`    [${finding.severity.toUpperCase()}] ${finding.rule} (${at}): ${finding.excerpt} — ${finding.message}`);
  }
  if (draft.preflight.degraded_links.length > 0 || draft.preflight.degraded_images.length > 0) {
    lines.push(
      `  degraded  ${draft.preflight.degraded_links.length} link(s), ${draft.preflight.degraded_images.length} image(s) rendered as text`,
    );
  }
  // What each Doc reference becomes on the public page now (T-702); a server before it sends none.
  const docRefs: readonly PublicDocRefDto[] = (draft as { readonly doc_refs?: readonly PublicDocRefDto[] }).doc_refs ?? [];
  if (docRefs.length > 0) {
    lines.push(`  doc refs  ${docRefs.filter((each) => each.title !== null).length} of ${docRefs.length} link to a live public page`);
    for (const each of docRefs) {
      lines.push(`    ${each.ref}${each.line === null ? "" : ` (L${each.line})`} → ${each.title === null ? "[unavailable]" : `“${each.title}”`}`);
    }
  }
  return lines.join("\n");
}

async function preview({ client, show }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { html: { type: "boolean", default: false } },
  });
  atMost(1, positionals, "Name one Doc: pier doc preview D-<n>.");
  const state = await client.get<DocPublicationStateResponse>(`${docPath(positionals[0])}/publication`);
  show(state, (response) => formatPublicationState(response, values.html));
  return EXIT.done;
}

async function previewDraft({ client, show, stdin }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: "string" },
      base: { type: "string" },
      title: { type: "string" },
      byline: { type: "string" },
      "source-version": { type: "string" },
    },
  });
  atMost(1, positionals, "Name one Doc, and give the draft with --file or on standard input: pier doc preview-draft D-<n>.");
  const ref = positionals[0];
  const path = docPath(ref);
  let expectedRevision: number;
  if (values.base !== undefined) {
    const parsed = Number(values.base);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new UsageError("--base must be a non-negative integer draft revision (0 for a new draft).");
    }
    expectedRevision = parsed;
  } else {
    const existing = await client.get<DocPublicationStateResponse>(`${path}/publication`);
    if (existing.draft !== null) {
      throw new UsageError(
        `A public preview draft already exists for ${existing.doc_ref} (rev #${existing.draft.revision}). Inspect it with pier doc preview ${existing.doc_ref} and pass --base ${existing.draft.revision} to update it.`,
      );
    }
    expectedRevision = 0;
  }
  const content =
    values.file === undefined || values.file === "-" ? await standardInputOrEmpty(stdin) : readFileSync(values.file, "utf8");
  let title = values.title?.trim();
  if (title === undefined || title === "") {
    const current = await client.get<DocContentResponse>(path);
    title = current.doc.title;
  }
  const sourceVersion = values["source-version"] === undefined ? undefined : Number(values["source-version"]);
  if (sourceVersion !== undefined && (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1)) {
    throw new UsageError("--source-version must be a positive integer.");
  }
  const body: SaveDocPublicationDraftBody = {
    title,
    content,
    expected_revision: expectedRevision,
    ...(values.byline === undefined ? {} : { byline: values.byline.trim() === "" ? null : values.byline.trim() }),
    ...(sourceVersion === undefined ? {} : { source_version: sourceVersion }),
  };
  const state = await client.put<DocPublicationStateResponse>(`${path}/publication/draft`, body);
  show(state, (response) => formatPublicationState(response, false));
  return EXIT.done;
}

/**
 * Asks the owner, in a Task the agent has, to publish these Docs' saved drafts as they are now (docs/DESIGN.md §4.6;
 * server: docs/publishRequest.ts). The owner approves it on the Task's page, where each draft is shown in full.
 */
async function publish({ client, show }: DocContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { task: { type: "string" }, why: { type: "string" } } });
  const task = values.task?.toUpperCase();
  if (task === undefined || !/^T-\d+$/.test(task) || positionals.length === 0) {
    throw new UsageError("Name the Docs and the Task you ask in: pier doc publish D-12 D-14 --task T-3. Save each draft first with pier doc preview-draft.");
  }
  const docs = positionals.map((ref) => ref.toUpperCase());
  const bad = docs.find((ref) => !/^D-\d+$/.test(ref));
  if (bad !== undefined) throw new UsageError(`Name each Doc as D-<n>, not "${bad}".`);
  const body: UpdateTaskBody = {
    status: "waiting",
    waiting_on: "approval",
    waiting_action: { kind: "publish_docs", docs },
    ...(values.why === undefined || values.why.trim() === "" ? {} : { waiting_note: values.why }),
  };
  show(await client.patch<TaskResponse>(`/api/tasks/${task}`, body), (response) =>
    `Asked; ${task} waits for the owner, who reads each draft in full on its page. Approved, every Doc is published and you are woken there;\n` +
    `if one of them changes before then, none is, and you ask again.\n${response.task.waiting_note ?? ""}`.trimEnd(),
  );
  return EXIT.done;
}

const COMMANDS: Record<PierVerb<"doc">, (context: DocContext, args: string[]) => Promise<number>> = {
  create,
  list,
  show: showOne,
  edit,
  comment,
  comments: listComments,
  review,
  resolve: resolveComment,
  settle: setStatus("settled"),
  reopen: setStatus("working"),
  mv: move,
  archive: setArchived(true),
  unarchive: setArchived(false),
  preview,
  "preview-draft": previewDraft,
  publish,
};

export function docCommand(context: DocContext, args: string[]): Promise<number> {
  const [name, ...rest] = args;
  const verb = verbOf("doc", name);
  if (verb === undefined) {
    throw new UsageError(
      name === undefined
        ? `Say what to do with Docs: ${PIER_COMMANDS.doc.slice(0, -1).join(", ")} or ${PIER_COMMANDS.doc.at(-1)}.`
        : `"${name}" is not a pier doc command.`,
    );
  }
  return COMMANDS[verb](context, rest);
}
