// A stable release is MAJOR.MINOR.PATCH. A prerelease adds the short commit it
// was built from, such as 0.0.1-prerelease-2679081. The hyphen keeps an all-digit
// hash with a leading zero valid in SemVer.
const number = "(0|[1-9]\\d{0,8})";
const pattern = new RegExp(
  `^(?!0\\.0\\.0(?:-|$))${number}\\.${number}\\.${number}(-prerelease-[0-9a-f]{7,40})?$`,
);

export function isRelease(version: unknown): version is string {
  return typeof version === "string" && pattern.test(version);
}

// A commit hash has no order, so two prereleases of one version never upgrade
// to each other. Both can upgrade to the stable release.
export function isNewerRelease(next: string, current: string): boolean {
  const a = pattern.exec(next);
  const b = pattern.exec(current);
  if (!a || !b) return false;
  for (const i of [1, 2, 3]) {
    const change = Number(a[i]) - Number(b[i]);
    if (change) return change > 0;
  }
  return !a[4] && !!b[4];
}

// The next stable version. Without a release yet, count from 0.0.0.
export function nextRelease(size: "patch" | "minor" | "major", last = "0.0.0"): string {
  const [major, minor, patch] = last.split(".").map(Number);
  if (size === "major") return `${major + 1}.0.0`;
  return size === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}
