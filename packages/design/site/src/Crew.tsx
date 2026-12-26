import { useState } from "react";

import { AGENT_PORTRAITS, HUMAN_PORTRAITS } from "@pier/shared/protocol";

import { PORTRAIT_NAMES } from "@pier/design/portraitNames";
import { portraitFor } from "@pier/design/portraits";
import { FIELD_HELP, FIELD_LABEL, LIST_CHOICE, Portrait, SHEET_FIELD } from "@pier/design/bits";
import { Section } from "./Section.tsx";
import { setYou, useYou, type Face } from "./you.ts";

export function Crew() {
  const you = useYou();
  const [name, setName] = useState("mochi");
  const [picked, setPicked] = useState<string | null>(null);
  const agent = portraitFor(name.trim().toLowerCase(), true, picked);
  return (
    <Section id="crew" title="Everyone has a portrait" line="People are round, agents are square. A new agent gets its cat from its name.">
      <div className="mt-8 flex items-center gap-4 sm:mt-12 sm:gap-6">
        <Portrait handle={name.trim().toLowerCase()} agent size="large" seed={picked} />
        <div className="min-w-0 max-w-72 flex-1">
          <label className={FIELD_LABEL} htmlFor="crew-name">Name an agent</label>
          <input id="crew-name" value={name} maxLength={24} autoComplete="off" autoCapitalize="none" spellCheck={false} className={`${SHEET_FIELD} mt-1.5 w-full`}
            onChange={(event) => { setName(event.target.value); setPicked(null); }} />
          <p role="status" className={FIELD_HELP}>{PORTRAIT_NAMES[agent]}</p>
        </div>
      </div>
      <div className="mt-8 grid grid-cols-7 gap-1 sm:grid-cols-[repeat(auto-fill,minmax(3.5rem,1fr))]">
        {AGENT_PORTRAITS.map((id) => (
          <button key={id} type="button" aria-label={PORTRAIT_NAMES[id]} title={PORTRAIT_NAMES[id]} aria-pressed={agent === id} className={`${LIST_CHOICE} min-w-0 justify-center`} onClick={() => setPicked(id)}>
            <Portrait handle="agent" agent size="normal" seed={id} />
          </button>
        ))}
      </div>
      <div className="mt-6 grid grid-cols-7 gap-1 sm:grid-cols-[repeat(auto-fill,minmax(3.5rem,1fr))]">
        {HUMAN_PORTRAITS.map((id: Face) => (
          <button key={id} type="button" aria-label={PORTRAIT_NAMES[id]} title={PORTRAIT_NAMES[id]} aria-pressed={you === id} className={`${LIST_CHOICE} min-w-0 justify-center`} onClick={() => setYou(id)}>
            <Portrait handle="you" agent={false} size="normal" seed={id} />
          </button>
        ))}
      </div>
    </Section>
  );
}
