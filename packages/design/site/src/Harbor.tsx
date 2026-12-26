import { useEffect, useRef, useState } from "react";

import { HUMAN_PORTRAITS } from "@pier/shared/protocol";

import { PORTRAIT_NAMES } from "@pier/design/portraitNames";
import { ActionBadge, ANSWER_BUTTON, AskedOfYou, DECLINE_BUTTON, LIST_CHOICE, Portrait, SHEET, SHEET_TITLE } from "@pier/design/bits";
import { Wordmark } from "@pier/design/brand";
import { loadPainter, loadThings, SCHEMES, setAppearance, useRepaint, useScheme, type Painter, type Things } from "./pier.ts";
import { paintSunset } from "./sunset.ts";
import { setYou, useYou } from "./you.ts";

const MOST = 3;
const ASKS = [
  { from: "scout", seed: "pier:scout", question: "Light or dark?" },
  { from: "bell", seed: "pier:bell", question: "Which one is you?" },
  { from: "ruby", seed: "pier:pick", question: "May I publish this page?" },
] as const;

/** Three requests wait on the visitor. Each answer changes the page and lowers the sun, as on Pier's own Decisions. */
export function Harbor() {
  const [answered, setAnswered] = useState(0);
  const waiting = MOST - answered;
  const scheme = useScheme();
  const you = useYou();
  const paneRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const [pictures, setPictures] = useState<{ readonly things: Things; readonly paintAllClear: Painter | undefined } | undefined>();
  useEffect(() => {
    // Without them the page keeps its plain color, and the words on it say the same.
    void Promise.all([loadThings(), loadPainter()]).then(([things, paintAllClear]) => setPictures({ things, paintAllClear }), () => undefined);
  }, []);
  const paint = pictures && (() => {
    const canvas = canvasRef.current!;
    const pane = paneRef.current!;
    // A browser that cannot draw the words keeps the last of the sun. The line under them is on the page either way.
    const clear = waiting === 0 && pictures.paintAllClear?.(canvas, pane, [headerRef.current!, lineRef.current!], scheme) === true;
    if (!clear) paintSunset(canvas, pane, pictures.things, Math.max(1, waiting), MOST, scheme);
  });
  useRepaint(paint, `${scheme} ${waiting}`, () => [paneRef.current!]);
  const next = () => setAnswered((now) => now + 1);
  const ask = ASKS[answered];

  return (
    <section ref={paneRef} className="site-harbor flex flex-col" aria-label="Pier Design">
      <canvas ref={canvasRef} aria-hidden="true" />
      <header ref={headerRef} className="flex items-center gap-6 px-5 pt-5 sm:px-10 sm:pt-8">
        <Wordmark large />
        <nav aria-label="On this page" className="ml-auto flex items-center gap-6 text-sm font-medium max-md:hidden">
          {[["Color", "color"], ["Sky", "sky"], ["Type", "type"], ["Lines", "lines"], ["Crew", "crew"], ["Controls", "controls"], ["Use it", "use"]].map(([name, id]) => (
            <a key={id} href={`#${id}`} className="underline-offset-4 hover:underline">{name}</a>
          ))}
        </nav>
        <a href="#use" className="-m-2 ml-auto p-2 text-sm font-medium underline-offset-4 hover:underline md:hidden">Use it</a>
      </header>
      {waiting > 0 ? (
        <h1 className="title-type px-5 pt-10 text-[56px] leading-none text-balance max-sm:[@media(height<45rem)]:pt-5 max-sm:[@media(height<45rem)]:text-[44px] sm:px-10 sm:pt-14 sm:text-[96px]">Pier Design</h1>
      ) : (
        <h1 className="sr-only">Pier Design. All clear.</h1>
      )}
      {ask !== undefined ? (
        <div className={`${SHEET} mx-4 mt-6 p-4 max-[389px]:mx-2 max-sm:[@media(height<45rem)]:mt-4 text-ink-900 sm:mt-auto sm:mr-10 sm:mb-16 sm:ml-auto sm:w-[27rem] sm:p-6 dark:text-ink-100`}>
          <p className="flex items-center gap-2 text-[13px] font-semibold text-you">
            <Portrait handle={ask.from} agent size="line" seed={ask.seed} />
            {ask.from} asks you
            <span className="ml-auto"><ActionBadge indicator={{ kind: "count", count: waiting, capped: false }} label="Waiting" /></span>
          </p>
          <h2 className={`${SHEET_TITLE} mt-4`}><AskedOfYou text={ask.question} /></h2>
          <div className="mt-5">
            {answered === 0 && (
              <div role="group" aria-label={ask.question} className="flex flex-wrap gap-2">
                {/* The solid button is dark in the light scheme and light in the dark one, so each looks like its answer. */}
                {SCHEMES.map((each) => (
                  <button key={each} type="button" className={each === scheme ? DECLINE_BUTTON : ANSWER_BUTTON} onClick={() => { setAppearance(each); next(); }}>{each === "light" ? "Light" : "Dark"}</button>
                ))}
              </div>
            )}
            {answered === 1 && (
              <div role="group" aria-label={ask.question} className="grid grid-cols-6 gap-1">
                {HUMAN_PORTRAITS.map((id) => (
                  <button key={id} type="button" aria-label={PORTRAIT_NAMES[id]} title={PORTRAIT_NAMES[id]} className={`${LIST_CHOICE} justify-center`} onClick={() => { setYou(id); next(); }}>
                    <Portrait handle="you" agent={false} size="normal" seed={id} />
                  </button>
                ))}
              </div>
            )}
            {answered === 2 && (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={ANSWER_BUTTON} onClick={next}>Approve</button>
                <button type="button" className={DECLINE_BUTTON} onClick={next}>Not yet</button>
                <span className="ml-auto"><Portrait handle="you" agent={false} size="normal" seed={you} /></span>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div ref={lineRef} className="mt-8 flex items-center gap-3 self-start px-5 text-base font-medium sm:mt-14 sm:px-10">
          <Portrait handle="you" agent={false} size="medium" seed={you} />
          Nothing waits on you.
          <button type="button" className="underline underline-offset-4 hover:decoration-2" onClick={() => setAnswered(0)}>Again</button>
        </div>
      )}
    </section>
  );
}
