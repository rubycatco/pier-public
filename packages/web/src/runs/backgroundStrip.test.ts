import { describe, expect, it } from "vitest";

import type { BackgroundEnd, ConversationBackgroundDto } from "@pier/shared/protocol";

import { backgroundStrip, isRunning, standingOf, tookLabel } from "./backgroundStrip.ts";

const at = (minute: number, second = 0): string => new Date(Date.UTC(2026, 11, 5, 12, minute, second)).toISOString();
const end = (ended_at: string | null, rest: Partial<BackgroundEnd> = {}): BackgroundEnd => ({ outcome: "exited", exit_code: 0, signal: null, ended_at, ...rest });
const process = (name: string, rest: Partial<ConversationBackgroundDto> = {}): ConversationBackgroundDto => ({
  id: name,
  name,
  agent_handle: "ada",
  runner_name: "harbour",
  conversation_id: "here",
  started_at: at(0),
  end: null,
  online: true,
  ...rest,
});

describe("how a background process stands", () => {
  it("says how long it has run, or how it ended and after how long", () => {
    const now = Date.parse(at(2, 14));
    const text = (rest: Partial<ConversationBackgroundDto>) => standingOf(process("deploy", rest), now);
    expect(text({})).toEqual({ tone: "running", text: "2m 14s" });
    expect(text({ end: end(at(4, 1)) })).toEqual({ tone: "done", text: "Finished in 4m 1s · exit 0" });
    expect(text({ end: end(at(1, 2), { exit_code: 1 }) })).toEqual({ tone: "failed", text: "Failed after 1m 2s · exit 1" });
    expect(text({ end: end(at(1), { exit_code: null, signal: "SIGKILL" }) })).toEqual({ tone: "failed", text: "Failed after 1m 0s · SIGKILL" });
    expect(text({ end: end(at(0, 5), { outcome: "stopped", exit_code: null }) })).toEqual({ tone: "quiet", text: "Stopped after 5s" });
  });

  it("makes up neither an exit code, nor a time, nor that it still runs", () => {
    const now = Date.parse(at(30));
    expect(standingOf(process("deploy", { end: end(at(3), { outcome: "unknown", exit_code: null }) }), now)).toEqual({ tone: "quiet", text: "Ended after 3m 0s · exit code unknown" });
    expect(standingOf(process("deploy", { end: end(null, { outcome: "unknown", exit_code: null }) }), now)).toEqual({ tone: "quiet", text: "Ended · exit code unknown" });
    expect(standingOf(process("deploy", { end: end(null) }), now)).toEqual({ tone: "done", text: "Finished · exit 0" });
    const away = process("deploy", { online: false });
    expect(standingOf(away, now)).toEqual({ tone: "quiet", text: "harbour is offline · running when last seen" });
    expect([isRunning(process("deploy")), isRunning(away), isRunning(process("deploy", { end: end(at(1)) }))]).toEqual([true, false, false]);
  });

  it("gives a time in the two units that matter, never below zero", () => {
    expect([-5_000, 48_900, 60_000, 3_599_000, 3_600_000, 187_200_000].map(tookLabel)).toEqual(["0s", "48s", "1m 0s", "59m 59s", "1h 0m", "2d 4h"]);
  });
});

const names = (list: readonly ConversationBackgroundDto[] | undefined) => list?.map((each) => each.name);

describe("the strip of a conversation", () => {
  it("holds only what was started there, and is not there without any", () => {
    expect(backgroundStrip([], "here")).toBeUndefined();
    expect(backgroundStrip([process("web", { conversation_id: "elsewhere" })], "here")).toBeUndefined();
    expect(names(backgroundStrip([process("web", { conversation_id: "elsewhere" }), process("deploy")], "here")?.ordered)).toEqual(["deploy"]);
  });

  it("shows the newest running one folded, and a result only when it came since", () => {
    const server = process("server", { started_at: at(0) });
    const before = process("build", { started_at: at(0), end: end(at(1)) });
    const deploy = process("deploy", { started_at: at(5) });
    expect(names(backgroundStrip([before, server, deploy], "here")?.ordered)).toEqual(["deploy", "server", "build"]);
    expect(names(backgroundStrip([before, server, deploy], "here")?.folded)).toEqual(["deploy"]);

    const deployed = { ...deploy, end: end(at(9), { exit_code: 1 }) };
    expect(names(backgroundStrip([before, server, deployed], "here")?.folded)).toEqual(["server", "deploy"]);
    expect(names(backgroundStrip([before, deployed], "here")?.folded)).toEqual(["deploy"]);
    // Away counts as not ended: it is still what is asked about.
    expect(names(backgroundStrip([before, { ...deploy, online: false }], "here")?.folded)).toEqual(["deploy"]);
  });
});
