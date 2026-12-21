import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import peleScript from "pele/global?url";

import { getScheme, subscribeAppearance } from "../appearance.ts";
import { frameDocument, frameSaid, NOT_LOADED } from "./diagram.ts";
import frameScript from "./diagramFrame.js?url&no-inline";

/** How long after a frame has loaded it may still say nothing before its scripts are taken not to have arrived. */
const SILENCE_MS = 2_000;

/**
 * A diagram drawn from its Mermaid source, in a frame of its own (see
 * `diagram.ts`). Until it is drawn, and when it cannot be, the source is shown
 * as the code it is, with the reason under it. Pele is fetched by the frame of
 * the first diagram shown: a conversation without diagrams loads none of it.
 * A different source is a different diagram: give it a `key`.
 */
export function Diagram({ source }: { readonly source: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();
  const [failure, setFailure] = useState<string>();
  const scheme = useSyncExternalStore(subscribeAppearance, getScheme);
  const page = useMemo(() => frameDocument(source, [peleScript, frameScript], scheme), [source, scheme]);

  // Before the frame can have loaded anything: what it says first is heard.
  useLayoutEffect(() => {
    const element = frame.current;
    if (element === null) return;
    let heard = false;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (event: MessageEvent): void => {
      // Any window may send this page a message: only this diagram's own frame is listened to.
      if (event.source !== element.contentWindow) return;
      const said = frameSaid(event.data);
      if (said === undefined) return;
      heard = true;
      if ("failure" in said) setFailure(said.failure);
      else if ("height" in said) setHeight(said.height);
    };
    // A frame whose scripts did not arrive loads all the same, and says nothing. One that started and has not
    // drawn yet is not shown yet, in a hidden list or a tab in the background: it draws when it is.
    const onLoad = (): void => {
      silence = setTimeout(() => {
        if (!heard) setFailure(NOT_LOADED);
      }, SILENCE_MS);
    };
    window.addEventListener("message", onMessage);
    element.addEventListener("load", onLoad);
    return () => {
      window.removeEventListener("message", onMessage);
      element.removeEventListener("load", onLoad);
      clearTimeout(silence);
    };
  }, [page]);

  const drawn = height !== undefined && failure === undefined;
  return (
    <figure className="diagram">
      {failure === undefined && (
        // Not yet drawn, the frame already has the width it will have: Pele fits the diagram to it.
        <div className="diagram-frame" data-drawn={drawn}>
          <iframe ref={frame} sandbox="allow-scripts" srcDoc={page} title="Diagram" style={{ height: height ?? 0 }} />
        </div>
      )}
      {!drawn && (
        <pre>
          <code>{source}</code>
        </pre>
      )}
      {failure !== undefined && <figcaption>{failure}</figcaption>}
    </figure>
  );
}
