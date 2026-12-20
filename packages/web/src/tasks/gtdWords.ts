/**
 * GTD's names for the Board's lists (T-1236), shown small beside each heading for a reader who knows GTD. Nothing is
 * renamed: Pier splits GTD's Waiting for by what the agents are doing, so three of its lists share that name.
 */
export const GTD_NAME: Readonly<Partial<Record<string, string>>> = {
  requests: "Next actions",
  nobody: "No next action",
  running: "Waiting for",
  waiting: "Waiting for",
  upcoming: "Tickler",
  todo: "Waiting for",
  backlog: "Someday/Maybe",
  closed: "Done",
};
