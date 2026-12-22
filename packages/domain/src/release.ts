// Stable releases are 0.0.N. A prerelease adds the short commit it was built
// from, such as 0.0.1-prerelease-2679081. The hyphen keeps an all-digit hash
// with a leading zero valid in SemVer.
const pattern = /^0\.0\.([1-9]\d{0,14})(-prerelease-[0-9a-f]{7,40})?$/;

export function isRelease(version: unknown): version is string {
  return typeof version === "string" && pattern.test(version);
}

// A commit hash has no order, so two prereleases of one version never upgrade
// to each other. Both can upgrade to the stable release.
export function isNewerRelease(next: string, current: string): boolean {
  const a = pattern.exec(next);
  const b = pattern.exec(current);
  if (!a || !b) return false;
  return Number(a[1]) > Number(b[1]) || (a[1] === b[1] && !a[2] && !!b[2]);
}
