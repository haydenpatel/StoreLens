# Contributing

## Git hooks

The repo's hooks live in `.githooks`. `npm ci` and `npm install` copy them into git's hooks folder, so there is nothing to enable. To use them without npm, run:

```bash
git config core.hooksPath .githooks
```

- Commits and merges directly on `main` are refused. Work on a branch and open a PR.
- Staged changes are scanned for secrets with [Betterleaks](https://github.com/betterleaks/betterleaks) when it is installed.

## Branches and commits

- Branches: `<issue#>-<short-description>`, or `<type>/<short-description>` without an issue.
- Commits and PR titles: `type: Sentence case` (`feat`, `fix`, `refactor`, `test`, `docs`, `chore`).
- PRs close their issue (`Closes #N`) and stay short.

## Tests

```bash
npm ci
npm run lint && npm test && npm run build
```

Tests run offline against synthetic fixtures, never real store data. `npm run smoke` checks live storefronts and is run by the maintainer before a release, not in CI.
