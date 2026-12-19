import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

test('CLI: --help and -h print usage and exit 0', async () => {
  for (const flag of ['--help', '-h']) {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['cli.js', flag]);
    assert.match(stdout, /Usage: seo-geo-audit <url>/);
    assert.match(stdout, /--json/);
    assert.match(stdout, /--trading/);
    assert.equal(stderr, '');
  }
});

test('CLI: missing URL, unknown flags, and conflicting trading flags exit 2', async () => {
  const badArgs = [
    [],
    ['--unknown', 'https://example.com'],
    ['-x', 'https://example.com'],
    ['https://example.com', '--trading', '--no-trading'],
    ['https://example.com', 'https://example.org'],
  ];
  for (const args of badArgs) {
    await assert.rejects(
      execFileAsync(process.execPath, ['cli.js', ...args]),
      (err) => err.code === 2 && /Usage:/.test(err.stderr),
      `args: ${args.join(' ')}`,
    );
  }
});
