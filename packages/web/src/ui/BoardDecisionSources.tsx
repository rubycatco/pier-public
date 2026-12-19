import { useQueries, useQuery } from "@tanstack/react-query";
import { GitMerge, GitPullRequest } from "lucide-react";
import { useState, type ReactNode } from "react";

import type { MessageDto, TaskDto } from "@pier/shared/protocol";
import { previewedMessage } from "../messages/refPreview.ts";
import { decisionPrs, nestedSources, sourcesInOrder } from "../tasks/boardDecisions.ts";
import type { CitedItem } from "../tasks/decisionContext.ts";
import { SEGMENT_GROUP, segmentClass } from "./bits.tsx";
import { CitedDocCard, CitedMessageCard, CitedTaskCard, messageQuery } from "./DecisionContextCards.tsx";
import { useSession } from "./session.ts";

type Source = Exclude<CitedItem, { kind: "pr" }>;

/** Messages use the same peek as a reference preview. Doc content and the links graph do not read a conversation. */
function SourceBody({ item, messages }: {
  readonly item: Source;
  readonly messages: ReadonlyMap<string, MessageDto | null | undefined>;
}) {
  if (item.kind === "doc") return <CitedDocCard item={item} full />;
  if (item.kind === "task") return <CitedTaskCard item={item} />;
  if (messages.has(item.key)) return <CitedMessageCard full item={item} found={messages.get(item.key)} />;
  return <SourceMessage item={item} />;
}

function SourceMessage({ item }: { readonly item: Extract<Source, { kind: "message" }> }) {
  const { api } = useSession();
  const read = useQuery(messageQuery(api, item.message));
  return <CitedMessageCard full item={item} found={read.isPending ? undefined : previewedMessage(read.data?.messages, item.message.seq) ?? null} />;
}

export function BoardDecisionSources({ task, direct, children }: {
  readonly task: TaskDto;
  readonly direct: readonly CitedItem[];
  readonly children: ReactNode;
}) {
  const { api, me } = useSession();
  const messages = direct.filter((item) => item.kind === "message");
  const reads = useQueries({ queries: messages.map((item) => messageQuery(api, item.message)) });
  const found = new Map(messages.map((item, index) => {
    const read = reads[index];
    return [item.key, !read || read.isPending ? undefined : previewedMessage(read.data?.messages, item.message.seq) ?? null];
  }));
  const texts = [...found.values()].map((message) => message?.content ?? "");
  const all = nestedSources(direct, texts, task.ref, me.handle);
  const senders = new Map([...found].map(([key, message]) => [key, message === undefined ? undefined : message?.sender_handle ?? null]));
  const sources = sourcesInOrder(all.filter((item) => item.kind !== "pr"), task.ref, task.waiting_by ?? task.assignee, senders);
  const [selected, setSelected] = useState<string>();
  const shown = sources.find((item) => item.key === selected) ?? sources[0];
  const links = useQuery({
    queryKey: ["links", task.ref], queryFn: () => api.links(task.ref), refetchInterval: 60_000,
    enabled: all.some((item) => item.kind === "pr"),
  });
  const prs = decisionPrs(task, all, links.data);
  return (
    <div className="decision-material">
      <div className="decision-sources">
        {sources.length > 1 && (
          <div role="group" aria-label="Sources" className={SEGMENT_GROUP}>
            {sources.map((item) => (
              <button type="button" className={`max-w-full ${segmentClass(item === shown)}`} key={item.key} aria-pressed={item === shown} onClick={() => setSelected(item.key)}>
                <span className="truncate" title={item.label}>{item.label}</span>
              </button>
            ))}
          </div>
        )}
        {prs.map(({ pr, url, state, deployed }) => (
          <a key={pr} target="_blank" rel="noreferrer" href={url} data-pr={state ?? "unknown"}>
            {state === "merged" ? <GitMerge size={13} /> : <GitPullRequest size={13} />}
            {pr}
            <span>{state ?? "Status unknown"}{deployed === undefined ? "" : deployed ? " · in this build" : " · not listed in this build"}</span>
          </a>
        ))}
      </div>
      {shown === undefined ? children : <SourceBody key={shown.key} item={shown} messages={found} />}
    </div>
  );
}
