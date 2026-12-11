import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { executable, clientPath, resolveOrcaUnpacked, userDataPath } from './orca-cli.mjs';

test('Orca paths honor profiles and platform defaults; takeover script exists', () => {
  assert.equal(userDataPath('darwin', {}, '/Users/test'), path.join('/Users/test', 'Library', 'Application Support', 'orca'));
  assert.equal(userDataPath('win32', { APPDATA: 'roaming' }, 'home'), path.join('roaming', 'orca'));
  assert.equal(userDataPath('linux', { XDG_CONFIG_HOME: 'config' }, 'home'), path.join('config', 'orca'));
  for (const platform of ['darwin', 'win32', 'linux']) assert.equal(userDataPath(platform, { ORCA_USER_DATA_PATH: 'custom-profile' }), 'custom-profile');
  assert.ok(path.isAbsolute(clientPath)); assert.ok(existsSync(clientPath));
  assert.ok(executable);
  if (process.env.ORCA_CLI_COMMAND) assert.equal(executable, process.env.ORCA_CLI_COMMAND);
});

test('resolveOrcaUnpacked locates app.asar.unpacked across macOS, Windows, and resourcesPath layouts', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'agentboat-orca-paths-'));
  const sub = 'out/cli/runtime/client.js';
  try {
    // 1. macOS bundle where CLI resolves into Contents/MacOS/Orca (needs ../Resources/app.asar.unpacked).
    const macApp = path.join(temp, 'Orca.app', 'Contents');
    const macCli = path.join(macApp, 'MacOS', 'Orca');
    const macClient = path.join(macApp, 'Resources', 'app.asar.unpacked', ...sub.split('/'));
    mkdirSync(path.dirname(macCli), { recursive: true });
    mkdirSync(path.dirname(macClient), { recursive: true });
    writeFileSync(macCli, '');
    writeFileSync(macClient, '');
    assert.equal(resolveOrcaUnpacked(macCli, sub, ''), macClient);

    // 2. macOS bundle where CLI is inside Contents/Resources/bin/orca (uses ../app.asar.unpacked).
    const macBinCli = path.join(macApp, 'Resources', 'bin', 'orca');
    mkdirSync(path.dirname(macBinCli), { recursive: true });
    writeFileSync(macBinCli, '');
    assert.equal(resolveOrcaUnpacked(macBinCli, sub, ''), macClient);

    // 3. Windows layout resources/bin/orca.exe -> resources/app.asar.unpacked.
    const winRoot = path.join(temp, 'win-orca', 'resources');
    const winCli = path.join(winRoot, 'bin', 'orca.exe');
    const winClient = path.join(winRoot, 'app.asar.unpacked', ...sub.split('/'));
    mkdirSync(path.dirname(winCli), { recursive: true });
    mkdirSync(path.dirname(winClient), { recursive: true });
    writeFileSync(winCli, '');
    writeFileSync(winClient, '');
    assert.equal(resolveOrcaUnpacked(winCli, sub, ''), winClient);

    // 4. Separate wrapper CLI falling back to process.resourcesPath.
    const wrapperCli = path.join(temp, 'wrapper', 'orca');
    mkdirSync(path.dirname(wrapperCli), { recursive: true });
    writeFileSync(wrapperCli, '');
    assert.equal(resolveOrcaUnpacked(wrapperCli, sub, path.join(macApp, 'Resources')), macClient);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
