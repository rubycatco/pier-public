import type { Dialog } from "@base-ui/react/dialog";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useState } from "react";

import {
  MAX_AVATAR_SEED_LENGTH,
  effectiveAvatarSeed,
  generateHumanPixelAvatar,
  isValidAvatarSeed,
  type MeResponse,
} from "@pier/shared/protocol";

import { saveSessionActor } from "../session.ts";
import { ALERT, Avatar, FIELD, Icon, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { ModalDialog } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

export const AVATAR_PICKER_OPTION_COUNT = 8;

const HARBOUR_WORDS = [
  "anchor",
  "beacon",
  "berth",
  "breeze",
  "buoy",
  "capstan",
  "chart",
  "cleat",
  "compass",
  "cove",
  "dory",
  "drift",
  "ferry",
  "gale",
  "harbour",
  "helm",
  "jetty",
  "keel",
  "knot",
  "lantern",
  "marina",
  "mooring",
  "oar",
  "pier",
  "pilot",
  "reef",
  "rigging",
  "sail",
  "sextant",
  "shoal",
  "skiff",
  "sound",
  "spar",
  "stern",
  "swell",
  "tide",
  "wake",
  "wharf",
] as const;

const HEX_CHARS = "0123456789abcdef";

function randomUint32(random: () => number): number {
  return Math.floor(random() * 0x1_0000_0000) >>> 0;
}

function defaultRandom(): number {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] ?? 0) / 0x1_0000_0000;
  }
  return Math.random();
}

function makeCandidateSeed(random: () => number): string {
  const word = HARBOUR_WORDS[randomUint32(random) % HARBOUR_WORDS.length] ?? "pier";
  let suffix = "";
  let value = randomUint32(random);
  for (let i = 0; i < 4; i += 1) {
    suffix += HEX_CHARS[value & 0xf] ?? "0";
    value >>>= 4;
  }
  return `${word}-${suffix}`;
}

/**
 * Generates `count` short random seeds whose rendered H-1a portraits span distinct
 * palettes and hair/headwear silhouettes whenever possible.
 */
export function generateRandomAvatarSeeds(
  count = AVATAR_PICKER_OPTION_COUNT,
  avoid: ReadonlySet<string> = new Set(),
  random: () => number = defaultRandom,
): string[] {
  const picked: string[] = [];
  const seenSeeds = new Set<string>(avoid);
  const usedPalettes = new Set<string>();
  const usedHair = new Set<string>();
  const usedPairs = new Set<string>();

  for (let attempt = 0; attempt < count * 20 && picked.length < count; attempt += 1) {
    const candidate = makeCandidateSeed(random);
    if (seenSeeds.has(candidate)) continue;
    const preview = generateHumanPixelAvatar(candidate);
    const pair = `${preview.palette}:${preview.hair}`;

    // Early attempts prioritize distinct palettes AND hairstyles; later attempts relax gracefully.
    if (attempt < count * 8 && (usedPalettes.has(preview.palette) || usedHair.has(preview.hair))) {
      continue;
    }
    if (attempt < count * 14 && usedPairs.has(pair)) {
      continue;
    }
    seenSeeds.add(candidate);
    usedPalettes.add(preview.palette);
    usedHair.add(preview.hair);
    usedPairs.add(pair);
    picked.push(candidate);
  }

  while (picked.length < count) {
    const candidate = makeCandidateSeed(random);
    if (seenSeeds.has(candidate)) continue;
    seenSeeds.add(candidate);
    picked.push(candidate);
  }
  return picked;
}

export type SeedValidation =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly message: string };

/** Validates a user's avatar seed text input; blank input maps to `null` (default to `@handle`). */
export function validateAvatarSeedInput(raw: string): SeedValidation {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (trimmed.length > MAX_AVATAR_SEED_LENGTH) {
    return { ok: false, message: `Keep the seed at ${MAX_AVATAR_SEED_LENGTH} characters or fewer.` };
  }
  if (!isValidAvatarSeed(trimmed)) {
    return { ok: false, message: "Use a single line without control characters." };
  }
  return { ok: true, value: trimmed };
}

