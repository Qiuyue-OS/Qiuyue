#!/usr/bin/env node
/**
 * Compile and verify `desktop/src-tauri/nsis/compact-ui.rc` into a resource-only
 * Win32 PE DLL (`desktop/src-tauri/nsis/compact-ui.dll`) consumed by NSIS `ChangeUI`.
 *
 * Toolchain discovery order:
 * 1. Windows SDK `rc.exe` + MSVC `link.exe /DLL /NOENTRY /MACHINE:X86`
 *    (guaranteed on `windows-latest` and every Windows Rust MSVC environment).
 * 2. LLVM `llvm-rc` + `lld-link /DLL /NOENTRY /MACHINE:X86`.
 * 3. MinGW-w64 `windres` (`i686-w64-mingw32-windres` / `x86_64-w64-mingw32-windres` / `windres`)
 *    + matching `gcc -shared -nostdlib`.
 *
 * Usage:
 *   node scripts/build-nsis-ui.mjs [--windows-only] [--check-rc] [--force] [--rc <path>] [--out <path>]
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isMainScript } from './main-module.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), '..');
const defaultRcPath = join(repoRoot, 'desktop', 'src-tauri', 'nsis', 'compact-ui.rc');
const defaultOutPath = join(repoRoot, 'desktop', 'src-tauri', 'nsis', 'compact-ui.dll');

const RT_DIALOG = 5;
const IDD_INST = 105;
const IDD_INSTFILES = 106;
const REQUIRED_INST_CONTROLS = [1, 2, 3, 1018, 1028];
const REQUIRED_INSTFILES_CONTROLS = [1004, 1016, 1027];

/** Compare dotted numeric version strings (e.g. Windows SDK / MSVC version dirs) descending. */
function compareVersionDesc(a, b) {
  const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/**
 * Statically parse and validate `compact-ui.rc` on any OS without requiring Windows SDK tools.
 * Returns parsed dialog metadata so tests can verify dimensions, styles, and mandatory IDs.
 */
export function parseCompactUiRc(rcText) {
  if (/^\s*#\s*include\b/m.test(rcText)) {
    throw new Error('compact-ui.rc must stay self-contained without #include directives so rc.exe needs no INCLUDE env.');
  }

  const defines = new Map();
  for (const match of rcText.matchAll(/^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+([^\r\n/]+)/gm)) {
    const raw = match[2].trim().replace(/L$/i, '');
    const value = /^0x[0-9a-f]+$/i.test(raw) ? Number.parseInt(raw, 16) : Number.parseInt(raw, 10);
    if (Number.isFinite(value)) defines.set(match[1], value);
  }

  const resolveId = token => {
    const trimmed = token.trim();
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
    if (defines.has(trimmed)) return defines.get(trimmed);
    throw new Error(`Unresolved identifier in compact-ui.rc: ${trimmed}`);
  };

  const dialogs = new Map();
  const dlgRegex = /^\s*([A-Za-z0-9_]+)\s+DIALOGEX\s+(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\r?\n([\s\S]*?)^\s*BEGIN\s*\r?\n([\s\S]*?)^\s*END\b/gm;
  for (const match of rcText.matchAll(dlgRegex)) {
    const id = resolveId(match[1]);
    const width = Number.parseInt(match[4], 10);
    const height = Number.parseInt(match[5], 10);
    const header = match[6];
    const body = match[7];
    const controls = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      const head = line.match(/^([A-Z]+)\s+(.*)$/);
      if (!head) throw new Error(`Unrecognized RC control line in dialog ${id}: ${line}`);
      const kind = head[1];
      const args = head[2].split(',').map(part => part.trim());
      if (kind === 'CONTROL') {
        // CONTROL text, id, class, style, x, y, w, h
        controls.push({
          kind,
          id: resolveId(args[1]),
          className: args[2].replace(/^"|"$/g, ''),
          styleText: args[3],
          x: Number.parseInt(args[4], 10),
          y: Number.parseInt(args[5], 10),
          width: Number.parseInt(args[6], 10),
          height: Number.parseInt(args[7], 10),
        });
      } else if (kind === 'ICON') {
        // ICON iconId, ctlId, x, y, w, h, style
        controls.push({
          kind,
          iconId: resolveId(args[0]),
          id: resolveId(args[1]),
          x: Number.parseInt(args[2], 10),
          y: Number.parseInt(args[3], 10),
          width: Number.parseInt(args[4], 10),
          height: Number.parseInt(args[5], 10),
          styleText: args[6] ?? '',
        });
      } else if (kind === 'PUSHBUTTON' || kind === 'LTEXT') {
        // PUSHBUTTON/LTEXT text, id, x, y, w, h, style
        controls.push({
          kind,
          id: resolveId(args[1]),
          x: Number.parseInt(args[2], 10),
          y: Number.parseInt(args[3], 10),
          width: Number.parseInt(args[4], 10),
          height: Number.parseInt(args[5], 10),
          styleText: args[6] ?? '',
        });
      } else {
        throw new Error(`Unexpected RC control keyword "${kind}" in dialog ${id}`);
      }
    }
    dialogs.set(id, { id, width, height, header, controls });
  }

  const inst = dialogs.get(IDD_INST);
  const instFiles = dialogs.get(IDD_INSTFILES);
  if (!inst) throw new Error('compact-ui.rc is missing IDD_INST (105).');
  if (!instFiles) throw new Error('compact-ui.rc is missing IDD_INSTFILES (106).');

  const instIds = new Set(inst.controls.map(c => c.id));
  for (const requiredId of REQUIRED_INST_CONTROLS) {
    if (!instIds.has(requiredId)) {
      throw new Error(`IDD_INST (105) is missing mandatory NSIS control ID ${requiredId}.`);
    }
  }
  const instFilesIds = new Set(instFiles.controls.map(c => c.id));
  for (const requiredId of REQUIRED_INSTFILES_CONTROLS) {
    if (!instFilesIds.has(requiredId)) {
      throw new Error(`IDD_INSTFILES (106) is missing mandatory NSIS control ID ${requiredId}.`);
    }
  }
  if (!instFilesIds.has(1006)) {
    throw new Error('IDD_INSTFILES (106) is missing status label IDC_INTROTEXT (1006).');
  }

  return { defines, dialogs };
}

function readUtf16ZOrOrdinal(buf, offset) {
  if (offset + 2 > buf.length) throw new Error('Truncated DLGTEMPLATEEX string/ordinal.');
  const first = buf.readUInt16LE(offset);
  if (first === 0x0000) return { value: null, next: offset + 2 };
  if (first === 0xffff) {
    if (offset + 4 > buf.length) throw new Error('Truncated DLGTEMPLATEEX ordinal.');
    return { value: buf.readUInt16LE(offset + 2), next: offset + 4 };
  }
  let cursor = offset;
  const chars = [];
  while (cursor + 2 <= buf.length) {
    const unit = buf.readUInt16LE(cursor);
    cursor += 2;
    if (unit === 0) break;
    chars.push(String.fromCharCode(unit));
  }
  return { value: chars.join(''), next: cursor };
}

function align4(offset) {
  return (offset + 3) & ~3;
}

function parseDialogTemplate(buf) {
  if (buf.length < 26) throw new Error('Dialog resource is too short to be a valid DLGTEMPLATEEX.');
  const dlgVer = buf.readUInt16LE(0);
  const signature = buf.readUInt16LE(2);
  if (dlgVer !== 1 || signature !== 0xffff) {
    throw new Error(`Expected DIALOGEX (ver=1, sig=0xFFFF), got ver=${dlgVer}, sig=0x${signature.toString(16)}.`);
  }
  const style = buf.readUInt32LE(12);
  const itemCount = buf.readUInt16LE(16);
  const width = buf.readInt16LE(22);
  const height = buf.readInt16LE(24);
  let cursor = 26;
  cursor = readUtf16ZOrOrdinal(buf, cursor).next; // menu
  cursor = readUtf16ZOrOrdinal(buf, cursor).next; // windowClass
  cursor = readUtf16ZOrOrdinal(buf, cursor).next; // title
  // DS_SETFONT (0x40) | DS_SHELLFONT (0x48)
  if ((style & 0x40) !== 0) {
    cursor += 6; // pointsize (2), weight (2), italic (1), charset (1)
    cursor = readUtf16ZOrOrdinal(buf, cursor).next; // typeface
  }
  const controlIds = [];
  const controlDetails = [];
  for (let i = 0; i < itemCount; i++) {
    cursor = align4(cursor);
    if (cursor + 24 > buf.length) throw new Error(`Truncated DLGITEMTEMPLATEEX at item ${i}.`);
    const itemStyle = buf.readUInt32LE(cursor + 8);
    const id = buf.readUInt32LE(cursor + 20);
    cursor += 24;
    const windowClass = readUtf16ZOrOrdinal(buf, cursor);
    cursor = windowClass.next;
    const title = readUtf16ZOrOrdinal(buf, cursor);
    cursor = title.next;
    if (cursor + 2 > buf.length) throw new Error(`Truncated extraCount at item ${i}.`);
    const extraCount = buf.readUInt16LE(cursor);
    cursor += 2 + extraCount;
    controlIds.push(id);
    controlDetails.push({ id, style: itemStyle, windowClass: windowClass.value, title: title.value });
  }
  return { width, height, style, controlIds, controlDetails };
}

/**
 * Parse a compiled PE32 / PE32+ image and verify that its `.rsrc` resource directory
 * provides valid `RT_DIALOG` (5) templates for `IDD_INST` (105) and `IDD_INSTFILES` (106)
 * with every control ID required by NSIS `ChangeUI`.
 */
export function verifyCompactUiPe(buf) {
  if (buf.length < 0x100 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('Output is not a valid MZ/PE binary.');
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error('Missing PE\\0\\0 signature.');
  }
  const sectionCount = buf.readUInt16LE(peOffset + 6);
  const optHeaderSize = buf.readUInt16LE(peOffset + 20);
  const optOffset = peOffset + 24;
  const optMagic = buf.readUInt16LE(optOffset);
  const dataDirOffset = optMagic === 0x010b ? optOffset + 96 : optMagic === 0x020b ? optOffset + 112 : -1;
  if (dataDirOffset < 0 || dataDirOffset + 24 > buf.length) {
    throw new Error(`Unsupported PE optional header magic 0x${optMagic.toString(16)}.`);
  }
  // Resource Directory is entry index 2 (offset + 16)
  const rsrcRva = buf.readUInt32LE(dataDirOffset + 16);
  const rsrcSize = buf.readUInt32LE(dataDirOffset + 20);
  if (rsrcRva === 0 || rsrcSize === 0) {
    throw new Error('PE binary contains no resource directory (.rsrc).');
  }

  const sectionsOffset = optOffset + optHeaderSize;
  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const s = sectionsOffset + i * 40;
    sections.push({
      virtualSize: buf.readUInt32LE(s + 8),
      virtualAddress: buf.readUInt32LE(s + 12),
      rawSize: buf.readUInt32LE(s + 16),
      rawPointer: buf.readUInt32LE(s + 20),
    });
  }
  const rvaToFileOffset = rva => {
    for (const sec of sections) {
      const span = Math.max(sec.virtualSize, sec.rawSize);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
        return sec.rawPointer + (rva - sec.virtualAddress);
      }
    }
    throw new Error(`Could not map RVA 0x${rva.toString(16)} into any PE section.`);
  };

  const rsrcBase = rvaToFileOffset(rsrcRva);
  const readDirEntries = relOffset => {
    const base = rsrcBase + relOffset;
    const namedCount = buf.readUInt16LE(base + 12);
    const idCount = buf.readUInt16LE(base + 14);
    const entries = [];
    for (let i = 0; i < namedCount + idCount; i++) {
      const e = base + 16 + i * 8;
      const nameOrId = buf.readUInt32LE(e);
      const offsetToData = buf.readUInt32LE(e + 4);
      entries.push({
        isName: (nameOrId & 0x80000000) !== 0,
        id: nameOrId & 0x7fffffff,
        isSubdir: (offsetToData & 0x80000000) !== 0,
        offset: offsetToData & 0x7fffffff,
      });
    }
    return entries;
  };

  const typeEntry = readDirEntries(0).find(e => !e.isName && e.id === RT_DIALOG && e.isSubdir);
  if (!typeEntry) throw new Error('PE resource directory does not contain RT_DIALOG (5).');

  const dialogs = new Map();
  for (const nameEntry of readDirEntries(typeEntry.offset)) {
    if (nameEntry.isName || !nameEntry.isSubdir) continue;
    const langEntry = readDirEntries(nameEntry.offset).find(e => !e.isSubdir);
    if (!langEntry) continue;
    const dataEntryOff = rsrcBase + langEntry.offset;
    const dataRva = buf.readUInt32LE(dataEntryOff);
    const dataSize = buf.readUInt32LE(dataEntryOff + 4);
    const dataFileOff = rvaToFileOffset(dataRva);
    const slice = buf.subarray(dataFileOff, dataFileOff + dataSize);
    dialogs.set(nameEntry.id, parseDialogTemplate(slice));
  }

  const inst = dialogs.get(IDD_INST);
  const instFiles = dialogs.get(IDD_INSTFILES);
  if (!inst) throw new Error('Compiled PE is missing RT_DIALOG IDD_INST (105).');
  if (!instFiles) throw new Error('Compiled PE is missing RT_DIALOG IDD_INSTFILES (106).');

  for (const requiredId of REQUIRED_INST_CONTROLS) {
    if (!inst.controlIds.includes(requiredId)) {
      throw new Error(`Compiled IDD_INST (105) is missing mandatory NSIS control ID ${requiredId}.`);
    }
  }
  for (const requiredId of REQUIRED_INSTFILES_CONTROLS) {
    if (!instFiles.controlIds.includes(requiredId)) {
      throw new Error(`Compiled IDD_INSTFILES (106) is missing mandatory NSIS control ID ${requiredId}.`);
    }
  }
  if (!instFiles.controlIds.includes(1006)) {
    throw new Error('Compiled IDD_INSTFILES (106) is missing IDC_INTROTEXT (1006).');
  }
  return { inst, instFiles };
}

