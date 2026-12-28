import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDocNamer, NAME_REST } from "./docName.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function named(stored = "Harbor") {
  const answers: { resolve(): void; reject(error: Error): void }[] = [];
  const [sent, lost]: [string[], string[]] = [[], []];
  /** `kept`: by this page, all of them. `left`: what no page writes any more, the latest first. */
  const browser: { kept?: string | undefined; left: string[] } = { left: [] };
  const watchers = new Set<() => void>();
  /** What the server says, of which the page may not know yet; undefined when it does not answer. */
  const server: { name: string | undefined } = { name: stored };
  const namer = createDocNamer(stored, {
    send: (name) => {
      sent.push(name);
      return new Promise<void>((resolve, reject) => void answers.push({ resolve, reject }));
    },
    keep: (...names) => {
      browser.kept = names.length === 0 ? undefined : names.join(", ");
      return true;
    },
    called: () => (server.name === undefined ? Promise.reject(new Error("No answer")) : Promise.resolve(server.name)),
    left: () => browser.left,
    watch: (changed) => {
      watchers.add(changed);
      return () => watchers.delete(changed);
    },
    aside: (name) => void browser.left.unshift(name),
    held: (name) => () => void (browser.left = browser.left.filter((each) => each !== name)),
    onLost: (name, problem) => void lost.push(`${name}: ${problem}`),
  });
  namer.open();
  /** A page that is gone has left it there. */
  const leaves = async (...names: string[]) => {
    browser.left = [...names, ...browser.left];
    for (const watcher of watchers) watcher();
    await pass();
  };
  return { namer, sent, lost, answers, browser, server, leaves, watchers };
}

