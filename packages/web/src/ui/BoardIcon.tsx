import {
  ChartPie,
  Circle,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Clock3,
  Contrast,
  GitPullRequest,
  List,
  MessageCircleMore,
  Minus,
  User,
} from "lucide-react";

/** Board marks, Lucide like the rest of the app. They belong to the lazy Board chunk. */
const icons = {
  requests: MessageCircleMore,
  running: ChartPie,
  waiting: CirclePause,
  upcoming: Clock3,
  nobody: CircleAlert,
  in_progress: Contrast,
  backlog: List,
  todo: Circle,
  closed: CircleCheck,
  fold: Minus,
  person: User,
  pr: GitPullRequest,
};

export function BoardIcon({ name, className = "size-3.5" }: { readonly name: keyof typeof icons; readonly className?: string }) {
  const Mark = icons[name];
  return <Mark aria-hidden="true" className={`shrink-0 ${className}`} />;
}
