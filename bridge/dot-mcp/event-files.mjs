import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, rmdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const stat = file => lstatSync(file, { throwIfNoEntry: false });
function check(ok) { if (!ok) throw Error('Unsafe event file'); }
export function inspect(file, create = false) {
  const target = path.resolve(file);
  const root = path.parse(target).root;
  const names = target.slice(root.length).split(path.sep);
  check(names.every(n => n && (process.platform !== 'win32' || !n.includes(':'))));
  let dir = root;
  for (const part of names.slice(0, -1)) {
    dir = path.join(dir, part);
    if (!stat(dir)) {
      if (!create) return;
      try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    check(stat(dir).isDirectory());
  }
  const info = stat(target);
  if (info) check(info.isFile() && info.nlink === 1);
  return info;
}

let sid;
function restrict(file) {
  if (process.platform !== 'win32') return;
  const run = (exe, args) => execFileSync(path.join(process.env.SystemRoot, 'System32', exe), args,
    { windowsHide: true, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  sid ??= run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/S-1-\d+(?:-\d+)+/)[0];
  run('icacls.exe', [file, '/inheritance:r', '/grant:r', '*' + sid + ':F']);
}

export function saveSubscriptions(file, rows) {
  inspect(file, true);
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      // Lock down the empty file before writing the first byte of callback data.
      restrict(temp);
      writeFileSync(fd, JSON.stringify(rows));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

const maxQueue = 2 * 1024 * 1024;
function pinned(file, flags, info) {
  const fd = openSync(file, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const opened = fstatSync(fd);
    check(opened.isFile() && opened.nlink === 1 && opened.ino === info.ino && opened.dev === info.dev);
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}

export function readBytes(file, info, offset = 0, limit = 8 * 1024 * 1024) {
  check(info.size >= offset && info.size <= limit);
  const fd = pinned(file, constants.O_RDONLY, info);
  try {
    const bytes = Buffer.alloc(info.size - offset);
    check(readSync(fd, bytes, 0, bytes.length, offset) === bytes.length);
    return bytes;
  } finally { closeSync(fd); }
}

export async function appendAlert(file, alert) {
  const bytes = Buffer.from(JSON.stringify(alert) + '\n');
  check(bytes.length <= 128 * 1024);
  inspect(file, true);
  // Serialize rotation across short-lived CLI writers. Never follow or steal another writer's lock.
  const lock = file + '.lock';
  for (let attempt = 0; ; attempt++) {
    try { mkdirSync(lock, { mode: 0o700 }); break; }
    catch (e) { if (e.code !== 'EEXIST' || attempt >= 100) throw e; await delay(20); }
  }
  try {
    let info = inspect(file);
    if (info && info.size + bytes.length > maxQueue) {
      inspect(file + '.1');
      renameSync(file, file + '.1');
      info = undefined;
    }
    const fd = info ? pinned(file, constants.O_WRONLY | constants.O_APPEND, info) : openSync(file, 'ax', 0o600);
    try {
      if (!info) restrict(file);
      check(writeSync(fd, bytes) === bytes.length);
    } finally { closeSync(fd); }
  } finally { rmdirSync(lock); }
}

export function tailAlerts(file, receive) {
  let last = inspect(file, true);
  let offset = last?.size ?? 0; // existing records predate this monitor
  function consume(source, info) {
    const bytes = readBytes(source, info, offset, maxQueue);
    const end = bytes.lastIndexOf(10) + 1;
    if (!end) return;
    offset += end;
    for (const line of bytes.subarray(0, end).toString().split('\n')) {
      if (!line) continue;
      try { receive(JSON.parse(line)); } catch { /* isolate malformed lines */ }
    }
  }
  return () => {
    const info = inspect(file);
    if (!info) return;
    if (last && (last.ino !== info.ino || last.dev !== info.dev || info.size < offset)) {
      const old = inspect(file + '.1');
      if (old?.ino === last.ino && old.dev === last.dev && old.size > offset) consume(file + '.1', old);
      offset = 0;
    }
    last = info;
    if (info.size > offset) consume(file, info);
  };
}