describe("a Doc's name, typed where it stands", () => {
  it("goes when the writer goes on, or after a long rest, and not by every letter", async () => {
    const { namer, sent, answers } = named();
    for (const text of ["Harbor n", "Harbor no", "Harbor  notes "]) namer.type(text, false);
    await pass(NAME_REST - 1);
    expect(sent).toEqual([]);
    namer.now();
    expect(sent).toEqual(["Harbor notes"]);
    answers[0]!.resolve();
    await pass(NAME_REST);
    namer.type("Harbor notes 2", false);
    await pass(NAME_REST);
    expect(sent).toEqual(["Harbor notes", "Harbor notes 2"]);
  });

  it("is no name while an input method composes", async () => {
    const { namer, sent } = named();
    namer.type("Harbor g", true);
    await pass(NAME_REST * 2);
    expect(sent).toEqual([]);
    namer.type("Harbor 港", false);
    await pass(NAME_REST);
    expect(sent).toEqual(["Harbor 港"]);
  });

  it("sends one at a time, and the last one wins", async () => {
    const { namer, sent, answers } = named();
    namer.type("One", false);
    namer.now();
    namer.type("Two", false);
    namer.now();
    namer.type("Three", false);
    namer.now();
    expect(sent).toEqual(["One"]);
    answers[0]!.resolve();
    await pass();
    expect(sent).toEqual(["One", "Three"]);
  });

  it("shows the old name again when the field is left empty", () => {
    const { namer, sent } = named();
    namer.type("  ", false);
    namer.now();
    expect(namer.view().text).toBe("Harbor");
    expect(sent).toEqual([]);
  });

  it("keeps what is typed when it is refused, says why, and tries again only when the writer asks for it", async () => {
    const { namer, sent, answers, lost } = named();
    namer.type("Quay", false);
    namer.now();
    answers[0]!.reject(new Error("No answer"));
    await pass();
    expect(namer.view()).toEqual({ text: "Quay", problem: "No answer", unsaved: true, kept: true, offer: undefined, offerProblem: undefined });
    namer.now();
    await pass(NAME_REST * 2);
    expect([sent, namer.view().problem]).toEqual([["Quay"], "No answer"]);
    namer.now(true);
    expect([sent, namer.view().problem]).toEqual([["Quay", "Quay"], undefined]);
    namer.leave();
    answers[1]!.reject(new Error("No answer"));
    await pass();
    expect(lost).toEqual(["Quay: No answer"]);
  });

  it("waits for a rest again after the field was left as it was, or with an earlier name", async () => {
    const { namer, sent, answers } = named();
    namer.now();
    namer.type("H", false);
    await pass(NAME_REST - 1);
    expect(sent).toEqual([]);
    namer.type("Harbor 2", false);
    namer.now();
    namer.type("Harbor 3", false);
    namer.now();
    namer.type("Harbor 34", false);
    answers[0]!.resolve();
    await pass(NAME_REST - 1);
    expect(sent).toEqual(["Harbor 2"]);
    await pass(1);
    expect(sent).toEqual(["Harbor 2", "Harbor 34"]);
  });

  it("sends the name typed since when the one before it failed, also when that is the old one", async () => {
    const { namer, sent, answers, lost } = named();
    namer.type("One", false);
    namer.now();
    namer.type("Two", false);
    namer.now();
    answers[0]!.reject(new Error("No answer"));
    await pass();
    expect(sent).toEqual(["One", "Two"]);
    expect(lost).toEqual([]);
    expect(namer.view().problem).toBeUndefined();
    namer.type("Harbor", false);
    namer.now();
    // "Two" may be there all the same.
    answers[1]!.reject(new Error("No answer"));
    await pass();
    expect(sent).toEqual(["One", "Two", "Harbor"]);
  });

  it("says no more that it failed once the Doc has the name", async () => {
    const { namer, sent, answers } = named();
    namer.type("Quay", false);
    namer.now();
    answers[0]!.reject(new Error("No answer"));
    await pass();
    expect(namer.view().problem).toBe("No answer");
    namer.seen("Quay");
    expect(namer.view()).toEqual({ text: "Quay", problem: undefined, unsaved: false, kept: true, offer: undefined, offerProblem: undefined });
    namer.now();
    expect(sent).toEqual(["Quay"]);
  });

  it("keeps what is typed when the name before it is seen before its answer", async () => {
    const { namer, sent, answers } = named();
    namer.type("Quay", false);
    namer.now();
    namer.type("Harbor", false);
    namer.now();
    namer.seen("Quay");
    expect(namer.view().text).toBe("Harbor");
    answers[0]!.resolve();
    await pass(NAME_REST);
    expect(sent).toEqual(["Quay", "Harbor"]);
  });

  it("keeps a name in the browser until the Doc has it", async () => {
    const { namer, answers, browser } = named();
    namer.type("Quay", false);
    expect(browser.kept).toBe("Quay");
    namer.now();
    expect(browser.kept).toBe("Quay");
    namer.type("Quay 2", false);
    expect(browser.kept).toBe("Quay 2");
    answers[0]!.reject(new Error("No answer"));
    await pass(NAME_REST);
    expect(browser.kept).toBe("Quay 2");
    answers[1]!.resolve();
    await pass();
    expect(browser.kept).toBeUndefined();
  });

  it("follows a name others give it, but not under the writer's hands", () => {
    const { namer } = named();
    namer.seen("Quay");
    expect(namer.view().text).toBe("Quay");
    namer.type("Quay 2", false);
    namer.seen("Pier");
    expect(namer.view().text).toBe("Quay 2");
  });

  it("leaves the field of a Doc without a name empty", () => {
    const { namer } = named("Untitled");
    expect(namer.view().text).toBe("");
    namer.seen("Harbor");
    expect(namer.view().text).toBe("Harbor");
  });

  it("sends the last name also when the Doc was seen with it before the one in between arrived", async () => {
    const { namer, sent, answers } = named();
    namer.type("One", false);
    namer.now();
    answers[0]!.reject(new Error("No answer"));
    await pass();
    namer.type("Two", false);
    namer.now();
    // The first one had arrived, and the page hears of it only now.
    namer.seen("One");
    namer.type("One", false);
    namer.now();
    answers[1]!.resolve();
    await pass();
    expect(sent).toEqual(["One", "Two", "One"]);
    namer.seen("Two");
    expect(namer.view().text).toBe("One");
  });

  it("takes a name from a dialog in its turn, and tells it when the Doc has it", async () => {
    const { namer, sent, answers } = named();
    namer.type("One", false);
    namer.now();
    const told: string[] = [];
    void namer.rename("Two")?.then(() => told.push("Two"));
    await pass();
    expect([sent, told, namer.view().text]).toEqual([["One"], [], "Two"]);
    answers[0]!.resolve();
    await pass();
    expect([sent, told]).toEqual([["One", "Two"], []]);
    answers[1]!.resolve();
    await pass();
    expect(told).toEqual(["Two"]);
    // The one it has goes nowhere.
    expect(namer.rename("Two")).toBeUndefined();
    await pass(NAME_REST);
    expect(sent).toEqual(["One", "Two"]);
  });

  it("has the name before again when a dialog's is not taken, and sends neither by itself", async () => {
    const { namer, sent, lost, answers, browser } = named();
    const failed = expect(namer.rename("One")).rejects.toThrow("Too long.");
    answers[0]!.reject(new Error("Too long."));
    await failed;
    expect([namer.view(), browser.kept]).toEqual([{ text: "Harbor", problem: undefined, unsaved: false, kept: true, offer: undefined, offerProblem: undefined }, undefined]);
    namer.now();
    await pass(NAME_REST * 2);
    expect([sent, lost]).toEqual([["One"], []]);
    // It may have arrived all the same, so the old name typed again is sent.
    namer.type("Harbor", false);
    namer.now();
    expect(sent).toEqual(["One", "Harbor"]);
  });

  it.each([
    { dialog: "One", when: "on its way", field: true },
    { dialog: "One", when: "not taken", field: true },
    { dialog: "One", when: "on its way", field: false },
    { dialog: "Two", when: "on its way", field: true },
    { dialog: "Two", when: "not taken", field: true },
    { dialog: "Two", when: "on its way", field: false },
  ])("keeps what stood in the field when a dialog's is not taken either: $dialog, over one $when, field: $field", async ({ dialog, when, field }) => {
    const { namer, sent, lost, answers, browser } = named();
    namer.showOffers();
    namer.type("One", false);
    namer.now();
    if (!field) namer.leave();
    const no = () => answers.at(-1)!.reject(new Error(answers.length === 1 ? "No answer" : "Too long."));
    // Each is told why its own was not taken, and of one asked for twice the last time counts.
    const [last, ofOne] = dialog === "One" && when === "on its way" ? ["No answer", "No answer"] : ["Too long.", dialog === "One" ? "Too long." : "No answer"];
    if (when === "not taken") {
      no();
      await pass();
    }
    const told = expect(namer.rename(dialog)).rejects.toThrow(last);
    expect(browser.kept).toBe(dialog === "One" ? "One" : "Two, One");
    no();
    await pass();
    if (dialog === "Two" && when === "on its way") {
      expect([sent, browser]).toEqual([["One", "Two"], { kept: "Two, One", left: [] }]);
      no();
    }
    await told;
    await pass(NAME_REST * 2);
    // It is asked about where it can be, and nothing goes again by itself.
    expect(sent).toEqual(dialog === "One" && when === "on its way" ? ["One"] : ["One", dialog]);
    expect(browser).toEqual(field ? { kept: "One", left: [] } : { kept: undefined, left: ["One"] });
    expect(namer.view()).toMatchObject(field ? { text: "One", problem: ofOne, offer: undefined } : { text: "Harbor", problem: undefined, offer: "One", offerProblem: ofOne });
    expect(lost).toEqual([]);
  });

  it("is done with what stood in the field once the Doc has the dialog's, or had that one", async () => {
    const { namer, sent, answers, browser } = named();
    namer.type("One", false);
    namer.now();
    const told = namer.rename("Two");
    answers[0]!.reject(new Error("No answer"));
    await pass();
    answers[1]!.resolve();
    await told;
    expect([sent, namer.view().text, browser]).toEqual([["One", "Two"], "Two", { kept: undefined, left: [] }]);
    namer.type("Three", false);
    namer.now();
    const refused = expect(namer.rename("Four")).rejects.toThrow("Too long.");
    answers[2]!.resolve();
    await pass();
    answers[3]!.reject(new Error("Too long."));
    await refused;
    expect([namer.view().text, namer.view().problem, browser]).toEqual(["Three", undefined, { kept: undefined, left: [] }]);
  });

  it("is said once when the dialog that asked for it again was closed: the field has it", async () => {
    const { namer, answers, browser, lost } = named();
    namer.type("One", false);
    namer.now();
    answers[0]!.reject(new Error("No answer"));
    await pass();
    const refused = expect(namer.rename("One")).rejects.toThrow("Too long.");
    answers[1]!.reject(new Error("Too long."));
    await refused;
    namer.lost("One", "Too long.");
    expect([namer.view().text, namer.view().problem, namer.view().offer, browser, lost]).toEqual(["One", "Too long.", undefined, { kept: "One", left: [] }, []]);
  });

  it("goes nowhere when nobody typed it, however it is written", async () => {
    const { namer, sent, browser } = named("Schedule  2027 ");
    namer.now();
    namer.type("Schedule  2027", false);
    namer.type("Schedule  2027 ", false);
    namer.leave();
    expect(namer.rename("Schedule  2027 ")).toBeUndefined();
    await pass(NAME_REST);
    expect([sent, browser.kept]).toEqual([[], undefined]);
    namer.type("Schedule 2027", false);
    namer.now();
    expect(sent).toEqual(["Schedule 2027"]);
  });

  it("does not send a name that failed again when the writer leaves, also when others gave it one, but offers it", async () => {
    for (const how of ["left before", "left after"]) {
      for (const theirs of ["", "before", "after"]) {
        const { namer, sent, answers, lost, browser } = named();
        namer.type("Mine", false);
        namer.now();
        if (how === "left before") namer.leave();
        if (theirs === "before") namer.seen("Theirs");
        answers[0]!.reject(new Error("No answer"));
        await pass();
        if (theirs === "after") namer.seen("Theirs");
        // The way out is over another part of the page.
        namer.now();
        if (how === "left after") namer.leave();
        expect(lost).toEqual(["Mine: No answer"]);
        namer.open();
        namer.showOffers()();
        namer.now();
        await pass(NAME_REST);
        expect(namer.view()).toEqual({ text: theirs === "" ? "Harbor" : "Theirs", problem: undefined, unsaved: false, kept: true, offer: "Mine", offerProblem: "No answer" });
        expect([browser, sent]).toEqual([{ kept: undefined, left: ["Mine"] }, ["Mine"]]);
      }
    }
  });

  it("has the name that the page has seen on the Doc, also when only the answer was lost", async () => {
    const { namer, sent, lost, answers, browser } = named();
    namer.type("Mine", false);
    namer.leave();
    namer.seen("Mine");
    answers[0]!.reject(new Error("No answer"));
    await pass(NAME_REST);
    expect([namer.view(), browser.left, lost, sent]).toEqual([{ text: "Mine", problem: undefined, unsaved: false, kept: true, offer: undefined, offerProblem: undefined }, [], [], ["Mine"]]);
  });

  it("is not sent again when others gave the Doc a name while it was on its way", async () => {
    const { namer, sent, answers } = named();
    namer.type("Mine", false);
    namer.now();
    namer.seen("Mine");
    namer.seen("Theirs");
    answers[0]!.resolve();
    await pass(NAME_REST);
    namer.leave();
    expect([namer.view().text, sent]).toEqual(["Theirs", ["Mine"]]);
    // Nor does theirs come into the word that is being written.
    namer.type("Mine 2", false);
    namer.now();
    namer.type("Mine 2", true);
    namer.seen("Theirs 2");
    answers[1]!.resolve();
    await pass();
    expect(namer.view().text).toBe("Mine 2");
  });

  it("does not go again when the writer leaves in the middle of a word", async () => {
    const { namer, sent, answers, browser } = named();
    namer.type("One", false);
    namer.now();
    namer.type("", true);
    answers[0]!.reject(new Error("No answer"));
    await pass();
    namer.leave();
    namer.showOffers()();
    await pass(NAME_REST);
    expect([sent, browser.kept]).toEqual([["One"], undefined]);
  });

  it("offers the name that a closed page left, and sends it only when the writer says so", async () => {
    for (const how of ["taken", "dropped"]) {
      const { namer, sent, lost, answers, browser } = named();
      browser.left = how === "taken" ? ["One"] : ["One", "Before"];
      namer.showOffers()();
      await pass();
      namer.now();
      namer.leave();
      await pass(NAME_REST);
      expect(namer.view()).toEqual({ text: "Harbor", problem: undefined, unsaved: false, kept: true, offer: "One", offerProblem: undefined });
      // Others' names do not change that.
      namer.seen("Theirs");
      expect([namer.view().text, namer.view().offer, sent]).toEqual(["Theirs", "One", []]);
      if (how === "dropped") {
        namer.dropOffer();
        await pass();
        // The one before is another question.
        expect([namer.view().offer, browser.left, sent]).toEqual(["Before", ["Before"], []]);
        continue;
      }
      namer.takeOffer();
      expect([namer.view().offer, browser, sent]).toEqual([undefined, { kept: "One", left: [] }, ["One"]]);
      // No field shows it, as on a phone: it can be asked for again where it was, and that says why. Else a notice does.
      const hide = namer.showOffers();
      answers[0]!.reject(new Error("No answer"));
      await pass(NAME_REST);
      hide();
      expect([lost, namer.view(), browser, sent]).toEqual([[], { text: "Theirs", problem: undefined, unsaved: false, kept: true, offer: "One", offerProblem: "No answer" }, { kept: undefined, left: ["One"] }, ["One"]]);
      namer.takeOffer();
      answers[1]!.resolve();
      await pass();
      expect([sent, namer.view().text, namer.view().offer]).toEqual([["One", "One"], "One", undefined]);
    }
  });

  it("offers no name that the Doc has", async () => {
    const { namer, browser, server, leaves } = named();
    namer.showOffers();
    await leaves("Harbor");
    expect([namer.view().offer, browser.left]).toEqual([undefined, []]);
    // It was on its way when the page was closed.
    await leaves("One");
    expect(namer.view().offer).toBe("One");
    server.name = "One";
    namer.seen("One");
    expect(namer.view().offer).toBeUndefined();
    await pass();
    expect([namer.view().offer, browser.left]).toEqual([undefined, []]);
  });

  it("offers one that the Doc had before, when the page has not heard yet what it is called now", async () => {
    const { namer, browser, server, sent, leaves } = named();
    namer.showOffers();
    server.name = undefined;
    await leaves("Harbor");
    // Nobody can tell yet, so it is neither offered nor gone.
    expect([namer.view().offer, browser.left]).toEqual([undefined, ["Harbor"]]);
    server.name = "Theirs";
    await leaves();
    expect([namer.view().text, namer.view().offer, browser.left, sent]).toEqual(["Theirs", "Harbor", ["Harbor"], []]);
  });

  it.each(["taken", "not taken"])("goes on offering a name after another one was sent, as the writer may not have seen it by then (%s)", async (how) => {
    const { namer, sent, answers, browser, leaves } = named();
    namer.showOffers();
    namer.type("Quay", false);
    await pass(NAME_REST - 1);
    await leaves("Tide");
    expect([namer.view().offer, sent]).toEqual(["Tide", []]);
    await pass(1);
    expect([namer.view().offer, sent, browser]).toEqual(["Tide", ["Quay"], { kept: "Quay", left: ["Tide"] }]);
    if (how === "taken") answers[0]!.resolve();
    else answers[0]!.reject(new Error("No answer"));
    await pass(NAME_REST);
    expect([namer.view().offer, browser.left]).toEqual(["Tide", ["Tide"]]);
    namer.type("Quay 2", false);
    namer.now();
    answers[1]!.resolve();
    await pass();
    expect([namer.view().text, namer.view().offer, sent]).toEqual(["Quay 2", "Tide", ["Quay", "Quay 2"]]);
    namer.dropOffer();
    expect([namer.view().offer, browser]).toEqual([undefined, { kept: undefined, left: [] }]);
  });

  it("leaves the offer that is being read where it is when another one comes, and offers that one after it", async () => {
    const { namer, browser, leaves, watchers } = named();
    const hide = namer.showOffers();
    await leaves("One");
    await leaves("Two");
    expect(namer.view().offer).toBe("One");
    // The page that left it was only now heard of with the last letters.
    browser.left = ["Two", "One more"];
    await leaves();
    expect(namer.view().offer).toBe("Two");
    namer.dropOffer();
    expect([namer.view().offer, browser.left]).toEqual(["One more", ["One more"]]);
    hide();
    expect(watchers.size).toBe(0);
  });

  it.each(["taken", "not taken", "seen, and its answer lost"])("keeps the name on its way when the writer takes the offer instead, until it is known what became of it (%s)", async (how) => {
    const { namer, sent, answers, browser, lost } = named();
    browser.left = ["One"];
    namer.showOffers();
    namer.type("Two", false);
    await pass(NAME_REST);
    namer.takeOffer();
    expect([sent, browser, namer.view().offer]).toEqual([["Two"], { kept: "One, Two", left: [] }, undefined]);
    if (how === "taken") answers[0]!.resolve();
    else {
      if (how !== "not taken") namer.seen("Two");
      answers[0]!.reject(new Error("No answer"));
    }
    await pass();
    // It does not go again by itself.
    const left = how === "not taken" ? ["Two"] : [];
    expect([sent, browser, lost]).toEqual([["Two", "One"], { kept: "One", left }, []]);
    expect([namer.view().offer, namer.view().offerProblem]).toEqual(how === "not taken" ? ["Two", "No answer"] : [undefined, undefined]);
    answers[1]!.resolve();
    await pass(NAME_REST * 2);
    expect([sent, namer.view().text, browser]).toEqual([["Two", "One"], "One", { kept: undefined, left }]);
    if (how !== "not taken") return;
    namer.takeOffer();
    answers[2]!.resolve();
    await pass();
    expect([sent, namer.view().text, namer.view().offer, browser.left]).toEqual([["Two", "One", "Two"], "Two", undefined, []]);
  });

  it("keeps an offer that was taken when the writer takes the next one before it is known what became of it", async () => {
    const { namer, sent, answers, browser, leaves } = named();
    namer.showOffers();
    await leaves("One", "Two");
    namer.takeOffer();
    await leaves();
    // It has not gone anywhere yet, and more is typed over the second.
    namer.takeOffer();
    namer.type("Three", false);
    expect([sent, browser]).toEqual([["One"], { kept: "Three, One", left: [] }]);
    answers[0]!.reject(new Error("No answer"));
    await pass(NAME_REST);
    expect([sent, browser, namer.view().offer]).toEqual([["One", "Three"], { kept: "Three", left: ["One"] }, "One"]);
  });

  it("tells it in a notice when another offer is being read, which stays, and says why once it is offered", async () => {
    const { namer, answers, browser, leaves, lost } = named();
    namer.showOffers();
    await leaves("One", "Two");
    namer.takeOffer();
    await leaves();
    expect(namer.view().offer).toBe("Two");
    namer.leave();
    answers[0]!.reject(new Error("No answer"));
    await pass();
    expect([lost, namer.view().offer, namer.view().offerProblem, browser.left]).toEqual([["One: No answer"], "Two", undefined, ["One", "Two"]]);
    namer.dropOffer();
    expect([namer.view().offer, namer.view().offerProblem, browser.left]).toEqual(["One", "No answer", ["One"]]);
  });

  it("keeps it also when the field is emptied after that", async () => {
    const { namer, sent, answers, browser, lost } = named();
    browser.left = ["One"];
    namer.showOffers();
    namer.type("Two", false);
    namer.now();
    namer.takeOffer();
    namer.type("", false);
    answers[0]!.reject(new Error("No answer"));
    await pass(NAME_REST);
    expect([sent, browser, lost]).toEqual([["Two"], { kept: undefined, left: ["Two"] }, []]);
    expect(namer.view()).toMatchObject({ text: "", problem: undefined, offer: "Two", offerProblem: "No answer" });
  });

  it("offers what an input method had not finished when the writer took the offer instead", async () => {
    const { namer, sent, browser } = named();
    browser.left = ["One"];
    namer.showOffers();
    namer.type("Harbor 港", false);
    namer.type("Harbor 港 kou", true);
    namer.takeOffer();
    expect([sent, browser]).toEqual([["One"], { kept: "One", left: ["Harbor 港 kou"] }]);
  });

  it("offers what stood in the field when the writer took the offer instead", async () => {
    const { namer, sent, answers, browser } = named();
    browser.left = ["One"];
    namer.showOffers();
    namer.type("Two", false);
    await pass();
    namer.takeOffer();
    expect([sent, browser]).toEqual([["One"], { kept: "One", left: ["Two"] }]);
    answers[0]!.resolve();
    await pass(NAME_REST);
    expect([sent, namer.view().text, namer.view().offer]).toEqual([["One"], "One", "Two"]);
  });
});
