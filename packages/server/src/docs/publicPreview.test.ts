import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  SESSION_COOKIE,
  SESSION_KEY_HEADER,
  type LoginResponse,
} from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import {
  docPublicationDrafts,
  docPublicLinks,
  messageReceipts,
  messages,
  readStates,
  runs,
  wakes,
  wakeTraces,
} from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  seedWorkspace,
  violatedConstraint,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findNeeds } from "../runs/wake.ts";
import { hashToken } from "../auth/tokens.ts";
import { operations } from "../slowOperations.ts";
import { clearPublicationPreflightCache, runPublicationPreflight } from "./publicPreflight.ts";
import { canonicalPublicationSha256, prefersPlainTextAccept } from "./publicPreview.ts";
import { relativeCost } from "./relativeCost.ts";

let database: Database;
let app: ReturnType<typeof createApp>;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  app = createApp({ db: database.db, isDraining: () => false });
  api = apiClient(app);
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = (): Promise<Workspace> => inTx(seedWorkspace);

function assertPublicPreviewHeaders(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("cdn-cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-robots-tag")).toBe("noindex");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("etag")).toBeNull();
  expect(response.headers.get("last-modified")).toBeNull();
  expect(response.headers.get("set-cookie")).toBeNull();
  const csp = response.headers.get("content-security-policy") ?? "";
  expect(csp.split("; ")).toEqual(
    expect.arrayContaining([
      "default-src 'none'",
      "script-src 'none'",
      "connect-src 'none'",
      "img-src 'none'",
      "font-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'none'",
    ]),
  );
}

