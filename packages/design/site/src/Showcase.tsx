import { Colors } from "./Colors.tsx";
import { Controls } from "./Controls.tsx";
import { Crew } from "./Crew.tsx";
import { Harbor } from "./Harbor.tsx";
import { Lines } from "./Lines.tsx";
import { Skies } from "./Skies.tsx";
import { Type } from "./Type.tsx";
import { Use } from "./Use.tsx";

export function Showcase() {
  return (
    <main className="overflow-x-clip bg-paper">
      <Harbor />
      <Colors />
      <Skies />
      <Type />
      <Lines />
      <Crew />
      <Controls />
      <Use />
    </main>
  );
}
