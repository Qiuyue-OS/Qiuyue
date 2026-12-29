// Match the normalized installers in .github/workflows/desktop-release.yml.
const releases = 'https://github.com/Qiuyue-OS/Qiuyue/releases';
const suffixes = {
  windows: 'win-x64-setup.exe',
  apple: 'macos-arm64.dmg',
  intel: 'macos-x64.dmg',
  linux: 'linux-x64.AppImage',
  deb: 'linux-x64.deb',
};

export function desktopRelease(tag) {
  if (typeof tag !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Expected a stable desktop release tag');
  }
  const files = {};
  for (const [key, suffix] of Object.entries(suffixes)) {
    const name = `QiuyueOS-${tag.slice(1)}-${suffix}`;
    const url = `${releases}/download/${tag}/${name}`;
    files[key] = { name, url, mirror: `https://gh-proxy.org/${url}` };
  }
  return { tag, files, notes: `${releases}/tag/${tag}` };
}

// The Pages sync and desktop release run independently. Only advance a complete
// set, so all buttons, checksums and notes refer to the same published version.
export async function latestDesktopRelease(current) {
  const response = await fetch('https://api.github.com/repos/Qiuyue-OS/Qiuyue/releases/latest', {
    credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Release lookup failed (${response.status})`);
  const data = await response.json();
  const release = desktopRelease(data.tag_name);
  if (data.draft !== false || data.prerelease !== false || data.html_url !== release.notes ||
      release.tag.localeCompare(current.tag, 'en', { numeric: true }) < 0) {
    throw new Error('Unexpected latest desktop release');
  }
  for (const { name, url } of Object.values(release.files)) {
    const matches = data.assets.filter(asset => asset.name === name);
    const asset = matches[0];
    if (matches.length !== 1 || asset.state !== 'uploaded' || !(asset.size > 0) || asset.browser_download_url !== url) {
      throw new Error(`Missing or invalid release asset: ${name}`);
    }
  }
  return release;
}

export function detectDesktop(nav, hints) {
  const ua = nav.userAgent || '';
  const platform = nav.userAgentData?.platform || nav.platform || '';
  const agent = `${ua} ${platform}`;
  const mac = /Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua);
  if (nav.userAgentData?.mobile || /Android|Mobile|Tablet|iPhone|iPad|iPod|CrOS|Chrome OS|Windows Phone/i.test(agent) ||
      (mac && nav.maxTouchPoints > 1)) return { mobile: true };

  // Safari on Apple Silicon can report "Intel Mac OS X" and MacIntel.
  // Wait for client hints when available, especially on ARM with a reduced UA.
  const arch = hints?.architecture;
  const x64 = arch
    ? (arch === 'x86' && hints.bitness === '64') || arch === 'x86_64' || arch === 'x64'
    : !nav.userAgentData?.getHighEntropyValues && /\b(x86_64|amd64|win64|x64|wow64)\b/i.test(agent) &&
      !/arm|aarch64|i[3-6]86|riscv|ppc|s390/i.test(agent);
  if (mac) {
    const apple = arch === 'arm64' || (arch === 'arm' && hints.bitness === '64');
    return { os: 'mac', installer: apple ? 'apple' : arch && x64 ? 'intel' : undefined };
  }
  if (x64 && (/Windows/i.test(ua) || /^Win/i.test(platform))) return { os: 'windows', installer: 'windows' };
  if (x64 && /Linux/i.test(agent)) return { os: 'linux', installer: 'linux' };
  return {};
}
