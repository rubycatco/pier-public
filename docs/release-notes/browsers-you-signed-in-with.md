## Changed

- A browser you have signed in with before now has its own count of wrong passwords and codes, so sign-in attempts made elsewhere no longer keep you from signing in there with your password. The server knows the browser by a cookie that lasts 180 days, and until you set a password, change your email address, or turn two-factor sign-in on or off. Everywhere else the limits are as they were, and your API token still gets past the password's.
- Turning two-factor sign-in on or off also ends the links emailed to you before, to verify an address or to set a new password.
- The daemon keeps what it records of each session's channel guide and of Pier's versions (`guides/` and `releases/` in `~/.pier`) readable by its own user only, and closes the directories earlier versions made. `~/.pier` itself is made that way on a new computer and stays as it is where it exists.
