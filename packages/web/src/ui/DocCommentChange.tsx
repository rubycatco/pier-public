import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { passageDiff } from "../docs/passageDiff.ts";
import { Icon } from "./bits.tsx";
import { useSession } from "./session.ts";
import { Who } from "./Who.tsx";

interface ChangeProps {
  readonly docRef: string;
  readonly number: number;
  readonly version: number;
}

export function DocCommentChange(props: ChangeProps) {
  const { me } = useSession();
  const [open, setOpen] = useState(false);
  const notice = `The text changed in version ${props.version}.`;
  if (me.kind !== "human" || me.role !== "owner") {
    return <span className="mt-0.5 block text-amber-700 dark:text-amber-400">{notice}</span>;
  }
  return (
    <div className="mt-0.5">
      <button
        type="button"
        aria-expanded={open}
        title={open ? "Hide the comparison." : "Compare the passage before and after this change."}
        className="flex items-center gap-1 rounded py-1 text-left font-medium text-amber-800 hover:underline dark:text-amber-300"
        onClick={() => setOpen((value) => !value)}
      >
        {notice}
        <Icon name="chevronDown" className={open ? "size-3.5 rotate-180" : "size-3.5"} />
      </button>
      {open && <Comparison {...props} />}
    </div>
  );
}

function Comparison({ docRef, number, version }: ChangeProps) {
  const { api } = useSession();
  const change = useQuery({
    queryKey: ["doc-comment-change", docRef, number, version],
    queryFn: async () => {
      const { author, before, after, version: compared } = await api.docCommentChange(docRef, number);
      if (compared !== version) throw new Error("The quoted passage changed in a different version.");
      return { author, removed: after === "", parts: passageDiff(before, after) };
    },
    staleTime: Infinity,
    retry: false,
  });
  if (change.isPending) return <p role="status">Loading the comparison…</p>;
  if (change.isError) {
    return (
      <p role="alert">
        Could not load this change.{" "}
        <button type="button" className="font-medium underline" onClick={() => void change.refetch()}>Try again</button>
      </p>
    );
  }

  const { author, parts, removed } = change.data;
  return (
    <div className="mt-1 max-h-64 space-y-2 overflow-y-auto text-ink-800 dark:text-ink-100">
      <div>
        <div className="mb-0.5 font-medium text-ink-500 dark:text-ink-400">Before · v{version - 1}</div>
        <p className="whitespace-pre-wrap">
          {parts.map((part, i) => part.added ? null : part.removed ? (
            <del key={i} className="rounded-sm bg-rose-100 text-rose-900 underline decoration-dashed underline-offset-2 dark:bg-rose-900/60 dark:text-rose-100">{part.value}</del>
          ) : part.value)}
        </p>
      </div>
      <div>
        <div className="mb-0.5 font-medium text-ink-500 dark:text-ink-400">After · v{version} · <Who handle={author} /></div>
        <p className="whitespace-pre-wrap">
          {removed ? "This passage was removed." : parts.map((part, i) => part.removed ? null : part.added ? (
            <ins key={i} className="rounded-sm bg-emerald-100 text-emerald-900 underline-offset-2 dark:bg-emerald-900/60 dark:text-emerald-100">{part.value}</ins>
          ) : part.value)}
        </p>
      </div>
    </div>
  );
}
