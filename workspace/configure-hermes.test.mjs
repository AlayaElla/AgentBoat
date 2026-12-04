import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { cliBridge } from '../coordinator/scripts/cli-bridge.mjs';

test('Hermes setup reaches the installed connection API and preserves files on rejection', async t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'agentboat-hermes-'));
  const entry = path.join(temp, 'entry'), home = path.join(temp, 'home'), profile = path.join(temp, 'profile');
  t.after(() => {
    assert.equal(path.dirname(temp), os.tmpdir());
    assert.match(path.basename(temp), /^agentboat-hermes-/);
    rmSync(temp, { recursive: true, force: true });
  });
  for (const file of ['workspace/configure-hermes.py', 'workspace/skill/agentboat-hermes', 'coordinator/scripts/cli-bridge.mjs', 'coordinator/scripts/orca-cli.mjs'])
    cpSync(new URL('../' + file, import.meta.url), path.join(entry, file), { recursive: true });
  mkdirSync(home);
  const config = path.join(home, 'config.yaml'), envFile = path.join(home, '.env');
  const original = '{"existing":"keep"}', envOriginal = 'PERSONAL=keep\n';
  writeFileSync(config, original);
  writeFileSync(envFile, envOriginal);
  writeFileSync(path.join(temp, 'hermes_yaml.py'), 'import json\nYAMLError = ValueError\nsafe_load = json.loads\ndef safe_dump(value, **options):\n    return json.dumps(value)\n');
  const before = process.env.ORCA_USER_DATA_PATH;
  let host;
  try {
    process.env.ORCA_USER_DATA_PATH = profile;
    host = cliBridge({ panels: { handle() {} } });
  } finally {
    if (before === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = before;
  }
  t.after(() => host.stop());
  let reject = true;
  const calls = [];
  host.api.panels.handle('workspace.connections', input => {
    if (reject) throw Error('fixture rejection');
    calls.push(input);
    return input.operation === 'read' ? [] : { a2a: { error: '', listening: 'http://127.0.0.1:9901' } };
  });
  await host.start();
  const run = () => promisify(execFile)(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-I', '-B', '-c', 'import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); runpy.run_path(sys.argv.pop(1), run_name="__main__")',
      temp, path.join(entry, 'workspace/configure-hermes.py')],
    { env: { ...process.env, HERMES_HOME: home, ORCA_USER_DATA_PATH: profile, NODE_OPTIONS: '' }, windowsHide: true });
  await assert.rejects(run(), /settings request failed/);
  assert.equal(readFileSync(config, 'utf8'), original);
  assert.equal(readFileSync(envFile, 'utf8'), envOriginal);
  reject = false;
  const { stdout, stderr } = await run();
  assert.deepEqual(calls.map(input => input.operation), ['read', 'save']);
  const saved = calls[1], installed = JSON.parse(readFileSync(config, 'utf8'));
  assert.equal(saved.name, 'Hermes');
  assert.equal(saved.type, 'a2a');
  assert.equal(installed.existing, 'keep');
  assert.equal(installed.a2a_agents['orca-main'].auth.token, saved.inboundToken);
  assert.equal(readFileSync(envFile, 'utf8').split(/\r?\n/)[0], 'PERSONAL=keep');
  assert.ok(readFileSync(envFile, 'utf8').includes('A2A_BEARER_TOKEN=' + saved.outboundToken));
  for (const token of [saved.inboundToken, saved.outboundToken]) {
    assert.ok(token.length >= 32);
    assert.ok(!(stdout + stderr).includes(token));
  }
  assert.equal(JSON.parse(stdout).configured, true);
});
