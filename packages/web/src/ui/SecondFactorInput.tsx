import { useState } from "react";

/** Where a person types the code of two-factor sign-in: from the app by default, a recovery code on request. */
export function SecondFactorInput({ id, value, onChange, className, compact = false }: {
  readonly id: string;
  readonly value: string;
  onChange(value: string): void;
  readonly className: string;
  readonly compact?: boolean;
}) {
  const [recovery, setRecovery] = useState(false);
  return (
    <>
      <input
        id={id}
        autoComplete="one-time-code"
        autoFocus
        spellCheck={false}
        autoCapitalize={recovery ? "characters" : "off"}
        inputMode={recovery ? "text" : "numeric"}
        maxLength={64}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={recovery ? "XXXX-XXXX-XXXX-XXXX" : "123456"}
        aria-describedby={`${id}-hint`}
        className={`${className} font-mono tracking-wider`}
      />
      <span id={`${id}-hint`} className={compact ? "sr-only" : "mt-1.5 block text-[13px] leading-5 text-ink-600 dark:text-ink-300"}>
        {recovery ? "One of the recovery codes you saved. Each works once." : "The six digits your authenticator app shows for Pier."}
      </span>
      <button
        type="button"
        className={compact
          ? "font-medium underline underline-offset-2"
          : "mt-1 text-[13px] font-medium text-ink-600 underline underline-offset-2 hover:text-ink-900 dark:text-ink-300 dark:hover:text-white"}
        onClick={() => { setRecovery(!recovery); onChange(""); }}
      >
        {recovery ? "Use the authenticator app" : "Use a recovery code"}
      </button>
    </>
  );
}
