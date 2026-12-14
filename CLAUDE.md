# StoreLens

Follow the dev practices named in the user-level `CLAUDE.md`. Repo-specific rules go below.

- Never commit on or push to main. One worktree and branch per issue, a PR that closes it, squash merge once `test` is green.
- Never merge unless the user names the PR.
- Public repo: everything committed or posted is generic (no real hostnames, ids, names, keys, and no mention of private sibling repos or tools).

## Repo specifics
- Run: `npm ci`, then `npm run dev`. Use `npm install` only to change dependencies.
- Test: `npm run lint && npm test && npm run build`
