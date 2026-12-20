#!/usr/bin/env node
// Minecraft 26.4.1 (protocol 779) is not in any release or pinned build yet; the pinned VolmitSoftware
// builds (upstream 26.4 PRs) support 26.4 (protocol 778). Until upstream adds 26.4.1, register 26.4.1
// as an alias of 26.4 in the installed packages.

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { execFileSync } from 'child_process';
import { join, dirname } from 'path';
import { createRequire } from 'module';

const VERSION = '26.4.1';
const BASE = '26.4';

const require = createRequire(import.meta.url);
const log = msg => console.log(`[support-${VERSION}] ${msg}`);
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2));
const packageDir = name => dirname(require.resolve(`${name}/package.json`));

function patchMinecraftData () {
  const root = packageDir('minecraft-data');
  const dataDir = join(root, 'minecraft-data/data');
  const dataPathsFile = join(dataDir, 'dataPaths.json');
  const versionsFile = join(dataDir, 'pc/common/versions.json');
  const protocolVersionsFile = join(dataDir, 'pc/common/protocolVersions.json');

  const dataPaths = readJson(dataPathsFile);
  if (dataPaths.pc[VERSION]) {
    log('minecraft-data already supports this version.');
    return;
  }

  // Only version.json differs; everything else (including the protocol schema) is shared with the base version
  const targetDir = join(dataDir, `pc/${VERSION}`);
  mkdirSync(targetDir, { recursive: true });
  const baseVersion = readJson(join(dataDir, `pc/${BASE}/version.json`));
  writeJson(join(targetDir, 'version.json'), { ...baseVersion, version: 779, minecraftVersion: VERSION });
  dataPaths.pc[VERSION] = { ...dataPaths.pc[BASE], version: `pc/${VERSION}` };
  writeJson(dataPathsFile, dataPaths);

  const versions = readJson(versionsFile);
  if (!versions.includes(VERSION)) writeJson(versionsFile, [...versions, VERSION]);

  const protocolVersions = readJson(protocolVersionsFile);
  if (!protocolVersions.some(v => v.minecraftVersion === VERSION)) {
    const base = protocolVersions.find(v => v.minecraftVersion === BASE);
    const rc = protocolVersions.find(v => v.minecraftVersion === `${VERSION}-rc-1`);
    protocolVersions.unshift({ ...base, minecraftVersion: VERSION, version: 779, dataVersion: rc?.dataVersion ?? base.dataVersion + 1 });
    writeJson(protocolVersionsFile, protocolVersions);
  }

  // data.js is generated from dataPaths.json
  execFileSync(process.execPath, [join(root, 'bin/generate_data.js')], { stdio: 'inherit' });
  log('registered in minecraft-data.');
}

function patchVersionList (name, file, pattern) {
  const path = join(packageDir(name), file);
  const src = readFileSync(path, 'utf8');
  if (src.includes(`'${VERSION}'`)) return;
  const patched = src.replace(pattern, `'${BASE}', '${VERSION}'`);
  if (patched === src) throw new Error(`Could not patch ${name}/${file}`);
  writeFileSync(path, patched);
  log(`registered in ${name}.`);
}

patchMinecraftData();
patchVersionList('mineflayer', 'lib/version.js', new RegExp(`'${BASE}'(?=\\])`));
patchVersionList('minecraft-protocol', 'src/version.js', new RegExp(`'${BASE}'(?=\\])`));
