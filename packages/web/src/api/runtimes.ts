/** What the page asks of the runtimes on a computer: their usage, limit resets and sign-ins. */

import {
  LIMIT_RESET_SERVER_WAIT_MS,
  RUNTIME_LOGIN_TIMING,
  RUNTIME_USAGE_TIMING,
  type LimitResetBody,
  type LimitResetResponse,
  type RuntimeLoginResponse,
  type RuntimeUsageResponse,
} from "@pier/shared/protocol";

export interface RuntimesApi {
  /**
   * A runtime's account usage on a computer; `refresh` reads it again unless the last read is very recent. `account`
   * names one of its other Claude accounts.
   */
  runtimeUsage(runnerId: string, runtime: string, refresh: boolean, account?: string): Promise<RuntimeUsageResponse>;
  spendLimitReset(runnerId: string, runtime: string, body: LimitResetBody): Promise<LimitResetResponse>;
  /** The sign-in by a code that waits there, or the last that ended (protocol/runtimeLogins.ts). */
  runtimeLogin(runnerId: string, runtime: string): Promise<RuntimeLoginResponse>;
  /** Starts one, or joins the one that waits, and answers once there is a code or a reason why not. */
  startRuntimeLogin(runnerId: string, runtime: string): Promise<RuntimeLoginResponse>;
  /** Cancels that one, and answers with how it stands then: it may have gone through first. */
  cancelRuntimeLogin(runnerId: string, runtime: string, loginId: string): Promise<RuntimeLoginResponse>;
}

type Call = <T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, options?: { readonly serverWaitMs?: number }) => Promise<T>;

const at = (runnerId: string, what: string, runtime: string): string =>
  `/api/runners/${encodeURIComponent(runnerId)}/${what}/${encodeURIComponent(runtime)}`;

export function runtimesApi(call: Call): RuntimesApi {
  return {
    runtimeUsage: (runnerId, runtime, refresh, account) => {
      const query = new URLSearchParams({ ...(refresh ? { refresh: "true" } : {}), ...(account === undefined ? {} : { account }) }).toString();
      return call("GET", `${at(runnerId, "runtime-usage", runtime)}${query === "" ? "" : `?${query}`}`, undefined, RUNTIME_USAGE_TIMING);
    },
    spendLimitReset: (runnerId, runtime, body) =>
      call("POST", `${at(runnerId, "runtime-usage", runtime)}/limit-reset`, body, { serverWaitMs: LIMIT_RESET_SERVER_WAIT_MS }),
    runtimeLogin: (runnerId, runtime) => call("GET", at(runnerId, "runtime-logins", runtime)),
    startRuntimeLogin: (runnerId, runtime) =>
      call("POST", at(runnerId, "runtime-logins", runtime), undefined, { serverWaitMs: RUNTIME_LOGIN_TIMING.codeWaitMs }),
    cancelRuntimeLogin: (runnerId, runtime, loginId) =>
      call("DELETE", `${at(runnerId, "runtime-logins", runtime)}/${encodeURIComponent(loginId)}`, undefined, {
        serverWaitMs: RUNTIME_LOGIN_TIMING.cancelWaitMs,
      }),
  };
}
