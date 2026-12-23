/**
 * What is done to one Task's worktrees happens one thing at a time, in the order it was asked for; different Tasks do
 * not wait for each other. The daemon and each Run's process keep an order of their own: the daemon's holds a Run's
 * start and stop and the settling of a worktree, a process's the worktrees its Run asks for, several at once included.
 */
export function taskOrder(): <T>(taskRef: string, work: () => Promise<T>) => Promise<T> {
  const workByTask = new Map<string, Promise<unknown>>();
  return <T>(taskRef: string, work: () => Promise<T>): Promise<T> => {
    const done = (workByTask.get(taskRef) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => undefined);
    workByTask.set(taskRef, settled);
    void settled.then(() => {
      if (workByTask.get(taskRef) === settled) workByTask.delete(taskRef);
    });
    return done;
  };
}
