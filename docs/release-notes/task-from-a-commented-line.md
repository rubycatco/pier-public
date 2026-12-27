## Fixed

- When an agent makes a Task from a line of a Doc (`pier task create --from-doc D-12 --quote "..."`) and that line has comments it has not seen, the command now shows them, and goes through when it is run again. It used to say only that there were comments, and refused until the agent had read them elsewhere. Update each computer's daemon to get it.
