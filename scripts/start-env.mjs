#!/usr/bin/env node
/* global process, console */
/**
 * Start-file environment reader (#67, #79).
 *
 * The double-click start files need the same PORT / AQ_TOKEN the server
 * will use, including values that live only in `.env` next to them
 * (#64), plus the real session-token file path (which moves with
 * AQ_DATA_DIR). That logic used to be inline JavaScript inside
 * start.bat / start.sh / start.command. In cmd.exe it was broken three
 * ways at once: `\"` is not an escaped quote there, so the `for /f`
 * command closed early and the script died with a syntax error; the
 * `!` signs in the script were eaten by delayed expansion; and `'%27'`
 * was read as batch argument 2 followed by `7'`. Keeping the code in
 * this file means no JavaScript has to survive cmd quoting at all.
 *
 * Usage: node scripts/start-env.mjs [bat|shell]
 * Prints KEY=value lines the caller assigns:
 *   PORT       effective port (shell wins, then .env, else 4600;
 *              an invalid or empty value falls back to 4600)
 *   TOKENQ     AQ_TOKEN URL-encoded, safe to embed unquoted in both
 *              cmd (delayed expansion: no `!` left) and POSIX shell
 *              (no quotes/parens left); empty when no token is set
 *   TOKEN_FILE absolute path of the generated session-token file,
 *              honouring AQ_DATA_DIR from the shell (the server only
 *              accepts AQ_DATA_DIR from the shell, never from .env)
 * In `shell` format TOKEN_FILE is single-quoted for `eval`; in `bat`
 * format it is raw (cmd's `for /f` keeps the rest of the line) and a
 * TOKEN_FILE_PS twin is printed with single quotes doubled, for the
 * PowerShell helper's single-quoted string.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const format = process.argv[2] === 'shell' ? 'shell' : 'bat';

// Mirror server/config.ts loadDotEnv for the two keys the start files
// need: shell values win, empty values mean "not set", quoted values
// keep their contents, unquoted values lose a trailing ` # comment`,
// and the first occurrence of a key wins.
const fromDotEnv = {};
try {
  for (const line of readFileSync(join(process.cwd(), '.env'), 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    if (key !== 'PORT' && key !== 'AQ_TOKEN') continue;
    let value = match[2].trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2);
    value = quoted ? value.slice(1, -1) : value.replace(/\s+#.*$/, '').trim();
    if (value && !(key in fromDotEnv)) fromDotEnv[key] = value;
  }
} catch {
  /* no .env: shell values and defaults below still apply */
}

const rawPort = Number(process.env.PORT || fromDotEnv.PORT);
const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 4600;

// encodeURIComponent leaves ! ' ( ) * unescaped. Each of those breaks
// one of the callers: `!` pairs are eaten by cmd delayed expansion,
// `'` ends a shell/PowerShell quoted string, and ( ) break unquoted
// shell words. Encode them too; the server decodes the query token
// back to the raw value.
const token = process.env.AQ_TOKEN || fromDotEnv.AQ_TOKEN || '';
const tokenQ = encodeURIComponent(token).replace(
  /[!'()*]/g,
  (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
);

const dataDir = process.env.AQ_DATA_DIR ? resolve(process.env.AQ_DATA_DIR) : join(process.cwd(), 'data');
const tokenFile = join(dataDir, '.session-token');

console.log(`PORT=${port}`);
console.log(`TOKENQ=${tokenQ}`);
if (format === 'shell') {
  console.log(`TOKEN_FILE='${tokenFile.replace(/'/g, `'\\''`)}'`);
} else {
  console.log(`TOKEN_FILE=${tokenFile}`);
  console.log(`TOKEN_FILE_PS=${tokenFile.replace(/'/g, "''")}`);
}
