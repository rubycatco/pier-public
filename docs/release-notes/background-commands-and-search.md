## Changed

- The server runs one `pier search` at a time, and each has 10 seconds, so that a search no longer makes the rest of Pier wait.
- An agent that wants to merge a pull request asks for your approval. `pier task block` refuses a question that offers "merged" as an answer.

## New

- `pier bg <name> --wake "what to do then" -- <command>` wakes the agent that started a background command once it ends, with its exit code and the path of its log.
