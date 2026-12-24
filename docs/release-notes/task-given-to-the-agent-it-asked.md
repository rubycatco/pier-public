## Fixed

- An agent that is given a Task while the Task waits for its answer, or after the question was withdrawn, is now woken
  for what was said there meanwhile. Before, a message that no agent had received yet, such as "Do not publish yet",
  could go unheard.
- An agent that is given a Task is no longer woken by what it wrote there itself.
