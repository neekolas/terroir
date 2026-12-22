# Recover a stopped release

If publishing stops after tagging, keep `main` at the verified commit and **rerun only the failed jobs** within seven days. This reuses the original artifact. An existing tag must point to that commit. A published npm version must have exactly the same integrity. Inspect any GitHub draft and its assets before completing publication. Never move a release tag, replace an archive or substitute a rebuilt package for published bytes. Retain every runner image referenced by a release.

Retain the original CLI and receipt for legacy installations that pin a signing key. The new release format cannot replace that pin. Migrating an existing installation requires a separate ownership transfer.
