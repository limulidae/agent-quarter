import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Regression tests for issues #30 (start files tested on Windows/macOS),
// #31 (SECURITY.md), and #32 (v0.1.0 release). These pin the public
// promises — CI really runs the start files, the security policy says how
// to report privately, and the download step points at the release — so a
// future edit cannot silently drop them.

const root = process.cwd();
const read = (f: string) => readFileSync(join(root, f), 'utf8');

test('#30: CI runs start.bat on Windows and start.command on macOS with a health + second-run check', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /runs-on:\s*windows-latest/);
  assert.match(ci, /runs-on:\s*macos-latest/);
  assert.match(ci, /start\.bat/);
  assert.match(ci, /start\.command/);
  // Both jobs wait for the health endpoint and assert the second run is a
  // no-op install/build (the hash stamps working).
  assert.ok((ci.match(/\/api\/health/g) ?? []).length >= 2);
  assert.match(ci, /Second run installs and builds nothing/);
  assert.match(ci, /AQ_NO_OPEN/);
});

test('#30: start scripts honor AQ_NO_OPEN without changing double-click behavior', () => {
  for (const f of ['start.sh', 'start.command']) {
    const text = read(f);
    assert.match(text, /AQ_NO_OPEN/, `${f} must support AQ_NO_OPEN`);
    // The browser still opens by default (#64: OPEN_URL is URL plus
    // the ?token= from .env when one is set).
    assert.match(text, /open "\$\{OPEN_URL\}"/, `${f} must still open the browser by default`);
  }
  const bat = read('start.bat');
  assert.match(bat, /AQ_NO_OPEN/);
  assert.match(bat, /Start-Process/, 'start.bat must still open the browser by default');
  // Windows batch files need CRLF or cmd can fail to find goto labels.
  assert.ok(!/(?<!\r)\n/.test(bat), 'start.bat must keep CRLF line endings');
});

test('#31: SECURITY.md covers supported versions, private reporting, and the localhost warning', () => {
  assert.ok(existsSync(join(root, 'SECURITY.md')), 'SECURITY.md must exist');
  const security = read('SECURITY.md');
  assert.match(security, /0\.1\.x/);
  assert.match(security, /Report a vulnerability/);
  assert.match(security, /security\/advisories\/new/);
  assert.match(security, /do not open a public issue/i);
  assert.match(security, /Do not expose the port to your\s+LAN or the public internet/);
  assert.match(security, /config\.local\.json/);
  // Linked from both READMEs (EN + zh-TW parity).
  assert.match(read('README.md'), /\(SECURITY\.md\)/);
  assert.match(read('README.zh-TW.md'), /\(SECURITY\.md\)/);
});

test('#32: changelog ships 0.1.0 dated, with an empty Unreleased on top and no duplicate 0.1.0 section', () => {
  const changelog = read('CHANGELOG.md');
  const headings = changelog.match(/^## \[.+\].*$/gm) ?? [];
  assert.equal(headings[0], '## [Unreleased]');
  assert.match(headings[1] ?? '', /^## \[0\.1\.0\] - \d{4}-\d{2}-\d{2}$/);
  assert.equal(headings.filter((h) => h.startsWith('## [0.1.0]')).length, 1, 'exactly one [0.1.0] section');
  // package.json version matches the released changelog version.
  const pkg = JSON.parse(read('package.json')) as { version: string };
  assert.equal(pkg.version, '0.1.0');
});

test('download step points at double-click packages, not source (EN + zh-TW)', () => {
  for (const f of ['README.md', 'README.zh-TW.md']) {
    const text = read(f);
    assert.match(
      text,
      /https:\/\/github\.com\/limulidae\/agent-quarter\/releases\/latest/,
      `${f} must link the latest release`,
    );
    // Per-OS packages with the runtime bundled: no Node/npm install
    // may be part of the non-technical path.
    assert.match(text, /AgentQuarter-.*-win-x64\.zip/, `${f} must name the Windows package`);
    assert.match(text, /AgentQuarter-.*-darwin-arm64\.zip/, `${f} must name the Mac package`);
    assert.match(text, /AgentQuarter-.*-linux-x64\.tar\.gz/, `${f} must name the Linux package`);
    assert.doesNotMatch(text, /Source code \(zip\)/, `${f} must not send users to source code`);
    assert.doesNotMatch(text, /Download ZIP/, `${f} must not send users to Code → Download ZIP`);
    // Upgrade story is part of the public promise.
    assert.match(text, /AgentQuarter/, `${f} must say where data lives`);
  }
});

test('release workflow packages every OS on tag and smoke-tests natively', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /tags: \['v\*'\]/);
  for (const target of ['win-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64']) {
    assert.match(wf, new RegExp(target), `release workflow must build ${target}`);
  }
  assert.match(wf, /scripts\/package\.mjs/);
  assert.match(wf, /AQ_SMOKE/);
  assert.match(wf, /gh release (create|upload)/);
  const notes = read('docs/release-notes.md');
  assert.match(notes, /SmartScreen/);
  assert.match(notes, /Upgrading/);
});
