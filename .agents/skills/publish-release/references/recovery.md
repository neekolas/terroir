# Recover a stopped release

If the publishing job stops, **rerun only the failed jobs**. This reuses the original artifact and skips what is already done. It needs a new approval.

- **Before the tag exists**, rerun within 24 hours of the start of the run. After that, start a new run.
- **After the tag exists**, rerun within 30 days, while GitHub keeps the artifact.
- **After the GitHub release exists**, the release is complete and only the version on `main` is missing. The rerun repeats just that step. It does nothing if `main` already has this version or a higher one. The next release works without it, because the workflow counts from npm.

An existing tag must name the commit that was built, or a commit on top of it that only sets the version. A published npm version must have exactly the same integrity. Inspect any GitHub draft and its assets before completing publication. The tag ruleset also prevents anyone from moving or deleting the tag. Every later release needs the tag and the published CLI of the version before it, so finish a started version instead of skipping it. Only if nothing of that version reached npm or GitHub releases, an administrator can disable the ruleset, delete the tag, enable the ruleset again and start over. Never move a release tag, replace an archive or substitute a rebuilt package for published bytes. Retain every runner image referenced by a release.

Retain the original CLI and receipt for legacy installations that pin a signing key. The new release format cannot replace that pin. Migrating an existing installation requires a separate ownership transfer.
