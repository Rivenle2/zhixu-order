export function compareSemver(a, b) {
  function parse(value) {
    const [core, ...suffix] = String(value ?? '').replace(/^v/i, '').split('+')[0].split('-');
    return { core: core.split('.'), pre: suffix.length ? suffix.join('-').split('.') : [] };
  }

  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    const diff = Number(left.core[i] ?? 0) - Number(right.core[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  if (!left.pre.length || !right.pre.length) return Math.sign(right.pre.length - left.pre.length);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Math.sign(Number(x) - Number(y));
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

export function resolveUpdateNotice({ currentVersion, lastSeenVersion, changelog }) {
  const silent = { notice: null, shouldPersistSeen: null };
  if (!currentVersion) return silent;
  if (!lastSeenVersion) return { ...silent, shouldPersistSeen: currentVersion };
  if (compareSemver(currentVersion, lastSeenVersion) <= 0) return silent;

  const releases = Array.isArray(changelog?.releases) ? changelog.releases : [];
  const unseen = releases
    .filter(release => release?.version && compareSemver(release.version, lastSeenVersion) > 0
      && compareSemver(release.version, currentVersion) <= 0)
    .sort((a, b) => compareSemver(b.version, a.version));
  const latest = unseen[0];
  const highlights = [...new Set(unseen.flatMap(release => Array.isArray(release.highlights)
    ? release.highlights.filter(item => typeof item === 'string' && item.trim())
    : []))].slice(0, 4);
  return {
    notice: {
      fromVersion: lastSeenVersion,
      version: currentVersion,
      date: latest?.date || '',
      headline: latest?.headline || '知序已更新',
      highlights,
    },
    shouldPersistSeen: null,
  };
}
