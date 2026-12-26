import { useState } from "react";

import { Icon, ICON_BUTTON } from "@pier/design/bits";
import { Segmented } from "@pier/design/Segmented";
import { Section } from "./Section.tsx";
import { SkyPicture, type SkyTime } from "./SkyPicture.tsx";

const TIMES = ["morning", "sunset", "night", "calm", "december"] as const satisfies readonly SkyTime[];
const NAMES: Readonly<Record<SkyTime, string>> = { morning: "Morning", sunset: "Sunset", night: "Night", calm: "Calm", december: "Dec 24" };
const MOST: Readonly<Partial<Record<SkyTime, number>>> = { morning: 12, sunset: 6, december: 6 };

function says(time: SkyTime, count: number): string {
  if (time === "morning") return count === 0 ? "No Task is under way." : count === 1 ? "One Task under way, one boat." : `${count} Tasks under way, ${count} boats.`;
  if (time === "sunset") return count === 0 ? "Nothing waits on you. The sun has set." : `${count === 1 ? "One thing waits" : `${count} things wait`} on you. Answer, and the sun goes down.`;
  if (time === "december") return count === 0 ? "Nobody at work, nothing waiting, no sleigh." : `${count} agents at work, ${count} presents waiting. Two days a year.`;
  return time === "night" ? "Reading what the day brought." : "Every other page.";
}

export function Skies() {
  const [time, setTime] = useState<SkyTime>("morning");
  const [count, setCount] = useState(5);
  const most = MOST[time];
  const shown = Math.min(count, most ?? count);
  return (
    <Section id="sky" title="The sky keeps count" line="It lies behind the title of every page, and it shows how much is going on."
      bleed={<SkyPicture time={time} count={shown} size={8} className="-mt-px mb-10 h-56 sm:mb-16 sm:h-80" />}>
      <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-4">
        <Segmented label="Time of day" options={TIMES} labels={NAMES} value={time as (typeof TIMES)[number]} onChange={setTime} />
        {most !== undefined && (
          <div className="flex items-center gap-1" role="group" aria-label="How many">
            <button type="button" aria-label="One less" className={ICON_BUTTON} disabled={shown === 0} onClick={() => setCount(shown - 1)}><Icon name="back" /></button>
            <span className="w-6 text-center font-mono text-lg tabular-nums">{shown}</span>
            <button type="button" aria-label="One more" className={ICON_BUTTON} disabled={shown === most} onClick={() => setCount(shown + 1)}><Icon name="next" /></button>
          </div>
        )}
        <p role="status" className="text-base">{says(time, shown)}</p>
      </div>
    </Section>
  );
}
