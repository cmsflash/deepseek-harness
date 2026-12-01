# Agent Note: Configured sign-in token

Status: implemented

English | [中文](2026-11-27-configured-sign-in-token.zh.md)

## Problem

[Browser launch-token authentication](2026-08-24-browser-token-authentication.md) mints a new token at every process start. A Host that restarts often and is reached from phones through a reverse proxy then needs its current token copied somewhere each device can read after every restart. In practice that was a plain-text note, rewritten by an agent after each restart, plus the startup line in a log. A secret that changes this often cannot live in a password manager, so rotation made the token's storage weaker.

## Decision

A deployment may configure `signInTokenHash`, an scrypt hash of a token the operator chose. The Host holds only the hash: it derives a key from each submitted value and compares. The token therefore survives restarts, exists nowhere on the Host's disk, and is treated as a password; the sign-in page marks the field `current-password` so a password manager fills it.

The hash is a configuration value, not a credential record, because the operator supplies it and nothing in the Host writes it. A malformed value fails plugin load, since a silently ignored hash would fall back to launch-token sign-in from every authority.

The launch token stays, because supervisors on the same machine read the startup line to obtain a session and nobody is present to type a password. Beside a configured token it is accepted only when the listener binds loopback, the request's `Host` is loopback, and the request carries no forwarding header. The forwarding-header test is the one that separates a local process from a local reverse proxy: both connect from loopback, and `tailscale serve` was observed on 2026-11-27 to route a request whose `Host` named `127.0.0.1` while replacing the client's `X-Forwarded-For` with its own and dropping `Forwarded`. Without a configured token nothing changes.

## Alternatives considered

**Persist the generated launch token.** It removes rotation but keeps the token on the Host's disk and in every startup log.

**A second stored secret for local supervisors.** It would add a file to protect. The launch token already reaches them through the startup line, and the cookie-signing secret already lets anyone who reads the Host's home act as the operator.

**A POST sign-in form.** It keeps the token out of the request URL, but the index exchange answers synchronously before reading a body, and the mount-proxy and home-screen sign-in paths depend on the `GET` exchange. The redirect away from the tokenized URL is kept instead.

## Verification

`sign-in-token.host.spec.ts` covers the hash format and the direct-loopback test; `browser-auth.host.spec.ts` and `node-half.host.spec.ts` cover both tokens at the root exchange and `/connect` on loopback-bound and exposed listeners.

## Consequences

Rotating the token means replacing the hash and restarting; signed-in browsers keep their cookies. Each wrong submission costs one synchronous scrypt derivation, and no attempt limit exists, so a short token chosen by hand is weaker than a generated one. A launch token read from a log is useless from another device but still signs in a process on the Host's machine.
