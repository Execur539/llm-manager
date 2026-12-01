# Security policy

## Reporting a vulnerability

Please report security problems privately, using GitHub's private vulnerability reporting:
go to the [Security tab](https://github.com/Execur539/llm-manager/security) of this repository and
choose **Report a vulnerability**. Please do not open a public issue for something exploitable.

Include what you found, the app version (Settings, or the release tag), the steps to reproduce it,
and what an attacker could do with it. This is a single-maintainer project, so responses are
best-effort; I will acknowledge a report as soon as I can and tell you what I decide.

## What is in scope

The parts of the app that face an untrusted party:

- The remote access layer: authentication, sessions, rate limiting, the web server, and the
  tunnel / DDNS / certificate handling, including the port 80 listener that answers Let's Encrypt
  challenge requests while a certificate is being issued.
- The local API server (OpenAI and Anthropic endpoints). It is meant to be reachable beyond loopback
  only while remote access over your own domain is running and an API key is set. Reaching it beyond
  loopback without those conditions, reaching it without the key once it is exposed, or reaching it
  from a web page on another site when no key is set are all vulnerabilities.
- The agent's permission system: ways to make a write or command run without the approval prompt,
  to get around the hard-block list, or to act on a target other than the one shown in the prompt.
- Handling of secrets (`secrets.json`, API keys, tokens) and of files the app downloads or opens.

How the app is meant to behave is described under "Security posture" in the [README](README.md).

## Supported versions

Only the latest release receives fixes.

## Not a vulnerability

The agent runs with your user permissions by design, and you can approve its actions. Builds are
unsigned, so SmartScreen warns on first run. Neither is a vulnerability on its own.
