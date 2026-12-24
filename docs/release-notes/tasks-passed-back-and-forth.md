## Fixed

- Two agents that keep giving each other the same Task now stop at the limit on hops, and the one that gave it last is
  told. Before, they could go on until someone noticed.
- An agent that is named in a Task while the Task waits for its answer is still woken for that message when the
  question is withdrawn or asked of someone else. Before, the message was dropped with the question.
