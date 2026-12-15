export function chatUri(vault: string): string { return `obsidian://obsb-chat?vault=${encodeURIComponent(vault)}`; }

export function noteTarget(raw: string, serverVault = '/workspace/vault'): string | null {
  let target = raw.trim();
  try { target = decodeURIComponent(target); } catch { return null; }
  target = target.replace(/\\/g, '/');
  if (target.startsWith('[[') && target.endsWith(']]')) target = target.slice(2, -2).split('|')[0];
  if (/^[a-z][a-z\d+.-]*:/i.test(target)) return null;
  const root = serverVault.replace(/\\/g, '/').replace(/\/$/, '');
  if (target.startsWith(root + '/')) target = target.slice(root.length + 1);
  target = target.replace(/^\/?vault\//, '').replace(/^\.\//, '');
  const [path, ...anchor] = target.split('#');
  if (!path || path.startsWith('/') || path.split('/').some(part => part === '..' || part === '.' || !part)) return null;
  if (/\.[a-z\d]+$/i.test(path) && !path.endsWith('.md')) return null;
  return path.replace(/\.md$/, '') + (anchor.length ? '#' + anchor.join('#') : '');
}
