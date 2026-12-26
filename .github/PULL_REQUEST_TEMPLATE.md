## What & why

<!-- What does this change and why? Link any issue (Closes #N). -->

## Changes

<!-- Bullet the notable changes. Note the scope: vm / compiler / runtime / plugin / docs. -->

-

## Testing

<!-- What did you run? Paste the relevant results. -->

- [ ] `npm test` (Rust + all JS suites) passes
- [ ] `npm run lint` passes (prettier / eslint / rustfmt / clippy)
- [ ] Added or updated tests for the behavior changed
- [ ] (if codegen/assembler/VM touched) differential fuzzer still agrees
- [ ] (if `docs/quickstart*` or `docs/cli*` touched) `npm run test:install` passes

## Compatibility

- [ ] No bytecode **VERSION** change — _or_ the VM crate and JS compiler are
      bumped together (they are version-locked)
- [ ] (obfuscation change) value-preserving and seed-deterministic; module bytes
      stay independent of diagnostics

## Notes

<!-- Anything reviewers should know: trade-offs, follow-ups, measurements. -->
