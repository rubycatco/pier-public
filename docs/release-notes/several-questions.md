## Before you upgrade

- Versions up to 0.31.0 know only one question for each Task. If you go back to one of them while a Task asks several things, it loses all but one: have them answered first.

## New

- A Task can ask several people and agents at once, each with a card and buttons of its own. An answer to one leaves the others open and wakes the agent that has the Task; the last answer puts the Task back in progress.
- `pier task block T-5 --also` asks the same person something more beside what is already open, such as the approval of a second pull request. `pier task block T-5:12` replaces question 12 alone.

## Changed

- The badge, the page title and the notifications count each question and request that waits for you, no longer each Task. A card with several questions counts as one.
- `pier task block` for someone else no longer withdraws the question that is open. Asking the same one again still replaces it, and the receipt says which question that was.
- What a Task's pull request does, such as its checks finishing, wakes the agent also while the Task waits for someone. Before, some of it was held until the Task went on.
- A waiting Task that is handed to another agent wakes that agent at once. Its open questions stay, except those to the new agent, and its open requests for approval end: the new agent asks for its own.
