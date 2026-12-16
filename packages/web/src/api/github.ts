/**
 * The GitHub App's webhook as the owner sees it on the Manage page (server: http/githubRoutes.ts, T-887). Making or
 * removing the secret takes the page's own sign-in: an API token cannot.
 */

import { SESSION_KEY_HEADER, type ApiErrorResponse, type GithubSecretResponse, type GithubSetupResponse } from "@pier/shared/protocol";

import { loadSessionKey } from "../session.ts";
import { ApiError } from "./client.ts";

async function ask<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<T> {
  const key = loadSessionKey();
  let response: Response;
  try {
    response = await fetch(path, { method, cache: "no-store", headers: key === undefined ? {} : { [SESSION_KEY_HEADER]: key } });
  } catch {
    throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
  }
  const answer = (await response.json().catch(() => undefined)) as (T & Partial<ApiErrorResponse>) | undefined;
  if (!response.ok || answer === undefined) {
    throw new ApiError(response.status, answer?.error?.code ?? "INTERNAL", answer?.error?.message ?? `The server answered with HTTP ${response.status}.`, answer);
  }
  return answer;
}

export const githubSetup = (): Promise<GithubSetupResponse> => ask("GET", "/api/github");
export const makeGithubSecret = (): Promise<GithubSecretResponse> => ask("POST", "/api/github/secret");
export const removeGithubSecret = (): Promise<GithubSetupResponse> => ask("DELETE", "/api/github/secret");
