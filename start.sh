#!/usr/bin/env bash
# Agent Quarter — double-click / one-command start (macOS & Linux).
# Checks Node, installs and builds on first run, starts the local server,
# and opens your browser. Your data and API key stay on this computer.
set -u
cd "$(dirname "$0")" || exit 1


fail() {
  echo ""
  echo "Agent Quarter could not start: $1"
  echo ""
  # Keep the window open when double-clicked (macOS Terminal) so the
  # message can be read; harmless in a normal terminal.
  if [ -t 0 ] && [ -z "${AQ_NO_OPEN:-}" ]; then read -r -p "Press Enter to close..." _ || true; fi
  exit 1
}

if ! command -v node >/dev/null 2>&1; then
  fail "Node.js is not installed. Please install the LTS version from https://nodejs.org and then run this again."
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "${NODE_MAJOR}" -lt 20 ] 2>/dev/null; then
  fail "Node.js 20 or newer is needed (you have $(node --version 2>/dev/null)). Please update from https://nodejs.org and then run this again."
fi
if ! command -v npm >/dev/null 2>&1; then
  fail "npm was not found. Please reinstall Node.js (LTS) from https://nodejs.org — npm is included — and then run this again."
fi

# PORT / AQ_TOKEN may live in .env next to this script (#64): the
# server reads .env too, so the browser must open the same port —
# and carry the token — or the page loads with no data. Shell values
# win, empty values mean "not set", and an invalid PORT falls back
# to 4600 instead of a random port nobody opens.
eval "$(node -e "const fs=require('fs');let e={};try{for(const l of fs.readFileSync('.env','utf8').split(/\r?\n/)){const m=/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(l);if(!m)continue;let v=m[2].trim();const q=(v.startsWith('\"')&&v.endsWith('\"')&&v.length>=2)||(v.startsWith(String.fromCharCode(39))&&v.endsWith(String.fromCharCode(39))&&v.length>=2);v=q?v.slice(1,-1):v.replace(/\s+#.*$/,'').trim();if(v&&!(m[1]in e))e[m[1]]=v;}}catch{}const port=Number(process.env.PORT||e.PORT);console.log('PORT=\\''+((Number.isInteger(port)&&port>=1&&port<=65535)?port:4600)+'\\'');console.log('TOKENQ=\\''+encodeURIComponent(process.env.AQ_TOKEN||e.AQ_TOKEN||'').replace(/'/g,'%27')+'\\'');" 2>/dev/null)"
PORT="${PORT:-4600}"
URL="http://127.0.0.1:${PORT}"
OPEN_URL="${URL}"
if [ -n "${TOKENQ:-}" ]; then OPEN_URL="${URL}/?token=${TOKENQ}"; fi

# Rebuild when the source changed since the last successful build (e.g.
# after git pull / downloading a newer ZIP), reinstall when dependencies
# changed since the last successful install, and repair a half-finished
# install (node_modules exists but npm never completed).
STAMP_FILE=".aq-build-stamp"
DEPS_STAMP_FILE=".aq-deps-stamp"
DEPS_HASH="$(node -e "const fs=require('fs'),crypto=require('crypto');const h=crypto.createHash('sha256');for(const f of ['package.json','package-lock.json'])if(fs.existsSync(f)){h.update(f);h.update(fs.readFileSync(f));}console.log(h.digest('hex'));" 2>/dev/null || echo unknown)"
SOURCE_HASH="$(node -e "const fs=require('fs'),crypto=require('crypto'),path=require('path');const h=crypto.createHash('sha256');const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(e.isFile()){h.update(p);h.update(fs.readFileSync(p));}}};for(const f of ['package.json','package-lock.json','index.html','vite.config.ts','tsconfig.json','tsconfig.server.json'])if(fs.existsSync(f)){h.update(f);h.update(fs.readFileSync(f));}for(const d of ['src','server','shared'])if(fs.existsSync(d))walk(d);console.log(h.digest('hex'));" 2>/dev/null || echo unknown)"
NEED_INSTALL=0
if [ ! -d node_modules ] || [ ! -f node_modules/.package-lock.json ]; then NEED_INSTALL=1; fi
if [ ! -f "${DEPS_STAMP_FILE}" ] || [ "$(cat "${DEPS_STAMP_FILE}" 2>/dev/null)" != "${DEPS_HASH}" ]; then NEED_INSTALL=1; fi
if [ "${NEED_INSTALL}" = "1" ]; then
  echo "Installing dependencies (this can take a minute)..."
  npm install || fail "Installing dependencies failed. Check your internet connection and run this again."
  printf '%s' "${DEPS_HASH}" > "${DEPS_STAMP_FILE}"
fi
NEED_BUILD=0
if [ ! -f dist/index.html ] || [ ! -f dist-server/server/index.js ]; then NEED_BUILD=1; fi
if [ ! -f "${STAMP_FILE}" ] || [ "$(cat "${STAMP_FILE}" 2>/dev/null)" != "${SOURCE_HASH}" ]; then NEED_BUILD=1; fi
if [ "${NEED_BUILD}" = "1" ]; then
  echo "Building Agent Quarter..."
  npm run build || fail "The build failed. Please run this again; if it keeps failing, see the README troubleshooting notes."
  printf '%s' "${SOURCE_HASH}" > "${STAMP_FILE}"
fi

echo ""
echo "Starting Agent Quarter at ${URL}"
echo "Keep this window open while you use it. Press Ctrl+C to stop."
echo ""

PORT="${PORT}" node dist-server/server/index.js &
SERVER_PID=$!
trap 'kill "${SERVER_PID}" 2>/dev/null; exit 0' INT TERM

# Wait until the server answers (up to ~30s), then open the browser.
READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    fail "The server stopped unexpectedly. Is port ${PORT} already in use by another app? Close it (or set PORT to a free port) and run this again."
  fi
  if node -e "fetch('${URL}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    READY=1
    break
  fi
  sleep 0.5
done

# No AQ_TOKEN configured: the server generated one into
# data/.session-token so local processes (including agent employees)
# cannot call the API and approve their own work. Carry it into the
# browser once; the page trades it for a session cookie.
if [ "${READY}" = "1" ] && [ -z "${TOKENQ:-}" ] && [ -f data/.session-token ]; then
  SESSION_TOKEN="$(tr -d '\r\n' < data/.session-token)"
  if [ -n "${SESSION_TOKEN}" ]; then OPEN_URL="${URL}/?token=${SESSION_TOKEN}"; fi
fi
if [ "${READY}" = "1" ] && [ -n "${AQ_NO_OPEN:-}" ]; then
  echo "Agent Quarter is ready at ${URL} (AQ_NO_OPEN set: not opening a browser)."
elif [ "${READY}" = "1" ]; then
  case "$(uname -s)" in
    Darwin) open "${OPEN_URL}" >/dev/null 2>&1 || echo "Open ${URL} in your browser." ;;
    *) if command -v xdg-open >/dev/null 2>&1; then xdg-open "${OPEN_URL}" >/dev/null 2>&1 || echo "Open ${URL} in your browser."; else echo "Open ${URL} in your browser."; fi ;;
  esac
else
  echo "The server is taking a while. Try opening ${URL} in your browser."
fi

wait "${SERVER_PID}"
STATUS=$?
if [ "${STATUS}" -ne 0 ]; then
  fail "The server stopped with an error (code ${STATUS}). Is port ${PORT} already in use?"
fi
