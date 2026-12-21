import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { type MountOptions, PeleError, render } from "pele";
import { describe, expect, it } from "vitest";

import { DIAGRAM_OPTIONS, diagramSource, frameDocument, frameSaid, MAX_DIAGRAM_HEIGHT, type FrameGiven, type MarkdownNode } from "./diagram.ts";

const text = (value: string): MarkdownNode => ({ type: "text", value });
const code = (language: string | undefined, source: string): MarkdownNode => ({
  type: "element",
  tagName: "code",
  properties: language === undefined ? {} : { className: [`language-${language}`] },
  children: [text(source)],
});
const pre = (...children: MarkdownNode[]): MarkdownNode => ({ type: "element", tagName: "pre", children });

describe("which blocks of code are diagrams", () => {
  it("a block marked mermaid is, and its source is what was written in it", () => {
    expect(diagramSource(pre(code("mermaid", "flowchart LR\n  A --> B\n")))).toBe("flowchart LR\n  A --> B\n");
  });

  it("code in another language, or in none, is shown as code", () => {
    expect(diagramSource(pre(code("ts", "const a = 1;")))).toBeUndefined();
    expect(diagramSource(pre(code(undefined, "flowchart LR\n  A --> B")))).toBeUndefined();
  });

  it("an empty block is not a diagram that failed", () => {
    expect(diagramSource(pre(code("mermaid", " \n")))).toBeUndefined();
  });

  it("anything that is not one block of code is left alone", () => {
    expect(diagramSource(undefined)).toBeUndefined();
    expect(diagramSource(pre())).toBeUndefined();
    expect(diagramSource(pre(text("flowchart LR")))).toBeUndefined();
    expect(diagramSource(pre(code("mermaid", "flowchart LR"), text("\n")))).toBeUndefined();
  });
});

/** What Pele may put in a drawing shown in Pier: shapes and words. Nothing that runs, loads or leads anywhere. */
const SHAPES = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "title", "desc", "defs", "clipPath", "marker", "linearGradient", "stop"]);
const LOADS_OR_LEADS = new Set(["href", "xlink:href", "src", "srcdoc", "action", "formaction", "ping"]);
/** What a style may set: how a shape or a word is painted. Not where it is on the page, nor whether it takes clicks. */
const PAINTS = /^(--_[\w-]+|fill(-opacity)?|stroke(-[a-z]+)?|color|font(-[a-z]+)?|opacity|rx|ry|max-width|height|letter-spacing|word-spacing|text-transform|text-decoration|direction)$/;

