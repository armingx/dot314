import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { test } from 'node:test';

const url = new URL('./index.ts', import.meta.url);
const source = stripTypeScriptTypes(fs.readFileSync(url, 'utf8'))
  .replace(/^import[\s\S]*?from ["'][^"']+["'];?\s*$/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(url.href))
  .replace('export default function', 'function register');
const terminals = JSON.stringify({ result: { terminals: [
  { handle: 'term_other', tabId: 'tab', leafId: 'other' },
  { handle: 'term_current', tabId: 'tab', leafId: 'current' },
] } });
const config = { launchMode: 'split', splitDirectionPreferences: ['right'], preserveFocus: true };

function fixture(platform = 'linux') {
  const env = { ORCA_WORKTREE_ID: 'repo::/work', ORCA_TERMINAL_HANDLE: 'term_current' };
  const context = vm.createContext({ fs, os, path, fileURLToPath, Buffer, process: { platform, env }, console });
  vm.runInContext(source, context);
  const calls = [];
  const pi = { exec: async (_cmd, args) => {
    calls.push(args);
    return { code: 0, stdout: args[1] === 'list' ? terminals : '{}', stderr: '' };
  } };
  return { context, env, calls, pi };
}

function decodePowerShellCommand(command) {
  const match = command.match(/^powershell\.exe -NoLogo -NoProfile -EncodedCommand ([A-Za-z0-9+/=]+)$/);
  assert.ok(match, 'Windows startup must explicitly launch PowerShell with an encoded script');
  return Buffer.from(match[1], 'base64').toString('utf16le');
}

test('Orca handle and legacy routing reject stale handles', async () => {
  const { context, env, calls, pi } = fixture();
  assert.equal(context.detectTerminalBackend(), 'orca');
  assert.equal(context.parseOrcaTerminalHandle(terminals, undefined, 'term_current'), 'term_current');
  assert.equal(context.parseOrcaTerminalHandle(terminals, 'tab:current'), 'term_current');
  assert.equal(context.parseOrcaTerminalHandle(terminals, 'tab:current', 'stale'), undefined);
  assert.equal(context.parseOrcaTerminalHandle('invalid', undefined, 'term_current'), undefined);
  env.ORCA_TERMINAL_HANDLE = 'stale';
  assert.equal((await context.openInOrca(pi, '/tmp/fork.jsonl', config, '/tmp')).opened, false);
  assert.deepEqual(calls.map(args => args[1]), ['list']);
  delete env.ORCA_TERMINAL_HANDLE;
  env.ORCA_PANE_KEY = 'tab:current';
  assert.equal(context.detectTerminalBackend(), 'orca');
  calls.length = 0;
  assert.equal((await context.openInOrca(pi, '/tmp/fork.jsonl', config, '/tmp')).opened, true);
  assert.equal(calls[1][3], 'term_current');
});

for (const platform of ['darwin', 'linux']) {
  test(`Orca ${platform}: preserve POSIX quoting, split target, direction, and focus`, async () => {
    const { context, calls, pi } = fixture(platform);
    assert.equal((await context.openInOrca(pi, '/tmp/fork.jsonl', config, "/tmp/user's project")).opened, true);
    assert.deepEqual(calls.map(args => args[1]), ['list', 'split', 'switch']);
    assert.equal(calls[1][3], 'term_current');
    assert.equal(calls[1][5], 'vertical');
    assert.equal(calls[1][7], "cd '/tmp/user'\\''s project' && pi --session '/tmp/fork.jsonl'");
    calls.length = 0;
    const downConfig = { ...config, splitDirectionPreferences: ['down'], preserveFocus: false };
    assert.equal((await context.openInOrca(pi, '/tmp/fork.jsonl', downConfig, '/tmp')).opened, true);
    assert.equal(calls[1][5], 'horizontal');
    assert.deepEqual(calls.map(args => args[1]), ['list', 'split']);
  });
}

