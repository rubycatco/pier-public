export interface ShortcutItem {
  /** Keycap groups; alternatives are separated by `"/"`, chords by `"+"` in display rendering. */
  readonly keys: readonly (readonly string[])[];
  readonly description: string;
}

export interface ShortcutSection {
  readonly title: string;
  readonly items: readonly ShortcutItem[];
}

export const SHORTCUT_SECTIONS: readonly ShortcutSection[] = [
  {
    title: "Everywhere",
    items: [
      {
        keys: [["Esc"]],
        description:
          "Close the topmost menu, preview, Task form, or right sidebar, one layer at a time, without losing unsent drafts.",
      },
      {
        keys: [["⌘", "K"], ["Ctrl", "K"]],
        description:
          "Open the command palette: jump to a channel, person, Task, Doc, or page, or run an action. Works in text fields too.",
      },
      {
        keys: [["C"]],
        description: "Start a new Task without leaving the page; on a channel, the Task is homed there.",
      },
      {
        keys: [["U"]],
        description: "Return to the parent list or channel from a Doc, thread, or standalone Task.",
      },
      {
        keys: [["/"]],
        description: "Search messages and Docs.",
      },
      {
        keys: [["?"]],
        description: "Show or hide this keyboard shortcuts reference when focus is outside a text field.",
      },
    ],
  },
  {
    title: "Go to",
    items: [
      { keys: [["G", "T"]], description: "Threads (press G, then T)." },
      { keys: [["G", "Q"]], description: "Decisions on the Board, across all work." },
      { keys: [["G", "B"]], description: "Board." },
      { keys: [["G", "D"]], description: "Docs." },
      { keys: [["G", "S"]], description: "Saved." },
      { keys: [["G", "R"]], description: "Runs." },
      { keys: [["G", "A"]], description: "Activity." },
    ],
  },
  {
    title: "Command palette",
    items: [
      { keys: [["↑", "↓"]], description: "Move through the results." },
      { keys: [["Enter"]], description: "Open the chosen result or run the chosen action." },
    ],
  },
  {
    title: "Messages & Task replies",
    items: [
      {
        keys: [["Enter"]],
        description:
          "Send a message, or submit a Task answer, approval, or decline (on touch screens, Return starts a new line).",
      },
      {
        keys: [["Shift", "Enter"]],
        description: "Start a new line without sending.",
      },
      {
        keys: [["⌘", "Enter"], ["Ctrl", "Enter"]],
        description: "Send from an external keyboard, or send a side question to a live Run.",
      },
      {
        keys: [["@"]],
        description: "Open mention suggestions, then use ↑ ↓ and Enter or Tab to pick (Esc dismisses).",
      },
    ],
  },
  {
    title: "Sidebar",
    items: [
      {
        keys: [["⌥", "↑"], ["⌥", "↓"]],
        description:
          "Open the previous or next row of the sidebar, in the order it shows them (Alt+↑ / Alt+↓ outside macOS), when focus is outside a text field.",
      },
      {
        keys: [["⌥", "Shift", "↑"], ["⌥", "Shift", "↓"]],
        description: "Open the previous or next sidebar row with something unread.",
      },
      {
        keys: [
          ["⌘", "Shift", "↑"],
          ["Ctrl", "Shift", "↑"],
        ],
        description: "Move the focused row up within Pinned, Channels, or Direct messages (or drag it).",
      },
      {
        keys: [
          ["⌘", "Shift", "↓"],
          ["Ctrl", "Shift", "↓"],
        ],
        description: "Move the focused row down within its section.",
      },
    ],
  },
  {
    title: "Threads & Activity",
    items: [
      {
        keys: [["↑", "↓"], ["J", "K"]],
        description: "Move between visible rows. An open thread follows the selection.",
      },
      {
        keys: [["Enter"]],
        description: "Open the focused thread, Doc, or right-hand Task sidebar.",
      },
    ],
  },
  {
    title: "Board",
    items: [
      {
        keys: [["↑", "↓", "←", "→"], ["H", "J", "K", "L"]],
        description:
          "Move between Tasks or, in Decisions, between requests. An open Task sidebar follows the selection.",
      },
      {
        keys: [["Enter"]],
        description: "Open a pending request in Decisions or another Task in the sidebar.",
      },
    ],
  },
  {
    title: "Docs",
    items: [
      {
        keys: [["↑", "↓"], ["J", "K"]],
        description: "Move focus up and down across visible Doc rows.",
      },
      {
        keys: [["Enter"]],
        description: "Open the focused Doc.",
      },
      {
        keys: [["⌘", "Enter"], ["Ctrl", "Enter"]],
        description: "Post or save a draft Doc comment or reply.",
      },
      {
        keys: [["⌘", "S"], ["Ctrl", "S"]],
        description: "Save the Doc. Use the button to publish draft comments or confirm a choice.",
      },
      {
        keys: [["Tab"], ["Shift", "Tab"]],
        description: "Indent or outdent a list item and its children.",
      },
      {
        keys: [["Alt", "↑"], ["Alt", "↓"]],
        description: "Move a block up or down.",
      },
      {
        keys: [["@"], ["#"], ["D-"], ["T-"]],
        description: "Find a person, channel, Doc or Task. Accept a suggestion with Enter or Tab.",
      },
    ],
  },
  {
    title: "Runs",
    items: [
      {
        keys: [["↑", "↓"], ["J", "K"]],
        description: "Move focus up and down across visible Run rows.",
      },
      {
        keys: [["Enter"]],
        description: "Show or hide details for the focused Run row.",
      },
    ],
  },
  {
    title: "Image preview",
    items: [
      {
        keys: [["←", "→"]],
        description: "View the previous or next image in the same message or Doc.",
      },
    ],
  },
];
