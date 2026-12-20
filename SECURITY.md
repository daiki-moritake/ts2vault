# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for a security vulnerability.

Report it privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability):
on this repository, go to the **Security** tab → **Report a vulnerability**.
This keeps the report private until a fix is available.

When reporting, please include:

- what you observed and why it is a security issue,
- steps to reproduce (a minimal `.ts2` + build config if relevant),
- the version / commit you tested, and
- any suggested remediation.

There is no formal SLA for this project, but reports are reviewed as time
allows and credited in the fix unless you ask otherwise.

## Scope and threat model — read this first

ts2vault is **obfuscation and tamper-detection**, not encryption of a secret you
hold back from the client. It **raises the cost** of static analysis and
tampering; it does **not** make analysis impossible. In particular, **runtime
dynamic tracing (observing the VM instruction by instruction in the browser) is
always possible** and is a stated non-goal to prevent.

Before reporting, please read **[docs/security.md](docs/security.md)** (English:
[docs/security.en.md](docs/security.en.md)) — it states exactly what is defended,
what is not, and why. Findings that amount to "the obfuscation can be reversed
with enough effort" or "the logic can be observed by tracing the running VM" are
**expected** and within the documented threat model, not vulnerabilities.

Genuinely in scope, for example:

- a way to recover the plaintext logic **statically** (without running it), e.g.
  the encryption/key schedule, digest, or a layer failing to protect as
  documented;
- a tamper that is **not** caught by the load-time or periodic integrity digest;
- the build leaking plaintext `.ts2` source or secrets into a **production**
  bundle (note: a **dev** build intentionally ships source-line text for trap
  frames — see M37 — that is by design and not in scope).

## The `keyB` split-key secret

The built-in default `keyB` (`DEFAULT_KEY_B`) is **public** — it lives in the
source tree in the clear. A release must set a private `TS2VAULT_KEY_B` (for both
the plugin and the VM wasm build); a production build **fails closed** if `keyB`
is left at the default. Reporting "the default keyB is public" is not a
vulnerability — it is documented behavior with a fail-closed guard. See
[docs/security.md](docs/security.md) §5.
