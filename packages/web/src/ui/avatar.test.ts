import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ChannelIcon, channelSigil } from "@pier/design/bits";

import { Avatar } from "./Avatar.tsx";

describe("Avatar rendering", () => {
  it("shows round portraits for people and square portraits for agents", () => {
    const human = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false }));
    expect(human).toContain("rounded-full");
    expect(human).toContain('data-portrait="pier:blue-cap"');

    const agent = renderToStaticMarkup(createElement(Avatar, { handle: "pick", agent: true, seed: "pier:fox", size: "icon" }));
    expect(agent).toContain("rounded-sm");
    expect(agent).toContain("size-4");
    expect(agent).toContain('data-portrait="pier:fox"');
  });
});

describe("ChannelIcon rendering", () => {
  it("renders distinct hash and padlock icons for public and private channels", () => {
    expect(channelSigil("channel")).toBe("hash");
    expect(channelSigil("private")).toBe("lock");

    const pub = renderToStaticMarkup(createElement(ChannelIcon, { kind: "channel" }));
    const priv = renderToStaticMarkup(createElement(ChannelIcon, { kind: "private" }));
    expect(pub).toContain('aria-hidden="true"');
    expect(priv).toContain('aria-hidden="true"');
    expect(pub).not.toEqual(priv);
    expect(pub).toContain('data-pier-icon="hash"');
    expect(priv).toContain('data-pier-icon="lock"');
  });
});