describe("preflight desensitization scanner", () => {
  it("hard-blocks credentials (masked in output), attachment URLs, unsafe URLs, and raw internal envelopes", async () => {
    const workspace = await seed();
    const rawPierToken = "pier_usr_abcdefghijklmnopqrstuvwxyz123456";
    const rawAnthropicKey = "sk-ant-api03-1234567890abcdef123456";
    const rawDbUrl = "postgres://pier:superSecretPass99@db.internal:5432/pier";
    const markdown = [
      "Body with [file](/api/attachments/11111111-1111-1111-1111-111111111111/plan.png)",
      "and ![shot](/api/attachments/22222222-2222-2222-2222-222222222222/shot.png)",
      "and [xss](javascript:alert(1)) and [encoded](%2Fapi%2Fattachments%2F44444444-4444-4444-4444-444444444444%2Fsecret.pdf).",
      "",
      "```bash",
      `export PIER_TOKEN=${rawPierToken}`,
      `export ANTHROPIC_KEY=${rawAnthropicKey}`,
      `export DATABASE_URL=${rawDbUrl}`,
      "```",
      "",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "<pier-messages conversation=\"T-68\">",
      "",
      "[hidden]: /api/attachments/33333333-3333-3333-3333-333333333333/hidden.txt",
    ].join("\n");

    const preflight = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: `Release with ${rawPierToken}`,
      content: markdown,
      byline: null,
      sourceHomeKind: null,
    });

    expect(preflight.blocked).toBe(true);
    const rules = new Set(preflight.findings.filter((item) => item.severity === "block").map((item) => item.rule));
    expect(rules).toEqual(new Set(["credential", "attachment_link", "unsafe_url", "private_excerpt"]));

    // Every credential excerpt must be masked: raw secrets must never be echoed back.
    const serialized = JSON.stringify(preflight);
    expect(serialized).not.toContain(rawPierToken);
    expect(serialized).not.toContain(rawAnthropicKey);
    expect(serialized).not.toContain("superSecretPass99");

    // Checks AST fields specifically.
    expect(preflight.findings.some((item) => item.field === "link_target" && item.rule === "attachment_link")).toBe(true);
    expect(
      preflight.findings.some(
        (item) => item.field === "link_target" && item.rule === "attachment_link" && item.excerpt.includes("44444444"),
      ),
    ).toBe(true);
    expect(preflight.findings.some((item) => item.field === "image_src" && item.rule === "attachment_link")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "definition_target" && item.rule === "attachment_link")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "link_target" && item.rule === "unsafe_url")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "code_block" && item.rule === "credential")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "title" && item.rule === "credential")).toBe(true);
  });

  it("scans decoded visitor-visible AST text for entity-encoded, escaped, and inline-formatted secrets, paths, emails, and excerpts", async () => {
    const workspace = await seed();
    const dmSecret = `Decoded_DM_Secret_${workspace.owner.handle}_777888`;
    expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, dmSecret)).status).toBe(201);

    const markdown = [
      "Entity token: pier&#95;usr&#95;abcdefghijklmnopqrstuvwxyz123456",
      "Escaped token: pier\\_rnr\\_zyxwvutsrqponmlkjihgfedcba654321",
      "Formatted token: pier_**ses**_11223344556677889900aabbccdd",
      "Split attachment: [/api/attach](https://example.com)ments/99999999-9999-9999-9999-999999999999/pic.png",
      "Entity email: alice&#64;example.com",
      "Formatted path: /Users/**marlow**/secret-dir",
      `Formatted DM: **Decoded_DM**_Secret_${workspace.owner.handle}_777888`,
    ].join("\n\n");

    const preflight = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: "Rendered text check",
      content: markdown,
      byline: null,
      sourceHomeKind: null,
    });

    expect(preflight.blocked).toBe(true);
    const credentialFindings = preflight.findings.filter((item) => item.rule === "credential");
    expect(credentialFindings.length).toBeGreaterThanOrEqual(3);
    expect(preflight.findings.some((item) => item.rule === "attachment_link" && item.severity === "block")).toBe(true);
    expect(preflight.findings.some((item) => item.rule === "email" && item.severity === "warn")).toBe(true);
    expect(preflight.findings.some((item) => item.rule === "local_path" && item.severity === "warn")).toBe(true);
    expect(preflight.findings.some((item) => item.rule === "private_excerpt" && item.severity === "block")).toBe(true);
    // Raw decoded secrets must still be masked in preflight output.
    const serialized = JSON.stringify(preflight);
    expect(serialized).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(serialized).not.toContain("zyxwvutsrqponmlkjihgfedcba654321");
    expect(serialized).not.toContain("11223344556677889900aabbccdd");
  });

  it("scopes private channel and DM excerpt checks strictly to caller visibility and never echoes DB casing", async () => {
    const workspace = await seed();
    const alice = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const bob = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const secretChannelName = `vault-${workspace.owner.handle.slice(-6)}`;
    const privateChannel = await inTx((tx) =>
      createConversation(tx, { kind: "private", name: secretChannelName }, [workspace.ownerId, alice.id]),
    );
    const dmOriginalCasing = `MixedCase_DM_Secret_${workspace.owner.handle}_987654`;
    const opsOriginalCasing = `MixedCase_Ops_Secret_${workspace.owner.handle}_123456`;

    expect((await api.send(workspace.owner, `@${alice.handle}`, dmOriginalCasing)).status).toBe(201);
    expect(
      (await api.send(workspace.owner, `#${privateChannel.name ?? ""}`, `Before text.\n${opsOriginalCasing}\nAfter text.`)).status,
    ).toBe(201);

    // Both Alice and Bob can read the same shared Doc.
    const sharedDoc = (await api.createDoc(workspace.owner, { title: "Shared Design", content: "Public notes" })).body.doc;
    const probeDraftContent = [
      `Probe channel: #${secretChannelName}`,
      `Probe DM: ${dmOriginalCasing.toLowerCase()}`,
      `> ${opsOriginalCasing.toLowerCase()}`,
    ].join("\n\n");

    // Bob is NOT in `#secretChannelName` or the `owner <-> alice` DM: preflight must reveal nothing about them.
    const bobSave = await api.saveDocPublicationDraft(bob, sharedDoc.ref, {
      title: "Probe Draft",
      content: probeDraftContent,
      expected_revision: 0,
    });
    expect(bobSave.status).toBe(200);
    const bobPreflight = bobSave.body.draft!.preflight;
    expect(bobPreflight.blocked).toBe(false);
    expect(bobPreflight.findings.some((item) => item.rule === "private_reference")).toBe(false);
    expect(bobPreflight.findings.some((item) => item.rule === "private_excerpt")).toBe(false);

    // Alice IS in both private conversations: reading the exact same draft flags the channel ref and blocks both excerpts,
    // using the draft's lowercase text rather than echoing the database's mixed casing.
    const aliceView = await api.docPublication(alice, sharedDoc.ref);
    expect(aliceView.status).toBe(200);
    const alicePreflight = aliceView.body.draft!.preflight;
    expect(alicePreflight.blocked).toBe(true);
    expect(alicePreflight.findings.some((item) => item.rule === "private_reference" && item.excerpt.toLowerCase() === `#${secretChannelName}`)).toBe(true);
    const excerptFindings = alicePreflight.findings.filter((item) => item.rule === "private_excerpt");
    expect(excerptFindings.length).toBeGreaterThanOrEqual(2);
    for (const finding of excerptFindings) {
      expect(finding.message).not.toContain(secretChannelName);
      expect(finding.excerpt).not.toContain("Before text.");
      expect(finding.excerpt).not.toContain("MixedCase_");
    }

    // Owner (who also sees both private conversations) is hard-blocked from publishing Bob's probe draft.
    const ownerWeb = await api.webLogin(workspace.owner);
    const ownerView = (await api.docPublication(ownerWeb, sharedDoc.ref)).body.draft!;
    const ownerPublish = await api.publishDocPreview(ownerWeb, sharedDoc.ref, {
      draft_revision: ownerView.revision,
      content_sha256: ownerView.content_sha256,
      approval_nonce: ownerView.approval_nonce,
      acknowledged_warnings_sha256: ownerView.preflight.warnings_sha256,
    });
    expect([ownerPublish.status, ownerPublish.error?.code]).toEqual([409, "PUBLICATION_BLOCKED"]);
  });

  it("retains a draft author's save-time private-excerpt block even when the approving owner cannot see that DM", async () => {
    const workspace = await seed();
    const alice = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const carol = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const ownerWeb = await api.webLogin(workspace.owner);

    // Alice and Carol share a private DM that the approving workspace owner is NOT a member of.
    const privateDmLine = `AliceCarolPrivateDmSecret_${alice.handle}_4826368635`;
    expect((await api.send(alice, `@${carol.handle}`, `Context before.\n${privateDmLine}\nContext after.`)).status).toBe(201);

    const sharedDoc = (await api.createDoc(workspace.owner, { title: "Shared Update", content: "Base text" })).body.doc;

    // Alice copies her private DM excerpt into the shared Doc's public preview draft.
    const aliceSave = await api.saveDocPublicationDraft(alice, sharedDoc.ref, {
      title: "Shared Update Public",
      content: `Summary line.\n\n${privateDmLine}`,
      expected_revision: 0,
    });
    expect(aliceSave.status).toBe(200);
    expect(aliceSave.body.draft?.preflight.blocked).toBe(true);
    expect(aliceSave.body.draft?.preflight.findings.some((item) => item.rule === "private_excerpt" && item.severity === "block")).toBe(true);

    // Owner (who cannot see Alice<->Carol DM) views GET /publication: sees an opaque source-level hard block
    // without revealing the DM text, line number, or participants.
    const ownerView = await api.docPublication(ownerWeb, sharedDoc.ref);
    expect(ownerView.status).toBe(200);
    const ownerDraft = ownerView.body.draft!;
    expect(ownerDraft.preflight.blocked).toBe(true);
    expect(
      ownerDraft.preflight.findings.some(
        (item) => item.severity === "block" && item.rule === "private_excerpt" && item.field === "source" && item.line === null,
      ),
    ).toBe(true);
    const ownerPreflightJson = JSON.stringify(ownerDraft.preflight);
    expect(ownerPreflightJson).not.toContain(privateDmLine);
    expect(ownerPreflightJson).not.toContain(carol.handle);

    // Owner cannot publish Alice's blocked draft.
    const blockedPublish = await api.publishDocPreview(ownerWeb, sharedDoc.ref, {
      draft_revision: ownerDraft.revision,
      content_sha256: ownerDraft.content_sha256,
      approval_nonce: ownerDraft.approval_nonce,
    });
    expect([blockedPublish.status, blockedPublish.error?.code]).toEqual([409, "PUBLICATION_BLOCKED"]);

    // Owner adds an excerpt from Owner's OWN private DM alongside Alice's excerpt, then removes ONLY
    // Owner's excerpt: Alice's outstanding block MUST still remain (never overwritten by Owner's ID).
    const ownerPrivateDmLine = `OwnerOwnPrivateDmSecret_${workspace.owner.handle}_4826492238`;
    expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, `Header.\n${ownerPrivateDmLine}\nFooter.`)).status).toBe(201);

    const ownerBothExcerpts = await api.saveDocPublicationDraft(ownerWeb, sharedDoc.ref, {
      title: "Shared Update Public (Both Excerpts)",
      content: `${ownerDraft.content}\n\n${ownerPrivateDmLine}`,
      expected_revision: ownerDraft.revision,
    });
    expect(ownerBothExcerpts.status).toBe(200);
    expect(ownerBothExcerpts.body.draft?.preflight.blocked).toBe(true);

    const ownerRemovedOnlyOwn = await api.saveDocPublicationDraft(ownerWeb, sharedDoc.ref, {
      title: "Shared Update Public (Owner Excerpt Removed)",
      content: ownerDraft.content,
      expected_revision: ownerBothExcerpts.body.draft!.revision,
    });
    expect(ownerRemovedOnlyOwn.status).toBe(200);
    expect(ownerRemovedOnlyOwn.body.draft?.preflight.blocked).toBe(true);
    const stillBlocked = await api.publishDocPreview(ownerWeb, sharedDoc.ref, {
      draft_revision: ownerRemovedOnlyOwn.body.draft!.revision,
      content_sha256: ownerRemovedOnlyOwn.body.draft!.content_sha256,
      approval_nonce: ownerRemovedOnlyOwn.body.draft!.approval_nonce,
    });
    expect([stillBlocked.status, stillBlocked.error?.code]).toEqual([409, "PUBLICATION_BLOCKED"]);

    // Once Alice removes the DM excerpt and saves a clean revision, the block clears and Owner can publish.
    const aliceClean = await api.saveDocPublicationDraft(alice, sharedDoc.ref, {
      title: "Shared Update Public (Clean)",
      content: "Summary line rewritten without private DM quotes.",
      expected_revision: ownerRemovedOnlyOwn.body.draft!.revision,
    });
    expect(aliceClean.status).toBe(200);
    expect(aliceClean.body.draft?.preflight.blocked).toBe(false);
    const publishedClean = await api.publishDocPreview(ownerWeb, sharedDoc.ref, {
      draft_revision: aliceClean.body.draft!.revision,
      content_sha256: aliceClean.body.draft!.content_sha256,
      approval_nonce: aliceClean.body.draft!.approval_nonce,
    });
    expect(publishedClean.status).toBe(201);

    // Discarding a flagged draft and starting fresh from Owner also clears the block cleanly.
    const aliceReFlagged = await api.saveDocPublicationDraft(alice, sharedDoc.ref, {
      title: "Shared Update v2",
      content: privateDmLine,
      expected_revision: aliceClean.body.draft!.revision,
    });
    expect(aliceReFlagged.body.draft?.preflight.blocked).toBe(true);
    expect((await api.discardDocPublicationDraft(ownerWeb, sharedDoc.ref)).status).toBe(200);
    const ownerFresh = await api.saveDocPublicationDraft(ownerWeb, sharedDoc.ref, {
      title: "Shared Update v2 Clean",
      content: "Fresh owner-authored summary.",
      expected_revision: 0,
    });
    expect(ownerFresh.status).toBe(200);
    expect(ownerFresh.body.draft?.preflight.blocked).toBe(false);
    const updatedPub = await api.publishDocPreview(ownerWeb, sharedDoc.ref, {
      draft_revision: ownerFresh.body.draft!.revision,
      content_sha256: ownerFresh.body.draft!.content_sha256,
      approval_nonce: ownerFresh.body.draft!.approval_nonce,
    });
    expect(updatedPub.status).toBe(200);
  });

  it("scans the entire draft beyond 200 lines for private conversation excerpts without tail truncation", async () => {
    const workspace = await seed();
    const privateChannel = await inTx((tx) =>
      createConversation(tx, { kind: "private", name: `long-${workspace.owner.handle.slice(-6)}` }, [workspace.ownerId]),
    );
    const secretLine = `Private tail excerpt verification line ${workspace.owner.handle} 99887766`;
    // Multi-line message so only line-level (Direction 2) matching catches `secretLine`, not whole-message (Direction 1).
    expect(
      (await api.send(workspace.owner, `#${privateChannel.name ?? ""}`, `Private header context line.\n${secretLine}\nPrivate footer context line.`)).status,
    ).toBe(201);

    const fillerLines = Array.from(
      { length: 320 },
      (_, index) => `Public architectural note line ${String(index + 1).padStart(3, "0")} for external readers.`,
    );

    const headDraft = [secretLine, ...fillerLines].join("\n");
    const tailDraft = [...fillerLines, secretLine].join("\n");

    const headPreflight = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: "Long draft head check",
      content: headDraft,
      byline: null,
      sourceHomeKind: null,
    });
    const tailPreflight = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: "Long draft tail check",
      content: tailDraft,
      byline: null,
      sourceHomeKind: null,
    });

    expect(headPreflight.blocked).toBe(true);
    expect(tailPreflight.blocked).toBe(true);
    const headFinding = headPreflight.findings.find((item) => item.rule === "private_excerpt" && item.severity === "block");
    const tailFinding = tailPreflight.findings.find((item) => item.rule === "private_excerpt" && item.severity === "block");
    expect(headFinding?.line).toBe(1);
    expect(tailFinding?.line).toBe(321);
    expect(tailFinding?.excerpt).toBe(headFinding?.excerpt);
  });

  it("hard-blocks Pier /p/<token> public share links as credentials and masks the token everywhere in preflight output", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const docA = (await api.createDoc(workspace.owner, { title: "Doc A", content: "Alpha" })).body.doc;
    const docB = (await api.createDoc(workspace.owner, { title: "Doc B", content: "Beta" })).body.doc;

    const draftB = (
      await api.saveDocPublicationDraft(workspace.owner, docB.ref, {
        title: "Doc B Public",
        content: "Published B body.",
        expected_revision: 0,
      })
    ).body.draft!;
    const pubB = await api.publishDocPreview(ownerWeb, docB.ref, {
      draft_revision: draftB.revision,
      content_sha256: draftB.content_sha256,
      approval_nonce: draftB.approval_nonce,
    });
    expect(pubB.status).toBe(201);
    const pathB = pubB.body.public_link!.path!;
    const tokenB = pathB.slice("/p/".length);
    const hyphenEndedToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEF-";

    const draftA = (
      await api.saveDocPublicationDraft(workspace.owner, docA.ref, {
        title: "Doc A with leaked share links",
        content: [
          `Relative link: ${pathB}`,
          `Full URL: https://example.com${pathB}`,
          `Markdown link: [read B](${pathB})`,
          `Self-labeled link: [${pathB}](${pathB})`,
          `Plain-text twin link: https://example.com${pathB}.txt`,
          `Hyphen-ended token: /p/${hyphenEndedToken}`,
        ].join("\n\n"),
        expected_revision: 0,
      })
    ).body.draft!;

    expect(draftA.preflight.blocked).toBe(true);
    const credentialFindings = draftA.preflight.findings.filter(
      (item) => item.rule === "credential" && item.severity === "block",
    );
    expect(credentialFindings.length).toBeGreaterThanOrEqual(4);
    expect(credentialFindings.some((item) => item.excerpt.includes("/p/[redacted]"))).toBe(true);

    // Raw tokens must never leak back through findings or degraded link summaries.
    const serialized = JSON.stringify(draftA.preflight);
    expect(serialized).not.toContain(tokenB);
    expect(serialized).not.toContain(hyphenEndedToken);

    const publishA = await api.publishDocPreview(ownerWeb, docA.ref, {
      draft_revision: draftA.revision,
      content_sha256: draftA.content_sha256,
      approval_nonce: draftA.approval_nonce,
      acknowledged_warnings_sha256: draftA.preflight.warnings_sha256,
    });
    expect([publishA.status, publishA.error?.code]).toEqual([409, "PUBLICATION_BLOCKED"]);
  });

  it("decodes percent-encoded credentials in titles, plain text, code spans/blocks, and links before approval", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const docA = (await api.createDoc(workspace.owner, { title: "Doc A", content: "Alpha" })).body.doc;
    const docB = (await api.createDoc(workspace.owner, { title: "Doc B", content: "Beta" })).body.doc;

    const draftB = (
      await api.saveDocPublicationDraft(workspace.owner, docB.ref, {
        title: "Doc B Public",
        content: "Published B body.",
        expected_revision: 0,
      })
    ).body.draft!;
    const pubB = await api.publishDocPreview(ownerWeb, docB.ref, {
      draft_revision: draftB.revision,
      content_sha256: draftB.content_sha256,
      approval_nonce: draftB.approval_nonce,
    });
    expect(pubB.status).toBe(201);
    const tokenB = pubB.body.public_link!.path!.slice("/p/".length);
    const encodedHex = tokenB.charCodeAt(4).toString(16).padStart(2, "0");
    const encodedToken = `${tokenB.slice(0, 4)}%${encodedHex}${tokenB.slice(5)}`;
    const encodedPierToken = "pier%5Fusr%5Fabcdefghijklmnopqrstuvwxyz123456";

    const draftA = (
      await api.saveDocPublicationDraft(workspace.owner, docA.ref, {
        title: `Percent link /p/${encodedToken}`,
        content: [
          `100% ready — plain text: https://example.com/p/${encodedToken}`,
          `Inline code: \`/p/${encodedToken}\` and \`${encodedPierToken}\``,
          "```text",
          `/p/${encodedToken}`,
          "```",
          `Link target: [open](https://example.com/p/${encodedToken})`,
        ].join("\n\n"),
        expected_revision: 0,
      })
    ).body.draft!;

    expect(draftA.preflight.blocked).toBe(true);
    const credentialFields = new Set(
      draftA.preflight.findings
        .filter((item) => item.rule === "credential" && item.severity === "block")
        .map((item) => item.field),
    );
    expect(credentialFields).toEqual(new Set(["title", "content", "code_block", "link_target"]));

    // Neither raw nor percent-encoded token bytes may appear anywhere in preflight output or degraded links.
    const serialized = JSON.stringify(draftA.preflight);
    expect(serialized).not.toContain(tokenB);
    expect(serialized).not.toContain(encodedToken);
    expect(serialized).not.toContain("abcdefghijklmnopqrstuvwxyz123456");

    const publishA = await api.publishDocPreview(ownerWeb, docA.ref, {
      draft_revision: draftA.revision,
      content_sha256: draftA.content_sha256,
      approval_nonce: draftA.approval_nonce,
      acknowledged_warnings_sha256: draftA.preflight.warnings_sha256,
    });
    expect([publishA.status, publishA.error?.code]).toEqual([409, "PUBLICATION_BLOCKED"]);
  });

  it("warns on local paths, emails, internal hosts (including PIER_ALLOWED_HOSTS), private channel refs, and private-Home source Docs", async () => {
    const workspace = await seed();
    const privateName = `opspriv-${workspace.owner.handle.slice(-5)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name: privateName }, [workspace.ownerId]));

    const preflight = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: "Ops summary for pier-custom.example.com",
      content: [
        "Path: /Users/alice/.pier/worktrees/T-68/pier",
        "Contact: alice@example.com",
        "Host: pier.example.com and http://localhost:3000",
        `Ref: #${privateName} and #dev:124 and [doc](#/d/D-4)`,
        "![alt /Users/bob/diagram.png](https://192.168.1.20/img.png)",
      ].join("\n"),
      byline: "bob@example.com",
      sourceHomeKind: "private",
      allowedHosts: ["pier-custom.example.com"],
    });

    expect(preflight.blocked).toBe(false);
    const warnRules = new Set(preflight.findings.filter((item) => item.severity === "warn").map((item) => item.rule));
    expect(warnRules).toEqual(new Set(["local_path", "email", "internal_host", "private_reference", "private_source_doc"]));
    expect(preflight.findings.some((item) => item.field === "image_alt" && item.rule === "local_path")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "image_src" && item.rule === "internal_host")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "byline" && item.rule === "email")).toBe(true);
    expect(preflight.findings.some((item) => item.field === "title" && item.rule === "internal_host")).toBe(true);
  });
});

