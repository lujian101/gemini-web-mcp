## Summary

<!-- Briefly describe what this pull request changes and why. -->

## Related Issue

<!-- Link related issue(s), e.g. Fixes #123 -->

## Verification Checklist

- [ ] `pnpm check:oss` passes with 0 violations
- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] `pnpm build` succeeds
- [ ] Added or updated Vitest tests in `tests/` for behavioral changes

## Security & Privacy Checklist

- [ ] No personal paths, real `.ts.net` tailnet domains, tokens, cookies, or local state files are included
- [ ] Loopback-only binding, OAuth 2.1 pairing gates, and immutable path redlines remain intact
- [ ] Documentation updated if user-facing behavior or configuration changed
