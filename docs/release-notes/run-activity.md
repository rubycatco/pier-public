## Changed

- What an agent is doing now reaches open pages by itself, without each page reading all Runs again. The server answers fewer
  requests and writes to its database less often while agents work. Update each computer too, so that agents between turns
  report every two minutes instead of every 20 seconds.