function runOrThrow(command, args, env = process.env) {
  const res = spawnSync(command, args, { env, encoding: 'utf8', shell: false });
  if (res.error) throw new Error(`Failed to execute ${command}: ${res.error.message}`);
  if (res.status !== 0) {
    const detail = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    throw new Error(`${command} ${args.join(' ')} exited with code ${res.status}${detail ? `:\n${detail}` : ''}`);
  }
  return res;
}

function commandOnPath(name) {
  const probe = process.platform === 'win32'
    ? spawnSync('where.exe', [name], { encoding: 'utf8', shell: false })
    : spawnSync('which', [name], { encoding: 'utf8', shell: false });
  if (probe.status !== 0) return [];
  return (probe.stdout ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(p => p && existsSync(p));
}

function isMsvcLinker(candidatePath) {
  const probe = spawnSync(candidatePath, ['/?'], { encoding: 'utf8', shell: false });
  const text = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return /Microsoft\s*\(R\)\s*Incremental\s*Linker/i.test(text);
}

function findWindowsSdkRc() {
  for (const p of commandOnPath('rc.exe')) return p;

  const envSdkDir = process.env.WindowsSdkDir;
  const envSdkVer = process.env.WindowsSDKVersion?.replace(/[\\/]+$/, '');
  if (envSdkDir && envSdkVer) {
    for (const arch of ['x64', 'x86']) {
      const candidate = join(envSdkDir, 'bin', envSdkVer, arch, 'rc.exe');
      if (existsSync(candidate)) return candidate;
    }
  }

  for (const pf of [process.env['ProgramFiles(x86)'], 'C:\\Program Files (x86)', process.env.ProgramFiles, 'C:\\Program Files'].filter(Boolean)) {
    const binRoot = join(pf, 'Windows Kits', '10', 'bin');
    if (!existsSync(binRoot)) continue;
    const versions = readdirSync(binRoot, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^\d+\./.test(e.name))
      .map(e => e.name)
      .sort(compareVersionDesc);
    for (const ver of versions) {
      for (const arch of ['x64', 'x86']) {
        const candidate = join(binRoot, ver, arch, 'rc.exe');
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findMsvcLink() {
  const vsRoots = [];
  for (const pf of [process.env['ProgramFiles(x86)'], 'C:\\Program Files (x86)'].filter(Boolean)) {
    const vswhere = join(pf, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    if (existsSync(vswhere)) {
      const res = spawnSync(
        vswhere,
        ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
        { encoding: 'utf8', shell: false },
      );
      if (res.status === 0) {
        for (const line of (res.stdout ?? '').split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && existsSync(trimmed)) vsRoots.push(trimmed);
        }
      }
    }
  }

  for (const pf of [process.env.ProgramFiles, 'C:\\Program Files', process.env['ProgramFiles(x86)'], 'C:\\Program Files (x86)'].filter(Boolean)) {
    const base = join(pf, 'Microsoft Visual Studio');
    if (!existsSync(base)) continue;
    for (const year of readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(compareVersionDesc)) {
      const yearDir = join(base, year);
      for (const edition of readdirSync(yearDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)) {
        vsRoots.push(join(yearDir, edition));
      }
    }
  }

  const seen = new Set();
  for (const root of vsRoots) {
    if (seen.has(root)) continue;
    seen.add(root);
    const msvcDir = join(root, 'VC', 'Tools', 'MSVC');
    if (!existsSync(msvcDir)) continue;
    const versions = readdirSync(msvcDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort(compareVersionDesc);
    for (const ver of versions) {
      for (const hostTarget of [join('Hostx64', 'x64'), join('Hostx64', 'x86'), join('Hostx86', 'x86')]) {
        const candidate = join(msvcDir, ver, 'bin', hostTarget, 'link.exe');
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  // Fallback to PATH, explicitly rejecting GNU coreutils `/usr/bin/link.exe` from Git Bash.
  for (const p of commandOnPath('link.exe')) {
    if (isMsvcLinker(p)) return p;
  }
  return null;
}

function compileCompactUiDll(rcPath, outPath) {
  const workDir = mkdtempSync(join(tmpdir(), 'qiuyue-nsis-ui-'));
  const resPath = join(workDir, 'compact-ui.res');
  const tmpDllPath = join(workDir, 'compact-ui.dll');

  try {
    let toolchainLabel = '';
    if (process.platform === 'win32') {
      const rcExe = findWindowsSdkRc();
      const linkExe = findMsvcLink();
      if (rcExe && linkExe) {
        toolchainLabel = `Windows SDK rc.exe (${rcExe}) + MSVC link.exe (${linkExe})`;
        const pathSep = ';';
        const rcEnv = { ...process.env, PATH: `${dirname(rcExe)}${pathSep}${process.env.PATH ?? ''}` };
        runOrThrow(rcExe, ['/nologo', '/fo', resPath, rcPath], rcEnv);
        const linkEnv = { ...process.env, PATH: `${dirname(linkExe)}${pathSep}${dirname(rcExe)}${pathSep}${process.env.PATH ?? ''}` };
        runOrThrow(linkExe, ['/NOLOGO', '/DLL', '/NOENTRY', '/MACHINE:X86', `/OUT:${tmpDllPath}`, resPath], linkEnv);
      }
    }

    if (!toolchainLabel) {
      const llvmRc = commandOnPath(process.platform === 'win32' ? 'llvm-rc.exe' : 'llvm-rc')[0];
      const lldLink = commandOnPath(process.platform === 'win32' ? 'lld-link.exe' : 'lld-link')[0];
      if (llvmRc && lldLink) {
        toolchainLabel = `LLVM (${llvmRc} + ${lldLink})`;
        runOrThrow(llvmRc, ['/fo', resPath, rcPath]);
        runOrThrow(lldLink, ['/DLL', '/NOENTRY', '/MACHINE:X86', `/OUT:${tmpDllPath}`, resPath]);
      }
    }

    if (!toolchainLabel) {
      const mingwPairs = [
        ['i686-w64-mingw32-windres', 'i686-w64-mingw32-gcc'],
        ['x86_64-w64-mingw32-windres', 'x86_64-w64-mingw32-gcc'],
        [process.platform === 'win32' ? 'windres.exe' : 'windres', process.platform === 'win32' ? 'gcc.exe' : 'gcc'],
      ];
      for (const [windresName, gccName] of mingwPairs) {
        const windres = commandOnPath(windresName)[0];
        const gcc = commandOnPath(gccName)[0];
        if (windres && gcc) {
          toolchainLabel = `MinGW (${windres} + ${gcc})`;
          const coffPath = join(workDir, 'compact-ui.o');
          runOrThrow(windres, ['-O', 'coff', '-i', rcPath, '-o', coffPath]);
          runOrThrow(gcc, ['-shared', '-nostdlib', '-Wl,--entry=0', coffPath, '-o', tmpDllPath]);
          break;
        }
      }
    }

    if (!toolchainLabel) {
      throw new Error(
        'No Win32 resource compiler + linker found (tried Windows SDK rc.exe + MSVC link.exe, llvm-rc + lld-link, and MinGW windres + gcc).',
      );
    }

    const compiled = readFileSync(tmpDllPath);
    const verified = verifyCompactUiPe(compiled);
    mkdirSync(dirname(outPath), { recursive: true });
    try {
      renameSync(tmpDllPath, outPath);
    } catch {
      copyFileSync(tmpDllPath, outPath);
    }
    console.log(
      `Built & verified ${outPath} (${compiled.length} bytes) via ${toolchainLabel}: `
      + `IDD_INST=${verified.inst.width}x${verified.inst.height} DLU (${verified.inst.controlIds.length} controls), `
      + `IDD_INSTFILES=${verified.instFiles.width}x${verified.instFiles.height} DLU (${verified.instFiles.controlIds.length} controls).`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      rc: { type: 'string', default: defaultRcPath },
      out: { type: 'string', default: defaultOutPath },
      'windows-only': { type: 'boolean', default: false },
      'check-rc': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  });

  const rcPath = resolve(values.rc);
  const outPath = resolve(values.out);
  const rcText = readFileSync(rcPath, 'utf8');
  const parsed = parseCompactUiRc(rcText);

  if (values['check-rc']) {
    const inst = parsed.dialogs.get(IDD_INST);
    const instFiles = parsed.dialogs.get(IDD_INSTFILES);
    console.log(
      `Verified ${rcPath}: IDD_INST=${inst.width}x${inst.height} DLU (${inst.controls.length} controls), `
      + `IDD_INSTFILES=${instFiles.width}x${instFiles.height} DLU (${instFiles.controls.length} controls).`,
    );
    return;
  }

  if (values['windows-only'] && process.platform !== 'win32') {
    console.log(`Skipping NSIS compact UI build on non-Windows host (${process.platform}).`);
    return;
  }

  if (!values.force && existsSync(outPath)) {
    const outMtime = statSync(outPath).mtimeMs;
    const rcMtime = statSync(rcPath).mtimeMs;
    const scriptMtime = statSync(scriptPath).mtimeMs;
    if (outMtime >= rcMtime && outMtime >= scriptMtime) {
      try {
        verifyCompactUiPe(readFileSync(outPath));
        console.log(`Compact NSIS UI resource is up to date: ${outPath}`);
        return;
      } catch {
        // Existing DLL is corrupt or stale; fall through to rebuild.
      }
    }
  }

  compileCompactUiDll(rcPath, outPath);
}

if (isMainScript(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
