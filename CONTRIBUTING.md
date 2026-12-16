# Contributing

Thanks for helping. A few rules keep Agent Hub safe to run and to share.

- **Run it.** `npm run setup` installs everything on your machine with no admin rights: the sidecar, the start at
  Windows sign-in and the Agent Hub window. `npm run uninstall` removes it all again, and leaves your data.
- **Start from the team's main.** Fetch it, branch from it and open a pull request back to it. Every pull request
  needs the code owner's approval (`.github/CODEOWNERS`), and main never takes a force-push.
- **Test.** `npm test` must pass (Node 22.13 or later; there's nothing to install), and so must `npm run check:ui`
  when you change the dashboard (it needs Microsoft Edge).
- **Fake data only.** Tests, fixtures, docs and screenshots use made-up people, ids and hosts: wombats, numbats and
  `example.com`. Never a real session id, title, name, email, token or path from your machine.
- **Nothing personal.** Each release is copied to a public repo through a privacy gate (`tools/release`), and anything
  that looks like personal data holds that copy back. Your own release settings go in `tools/release/private.json`,
  which git ignores.
- **How it ships.** A merged change reaches the maintainer's hub at its next self-update, once the tests pass there,
  and the public copy with the next release.
