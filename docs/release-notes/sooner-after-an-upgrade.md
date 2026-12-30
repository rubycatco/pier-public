## Fixed

- A computer that keeps thousands of transcripts takes work again sooner after an upgrade or a restart: its daemon no longer looks through all of them before it connects, which could take half a minute or more. `daemon.log` now says how long each step of the start took.
