## Changed

- The server waits at most 60 seconds for its database: for one statement, for a transaction that does nothing in
  between, and for a free connection. What takes longer fails with an error, instead of holding up everything else.
  Migrations have no such limit.
