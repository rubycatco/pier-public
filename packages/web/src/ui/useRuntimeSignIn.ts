import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { loginRuntime, RUNTIME_LOGIN_TIMING, type RunnerDto, type RuntimeLoginDto } from "@pier/shared/protocol";

import {
  codeIn,
  endOf,
  foundOut,
  keepSignIn,
  keptSignIn,
  signInNow,
  stillOpen,
  type SignIn,
  type SignInCode,
  type Unanswered,
} from "../agents/runtimeLogin.ts";
import { ApiError } from "../api/request.ts";
import { serverClock } from "../serverClock.ts";
import { messageOf, useNow, useSession } from "./session.ts";

/** How often the server is asked how a sign-in that waits stands: nothing tells the page. */
const ASK_EVERY_MS = 2_000;
/** What this tab has heard once the server said that there is no sign-in. */
const NONE = "none";

export interface RuntimeSignInState {
  /** The reader is the owner, and Pier signs this runtime in. */
  readonly offered: boolean;
  readonly now: SignIn | undefined;
  /** From when it is asked for until it has ended: no limit reset is spent on the account meanwhile. */
  readonly underWay: boolean;
  readonly cancelling: boolean;
  /** Why the last request did not go through. */
  readonly failure: string | undefined;
  /** By the server's clock. */
  readonly time: number;
  start(): Promise<void>;
  cancel(): Promise<void>;
  /** How the last one ended has been read. */
  dismiss(): void;
  /**
   * Asks the server whether the account may be another than the card shows, as after a sign-in from another device that
   * this page has not heard of. Rejects when the server cannot be asked.
   */
  movedSince(): Promise<boolean>;
  /** Reads how the last sign-in stands, after word that the account may be another: `onMoved` is told now, not at the next look. */
  askAgain(): void;
}

/**
 * Signing a runtime on a computer in by a code (T-2266), as agents/runtimeLogin.ts tells it. One that waits is found
 * whenever the card is shown or the page comes back into view. `onMoved` is told once for each end this tab hears of,
 * whoever began it and however it ended, except of one that never had a code: the account may be another then. `first`:
 * it is the first thing this tab hears of any, most often of one long over.
 */
