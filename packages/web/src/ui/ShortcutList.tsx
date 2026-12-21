import { Fragment } from "react";
import { SHORTCUT_SECTIONS } from "../shortcutHelp.ts";
import { GROUP_LABEL } from "./bits.tsx";
import { Keycap } from "./KeyboardShortcuts.tsx";

const MODIFIER_KEYS = new Set(["Shift", "⌘", "Ctrl", "Alt", "⌥"]);

export function ShortcutList() {
  return (
    <div className="divide-y divide-ink-100 dark:divide-ink-700/60">
      {SHORTCUT_SECTIONS.map((section) => (
        <section key={section.title} className="px-4 py-2.5">
          <h3 className={GROUP_LABEL}>
            {section.title}
          </h3>
          <dl className="mt-1.5 space-y-2 text-sm">
            {section.items.map((item) => {
              const keySignature = item.keys.map((group) => group.join("+")).join("/");
              return (
                <div
                  key={`${section.title}:${keySignature}`}
                  className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
                >
                  <dt className="flex shrink-0 flex-wrap items-center gap-1">
                    {item.keys.map((group, groupIndex) => {
                      const isChord = group.length > 1 && MODIFIER_KEYS.has(group[0] ?? "");
                      return (
                        <Fragment key={group.join("+")}>
                          {groupIndex > 0 && (
                            <span className="px-0.5 text-xs text-ink-400 dark:text-ink-500">or</span>
                          )}
                          <span className="inline-flex flex-wrap items-center gap-0.5">
                            {group.map((key, keyIndex) => (
                              <Fragment key={key}>
                                {keyIndex > 0 && isChord && (
                                  <span className="text-[11px] text-ink-400 dark:text-ink-500">+</span>
                                )}
                                <Keycap>{key}</Keycap>
                              </Fragment>
                            ))}
                          </span>
                        </Fragment>
                      );
                    })}
                  </dt>
                  <dd className="min-w-0 flex-1 text-xs leading-relaxed break-words text-ink-700 sm:text-right dark:text-ink-300">
                    {item.description}
                  </dd>
                </div>
              );
            })}
          </dl>
        </section>
      ))}
    </div>
  );
}
