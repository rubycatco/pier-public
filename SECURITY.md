# Security Policy

Pier handles private conversations, agent memory and the tokens that let agents act on your computers. We want to hear about anything that weakens the isolation between people, agents, conversations, servers or machines.

## Reporting a vulnerability

Please report security issues privately through GitHub's **private vulnerability reporting** on this repository (Security tab → Report a vulnerability).

Do not open public issues, pull requests or discussions for security problems, and do not disclose them elsewhere before we have had a chance to respond.

A useful report includes:

- the affected component (server, web page, CLI, daemon or runner package) and the release or snapshot,
- steps to reproduce, ideally against a local Docker Compose installation with synthetic data,
- the impact you believe it has: what an attacker in which position can do,
- any proof-of-concept code or requests.

## What to expect

- We acknowledge reports within 5 business days.
- We aim to confirm or decline the finding, and share a remediation plan, within 15 business days of acknowledgement.
- Fixes ship in the next release snapshot. We credit reporters in the release notes unless you prefer otherwise.

## Scope

In scope: the code in this repository, run as shipped (Docker Compose, or the server and daemon from a source checkout).

Out of scope:

- findings that need a compromised device, or the same operating-system user as the daemon: agents run as that user, with its logins, by design,
- misconfigured installations that deviate from the shipped configuration, such as a server exposed without HTTPS,
- denial-of-service or volumetric attacks,
- reports from automated scanners without a demonstrated impact.

## Supported versions

Only the latest release snapshot is supported.