export function AvatarPickerDialog({
  open,
  onClose,
  finalFocus,
}: {
  readonly open: boolean;
  onClose(): void;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
}) {
  const { api, me, canSend, offline } = useSession();
  const queries = useQueryClient();
  const savedSeed = me.avatar_seed ?? null;

  const [inputValue, setInputValue] = useState(savedSeed ?? "");
  const [options, setOptions] = useState<string[]>(() =>
    generateRandomAvatarSeeds(AVATAR_PICKER_OPTION_COUNT, new Set([me.handle, ...(savedSeed !== null ? [savedSeed] : [])])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setInputValue(savedSeed ?? "");
    setError(null);
    setOptions(
      generateRandomAvatarSeeds(
        AVATAR_PICKER_OPTION_COUNT,
        new Set([me.handle, ...(savedSeed !== null ? [savedSeed] : [])]),
      ),
    );
  }, [open, me.handle, savedSeed]);

  const validation = useMemo(() => validateAvatarSeedInput(inputValue), [inputValue]);
  const previewSeed = validation.ok
    ? effectiveAvatarSeed(me.handle, validation.value)
    : effectiveAvatarSeed(me.handle, savedSeed);
  const preview = useMemo(() => generateHumanPixelAvatar(previewSeed), [previewSeed]);

  const isDirty = validation.ok && validation.value !== savedSeed;
  const isDefault = validation.ok && validation.value === null;
  const saveDisabled = !isDirty || !validation.ok || saving || !canSend || offline;

  function shuffleOptions() {
    const avoid = new Set<string>([me.handle, ...options]);
    if (savedSeed !== null) avoid.add(savedSeed);
    if (validation.ok && validation.value !== null) avoid.add(validation.value);
    setOptions(generateRandomAvatarSeeds(AVATAR_PICKER_OPTION_COUNT, avoid));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!validation.ok || saveDisabled) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateMe({ avatar_seed: validation.value });
      queries.setQueryData<MeResponse>(["me"], updated);
      saveSessionActor(updated.actor);
      void Promise.all([
        queries.invalidateQueries({ queryKey: ["actors"] }),
        queries.invalidateQueries({ queryKey: ["manage", "members"] }),
      ]);
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalDialog
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      finalFocus={finalFocus}
      title="Your avatar"
      subtitle={`Deterministic pixel portrait for @${me.handle}.`}
    >
      <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col">
        {/* Live crisp integer-scaled preview */}
        <div className="flex flex-wrap items-center gap-4 border-b border-ink-200 bg-ink-50/70 px-4 py-4 dark:border-ink-700/80 dark:bg-ink-900/50">
          <div className="flex items-end gap-2.5">
            <Avatar handle={me.handle} agent={false} size="large" seed={previewSeed} />
            <div className="flex flex-col items-center gap-1.5">
              <Avatar handle={me.handle} agent={false} size="normal" seed={previewSeed} />
              <Avatar handle={me.handle} agent={false} size="small" seed={previewSeed} />
            </div>
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <p className="truncate text-sm font-semibold text-ink-900 dark:text-ink-50">@{me.handle}</p>
            <p className="font-mono text-[11px] text-ink-500 dark:text-ink-400">
              {preview.palette} · {preview.hair} · {preview.outfit}
              {preview.expression !== "normal" ? ` · ${preview.expression}` : ""}
            </p>
            <p className="truncate text-xs text-ink-500 dark:text-ink-400">
              {isDefault ? (
                <span>Using default seed (@{me.handle})</span>
              ) : (
                <span>
                  Seed <code className="rounded bg-ink-200/70 px-1 py-0.5 font-mono text-[11px] text-ink-800 dark:bg-ink-800 dark:text-ink-200">{previewSeed}</code>
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="space-y-4 px-4 py-4">
          {/* Shuffled choices */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
                Pick a look
              </span>
              <button
                type="button"
                className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
                disabled={saving}
                onClick={shuffleOptions}
              >
                <Icon name="shuffle" className="size-3.5" />
                Shuffle
              </button>
            </div>
            <div className="grid grid-cols-4 gap-2">
              {options.map((seedOption) => {
                const selected = validation.ok && validation.value === seedOption;
                return (
                  <button
                    key={seedOption}
                    type="button"
                    aria-pressed={selected}
                    aria-label={`Use avatar seed ${seedOption}`}
                    title={seedOption}
                    disabled={saving}
                    onClick={() => {
                      setInputValue(seedOption);
                      setError(null);
                    }}
                    className={`flex items-center justify-center rounded-lg border p-2 transition-colors ${
                      selected
                        ? "border-signal-500 bg-signal-50/70 ring-2 ring-signal-500/40 dark:border-signal-400 dark:bg-signal-950/40"
                        : "border-ink-200 bg-white hover:border-ink-300 hover:bg-ink-50 dark:border-ink-700 dark:bg-ink-900/50 dark:hover:border-ink-600 dark:hover:bg-ink-800"
                    }`}
                  >
                    <Avatar handle={me.handle} agent={false} size="medium" seed={seedOption} />
                  </button>
                );
              })}
            </div>
          </div>

          {/* Custom seed input */}
          <div className="space-y-1.5">
            <label htmlFor="avatar-seed-input" className="block text-xs font-medium text-ink-700 dark:text-ink-300">
              Custom seed
            </label>
            <input
              id="avatar-seed-input"
              type="text"
              value={inputValue}
              maxLength={MAX_AVATAR_SEED_LENGTH}
              disabled={saving}
              placeholder={me.handle}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setInputValue(event.target.value);
                setError(null);
              }}
              className={`${FIELD} w-full font-mono`}
            />
            <p className="text-xs text-ink-500 dark:text-ink-400">
              Type any word or phrase, or leave blank to use @{me.handle}.
            </p>
            {!validation.ok && (
              <p role="alert" className={ALERT}>
                {validation.message}
              </p>
            )}
            {error !== null && (
              <p role="alert" className={ALERT}>
                {error}
              </p>
            )}
          </div>
        </div>

        {/* Footer */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-200 px-4 py-3 dark:border-ink-700/80">
          <button
            type="button"
            className={QUIET_BUTTON}
            disabled={isDefault || saving}
            onClick={() => {
              setInputValue("");
              setError(null);
            }}
          >
            Reset to default
          </button>
          <div className="flex items-center gap-2">
            <button type="button" className={OUTLINE_BUTTON} disabled={saving} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={PRIMARY_BUTTON} disabled={saveDisabled}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </footer>
      </form>
    </ModalDialog>
  );
}
