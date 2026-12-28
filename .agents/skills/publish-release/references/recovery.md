# Recover a stopped release

If the publishing job stops, **rerun only the failed jobs**. This reuses the original artifact and skips what is already done. It needs a new approval. Don't choose **Re-run all jobs** after the tag exists, because the build refuses an existing tag.

- **Before the tag exists**, rerun within 24 hours of the start of the run. After that, start a new run.
- **After the tag exists**, rerun within 30 days, while GitHub keeps the artifact.
- **After the GitHub release exists**, the release is complete. Check for a failed version update on `main` or a failed Pages deployment. Rerun only the failed jobs to finish those steps. It does nothing if `main` already has this version or a higher one. The next release works without it, because the workflow counts from npm.

**If creating the tag fails with a 403**, a later run may have moved the branch `release-candidate`, which must hold the workflow files of the commit. Point it back at the commit of the stopped run, then rerun the failed jobs. If GitHub refuses the command, run `gh auth refresh --scopes workflow` first.

```sh
gh api -X PATCH repos/neekolas/terroir/git/refs/heads/release-candidate -f sha=COMMIT -F force=true
```

An existing tag must name the commit that was built, or a commit on top of it that only sets the version. A published npm version must have exactly the same integrity. Inspect any GitHub draft and its assets before completing publication. The tag ruleset also prevents anyone from moving or deleting the tag. Finish a started stable version before you start another one. Until its CLI is on npm, the next release of the same size gets the same number and stops at the existing tag. If another stable version reaches npm first, the stopped run can no longer publish. Later releases need the tag and the published CLI of the last stable version on npm, not of a version that never got there. Only if nothing of that version reached npm or GitHub releases, an administrator can disable the ruleset, delete the tag, enable the ruleset again and start over. Never move a release tag, replace an archive or substitute a rebuilt package for published bytes. Retain every runner image referenced by a release.

Retain the original CLI and receipt for legacy installations that pin a signing key. The new release format cannot replace that pin. Migrating an existing installation requires a separate ownership transfer.
