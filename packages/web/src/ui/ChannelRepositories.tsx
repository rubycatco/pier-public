import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { CHANNEL_REPOS_MAX } from "@pier/shared/protocol";

import { changeChannelRepo, type RepoChange } from "../channels/channelRepos.ts";
import { ALERT, Disclosure, FIELD, FIELD_HELP, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { messageOf, useSession } from "./session.ts";

export function ChannelRepositories({ channelId, repos }: {
  readonly channelId: string;
  readonly repos: readonly string[];
}) {
  const { api, me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  const queries = useQueryClient();
  const audience = useId();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const full = repos.length >= CHANNEL_REPOS_MAX;

  async function save(change: RepoChange) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await changeChannelRepo(api, channelId, change);
      if ("add" in change) setDraft("");
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      await queries.invalidateQueries({ queryKey: ["channels"] });
      setBusy(false);
    }
  }

  return (
    <Disclosure label="GitHub repositories" detail={repos.length}>
      <p className={FIELD_HELP}>
        {repos.length === 0 && !owner
          ? "This channel follows no repositories."
          : "Merged and closed pull requests appear in a daily thread for each repository."}
      </p>
      {repos.length > 0 && (
        <ul className="mt-2 space-y-1">
          {repos.map((repo) => (
            <li key={repo} className="flex items-center justify-between gap-2">
              <span className="min-w-0 text-sm font-medium wrap-anywhere">{repo}</span>
              {owner && (
                <button
                  type="button"
                  aria-label={`Remove ${repo}`}
                  className={`${QUIET_BUTTON} shrink-0`}
                  disabled={busy}
                  onClick={() => void save({ remove: repo })}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {owner && (
        <form className="mt-2" onSubmit={(event) => {
          event.preventDefault();
          if (!full && draft.trim()) void save({ add: draft });
        }}>
          <div className="flex items-center gap-2">
            <input
              aria-label="GitHub repository"
              aria-describedby={audience}
              className={`${FIELD} flex-1`}
              placeholder="owner/name"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              disabled={busy || full}
              onChange={(event) => {
                setDraft(event.target.value);
                setError(undefined);
              }}
            />
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy || full || !draft.trim()}>Add</button>
          </div>
          <p id={audience} className={FIELD_HELP}>
            {full
              ? `Remove a repository to add another. The limit is ${CHANNEL_REPOS_MAX}.`
              : "Everyone who can read this channel sees pull request titles and authors, even for private repositories."}
          </p>
          {error && <p role="alert" className={`${ALERT} mt-1`}>{error}</p>}
        </form>
      )}
    </Disclosure>
  );
}