describe("public preview lifecycle, isolation, revocation, and zero-wake boundary", () => {
  it("satisfies the two-Doc isolation, source-edit freeze, update, revoke, republish, and zero side-effect criteria", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const docA = (
      await api.createDoc(workspace.owner, {
        title: "Doc A Internal Title",
        content: [
          "## Public Section",
          "MARKER_A_PUBLIC_ONLY",
          "",
          "## Internal Section",
          "MARKER_A_HIDDEN_INTERNAL",
        ].join("\n"),
      })
    ).body.doc;
    const docB = (
      await api.createDoc(workspace.owner, {
        title: "Doc B Secret",
        content: "MARKER_B_PRIVATE_BODY",
      })
    ).body.doc;

    // Add an internal comment on Doc A; it must never leak to the public page.
    expect((await api.comment(workspace.owner, docA.ref, { body: "MARKER_A_COMMENT_SECRET" })).status).toBe(201);

    // Working / settled status changes never auto-publish.
    expect((await api.updateDoc(workspace.owner, docA.ref, { status: "settled" })).status).toBe(200);
    const initialState = (await api.docPublication(workspace.owner, docA.ref)).body;
    expect(initialState.public_link).toBeNull();
    expect(initialState.published).toBeNull();

    // Save draft with only the selected public subset of Doc A.
    const drafted = await api.saveDocPublicationDraft(workspace.owner, docA.ref, {
      title: "Doc A Public Preview",
      content: "## Public Section\n\nMARKER_A_PUBLIC_ONLY\n\nRead [details](https://example.com/ref-link).",
      byline: "Pier Team",
      source_version: docA.version,
      expected_revision: 0,
    });
    expect(drafted.status).toBe(200);
    const draft = drafted.body.draft;
    expect(draft).not.toBeNull();
    expect(draft?.revision).toBe(1);
    expect(draft?.preflight.blocked).toBe(false);
    expect(draft?.preflight.findings).toEqual([]);
    expect(draft?.preflight.degraded_links).toHaveLength(1);

    // Publish bound to exact revision + content_sha256 + one-time approval_nonce from signed-in owner web session.
    const published = await api.publishDocPreview(ownerWeb, docA.ref, {
      draft_revision: draft!.revision,
      content_sha256: draft!.content_sha256,
      approval_nonce: draft!.approval_nonce,
    });
    expect(published.status).toBe(201);
    const linkPath = published.body.public_link?.path;
    expect(linkPath).toMatch(/^\/p\/[A-Za-z0-9_-]{43}$/);
    expect(published.body.published?.publication_number).toBe(1);

    // DocDto now reports public_preview_active = true on Doc A, false on Doc B.
    const listAfter = (await api.docs(workspace.owner)).body.docs;
    expect(listAfter.find((item) => item.id === docA.id)?.public_preview_active).toBe(true);
    expect(listAfter.find((item) => item.id === docB.id)?.public_preview_active).toBe(false);

    // Source Doc A continues being edited afterwards: public link MUST stay frozen on approved edition #1.
    expect(
      (
        await api.editDoc(workspace.owner, docA.ref, {
          edits: [{ old_text: "MARKER_A_PUBLIC_ONLY", new_text: "MARKER_A_AFTER_EDIT" }],
          reopen: true,
        })
      ).status,
    ).toBe(200);

    // Snapshot DB side-effect counters BEFORE anonymous visitor requests.
    const snapshotSideEffects = async () => ({
      messages: (await database.db.select({ id: messages.id }).from(messages)).length,
      receipts: (await database.db.select({ id: messageReceipts.messageId }).from(messageReceipts)).length,
      readStates: (await database.db.select({ id: readStates.targetId }).from(readStates)).length,
      wakes: (await database.db.select({ id: wakes.id }).from(wakes)).length,
      wakeTraces: (await database.db.select({ id: wakeTraces.id }).from(wakeTraces)).length,
      runs: (await database.db.select({ id: runs.id }).from(runs)).length,
      needs: (await findNeeds(database.db, 4)).length,
    });
    const beforeVisits = await snapshotSideEffects();

    // Anonymous GET (brand-new browser, no cookies, no auth, no email).
    const visit = await app.request(linkPath!);
    expect(visit.status).toBe(200);
    assertPublicPreviewHeaders(visit);
    const html = await visit.text();
    expect(html).toBe(draft!.preview_html);
    expect(html).toContain("Doc A Public Preview");
    expect(html).toContain("Pier Team");
    expect(html).toContain("MARKER_A_PUBLIC_ONLY");
    expect(html).toContain("details");
    // Must not expose hidden sections, comments, post-publish edits, Doc B, internal metadata, or active tags.
    expect(html).not.toContain("MARKER_A_HIDDEN_INTERNAL");
    expect(html).not.toContain("MARKER_A_COMMENT_SECRET");
    expect(html).not.toContain("MARKER_A_AFTER_EDIT");
    expect(html).not.toContain("MARKER_B_PRIVATE_BODY");
    expect(html).not.toContain("Doc A Internal Title");
    expect(html).not.toContain(docA.ref);
    expect(html).not.toContain(workspace.owner.handle);
    expect(html).not.toContain("https://example.com/ref-link");
    expect(html).not.toMatch(/<script|<iframe|<a[\s>]|<img[\s>]|<form/i);

    // Anonymous HEAD returns 200 with exact headers and empty body.
    const headVisit = await app.request(linkPath!, { method: "HEAD" });
    expect(headVisit.status).toBe(200);
    assertPublicPreviewHeaders(headVisit);
    expect(await headVisit.text()).toBe("");

    // Holding A's link grants zero access to B, search, docs, or attachments.
    for (const restricted of [`/api/docs/${docB.ref}`, "/api/docs", "/api/search?q=MARKER_B", "/api/attachments/00000000-0000-0000-0000-000000000000/a"]) {
      expect((await app.request(restricted)).status).toBe(401);
    }

    // Zero side effects on receipts, read states, messages, wakes, wake traces, or Runs.
    expect(await snapshotSideEffects()).toEqual(beforeVisits);

    // Updating while live keeps the SAME link URL and immediately serves edition #2.
    const draft2 = (
      await api.saveDocPublicationDraft(workspace.owner, docA.ref, {
        title: "Doc A Public Preview v2",
        content: "MARKER_A_EDITION_TWO",
        expected_revision: draft!.revision,
      })
    ).body.draft!;
    const updated = await api.publishDocPreview(ownerWeb, docA.ref, {
      draft_revision: draft2.revision,
      content_sha256: draft2.content_sha256,
      approval_nonce: draft2.approval_nonce,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.public_link?.path).toBe(linkPath);
    expect(updated.body.published?.publication_number).toBe(2);

    const visit2 = await app.request(linkPath!);
    expect(visit2.status).toBe(200);
    const html2 = await visit2.text();
    expect(html2).toContain("MARKER_A_EDITION_TWO");
    expect(html2).not.toContain("MARKER_A_PUBLIC_ONLY");

    // Revoking immediately makes GET and HEAD return 404—even with stale cache validation headers.
    const revoked = await api.revokeDocPublicLink(workspace.owner, docA.ref);
    expect(revoked.status).toBe(200);
    expect(revoked.body.public_link).toBeNull();
    expect(revoked.body.published).toBeNull();
    expect(revoked.body.latest_publication?.publication_number).toBe(2);

    const revokedGet = await app.request(linkPath!, {
      headers: {
        "if-none-match": '"stale-etag"',
        "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT",
      },
    });
    expect(revokedGet.status).toBe(404);
    assertPublicPreviewHeaders(revokedGet);
    const revokedBody = await revokedGet.text();

    const missingGet = await app.request("/p/nonexistentTokenThatNeverExisted123456789012");
    expect(missingGet.status).toBe(404);
    assertPublicPreviewHeaders(missingGet);
    expect(await missingGet.text()).toBe(revokedBody);

    const revokedHead = await app.request(linkPath!, { method: "HEAD" });
    expect(revokedHead.status).toBe(404);
    assertPublicPreviewHeaders(revokedHead);
    expect(await revokedHead.text()).toBe("");

    // Revoked row cleared `share_token` in DB.
    const token = linkPath!.slice("/p/".length);
    const [linkRow] = await database.db
      .select({ shareToken: docPublicLinks.shareToken, revokedAt: docPublicLinks.revokedAt })
      .from(docPublicLinks)
      .where(eq(docPublicLinks.tokenHash, hashToken(token)));
    expect(linkRow?.shareToken).toBeNull();
    expect(linkRow?.revokedAt).not.toBeNull();

    // Replaying the pre-revoke publish payload or post-publish/pre-revoke nonce must fail with 409
    // and never resurrect a revoked public link.
    for (const staleNonce of [draft2.approval_nonce, updated.body.draft!.approval_nonce]) {
      const replay = await api.publishDocPreview(ownerWeb, docA.ref, {
        draft_revision: draft2.revision,
        content_sha256: draft2.content_sha256,
        approval_nonce: staleNonce,
      });
      expect([replay.status, replay.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
    }
    const activeLinksAfterReplay = await database.db
      .select({ id: docPublicLinks.id })
      .from(docPublicLinks)
      .where(and(eq(docPublicLinks.docId, docA.id), isNull(docPublicLinks.revokedAt)));
    expect(activeLinksAfterReplay).toHaveLength(0);

    // Republishing after revoke requires the newly rotated post-revoke approval_nonce and issues a brand-new link.
    const postRevokeDraft = (await api.docPublication(ownerWeb, docA.ref)).body.draft!;
    expect(postRevokeDraft.approval_nonce).not.toBe(draft2.approval_nonce);
    expect(postRevokeDraft.approval_nonce).not.toBe(updated.body.draft!.approval_nonce);
    const republished = await api.publishDocPreview(ownerWeb, docA.ref, {
      draft_revision: postRevokeDraft.revision,
      content_sha256: postRevokeDraft.content_sha256,
      approval_nonce: postRevokeDraft.approval_nonce,
    });
    expect(republished.status).toBe(201);
    const newLinkPath = republished.body.public_link?.path;
    expect(newLinkPath).toMatch(/^\/p\/[A-Za-z0-9_-]{43}$/);
    expect(newLinkPath).not.toBe(linkPath);
    expect((await app.request(linkPath!)).status).toBe(404);
    expect((await app.request(newLinkPath!)).status).toBe(200);

    // Replaying the just-consumed publish nonce immediately also returns 409.
    const immediateReplay = await api.publishDocPreview(ownerWeb, docA.ref, {
      draft_revision: postRevokeDraft.revision,
      content_sha256: postRevokeDraft.content_sha256,
      approval_nonce: postRevokeDraft.approval_nonce,
    });
    expect([immediateReplay.status, immediateReplay.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
  });

  it("refuses publish when the draft changed, has blocking items, or has unacknowledged warnings", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const doc = (await api.createDoc(workspace.owner, { title: "Guardrails", content: "clean" })).body.doc;

    const draft1 = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Draft 1",
        content: "Clean text.",
        expected_revision: 0,
      })
    ).body.draft!;
    // A second save claiming expected_revision: 0 is rejected once rev #1 exists.
    const staleCreate = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "Draft 1",
      content: "Concurrent create",
      expected_revision: 0,
    });
    expect([staleCreate.status, staleCreate.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);

    // Another edit changes a single character before owner clicks Publish.
    const draft2 = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Draft 1",
        content: "Clean text!",
        expected_revision: draft1.revision,
      })
    ).body.draft!;
    expect(draft2.revision).toBe(2);

    const stale = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: draft1.revision,
      content_sha256: draft1.content_sha256,
      approval_nonce: draft1.approval_nonce,
    });
    expect([stale.status, stale.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
    expect(stale.body.current_revision).toBe(2);

    // Stale expected_revision on save is also refused.
    const staleSave = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "Draft 1",
      content: "Concurrent edit",
      expected_revision: 1,
    });
    expect([staleSave.status, staleSave.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);

    // Blocking finding cannot be published even if warnings_sha256 is acknowledged.
    const blockedDraft = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Blocked",
        content: "Token: pier_usr_secretvalue1234567890",
        expected_revision: 2,
      })
    ).body.draft!;
    const blockedPublish = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: blockedDraft.revision,
      content_sha256: blockedDraft.content_sha256,
      approval_nonce: blockedDraft.approval_nonce,
      acknowledged_warnings_sha256: blockedDraft.preflight.warnings_sha256,
    });
    expect([blockedPublish.status, blockedPublish.error?.code]).toEqual([409, "PUBLICATION_BLOCKED"]);
    expect(blockedPublish.body.preflight?.blocked).toBe(true);

    // Warning finding refuses until owner explicitly acknowledges the exact warnings_sha256 digest.
    const warnDraft = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Warn",
        content: "Reach us at hello@example.com",
        expected_revision: 3,
      })
    ).body.draft!;
    expect(warnDraft.preflight.warnings_sha256).toMatch(/^[0-9a-f]{64}$/);
    const unconfirmed = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: warnDraft.revision,
      content_sha256: warnDraft.content_sha256,
      approval_nonce: warnDraft.approval_nonce,
    });
    expect([unconfirmed.status, unconfirmed.error?.code]).toEqual([409, "PUBLICATION_WARNINGS_UNCONFIRMED"]);

    // A mismatched warning digest is also rejected.
    const wrongDigest = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: warnDraft.revision,
      content_sha256: warnDraft.content_sha256,
      approval_nonce: warnDraft.approval_nonce,
      acknowledged_warnings_sha256: "0".repeat(64),
    });
    expect([wrongDigest.status, wrongDigest.error?.code]).toEqual([409, "PUBLICATION_WARNINGS_UNCONFIRMED"]);

    const confirmed = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: warnDraft.revision,
      content_sha256: warnDraft.content_sha256,
      approval_nonce: warnDraft.approval_nonce,
      acknowledged_warnings_sha256: warnDraft.preflight.warnings_sha256,
    });
    expect(confirmed.status).toBe(201);
  });

  it("binds warning acknowledgment to the exact reviewed warning set and requires re-confirmation if new warnings appear before publish", async () => {
    clearPublicationPreflightCache();
    const workspace = await seed();
    const budgetApp = createApp({
      db: database.db,
      isDraining: () => false,
      publicPreviewOptions: { preflightBudget: { maxMessages: 2 } },
    });
    const budgetApi = apiClient(budgetApp);
    const ownerWeb = await budgetApi.webLogin(workspace.owner);

    // Seed 2 private DM messages (exactly at the configured budget of 2 — no budget warning yet).
    expect((await budgetApi.send(workspace.owner, `@${workspace.agent.handle}`, "Private chat note one for budget check.")).status).toBe(201);
    expect((await budgetApi.send(workspace.owner, `@${workspace.agent.handle}`, "Private chat note two for budget check.")).status).toBe(201);

    // 1. Private-Home Doc: owner previews and sees ONLY `private_source_doc` warning (`sha1`).
    const privateHome = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const privateDoc = (
      await budgetApi.createDoc(workspace.owner, {
        title: "Private Summary",
        content: "Clean summary of progress.",
        home: `#${privateHome.name ?? ""}`,
      })
    ).body.doc;
    const saved = await budgetApi.saveDocPublicationDraft(workspace.owner, privateDoc.ref, {
      title: "Public Progress Summary",
      content: "Clean summary of progress.",
      expected_revision: 0,
    });
    expect(saved.status).toBe(200);
    const previewDraft = saved.body.draft!;
    expect(previewDraft.preflight.blocked).toBe(false);
    expect(previewDraft.preflight.findings.map((finding) => finding.rule)).toEqual(["private_source_doc"]);
    const initialWarningsSha = previewDraft.preflight.warnings_sha256;
    expect(initialWarningsSha).toMatch(/^[0-9a-f]{64}$/);

    // A new private message arrives after preview, pushing visible private history over the scan budget (3 > 2).
    expect((await budgetApi.send(workspace.owner, `@${workspace.agent.handle}`, "Private chat note three triggers scan budget.")).status).toBe(201);

    // Publishing with the old `initialWarningsSha` MUST be refused with 409 and return the updated warning set.
    const staleAck = await budgetApi.publishDocPreview(ownerWeb, privateDoc.ref, {
      draft_revision: previewDraft.revision,
      content_sha256: previewDraft.content_sha256,
      approval_nonce: previewDraft.approval_nonce,
      acknowledged_warnings_sha256: initialWarningsSha,
    });
    expect([staleAck.status, staleAck.error?.code]).toEqual([409, "PUBLICATION_WARNINGS_UNCONFIRMED"]);
    const updatedPreflight = staleAck.body.preflight;
    expect(updatedPreflight?.findings.map((finding) => finding.rule)).toEqual(
      expect.arrayContaining(["private_source_doc", "private_excerpt"]),
    );
    expect(updatedPreflight?.warnings_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(updatedPreflight?.warnings_sha256).not.toBe(initialWarningsSha);

    // Confirm no link was published during the refused attempt.
    const stateAfterRefusal = (await budgetApi.docPublication(ownerWeb, privateDoc.ref)).body;
    expect(stateAfterRefusal.public_link).toBeNull();

    // Re-confirming the EXACT SAME draft (`revision`, `content_sha256`, `approval_nonce`) with the updated
    // `warnings_sha256` succeeds and publishes the link.
    const reconfirmed = await budgetApi.publishDocPreview(ownerWeb, privateDoc.ref, {
      draft_revision: previewDraft.revision,
      content_sha256: previewDraft.content_sha256,
      approval_nonce: previewDraft.approval_nonce,
      acknowledged_warnings_sha256: updatedPreflight!.warnings_sha256,
    });
    expect(reconfirmed.status).toBe(201);
    expect(reconfirmed.body.public_link?.path).toMatch(/^\/p\/[A-Za-z0-9_-]{43}$/);

    // 2. Also verify the 0-warnings -> 1-new-warning transition on a public Doc when a new warning emerges after preview.
    const zeroToOneApp = createApp({
      db: database.db,
      isDraining: () => false,
      publicPreviewOptions: { preflightBudget: { maxMessages: 3 } },
    });
    const zeroToOneApi = apiClient(zeroToOneApp);
    const zeroOwnerWeb = await zeroToOneApi.webLogin(workspace.owner);
    const publicDoc = (await zeroToOneApi.createDoc(workspace.owner, { title: "Public Clean", content: "Clean" })).body.doc;
    const cleanDraft = (
      await zeroToOneApi.saveDocPublicationDraft(workspace.owner, publicDoc.ref, {
        title: "Public Clean",
        content: "Clean external text.",
        expected_revision: 0,
      })
    ).body.draft!;
    expect(cleanDraft.preflight.warnings_sha256).toBeNull();

    // 4th DM crosses maxMessages: 3 -> a brand-new budget warning appears before publish.
    expect((await zeroToOneApi.send(workspace.owner, `@${workspace.agent.handle}`, "Private chat note four crosses budget of 3.")).status).toBe(201);

    const noAckPublish = await zeroToOneApi.publishDocPreview(zeroOwnerWeb, publicDoc.ref, {
      draft_revision: cleanDraft.revision,
      content_sha256: cleanDraft.content_sha256,
      approval_nonce: cleanDraft.approval_nonce,
    });
    expect([noAckPublish.status, noAckPublish.error?.code]).toEqual([409, "PUBLICATION_WARNINGS_UNCONFIRMED"]);
    const emergedWarningsSha = noAckPublish.body.preflight?.warnings_sha256;
    expect(emergedWarningsSha).toMatch(/^[0-9a-f]{64}$/);

    const confirmedClean = await zeroToOneApi.publishDocPreview(zeroOwnerWeb, publicDoc.ref, {
      draft_revision: cleanDraft.revision,
      content_sha256: cleanDraft.content_sha256,
      approval_nonce: cleanDraft.approval_nonce,
      acknowledged_warnings_sha256: emergedWarningsSha,
    });
    expect(confirmedClean.status).toBe(201);
  });

  it("enforces human-owner web-session approval, refuses plain owner API bearer publish, checks source visibility, and hides live share tokens from non-owners", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const member = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const memberWeb = await api.webLogin(member);
    const privateHome = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));

    const sharedDoc = (await api.createDoc(workspace.owner, { title: "Shared", content: "Public text" })).body.doc;
    const privateDoc = (
      await api.createDoc(workspace.owner, { title: "Private Ops", content: "Internal only", home: `#${privateHome.name ?? ""}` })
    ).body.doc;

    // Agent can draft for review and inspect preflight + preview HTML on a visible Doc...
    const agentDraft = await api.saveDocPublicationDraft(workspace.agent, sharedDoc.ref, {
      title: "Reviewed by agent",
      content: "Ready for owner review.",
      expected_revision: 0,
    });
    expect(agentDraft.status).toBe(200);
    expect(agentDraft.body.can_publish).toBe(false);

    // Plain owner Bearer API token cannot publish directly (must confirm in signed-in web session).
    const ownerBearerState = await api.docPublication(workspace.owner, sharedDoc.ref);
    expect(ownerBearerState.status).toBe(200);
    expect(ownerBearerState.body.can_publish).toBe(false);
    const ownerBearerPublish = await api.publishDocPreview(workspace.owner, sharedDoc.ref, {
      draft_revision: agentDraft.body.draft!.revision,
      content_sha256: agentDraft.body.draft!.content_sha256,
      approval_nonce: agentDraft.body.draft!.approval_nonce,
    });
    expect([ownerBearerPublish.status, ownerBearerPublish.error?.code]).toEqual([403, "FORBIDDEN"]);

    // Signed-in owner web session reports can_publish: true.
    expect((await api.docPublication(ownerWeb, sharedDoc.ref)).body.can_publish).toBe(true);

    // Neither agent nor human non-owner member (bearer or web session) can publish, revoke, or discard drafts.
    for (const nonOwner of [workspace.agent, member, memberWeb]) {
      const pub = await api.publishDocPreview(nonOwner, sharedDoc.ref, {
        draft_revision: agentDraft.body.draft!.revision,
        content_sha256: agentDraft.body.draft!.content_sha256,
        approval_nonce: agentDraft.body.draft!.approval_nonce,
      });
      expect([pub.status, pub.error?.code]).toEqual([403, "FORBIDDEN"]);

      const rev = await api.revokeDocPublicLink(nonOwner, sharedDoc.ref);
      expect([rev.status, rev.error?.code]).toEqual([403, "FORBIDDEN"]);

      const disc = await api.discardDocPublicationDraft(nonOwner, sharedDoc.ref);
      expect([disc.status, disc.error?.code]).toEqual([403, "FORBIDDEN"]);
    }

    // Owner publishes via same-origin web session: owner sees share path, while agent and non-owner member see path: null.
    const published = await api.publishDocPreview(ownerWeb, sharedDoc.ref, {
      draft_revision: agentDraft.body.draft!.revision,
      content_sha256: agentDraft.body.draft!.content_sha256,
      approval_nonce: agentDraft.body.draft!.approval_nonce,
    });
    expect(published.status).toBe(201);
    expect(published.body.public_link?.path).toMatch(/^\/p\//);

    for (const nonOwner of [workspace.agent, member, memberWeb]) {
      const state = await api.docPublication(nonOwner, sharedDoc.ref);
      expect(state.status).toBe(200);
      expect(state.body.public_link).not.toBeNull();
      expect(state.body.public_link?.path).toBeNull();
    }

    // Actors without visibility to a private-Home Doc get 404 DOC_NOT_FOUND (cannot probe).
    for (const outsider of [workspace.agent, member, memberWeb]) {
      const readPrivate = await api.docPublication(outsider, privateDoc.ref);
      expect([readPrivate.status, readPrivate.error?.code]).toEqual([404, "DOC_NOT_FOUND"]);

      const draftPrivate = await api.saveDocPublicationDraft(outsider, privateDoc.ref, {
        title: "Probe",
        content: "Probe",
        expected_revision: 0,
      });
      expect([draftPrivate.status, draftPrivate.error?.code]).toEqual([404, "DOC_NOT_FOUND"]);
    }

    // Another human owner who is NOT a member of privateHome also cannot access or publish privateDoc even via web session.
    const otherOwner = await inTx((tx) => createActor(tx, "human", { role: "owner" }));
    const otherOwnerWeb = await api.webLogin(otherOwner);
    const ownerDraft = await api.saveDocPublicationDraft(workspace.owner, privateDoc.ref, {
      title: "Ops summary",
      content: "Safe summary.",
      expected_revision: 0,
    });
    expect(ownerDraft.status).toBe(200);
    const outsiderOwnerPublish = await api.publishDocPreview(otherOwnerWeb, privateDoc.ref, {
      draft_revision: ownerDraft.body.draft!.revision,
      content_sha256: ownerDraft.body.draft!.content_sha256,
      approval_nonce: ownerDraft.body.draft!.approval_nonce,
      acknowledged_warnings_sha256: ownerDraft.body.draft!.preflight.warnings_sha256,
    });
    expect([outsiderOwnerPublish.status, outsiderOwnerPublish.error?.code]).toEqual([404, "DOC_NOT_FOUND"]);
  });
});

