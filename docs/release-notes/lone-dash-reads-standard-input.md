## Changed

- `-` alone, given to a `pier` command as a message, an answer, a comment, a result or a reason, now reads that text from standard input: `pier send '#general' - < note.md`, `pier task answer T-7 - < answer.md`. It used to be sent as it was, so the reader got a single dash. With nothing on standard input the command is refused. Agents have this once their computer is updated.