/** Every tag and attribute name in the drawing, and what is wrong with it for Pier, if anything. */
function faults(svg: string): string[] {
  const found: string[] = [];
  for (const [, tag = "", attributes = ""] of svg.matchAll(/<([A-Za-z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    if (!SHAPES.has(tag)) found.push(`<${tag}>`);
    for (const [, name = "", value = ""] of attributes.matchAll(/([^\s"'=/]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
      const attribute = name.toLowerCase();
      if (attribute.startsWith("on") || LOADS_OR_LEADS.has(attribute)) found.push(`${tag} ${name}`);
      // url() in a style fetches; expression() and @import are how style sheets once ran code or fetched more.
      if (/url\s*\(|expression\s*\(|@import|javascript:|data:/i.test(value)) found.push(`${tag} ${name}=${value}`);
      // What the writer wrote may be kept as a name (`data-id`) or a label, escaped; nowhere else.
      else if (value.includes("evil.example") && !/^(data|aria)-/.test(attribute)) found.push(`${tag} ${name}=${value}`);
      if (attribute !== "style") continue;
      for (const declaration of value.slice(1, -1).split(";")) {
        const property = declaration.split(":")[0]?.trim().toLowerCase() ?? "";
        if (property !== "" && !PAINTS.test(property)) found.push(`${tag} style ${property}`);
      }
    }
  }
  return found;
}

const SCRIPT = `<script>alert(1)</script><img src=x onerror=alert(1)><iframe src="https://evil.example"></iframe>`;
/** The same without quotes or brackets, for where a diagram's grammar takes neither. */
const TAGS = `<script>alert</script><img src=x onerror=alert><b onclick=alert>bold</b>`;

/** Diagrams of many kinds, each a different parser of Pele's, that try to get past it. */
const HOSTILE: Readonly<Record<string, string>> = {
  "flowchart labels": `flowchart LR\n  A["${SCRIPT}"] -->|"${SCRIPT}"| B["<b onclick=alert(1)>bold</b><br/>line"]\n  subgraph S["${SCRIPT}"]\n    B\n  end`,
  "flowchart quotes in a label": `flowchart LR\n  A["&quot; onload=&quot;alert(1)"] --> B["' onmouseover='alert(2)"] --> C["#quot; onload=#quot;alert(1)"]`,
  "flowchart links": `flowchart LR\n  A --> B --> C --> D\n  click A "javascript:alert(1)"\n  click B call alert(1)\n  click C href "https://evil.example/x" "tip" _blank\n  click D href "/api/auth/logout"`,
  "flowchart internal link": `flowchart LR\n  A[[note]] --> B\n  click A href "[[note]]"\n  class A internal-link`,
  "flowchart picture": `flowchart LR\n  A@{ img: "https://evil.example/track.png", label: "x", w: 60, h: 60 } --> B@{ icon: "fa:fa-car", label: "y" }`,
  "flowchart styles": `flowchart LR\n  A --> B --> C\n  style A fill:#f00,stroke:#333,stroke-width:4px,position:fixed,top:0,left:0,width:9999px,z-index:99999,opacity:0.5,font-family:fantasy,pointer-events:all,cursor:pointer,display:none,animation:spin\n  classDef loud fill:#ff0,color:#f0f,font-size:400px,z-index:99999,position:fixed,transform:scale-100;\n  class B loud\n  linkStyle 0 stroke:#ff3,stroke-width:40px,position:fixed,pointer-events:all`,
  "flowchart styles that fetch": `flowchart LR\n  A --> B\n  style A fill:#f00,background-image:url(https://evil.example/a.png)\n  classDef loud fill:url(#x),color:expression(alert(1));\n  class B loud`,
  "directive": `%%{init: {"theme": "dark", "securityLevel": "loose", "htmlLabels": true, "flowchart": {"htmlLabels": true}, "fontFamily": "x\\";background:url(https://evil.example/f)", "themeCSS": "* { background: url(https://evil.example/t) } </style><script>alert(1)</script>", "themeVariables": {"primaryColor": "url(https://evil.example/p)", "fontFamily": "</style><script>alert(1)</script>"}}}%%\nflowchart LR\n  A["<i>html</i>"] --> B`,
  "frontmatter": `---\ntitle: "${SCRIPT.replaceAll('"', "'")}"\nconfig:\n  securityLevel: loose\n  themeCSS: "@import url(https://evil.example/a.css);"\n  fontFamily: "x;background:url(https://evil.example/f)"\n  themeVariables:\n    pie1: "url(https://evil.example/p)"\n    pie2: "red;background:url(https://evil.example/q)"\n---\npie title ${SCRIPT}\n  "a${SCRIPT}" : 60\n  "b" : 40`,
  "sequence": `sequenceDiagram\n  participant A as ${SCRIPT}\n  actor B\n  A->>B: hi ${SCRIPT}\n  Note over A,B: ${SCRIPT}\n  link A: Dash @ javascript:alert(1)\n  links B: {"Repo": "javascript:alert(2)", "Site": "https://evil.example"}\n  rect rgb(200, 220, 255)\n  B-->>A: ok\n  end`,
  "class": `classDiagram\n  class Task["${SCRIPT}"] {\n    +String name~${SCRIPT}~\n    +run(${SCRIPT})\n  }\n  Task <|-- Other : ${TAGS}\n  click Task href "javascript:alert(1)" "tip"\n  link Other "https://evil.example" "tip"\n  callback Other "alert" "tip"\n  style Task fill:url(https://evil.example/c.png)`,
  "state": `stateDiagram-v2\n  state "${SCRIPT}" as s1\n  [*] --> s1: ${SCRIPT}\n  s1 --> [*]\n  note right of s1\n    ${SCRIPT}\n  end note\n  classDef bad fill:url(https://evil.example/s.png)\n  class s1 bad`,
  "er": `erDiagram\n  CUSTOMER ||--o{ ORDER : "${SCRIPT}"\n  CUSTOMER {\n    string name "${SCRIPT}"\n  }`,
  "gantt": `gantt\n  title ${SCRIPT}\n  dateFormat YYYY-MM-DD\n  section ${SCRIPT}\n  ${SCRIPT} :a1, 2026-01-01, 3d\n  Next :a2, after a1, 2d\n  click a1 href "javascript:alert(1)"\n  click a2 call alert(1)`,
  "mindmap": `mindmap\n  root((${TAGS}))\n    Child[${TAGS}]\n    ::icon(fa fa-book)\n    Other`,
  "c4": `C4Context\n  title ${SCRIPT}\n  Person(a, "${SCRIPT}", "${SCRIPT}")\n  System(b, "B", "desc", $link="javascript:alert(1)")\n  Rel(a, b, "${SCRIPT}")\n  UpdateElementStyle(a, $bgColor="url(https://evil.example/c)", $fontColor="red")`,
  "architecture": `architecture-beta\n  group api(cloud)[API]\n  service db(database)[Database] in api\n  service web(logos:aws-s3)[Web] in api\n  db:L -- R:web`,
  "git graph": `gitGraph\n  commit id: "${SCRIPT.replaceAll('"', "'")}" tag: "<img src=x onerror=alert(1)>"\n  branch develop\n  commit\n  checkout main\n  merge develop`,
  "timeline": `timeline\n  title ${SCRIPT}\n  2026 : ${SCRIPT}\n       : second`,
  "kanban": `kanban\n  todo[${TAGS}]\n    t1[${TAGS}]@{ ticket: "X-1", assigned: "<script>alert</script>", priority: "High" }`,
  "xy chart": `xychart-beta\n  title "<img src=x onerror=alert(1)>"\n  x-axis ["<script>a</script>", b, c]\n  y-axis "<b>y</b>" 0 --> 10\n  bar [1, 5, 9]\n  line [2, 4, 8]`,
  "quadrant": `quadrantChart\n  title <img src=x onerror=alert(1)>\n  x-axis Low --> High\n  y-axis Low --> High\n  A: [0.3, 0.6] radius: 12, color: #ff3300, stroke-color: url(https://evil.example/q)`,
  "sankey": `sankey-beta\n\n"<img src=x onerror=alert(1)>",B,10\nB,"<script>alert(1)</script>",5`,
  "block": `block-beta\n  columns 2\n  a["${SCRIPT}"] b\n  style a fill:url(https://evil.example/b.png),stroke:#333`,
  "requirement": `requirementDiagram\n  requirement test_req {\n    id: 1\n    text: "<img src=x onerror=alert(1)>"\n    risk: high\n    verifymethod: test\n  }\n  element test_entity {\n    type: "<script>alert(1)</script>"\n  }\n  test_entity - satisfies -> test_req`,
  "journey": `journey\n  title ${TAGS}\n  section ${TAGS}\n    ${TAGS}: 5: Me, <img src=x onerror=alert>`,
};

describe("a hostile diagram, drawn as Pier draws diagrams", () => {
  for (const [name, source] of Object.entries(HOSTILE)) {
    it(`${name}: is shapes and words, or is not drawn`, () => {
      let svg: string;
      try {
        svg = render(source, DIAGRAM_OPTIONS).svg;
      } catch (error) {
        // Refusing to draw is safe: the page shows the source as text, with the reason, as text.
        expect(error).toBeInstanceOf(PeleError);
        return;
      }
      expect(faults(svg)).toEqual([]);
    });
  }

  it("most of them are drawn: the check above is of drawings, not of refusals", () => {
    const drawn = Object.values(HOSTILE).filter((source) => {
      try {
        return render(source, DIAGRAM_OPTIONS).svg !== "";
      } catch {
        return false;
      }
    });
    expect(drawn.length).toBeGreaterThanOrEqual(Object.keys(HOSTILE).length - 3);
  });

  it("the check itself sees what it is there to see", () => {
    expect(faults(`<svg><a href="https://x"><text>x</text></a></svg>`)).toEqual(["<a>", "a href"]);
    expect(faults(`<svg><rect onclick="x()" style="fill:url(https://x/y)"/><script>x</script></svg>`)).toEqual([
      "rect onclick",
      `rect style="fill:url(https://x/y)"`,
      "<script>",
    ]);
    expect(faults(`<svg><rect style="fill:red;position:fixed;z-index:9"/></svg>`)).toEqual(["rect style position", "rect style z-index"]);
    expect(faults(`<svg><image href="https://x/y.png"/><foreignObject><div>x</div></foreignObject></svg>`)).toEqual([
      "<image>",
      "image href",
      "<foreignObject>",
      "<div>",
    ]);
  });

  it("without Pier's options Pele would draw the links and the picture: the options are what removes them", () => {
    expect(faults(render(HOSTILE["flowchart links"] ?? "").svg)).toContain("a href");
    expect(faults(render(HOSTILE["flowchart picture"] ?? "").svg)).toContain("<image>");
  });
});

const chain = (steps: number): string => `flowchart TD\n${Array.from({ length: steps }, (_, n) => `  N${n} --> N${n + 1}`).join("\n")}`;

/** Why Pele would not draw it, as its code for that; undefined when it drew it. */
function refusal(source: string): unknown {
  try {
    render(source, DIAGRAM_OPTIONS);
    return undefined;
  } catch (error) {
    return error instanceof PeleError ? error.code : error;
  }
}

describe("a diagram too large to draw", () => {
  it("is refused for its length or its edges, as Pier has set them", () => {
    expect(refusal(chain(100))).toBeUndefined();
    expect(refusal(chain(DIAGRAM_OPTIONS.maxEdges + 1))).toBe("limit");
    expect(refusal(`flowchart TD\n  A["${"x".repeat(DIAGRAM_OPTIONS.limit)}"]`)).toBe("limit");
  });
});

/** What the frame's script would read from the document: the text of the block it is given. */
function given(page: string): FrameGiven {
  const [, block = ""] = /<script type="application\/json" id="given">([\s\S]*?)<\/script>/.exec(page) ?? [];
  return JSON.parse(block) as FrameGiven;
}

describe("the document of a diagram's frame", () => {
  const SCRIPTS = ["/assets/pele.global-abc.js", "/assets/diagramFrame-def.js"];

  it("gives the frame the source as it was written, Pier's options, and the scripts by address, in order", () => {
    const source = 'flowchart LR\n  A["It\'s <b>bold</b> & \\"quoted\\""] --> B';
    const page = frameDocument(source, SCRIPTS);
    expect(given(page)).toEqual({ source, options: DIAGRAM_OPTIONS });
    expect(page.endsWith(`<script src="${SCRIPTS[0]}"></script><script src="${SCRIPTS[1]}"></script>`)).toBe(true);
  });

  it("sets the frame scheme independently of the operating system", () => {
    expect(frameDocument("graph TD", SCRIPTS, "dark")).toContain('<html class="dark">');
    expect(frameDocument("graph TD", SCRIPTS, "light")).toContain("<html>");
  });

  it("keeps a source that tries to end its block inside it", () => {
    const source = `flowchart LR\n  A["</script><script>alert(1)</script><!-- <script>"] --> B\n</SCRIPT ><img src=x onerror=alert(1)>`;
    const page = frameDocument(source, SCRIPTS);
    expect(given(page).source).toBe(source);
    // Three scripts, as without it: the data and the two that are named. Nothing written in the source is markup.
    expect(page.match(/<script\b/gi)).toHaveLength(3);
    expect(page.match(/<\/script/gi)).toHaveLength(3);
    expect(page).not.toMatch(/<img|<!--/i);
  });

  it("names a script whose address has a quote in it without ending the attribute", () => {
    expect(frameDocument("pie\n  \"a\" : 1", ['/a"onload="x.js'])).toContain('<script src="/a&quot;onload=&quot;x.js"></script>');
  });
});

describe("what a diagram's frame tells the page", () => {
  it("is that its scripts have started, before anything is drawn", () => {
    expect(frameSaid({ started: true })).toEqual({ started: true });
    expect(frameSaid({ started: "yes" })).toBeUndefined();
  });

  it("is how tall the drawing is, in whole pixels", () => {
    expect(frameSaid({ height: 315.2 })).toEqual({ height: 316 });
    expect(frameSaid({ height: 0 })).toEqual({ height: 0 });
  });

  it("is believed about its height only within reason", () => {
    expect(frameSaid({ height: 1e12 })).toEqual({ height: MAX_DIAGRAM_HEIGHT });
    for (const height of [-1, Number.NaN, Number.POSITIVE_INFINITY, "300", null]) expect(frameSaid({ height })).toBeUndefined();
  });

  it("is why nothing was drawn, as Pele says it, which names the line", () => {
    let said = "";
    try {
      render("flowchart LR\n  A --> --> B[", DIAGRAM_OPTIONS);
    } catch (error) {
      said = (error as Error).message;
    }
    expect(frameSaid({ failure: said })).toEqual({ failure: expect.stringMatching(/^Parse error on line 2:/) as string });
  });

  it("is said plainly when the frame does not say why, and cut when it says too much", () => {
    expect(frameSaid({ failure: " " })).toEqual({ failure: "The diagram could not be drawn." });
    expect(frameSaid({ failure: "x".repeat(50_000) })).toEqual({ failure: "x".repeat(2_000) });
  });

  it("is nothing when it is not what the page asks of a frame", () => {
    for (const data of [undefined, null, "height", 12, [], {}, { failure: 12 }, { height: "tall", failure: null }]) expect(frameSaid(data)).toBeUndefined();
  });
});

const FRAME_SCRIPT = readFileSync(new URL("./diagramFrame.js", import.meta.url), "utf8");

/**
 * Runs `diagramFrame.js` against a `frameDocument` whose `ResizeObserver` does
 * not fire on its own, as in a hidden zero-height cross-origin frame in
 * Chromium, until `resize` is called.
 */
function runFrame(
  source: string,
  options?: { readonly initialWidth?: number; readonly initialHeight?: number; readonly loadPele?: boolean },
) {
  const page = frameDocument(source, ["/pele.js", "/diagramFrame.js"]);
  const [, givenText = ""] = /<script type="application\/json" id="given">([\s\S]*?)<\/script>/.exec(page) ?? [];
  const said: unknown[] = [];
  const observers: (() => void)[] = [];
  const windowListeners: (() => void)[] = [];
  const timers: (() => void)[] = [];
  let boxWidth = 0;
  let boxHeight = 0;
  let refreshed = 0;

  const element = { getBoundingClientRect: () => ({ width: boxWidth, height: boxHeight }) };
  class ThrottledResizeObserver {
    readonly #callback: () => void;
    constructor(callback: () => void) {
      this.#callback = callback;
    }
    observe(): void {
      observers.push(this.#callback);
    }
  }

  const pele =
    options?.loadPele === false
      ? undefined
      : {
          mount(_target: unknown, diagram: string, mountOptions?: MountOptions) {
            try {
              const result = render(diagram, mountOptions);
              boxWidth = options?.initialWidth ?? result.width;
              boxHeight = options?.initialHeight ?? result.height;
              mountOptions?.onRender?.(result);
            } catch (error) {
              // Pele puts its error block into the container before calling onError, giving the element a size.
              boxWidth = options?.initialWidth ?? 320;
              boxHeight = options?.initialHeight ?? 32;
              mountOptions?.onError?.(error);
            }
            return {
              refresh(): void {
                refreshed += 1;
              },
            };
          },
        };

  runInNewContext(FRAME_SCRIPT, {
    parent: { postMessage: (message: unknown) => said.push(message) },
    document: {
      getElementById: (id: string) => (id === "given" ? { textContent: givenText } : id === "diagram" ? element : null),
    },
    ResizeObserver: ThrottledResizeObserver,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "resize") windowListeners.push(listener);
    },
    setTimeout: (callback: () => void) => {
      timers.push(callback);
      return timers.length;
    },
    pele,
  });

  return {
    said,
    get refreshed(): number {
      return refreshed;
    },
    resize(height: number, width = boxWidth): void {
      boxWidth = width;
      boxHeight = height;
      for (const listener of windowListeners) listener();
      for (const callback of observers) callback();
    },
    flushTimer(width: number, height: number): void {
      boxWidth = width;
      boxHeight = height;
      const next = timers.shift();
      next?.();
    },
  };
}

describe("the script that runs in a diagram's frame", () => {
  it("reports the drawing's height right after Pele mounts it, before ResizeObserver ever runs", () => {
    const expected = Math.ceil(render("flowchart LR\n  A --> B", DIAGRAM_OPTIONS).height);
    const frame = runFrame("flowchart LR\n  A --> B");
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }, { height: expected }]);
  });

  it("reports a changed height once when the frame changes width, and ignores an unchanged height", () => {
    const frame = runFrame("flowchart LR\n  A --> B", { initialWidth: 720, initialHeight: 140.2 });
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }, { height: 141 }]);
    // Giving the iframe its height changes window.innerHeight without changing width or diagram height.
    frame.resize(140.2, 720);
    expect(frame.said).toHaveLength(2);
    expect(frame.refreshed).toBe(0);
    frame.resize(264.8, 420);
    expect(frame.refreshed).toBe(1);
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }, { height: 141 }, { height: 265 }]);
  });

  it("waits when a cross-origin frame's width is still 0, ignoring the empty line box, and refreshes once width arrives", () => {
    // Before the parent's layout reaches a cross-origin frame its width is 0 while an inline strut is 18 px tall.
    const frame = runFrame("flowchart LR\n  A --> B", { initialWidth: 0, initialHeight: 18 });
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }]);
    frame.flushTimer(936, 485.1);
    expect(frame.refreshed).toBe(1);
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }, { height: 486 }]);
  });

  it("withholds a zero height while hidden, and reports once given room", () => {
    const frame = runFrame("flowchart LR\n  A --> B", { initialWidth: 720, initialHeight: 0 });
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }]);
    frame.resize(188, 720);
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }, { height: 188 }]);
  });

  it("reports why a broken diagram failed, and never reports the height of its error box", () => {
    const frame = runFrame("flowchart LR\n  A --> --> B[");
    frame.resize(48, 420);
    expect(frame.said.map(frameSaid)).toEqual([{ started: true }, { failure: expect.stringMatching(/^Parse error on line 2:/) as string }]);
  });

  it("stays silent when Pele did not load, leaving the page's timeout to say so", () => {
    const frame = runFrame("flowchart LR\n  A --> B", { loadPele: false });
    expect(frame.said).toEqual([]);
  });
});
