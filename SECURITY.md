# Security Policy

## Reporting a vulnerability

Please **never describe a vulnerability in public**: not in an issue, a pull request or
a discussion.

1. Open the [Security tab](https://github.com/daiki-moritake/ts2vault/security) of this
   repository and choose **Report a vulnerability**. This is GitHub's
   [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability):
   only you and the maintainer can read the report until a fix is available.
2. **If there is no such button**, private reporting is switched off at the moment. In
   that case, ask for a private channel with the
   [security contact request](https://github.com/daiki-moritake/ts2vault/issues/new?template=security_contact.md).
   That issue is public, so it must contain **no details**: not what you found, not which
   part it is in, not how to trigger it. The maintainer replies there with a private
   channel, and you send the report through it.

In the private report, please include:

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