export function useRuntimeSignIn(runner: RunnerDto, runtime: string, onMoved: (first: boolean) => void): RuntimeSignInState {
  const { api, me } = useSession();
  const queries = useQueryClient();
  const offered = me.kind === "human" && me.role === "owner" && loginRuntime(runtime) !== undefined;
  const queryKey = ["runtime-login", runner.id, runtime];
  /** The one this tab saw wait, and its code, until it is known to have ended. */
  const [watched, setWatched] = useState(() => keptSignIn("waiting", runner.id, runtime));
  const [seen, setSeen] = useState<SignInCode | undefined>(undefined);
  /** How the last one ended that is told here, until it is dismissed. */
  const [result, setResult] = useState<RuntimeLoginDto | undefined>(undefined);
  /** The last end this tab has heard of (`endOf`), or `NONE`; undefined before the server has said anything. */
  const heard = useRef(keptSignIn("ended", runner.id, runtime));
  const [busy, setBusy] = useState<"starting" | "cancelling" | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [asked, setAsked] = useState<Unanswered | undefined>(undefined);
  const { data: answer, dataUpdatedAt, errorUpdatedAt, refetch } = useQuery({
    queryKey,
    queryFn: async () => (await api.runtimeLogin(runner.id, runtime)).login,
    enabled: offered,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: ({ state }) => (asked !== undefined || stillOpen(state.data, watched) ? ASK_EVERY_MS : false),
  });
  const time = serverClock.now(useNow(stillOpen(answer, watched), 1_000));

  const watch = (id: string | undefined): void => {
    setWatched(id);
    keepSignIn("waiting", runner.id, runtime, id);
  };
  const hear = (end: string | undefined): void => {
    heard.current = end;
    keepSignIn("ended", runner.id, runtime, end);
  };

  const waiting = answer?.status === "waiting" ? answer.id : undefined;
  const code = codeIn(answer);
  useEffect(() => {
    if (waiting === undefined) return;
    // Also one whose code has expired before this page saw it: it may have gone through just before.
    watch(waiting);
    if (code !== undefined) setSeen(code);
    setAsked(undefined);
    setFailure(undefined);
    // The code of one sign-in stays the same; only when it expires is worked out anew after a reconnection.
  }, [waiting, code?.expiresAt, runner.id, runtime]);

  const end = endOf(answer);
  useEffect(() => {
    if (answer === null && heard.current === undefined) hear(NONE);
    if (answer == null || end === undefined || heard.current === end) return;
    const first = heard.current === undefined;
    hear(end);
    const own = answer.id === watched || answer.id === result?.id || (asked !== undefined && foundOut(asked, answer, 0) === "ended");
    // Its code is of no use any more, also to a server that restarts and has not heard of it.
    watch(undefined);
    setSeen(undefined);
    setAsked(undefined);
    setResult(own ? answer : undefined);
    onMoved(first && !own);
  }, [answer, end, asked, watched, result, onMoved]);

  useEffect(() => {
    if (asked === undefined || foundOut(asked, answer, Math.max(dataUpdatedAt, errorUpdatedAt)) !== "none") return;
    setAsked(undefined);
    setFailure(asked.failure);
  }, [asked, answer, dataUpdatedAt, errorUpdatedAt]);

  const known = signInNow({ answer, seen, watched, now: time });
  const starting = busy === "starting" || asked?.refused === false;
  const now: SignIn | undefined =
    known?.kind === "code" ? known : starting ? { kind: "starting" } : (known ?? (result === undefined ? undefined : { kind: "ended", login: result }));

  // The server has forgotten one that this tab saw wait. It goes on being asked for: the computer may say more of it.
  const forgotten = answer === null && known?.kind === "ended" ? watched : undefined;
  const told = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (forgotten === undefined || told.current === forgotten) return;
    told.current = forgotten;
    onMoved(false);
  }, [forgotten, onMoved]);

  const dismiss = (): void => {
    watch(undefined);
    setSeen(undefined);
    setResult(undefined);
    setAsked(undefined);
    setFailure(undefined);
  };

  /** Takes the server's answer to a request, over that of a read begun before it. */
  const take = async (login: RuntimeLoginDto | null): Promise<void> => {
    await queries.cancelQueries({ queryKey });
    queries.setQueryData(queryKey, login);
  };

  return {
    offered,
    now,
    underWay: now !== undefined && now.kind !== "ended",
    cancelling: busy === "cancelling",
    failure,
    time,
    async start() {
      const until = Date.now() + RUNTIME_LOGIN_TIMING.codeWaitMs;
      dismiss();
      setBusy("starting");
      try {
        const { login } = await api.startRuntimeLogin(runner.id, runtime);
        if (login === null) setFailure(`${runner.name} gave no code. Try again.`);
        else if (login.status === "failed" || login.status === "cancelled") {
          // It had no code to confirm, so the account is the one there was.
          hear(endOf(login));
          setResult(login);
        }
        await take(login);
      } catch (error) {
        const status = error instanceof ApiError ? error.status : undefined;
        const refused = status !== 0;
        if (refused) setFailure(messageOf(error));
        if (status === undefined || (refused && status < 500)) return;
        // It may have begun all the same, as when a phone put the page to sleep before the answer came, or the server
        // restarted. Until the computer has a code the server says that there is none.
        setAsked({ before: answer, until, failure: messageOf(error), refused });
        void refetch();
      } finally {
        setBusy(undefined);
      }
    },
    async cancel() {
      const id = now?.kind === "code" ? now.code.id : now?.kind === "expired" || now?.kind === "unread" ? now.id : undefined;
      if (id === undefined) return;
      setBusy("cancelling");
      setFailure(undefined);
      try {
        const { login } = await api.cancelRuntimeLogin(runner.id, runtime, id);
        await take(login);
      } catch (error) {
        setFailure(messageOf(error));
      } finally {
        setBusy(undefined);
      }
    },
    dismiss,
    async movedSince() {
      if (!offered) return false;
      const before = heard.current;
      const { login } = await api.runtimeLogin(runner.id, runtime);
      // A read made meanwhile may be newer than this answer, which therefore takes the place of none.
      const moved = [login, queries.getQueryData<RuntimeLoginDto | null>(queryKey)].some(
        (each) => each?.status === "waiting" || (endOf(each) ?? before) !== before,
      );
      if (moved) void refetch();
      return moved;
    },
    askAgain: () => void queries.invalidateQueries({ queryKey }),
  };
}
