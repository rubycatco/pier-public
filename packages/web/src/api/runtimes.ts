/** What the page asks of the runtimes on a computer: their usage, the accounts they may be on, and signing one in. */

import {
  LIMIT_RESET_SERVER_WAIT_MS,
  RUNTIME_ACCOUNT_TIMING,
  RUNTIME_LOGIN_TIMING,
  type LimitResetBody,
  type LimitResetResponse,
  type RuntimeAccountsResponse,
  type RuntimeLoginResponse,
  type RuntimeUsageResponse,
} from "@pier/shared/protocol";

export interface RuntimesApi {
  /** A runtime's account usage on a computer; `refresh` reads it again unless the last read is very recent. */
  runtimeUsage(runnerId: string, runtime: string, refresh: boolean): Promise<RuntimeUsageResponse>;
  spendLimitReset(runnerId: string, runtime: string, body: LimitResetBody): Promise<LimitResetResponse>;
  runtimeAccounts(runnerId: string, runtime: string): Promise<RuntimeAccountsResponse>;
  switchRuntimeAccount(runnerId: string, runtime: string, account: string): Promise<RuntimeAccountsResponse>;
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
    runtimeUsage: (runnerId, runtime, refresh) => call("GET", `${at(runnerId, "runtime-usage", runtime)}${refresh ? "?refresh=true" : ""}`),
    spendLimitReset: (runnerId, runtime, body) =>
      call("POST", `${at(runnerId, "runtime-usage", runtime)}/limit-reset`, body, { serverWaitMs: LIMIT_RESET_SERVER_WAIT_MS }),
    runtimeAccounts: (runnerId, runtime) => call("GET", at(runnerId, "runtime-accounts", runtime), undefined, RUNTIME_ACCOUNT_TIMING),
    switchRuntimeAccount: (runnerId, runtime, account) =>
      call("POST", `${at(runnerId, "runtime-accounts", runtime)}/switch`, { account }, RUNTIME_ACCOUNT_TIMING),
    runtimeLogin: (runnerId, runtime) => call("GET", at(runnerId, "runtime-logins", runtime)),
    startRuntimeLogin: (runnerId, runtime) =>
      call("POST", at(runnerId, "runtime-logins", runtime), undefined, { serverWaitMs: RUNTIME_LOGIN_TIMING.codeWaitMs }),
    cancelRuntimeLogin: (runnerId, runtime, loginId) =>
      call("DELETE", `${at(runnerId, "runtime-logins", runtime)}/${encodeURIComponent(loginId)}`, undefined, {
        serverWaitMs: RUNTIME_LOGIN_TIMING.cancelWaitMs,
      }),
  };
}