describe("public routes beside the web SPA, robots.txt, log redaction, and schema constraints", () => {
  it("never lets the SPA catch /p/* or overwrite no-store/strict CSP, and serves robots.txt allowing /p/", async () => {
    const outside = await mkdtemp(join(tmpdir(), "pier-pub-web-"));
    const webRoot = join(outside, "dist");
    await mkdir(webRoot, { recursive: true });
    await writeFile(join(webRoot, "index.html"), "<!doctype html><title>Workspace SPA</title>");
    const withWeb = createApp({ db: database.db, isDraining: () => false, webRoot });
    const webApi = apiClient(withWeb);

    try {
      const robots = await withWeb.request("/robots.txt");
      expect(robots.status).toBe(200);
      expect(robots.headers.get("content-type")).toContain("text/plain");
      const robotsBody = await robots.text();
      expect(robotsBody).toContain("Allow: /p/");
      expect(robotsBody).toContain("Disallow: /api/");
      expect(robotsBody.toLowerCase()).not.toContain("sitemap:");

      const workspace = await seed();
      const ownerWeb = await webApi.webLogin(workspace.owner);
      const doc = (await webApi.createDoc(workspace.owner, { title: "SPA check", content: "Hello" })).body.doc;
      const draft = (
        await webApi.saveDocPublicationDraft(workspace.owner, doc.ref, {
          title: "SPA check",
          content: "Clean public text",
          expected_revision: 0,
        })
      ).body.draft!;
      const linkPath = (
        await webApi.publishDocPreview(ownerWeb, doc.ref, {
          draft_revision: draft.revision,
          content_sha256: draft.content_sha256,
          approval_nonce: draft.approval_nonce,
        })
      ).body.public_link!.path!;

      const active = await withWeb.request(linkPath);
      expect(active.status).toBe(200);
      assertPublicPreviewHeaders(active);
      expect(await active.text()).not.toContain("Workspace SPA");

      for (const path of ["/p", "/p/", "/p/missingToken123456789012345678901234567890", `${linkPath}/extra`]) {
        const res = await withWeb.request(path);
        expect(res.status).toBe(404);
        assertPublicPreviewHeaders(res);
        expect(await res.text()).not.toContain("Workspace SPA");
      }

      const postRes = await withWeb.request(linkPath, { method: "POST" });
      expect(postRes.status).toBe(404);
      assertPublicPreviewHeaders(postRes);

      // Plain-text `.txt` twin and `Accept: text/plain` content negotiation preserve every security boundary.
      expect(prefersPlainTextAccept(undefined)).toBe(false);
      expect(prefersPlainTextAccept("")).toBe(false);
      expect(prefersPlainTextAccept("*/*")).toBe(false);
      expect(prefersPlainTextAccept("text/*")).toBe(false);
      expect(prefersPlainTextAccept("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")).toBe(false);
      expect(prefersPlainTextAccept("text/html, text/plain")).toBe(false);
      expect(prefersPlainTextAccept("text/html;q=0.9, text/plain;q=0.9")).toBe(false);
      expect(prefersPlainTextAccept("text/plain;q=0, */*;q=0.8")).toBe(false);
      expect(prefersPlainTextAccept("text/plain;q=0.4, */*;q=0.8")).toBe(false);
      expect(prefersPlainTextAccept("text/plain")).toBe(true);
      expect(prefersPlainTextAccept("text/plain; charset=utf-8")).toBe(true);
      expect(prefersPlainTextAccept("text/plain, */*")).toBe(true);
      expect(prefersPlainTextAccept("text/plain, */*;q=0.8")).toBe(true);
      expect(prefersPlainTextAccept("text/plain, text/html;q=0.8")).toBe(true);

      // Default `curl` (`Accept: */*`) and browser `Accept` headers on `/p/:token` keep returning HTML.
      for (const accept of ["*/*", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "text/html, text/plain"]) {
        const htmlRes = await withWeb.request(linkPath, { headers: { accept } });
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(htmlRes.headers.get("vary")).toBe("Accept");
        assertPublicPreviewHeaders(htmlRes);
        const body = await htmlRes.text();
        expect(body).toContain("<!doctype html>");
        expect(body).toContain("Pier public memo · append .txt for plain text");
      }

      // `GET` and `HEAD` `/p/:token.txt` return the RFC-memo plain-text twin even with browser `Accept: text/html`.
      const txtPath = `${linkPath}.txt`;
      const txtGet = await withWeb.request(txtPath, {
        headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      });
      expect(txtGet.status).toBe(200);
      expect(txtGet.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(txtGet.headers.get("vary")).toBe("Accept");
      assertPublicPreviewHeaders(txtGet);
      const txtBody = await txtGet.text();
      expect(txtBody).toContain("PIER PUBLIC MEMO");
      expect(txtBody).toContain("Title:   SPA check");
      expect(txtBody).toContain("Clean public text");
      expect(txtBody).not.toContain("<!doctype html>");
      expect(txtBody).not.toContain("Workspace SPA");
      expect(txtBody).not.toContain(doc.ref);

      const txtHead = await withWeb.request(txtPath, { method: "HEAD" });
      expect(txtHead.status).toBe(200);
      expect(txtHead.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(txtHead);
      expect(await txtHead.text()).toBe("");

      // `GET` and `HEAD` `/p/:token` with `Accept: text/plain` return the exact same plain-text twin.
      const negotiatedGet = await withWeb.request(linkPath, {
        headers: { accept: "text/plain, text/html;q=0.5" },
      });
      expect(negotiatedGet.status).toBe(200);
      expect(negotiatedGet.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(negotiatedGet);
      expect(await negotiatedGet.text()).toBe(txtBody);

      const negotiatedHead = await withWeb.request(linkPath, {
        method: "HEAD",
        headers: { accept: "text/plain" },
      });
      expect(negotiatedHead.status).toBe(200);
      expect(negotiatedHead.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(negotiatedHead);
      expect(await negotiatedHead.text()).toBe("");

      // Unknown, malformed, extra-segment, and non-GET `.txt` requests return uniform plain-text 404s.
      const missingTxtRes = await withWeb.request("/p/missingToken123456789012345678901234567890.txt");
      expect(missingTxtRes.status).toBe(404);
      expect(missingTxtRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(missingTxtRes);
      const uniformNotFoundTxt = await missingTxtRes.text();
      expect(uniformNotFoundTxt).toContain("Status:  404 Not Found");
      expect(uniformNotFoundTxt).not.toContain("Workspace SPA");

      for (const badTxtPath of ["/p/.txt", "/p/short.txt", `${txtPath}.txt`, `${linkPath}/extra.txt`]) {
        const res = await withWeb.request(badTxtPath);
        expect(res.status).toBe(404);
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        assertPublicPreviewHeaders(res);
        expect(await res.text()).toBe(uniformNotFoundTxt);
      }

      const postTxtRes = await withWeb.request(txtPath, { method: "POST" });
      expect(postTxtRes.status).toBe(404);
      expect(postTxtRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(postTxtRes);
      expect(await postTxtRes.text()).toBe(uniformNotFoundTxt);

      // Revoking the link turns both `/p/:token.txt` and `Accept: text/plain` into the identical uniform 404.
      expect((await webApi.revokeDocPublicLink(ownerWeb, doc.ref)).status).toBe(200);
      const revokedTxt = await withWeb.request(txtPath);
      expect(revokedTxt.status).toBe(404);
      expect(revokedTxt.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(revokedTxt);
      expect(await revokedTxt.text()).toBe(uniformNotFoundTxt);

      const revokedNegotiated = await withWeb.request(linkPath, { headers: { accept: "text/plain" } });
      expect(revokedNegotiated.status).toBe(404);
      expect(revokedNegotiated.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(revokedNegotiated);
      expect(await revokedNegotiated.text()).toBe(uniformNotFoundTxt);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("enforces unique active link DB constraints", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const doc = (await api.createDoc(workspace.owner, { title: "Constraint check", content: "Hi" })).body.doc;
    const draft = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Constraint check",
        content: "Hi",
        expected_revision: 0,
      })
    ).body.draft!;
    const pub = (
      await api.publishDocPreview(ownerWeb, doc.ref, {
        draft_revision: draft.revision,
        content_sha256: draft.content_sha256,
        approval_nonce: draft.approval_nonce,
      })
    ).body.published!;

    // A second active public link for the same Doc violates uq_doc_public_links_active_doc.
    expect(
      await violatedConstraint(
        database.db.insert(docPublicLinks).values({
          docId: doc.id,
          publicationId: pub.id,
          tokenHash: hashToken("second-active-token-for-same-doc-1234567890"),
          shareToken: "second-active-token-for-same-doc-1234567890",
          createdBy: workspace.ownerId,
        }),
      ),
    ).toBe("uq_doc_public_links_active_doc");

    // Canonical SHA-256 normalizes empty byline identically to null.
    expect(canonicalPublicationSha256({ title: "T", content: "C", byline: null })).toBe(
      canonicalPublicationSha256({ title: "T", content: "C", byline: "   " }),
    );
  });

  it("verifies owner web-session cookie + same-origin on publish and revoke", async () => {
    const workspace = await seed();
    const doc = (await api.createDoc(workspace.owner, { title: "Cookie Flow", content: "Safe content" })).body.doc;
    const draft = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Cookie Flow",
        content: "Safe content",
        expected_revision: 0,
      })
    ).body.draft!;

    const login = await app.request("/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({ token: workspace.owner.token }),
    });
    expect(login.status).toBe(200);
    const setCookieHeader = login.headers.get("set-cookie") ?? "";
    const cookiePair = setCookieHeader.split(";")[0] ?? "";
    expect(cookiePair.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    const { session_key: sessionKey } = (await login.json()) as LoginResponse;

    // Cross-origin cookie write must be refused (403 FORBIDDEN).
    const crossOrigin = await app.request(`/api/docs/${doc.ref}/publication/publish`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:3000",
        origin: "https://evil.example",
        cookie: cookiePair,
        [SESSION_KEY_HEADER]: sessionKey,
      },
      body: JSON.stringify({
        draft_revision: draft.revision,
        content_sha256: draft.content_sha256,
        approval_nonce: draft.approval_nonce,
      }),
    });
    expect(crossOrigin.status).toBe(403);

    // Same-origin owner web session publishes and revokes cleanly.
    const sameOriginPublish = await app.request(`/api/docs/${doc.ref}/publication/publish`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        cookie: cookiePair,
        [SESSION_KEY_HEADER]: sessionKey,
      },
      body: JSON.stringify({
        draft_revision: draft.revision,
        content_sha256: draft.content_sha256,
        approval_nonce: draft.approval_nonce,
      }),
    });
    expect(sameOriginPublish.status).toBe(201);

    const sameOriginRevoke = await app.request(`/api/docs/${doc.ref}/publication/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        cookie: cookiePair,
        [SESSION_KEY_HEADER]: sessionKey,
      },
      body: JSON.stringify({}),
    });
    expect(sameOriginRevoke.status).toBe(200);
  });

  it("never logs raw Error messages, SQL params, unsanitized drafts, or live tokens when publication or /p/* routes fail", async () => {
    const workspace = await seed();
    const doc = (await api.createDoc(workspace.owner, { title: "Error Log Safety", content: "Clean" })).body.doc;
    const secretMarker = "UNSANITIZED_DRAFT_SECRET_MARKER_999";
    const secretToken = "SECRET_LINK_TOKEN_ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";

    const makeDrizzleError = (): Error => {
      const pgCause = Object.assign(
        new Error(`duplicate key value violates unique constraint: ${secretMarker}`),
        { severity: "ERROR", code: "23505", constraint: "doc_publication_drafts_pkey" },
      );
      return Object.assign(
        new Error(`Failed query: insert into doc_publication_drafts (content) values ($1)\nparams: ${secretMarker},${secretToken}`),
        { name: "DrizzleQueryError", cause: pgCause, query: "insert into doc_publication_drafts", params: [secretMarker, secretToken] },
      );
    };

    let failReads = false;
    const failingDb = new Proxy(database.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => Promise.reject(makeDrizzleError());
        }
        if (prop === "select" && failReads) {
          return () => {
            throw makeDrizzleError();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const failing = createApp({ db: failingDb, isDraining: () => false });
    // Each request inside its own operation, as the server runs it: what the request's one log line would carry.
    const notes: object[] = [];
    const failingApp = {
      request: async (path: string, init?: RequestInit): Promise<Response> => {
        const op = { start: performance.now(), queries: 0, queryMs: 0, pending: 0, active: true };
        const response = await operations.run(op, () => failing.request(path, init));
        notes.push(op);
        return response;
      },
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      // 1. Draft save failure on PUT /api/docs/:ref/publication/draft
      const saveFail = await failingApp.request(`/api/docs/${doc.ref}/publication/draft`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${workspace.owner.token}`,
          "content-type": "application/json",
          "x-request-id": "req-save-500",
        },
        body: JSON.stringify({ title: "Secret Draft", content: secretMarker, expected_revision: 0 }),
      });
      expect(saveFail.status).toBe(500);

      // 2. Public route failure on GET /p/<token>, GET /p/<token>.txt, and Accept: text/plain
      failReads = true;
      const publicFail = await failingApp.request(`/p/${secretToken}`, {
        headers: { "x-request-id": "req-public-500" },
      });
      expect(publicFail.status).toBe(500);
      expect(publicFail.headers.get("content-type")).toBe("text/html; charset=utf-8");
      assertPublicPreviewHeaders(publicFail);

      const txtFail = await failingApp.request(`/p/${secretToken}.txt`, {
        headers: { "x-request-id": "req-txt-500" },
      });
      expect(txtFail.status).toBe(500);
      expect(txtFail.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(txtFail);
      const txtFailBody = await txtFail.text();
      expect(txtFailBody).toContain("Status:  500 Unavailable");
      expect(txtFailBody).not.toContain("<!doctype html>");

      const acceptFail = await failingApp.request(`/p/${secretToken}`, {
        headers: { accept: "text/plain", "x-request-id": "req-accept-500" },
      });
      expect(acceptFail.status).toBe(500);
      expect(acceptFail.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(acceptFail);
      expect(await acceptFail.text()).toBe(txtFailBody);

      const headTxtFail = await failingApp.request(`/p/${secretToken}.txt`, {
        method: "HEAD",
        headers: { "x-request-id": "req-head-txt-500" },
      });
      expect(headTxtFail.status).toBe(500);
      expect(headTxtFail.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      assertPublicPreviewHeaders(headTxtFail);
      expect(await headTxtFail.text()).toBe("");

      // Nothing is printed on the spot; each request hands its safe fields to its own log line.
      expect(spy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(notes).toHaveLength(5);
      const failure = { error: "DrizzleQueryError", sqlstate: "23505", constraint: "doc_publication_drafts_pkey" };
      expect(notes[0]).toMatchObject({ code: "INTERNAL", failure });
      for (const note of notes.slice(1)) expect(note).toMatchObject({ failure });
      const logged = JSON.stringify(notes);
      expect(logged).not.toContain(secretMarker);
      expect(logged).not.toContain(secretToken);
      expect(logged).not.toContain("Failed query");
      expect(logged).not.toContain("params:");
    } finally {
      spy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("requires expected_revision on draft save and keeps revisions monotonic across discard and recreation", async () => {
    const workspace = await seed();
    const doc = (await api.createDoc(workspace.owner, { title: "Monotonic Drafts", content: "Source" })).body.doc;

    // Omitting expected_revision is refused at the API contract boundary (400 INVALID_REQUEST).
    const missingBaseline = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "No baseline",
      content: "Should fail without expected_revision",
    });
    expect([missingBaseline.status, missingBaseline.error?.code]).toEqual([400, "INVALID_REQUEST"]);

    // Tab A creates the first draft (rev #1).
    const initial = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "Initial Draft",
      content: "Contains internal detail to be dropped.",
      expected_revision: 0,
    });
    expect(initial.status).toBe(200);
    expect(initial.body.draft?.revision).toBe(1);

    // Owner discards rev #1: draft becomes null and stored text is cleared while preserving the monotonic counter.
    const discarded = await api.discardDocPublicationDraft(workspace.owner, doc.ref);
    expect(discarded.status).toBe(200);
    expect(discarded.body.draft).toBeNull();
    const [tombstone] = await database.db
      .select({
        revision: docPublicationDrafts.revision,
        content: docPublicationDrafts.content,
        discardedAt: docPublicationDrafts.discardedAt,
      })
      .from(docPublicationDrafts)
      .where(eq(docPublicationDrafts.docId, doc.id));
    expect(tombstone?.revision).toBe(1);
    expect(tombstone?.content).toBe("");
    expect(tombstone?.discardedAt).not.toBeNull();

    // Stale Tab A (holding rev #1) trying to save while discarded is rejected with 409 (current_revision: null).
    const staleWhileDiscarded = await api.saveDocPublicationDraft(workspace.agent, doc.ref, {
      title: "Stale Tab A",
      content: "RESURRECTED_INTERNAL_DETAIL",
      expected_revision: 1,
    });
    expect([staleWhileDiscarded.status, staleWhileDiscarded.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
    expect(staleWhileDiscarded.body.current_revision).toBeNull();
    expect((await api.docPublication(workspace.owner, doc.ref)).body.draft).toBeNull();

    // Collaborator B creates a fresh replacement draft passing expected_revision: 0 -> assigned monotonic rev #2.
    const replacement = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "Replacement Draft",
      content: "CLEAN_REPLACEMENT_CONTENT",
      expected_revision: 0,
    });
    expect(replacement.status).toBe(200);
    expect(replacement.body.draft?.revision).toBe(2);

    // Stale Tab A (still holding expected_revision: 1 from before discard) is rejected with 409,
    // and Collaborator B's replacement draft remains intact verbatim.
    const staleAfterRecreate = await api.saveDocPublicationDraft(workspace.agent, doc.ref, {
      title: "Stale Tab A",
      content: "STALE_OVERWRITE_INTERNAL_DETAIL",
      expected_revision: 1,
    });
    expect([staleAfterRecreate.status, staleAfterRecreate.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
    expect(staleAfterRecreate.body.current_revision).toBe(2);

    const preserved = (await api.docPublication(workspace.owner, doc.ref)).body.draft;
    expect(preserved?.revision).toBe(2);
    expect(preserved?.title).toBe("Replacement Draft");
    expect(preserved?.content).toBe("CLEAN_REPLACEMENT_CONTENT");

    // Normal save matching the current monotonic revision (#2 -> #3) succeeds.
    const normalUpdate = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "Replacement Draft v2",
      content: "CLEAN_REPLACEMENT_UPDATED",
      expected_revision: 2,
    });
    expect(normalUpdate.status).toBe(200);
    expect(normalUpdate.body.draft?.revision).toBe(3);
  });

  it("commits link revocation even when post-commit panel state refresh or preflight fails", async () => {
    const workspace = await seed();
    const ownerWeb = await api.webLogin(workspace.owner);
    const doc = (await api.createDoc(workspace.owner, { title: "Revoke Isolation", content: "Body" })).body.doc;
    const draft = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
        title: "Revoke Isolation Public",
        content: "Public text before revoke.",
        expected_revision: 0,
      })
    ).body.draft!;
    const published = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: draft.revision,
      content_sha256: draft.content_sha256,
      approval_nonce: draft.approval_nonce,
    });
    expect(published.status).toBe(201);
    const linkPath = published.body.public_link!.path!;
    const preRevokeNonce = published.body.draft!.approval_nonce;
    expect((await app.request(linkPath)).status).toBe(200);

    // Proxy DB where the revoke transaction commits normally, but the subsequent post-commit
    // panel state refresh (`getDocPublicationState` / preflight) throws a simulated DB timeout.
    let revokeTxCommitted = false;
    const flakyRefreshDb = new Proxy(database.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof database.db.transaction>) => {
            const result = await target.transaction(...args);
            revokeTxCommitted = true;
            return result;
          };
        }
        if (prop === "select" && revokeTxCommitted) {
          return () => {
            throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const flakyApp = createApp({ db: flakyRefreshDb, isDraining: () => false });
    const flakyApi = apiClient(flakyApp);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const revokeRes = await flakyApi.revokeDocPublicLink(workspace.owner, doc.ref);
      expect(revokeRes.status).toBe(500);
      expect(revokeTxCommitted).toBe(true);

      // Revocation MUST have committed: both GET and HEAD on the old URL return 404 immediately.
      const getAfter = await app.request(linkPath);
      expect(getAfter.status).toBe(404);
      assertPublicPreviewHeaders(getAfter);

      const headAfter = await app.request(linkPath, { method: "HEAD" });
      expect(headAfter.status).toBe(404);
      assertPublicPreviewHeaders(headAfter);

      // DB row cleared share_token and rotated approval_nonce on the saved draft.
      const token = linkPath.slice("/p/".length);
      const [linkRow] = await database.db
        .select({ shareToken: docPublicLinks.shareToken, revokedAt: docPublicLinks.revokedAt })
        .from(docPublicLinks)
        .where(eq(docPublicLinks.tokenHash, hashToken(token)));
      expect(linkRow?.shareToken).toBeNull();
      expect(linkRow?.revokedAt).not.toBeNull();

      const [draftRow] = await database.db
        .select({ approvalNonce: docPublicationDrafts.approvalNonce })
        .from(docPublicationDrafts)
        .where(eq(docPublicationDrafts.docId, doc.id));
      expect(draftRow?.approvalNonce).not.toBe(preRevokeNonce);
    } finally {
      spy.mockRestore();
    }
  });

  it("caches preflight by exact corpus watermark, executes one bounded message query per miss, and warns when scan budget is exceeded", async () => {
    clearPublicationPreflightCache();
    const workspace = await seed();
    expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, "Existing private DM context message 12345")).status).toBe(201);

    const longContent = Array.from(
      { length: 400 },
      (_, index) => `Public summary paragraph line ${String(index + 1).padStart(3, "0")} discussing architecture.`,
    ).join("\n");
    const doc = (await api.createDoc(workspace.owner, { title: "Cache & Budget", content: longContent })).body.doc;
    const saved = await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
      title: "Cache & Budget",
      content: longContent,
      expected_revision: 0,
    });
    expect(saved.status).toBe(200);

    // Clear cache and instrument `db.select` to count queries targeting `messages`.
    clearPublicationPreflightCache();
    let messageSelectCount = 0;
    const countingDb = new Proxy(database.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...selectArgs: Parameters<typeof database.db.select>) => {
            const builder = target.select(...selectArgs);
            return new Proxy(builder, {
              get(bTarget, bProp, bReceiver) {
                if (bProp === "from") {
                  return (...fromArgs: Parameters<typeof builder.from>) => {
                    if (fromArgs[0] === messages) messageSelectCount += 1;
                    return bTarget.from(...fromArgs);
                  };
                }
                return Reflect.get(bTarget, bProp, bReceiver);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const countingApp = createApp({ db: countingDb, isDraining: () => false });
    const countingApi = apiClient(countingApp);

    // First GET executes AT MOST ONE bounded message query (even on a 400-line draft).
    const first = await countingApi.docPublication(workspace.owner, doc.ref);
    expect(first.status).toBe(200);
    expect(first.body.draft?.preflight.blocked).toBe(false);
    expect(messageSelectCount).toBe(1);

    // Repeated GETs on the unchanged draft & private corpus hit the cache: ZERO additional message queries.
    for (let i = 0; i < 5; i += 1) {
      const hit = await countingApi.docPublication(workspace.owner, doc.ref);
      expect(hit.status).toBe(200);
      expect(hit.body.draft?.preflight.blocked).toBe(false);
    }
    expect(messageSelectCount).toBe(1);

    // Sending a new visible private DM matching line 350 immediately invalidates the watermark cache.
    const line350 = "Public summary paragraph line 350 discussing architecture.";
    expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, `Context before.\n${line350}\nContext after.`)).status).toBe(201);
    const afterDm = await countingApi.docPublication(workspace.owner, doc.ref);
    expect(afterDm.status).toBe(200);
    expect(afterDm.body.draft?.preflight.blocked).toBe(true);
    expect(afterDm.body.draft?.preflight.findings.some((item) => item.rule === "private_excerpt" && item.line === 350)).toBe(true);
    expect(messageSelectCount).toBe(2);

    // When private history exceeds the configured scan budget, preflight stays bounded and emits a fail-safe warning.
    for (let i = 0; i < 3; i += 1) {
      expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, `Extra private chatter number ${i} with enough text.`)).status).toBe(201);
    }
    const bounded = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: "Clean short draft",
      content: "Totally unrelated public paragraph for budget check.",
      byline: null,
      sourceHomeKind: null,
      budget: { maxMessages: 2, maxMessageChars: 80, maxCorpusChars: 120 },
    });
    expect(bounded.blocked).toBe(false);
    expect(
      bounded.findings.some(
        (item) => item.severity === "warn" && item.rule === "private_excerpt" && item.field === "source",
      ),
    ).toBe(true);
  });

  it("scans 1,000 prefix-colliding draft lines against 100 KB of colliding DM text in linear time", async () => {
    clearPublicationPreflightCache();
    const workspace = await seed();
    const sharedPrefix = "a".repeat(24);
    const targetTailLine = `${sharedPrefix}_suffix_0999_real_secret`;

    // Populate ~100 KB of colliding DM corpus (10 messages x ~10 KB in which every position starts sharedPrefix),
    // with the single true matching line placed at the very end.
    const collidingChunk = "a".repeat(10_000); // 10,000 chars per message, the shared prefix at every position
    for (let i = 0; i < 9; i += 1) {
      expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, `${collidingChunk} #${i}`)).status).toBe(201);
    }
    expect((await api.send(workspace.owner, `@${workspace.agent.handle}`, `${collidingChunk}\n${targetTailLine}`)).status).toBe(201);

    // 1,000 unique lines ALL sharing the exact same 24-char prefix (plus nested prefix lines).
    const draftLines = Array.from(
      { length: 1_000 },
      (_, index) => `${sharedPrefix}_suffix_${String(index).padStart(4, "0")}_real_secret`,
    );

    const scan = (content: string) => {
      // Every scan starts cold, or the second one would only read what the first one kept.
      clearPublicationPreflightCache();
      return runPublicationPreflight(database.db, {
        actorId: workspace.ownerId,
        title: "Collision stress check",
        content,
        byline: null,
        sourceHomeKind: null,
      });
    };
    const preflight = await scan(draftLines.join("\n"));

    expect(preflight.blocked).toBe(true);
    expect(preflight.findings.some((item) => item.rule === "private_excerpt" && item.line === 1_000)).toBe(true);

    // Against a draft of as many lines of the same length whose prefix is nowhere in the messages: the full-candidate
    // Aho-Corasick scan takes as long for both (0.8 to 1.6 times on a busy machine), where the scan it replaced,
    // which tried every colliding line at every prefix match, took 90 to 100 times as long for the colliding draft.
    const controlLines = draftLines.map((line) => `${"b".repeat(sharedPrefix.length)}${line.slice(sharedPrefix.length)}`);
    const cost = await relativeCost(
      () => scan(draftLines.join("\n")),
      () => scan(controlLines.join("\n")),
    );
    expect(cost).toBeLessThan(10);
  });
});
