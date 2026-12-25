# Working on ducat

ducat is an exact Money type for TypeScript, with a Rust port in `rust/` that is checked against the same
conformance suite (`spec/`). [CONTRIBUTING.md](CONTRIBUTING.md) says what a change needs, the code style and
how the docs are tested. Follow it.

## Once per clone

```sh
mf setup            # credentials, Beads, the hooks that run mf prime, the microforge skill
npx -y pnpm@12.18.0 install --frozen-lockfile     # the version package.json pins; Node 24 or later
```

## Issues and branches

- Issues are in Beads: `bd ready`, `bd show <id>`, `bd update <id> --claim`. Those that came from GitHub
  have `gh-<number>` as their external reference.
- Work on a branch `agent/<issue id>-<topic>` and push it to mf, not to GitHub. mf tests it and merges it into
  `main`. GitHub's repository is public: nothing private goes into commits, code or issues that end up there.
- Before it merges, mf runs `.mf/workflows/ci.yml`: the Rust tests, fmt and clippy, and the TypeScript checks
  with the tests on Node, Bun and Deno. The rest of `.github/workflows` runs only once `main` reaches GitHub.
- One of mf's CI jobs, `ci/typescript`, runs on GitHub: the tree of every pushed branch goes to public GitHub
  before any review, so nothing private may be in any pushed commit. Don't push a security fix before asking the
  maintainer. The line `mf: home` in its first commit's message keeps the branch's jobs off GitHub, but
  `ci/typescript` can't pass on mf's own machines yet: never remove that line to get green, as that publishes
  the fix.
- Commit subjects are Conventional Commits of at most 100 characters.

## Before you push

```sh
npx -y pnpm@12.18.0 check                 # lint, format, types, sizes, tests
cd rust && cargo test --locked            # when rust/, spec/ or data/ changed
```
