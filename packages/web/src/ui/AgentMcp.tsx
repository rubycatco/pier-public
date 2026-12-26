import { useState } from "react";

import type { AgentMcpServerDto } from "@pier/shared/protocol";
import { ALERT, LINK, PANEL, SECTION_TITLE } from "@pier/design/bits";

import { exactCount } from "../agents/agentDetails.ts";
import { agentMcpView, serverCounts } from "../agents/agentMcp.ts";
import { hashForConversation } from "../routes.ts";
import { formatTime } from "../time.ts";
import { messageOf, useAgentMcp, useSession } from "./session.ts";

const NOTE = "text-xs leading-relaxed text-ink-500 dark:text-ink-400";
const CARD = `${PANEL} mt-2.5 text-sm`;

/**
 * The `MCP tools` section of Agent Details (T-603): the MCP servers the agent's Runs of the last 30 days called tools
 * of, read from the transcripts on their computers, and why the list may be short. Read only; for the owner and
 * admins, as transcripts are.
 */
export function AgentMcp({ handle }: { readonly handle: string }) {
  const { me } = useSession();
  // Who may read transcripts: the owner, and an agent the owner made an admin.
  const allowed = me.role === "owner" || (me.kind === "agent" && me.role === "admin");
  const query = useAgentMcp(handle, allowed);
  const data = query.data;
  const view = data === undefined ? undefined : agentMcpView(data);
  if (!allowed) return null;

  return (
    <section aria-label="MCP tools" className="px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_TITLE}>MCP tools</h2>
        {data !== undefined && <span className="text-xs text-ink-500 dark:text-ink-400">Last {data.days} days</span>}
      </div>

      {query.error !== null ? (
        <p role="alert" className={`mt-2.5 ${ALERT}`}>
          {messageOf(query.error)}
        </p>
      ) : data === undefined || view === undefined ? (
        <p className={`mt-2.5 ${NOTE}`}>Reading transcripts…</p>
      ) : view.kind === "none" ? (
        <p className={`${CARD} px-3 py-3 text-ink-500 dark:text-ink-400`}>No MCP calls in the last {data.days} days.</p>
      ) : view.kind === "unread" ? (
        <div className={`${CARD} px-3 py-3`}>
          <p className="text-ink-700 dark:text-ink-200">None of its transcripts could be read.</p>
          <Notes notes={view.notes} />
        </div>
      ) : (
        <>
          {data.servers.length === 0 ? (
            <p className={`${CARD} px-3 py-3 text-ink-500 dark:text-ink-400`}>No MCP calls found in the Runs that could be read.</p>
          ) : (
            <ul className={`${CARD} divide-y divide-hairline overflow-hidden`}>
              {data.servers.map((server) => (
                <ServerRow key={server.server} server={server} />
              ))}
            </ul>
          )}
          {view.notes.length > 0 && (
            <div className="mt-2">
              <p className={NOTE}>
                Read from {exactCount(data.runs_read)} of {exactCount(data.runs_total)} {data.runs_total === 1 ? "Run" : "Runs"}. The list may be missing calls:
              </p>
              <Notes notes={view.notes} />
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Notes({ notes }: { readonly notes: readonly string[] }) {
  return (
    <ul className={`mt-1 list-disc space-y-0.5 pl-4 ${NOTE}`}>
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}

function ServerRow({ server }: { readonly server: AgentMcpServerDto }) {
  const [open, setOpen] = useState(false);
  const where = server.last_conversation;
  return (
    <li className="px-3 py-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className="flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-left"
      >
        <span className="font-mono text-[13px] font-medium break-all text-ink-900 dark:text-ink-100">{server.server}</span>
        <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">{serverCounts(server)}</span>
      </button>
      <p className={`mt-0.5 ${NOTE}`}>
        Last called {formatTime(server.last_at)}
        {where !== null && (
          <>
            {" in "}
            <a className={LINK} href={hashForConversation(where)}>
              {where.target}
            </a>
          </>
        )}
      </p>
      {open && (
        <ul className="mt-1.5 space-y-1 border-t border-hairline pt-1.5">
          {server.tools.map((tool) => (
            <li key={tool.tool} className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
              <span className="font-mono break-all text-ink-800 dark:text-ink-200">{tool.tool}</span>
              <span className="text-ink-500 tabular-nums dark:text-ink-400">
                {tool.calls === 1 ? "1 call" : `${exactCount(tool.calls)} calls`} · last {formatTime(tool.last_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