test('Orca Windows: encode literal paths without relying on the configured shell', async () => {
  const { context, calls, pi } = fixture('win32');
  const cwd = String.raw`C:\user's ‘中文’ ‚project‛ $HOME & [project] %PATH%`;
  const forkFile = String.raw`C:\sessions\fork's ‘session’ ‚quoted‛ $HOME & [session] %PATH%.jsonl`;
  assert.equal((await context.openInOrca(pi, forkFile, config, cwd)).opened, true);
  assert.deepEqual(calls.map(args => args[1]), ['list', 'split', 'switch']);
  assert.equal(calls[1][3], 'term_current');
  assert.equal(calls[1][5], 'vertical');
  assert.equal(decodePowerShellCommand(calls[1][7]), [
    "$ErrorActionPreference = 'Stop'",
    String.raw`Set-Location -LiteralPath 'C:\user''s ‘‘中文’’ ‚‚project‛‛ $HOME & [project] %PATH%'`,
    String.raw`pi --session 'C:\sessions\fork''s ‘‘session’’ ‚‚quoted‛‛ $HOME & [session] %PATH%.jsonl'`,
    'exit $LASTEXITCODE',
  ].join('; '));
  calls.length = 0;
  const downConfig = { ...config, splitDirectionPreferences: ['down'], preserveFocus: false };
  assert.equal((await context.openInOrca(pi, forkFile, downConfig, cwd)).opened, true);
  assert.equal(calls[1][5], 'horizontal');
  assert.deepEqual(calls.map(args => args[1]), ['list', 'split']);
});

test('Orca POSIX startup resumes the exact fork in the requested directory', {
  skip: process.platform === 'win32',
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-orca-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "user's ‘中文’ ‚project‛ $HOME & [project] %PATH%");
  fs.mkdirSync(cwd);
  const forkFile = path.join(cwd, "fork's ‘session’ ‚quoted‛ $HOME & [session] %PATH%.jsonl");
  const { context } = fixture(process.platform);
  const command = context.buildOrcaBranchCommand(forkFile, cwd);
  const result = spawnSync('sh', ['-c', `pi() { printf '%s\\n' "$PWD" "$@"; }; ${command}`], {
    encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split('\n'), [cwd, '--session', forkFile]);
});

for (const missingDirectory of [false, true]) {
  test(`Orca PowerShell: ${missingDirectory ? 'stop when the directory is missing' : 'preserve literal paths and the Pi exit code'}`, {
    skip: process.platform !== 'win32',
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-orca-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cwd = path.join(dir, "user's ‘中文’ ‚project‛ $HOME & [project] %PATH%");
    if (!missingDirectory) fs.mkdirSync(cwd);
    const forkFile = path.join(cwd, "fork's ‘session’ ‚quoted‛ $HOME & [session] %PATH%.jsonl");
    const { context } = fixture('win32');
    const script = decodePowerShellCommand(context.buildOrcaBranchCommand(forkFile, cwd));
    // Substitute only the interactive Pi process; execute the generated script in PowerShell 5.1.
    const stub = `function pi {
      $record = @{ cwd = (Get-Location).Path; args = @($args) } | ConvertTo-Json -Compress
      [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($record)))
      $global:LASTEXITCODE = 23
    }`;
    const result = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-EncodedCommand',
      Buffer.from(`${stub}; ${script}`, 'utf16le').toString('base64'),
    ], { encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    if (missingDirectory) {
      assert.equal(result.status, 1);
      assert.equal(result.stdout.trim(), '', 'Pi must not start in the wrong directory');
    } else {
      assert.equal(result.status, 23, result.stderr);
      const record = JSON.parse(Buffer.from(result.stdout.trim(), 'base64').toString('utf8'));
      assert.equal(record.cwd, cwd);
      assert.deepEqual(record.args, ['--session', forkFile]);
    }
  });
}
