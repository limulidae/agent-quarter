@echo off
rem Agent Quarter - double-click start (Windows).
rem Checks Node, installs and builds on first run, starts the local server,
rem and opens your browser. Your data and API key stay on this computer.
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Agent Quarter

where node >nul 2>nul
if errorlevel 1 goto :no_node
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 20 goto :old_node
where npm >nul 2>nul
if errorlevel 1 goto :no_npm

rem PORT / AQ_TOKEN may live in .env next to this script (#64): the
rem server reads .env too, so the browser must open the same port -
rem and carry the token - or the page loads with no data. Shell values
rem win, empty values mean "not set", and an invalid PORT falls back
rem to 4600 instead of a random port nobody opens. The token is only
rem ever handled URL-encoded here; the server reads the raw value.
for /f "tokens=1,* delims==" %%a in ('node -e "const fs=require('fs');let e={};try{for(const l of fs.readFileSync('.env','utf8').split(/\r?\n/)){const m=/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(l);if(!m)continue;let v=m[2].trim();const q=(v.startsWith('\"')&&v.endsWith('\"')&&v.length>=2)||(v.startsWith(String.fromCharCode(39))&&v.endsWith(String.fromCharCode(39))&&v.length>=2);v=q?v.slice(1,-1):v.replace(/\s+#.*$/,'').trim();if(v&&!(m[1]in e))e[m[1]]=v;}}catch{}const port=Number(process.env.PORT||e.PORT);console.log('PORT='+((Number.isInteger(port)&&port>=1&&port<=65535)?port:4600));console.log('TOKENQ='+encodeURIComponent(process.env.AQ_TOKEN||e.AQ_TOKEN||'').replace(/'/g,'%27'));"') do set %%a=%%b
if "%PORT%"=="" set PORT=4600
set URL=http://127.0.0.1:%PORT%
set OPEN_URL=%URL%
if not "%TOKENQ%"=="" set OPEN_URL=%URL%/?token=%TOKENQ%

rem Rebuild when the source changed since the last successful build (e.g.
rem after git pull / downloading a newer ZIP), reinstall when dependencies
rem changed since the last successful install, and repair a half-finished
rem install (node_modules exists but npm never completed).
rem Delayed expansion (!VAR!) is required: %VAR% inside a parenthesized
rem block expands when cmd parses the block, before the block runs.
set STAMP_FILE=.aq-build-stamp
set DEPS_STAMP_FILE=.aq-deps-stamp
for /f %%h in ('node -e "const fs=require('fs'),crypto=require('crypto');const h=crypto.createHash('sha256');for(const f of ['package.json','package-lock.json'])if(fs.existsSync(f)){h.update(f);h.update(fs.readFileSync(f));}console.log(h.digest('hex'));"') do set DEPS_HASH=%%h
for /f %%h in ('node -e "const fs=require('fs'),crypto=require('crypto'),path=require('path');const h=crypto.createHash('sha256');const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(e.isFile()){h.update(p);h.update(fs.readFileSync(p));}}};for(const f of ['package.json','package-lock.json','index.html','vite.config.ts','tsconfig.json','tsconfig.server.json'])if(fs.existsSync(f)){h.update(f);h.update(fs.readFileSync(f));}for(const d of ['src','server','shared'])if(fs.existsSync(d))walk(d);console.log(h.digest('hex'));"') do set SOURCE_HASH=%%h
set NEED_INSTALL=0
if not exist node_modules set NEED_INSTALL=1
if not exist node_modules\.package-lock.json set NEED_INSTALL=1
if not exist %DEPS_STAMP_FILE% set NEED_INSTALL=1
if exist %DEPS_STAMP_FILE% (
  set /p DEPS_STAMP_HASH=<%DEPS_STAMP_FILE%
  if not "!DEPS_STAMP_HASH!"=="%DEPS_HASH%" set NEED_INSTALL=1
)
if "!NEED_INSTALL!"=="1" (
  echo Installing dependencies ^(this can take a minute^)...
  call npm install
  if errorlevel 1 goto :install_failed
  <nul set /p "=%DEPS_HASH%" >%DEPS_STAMP_FILE%
)
set NEED_BUILD=0
if not exist dist\index.html set NEED_BUILD=1
if not exist dist-server\server\index.js set NEED_BUILD=1
if not exist %STAMP_FILE% set NEED_BUILD=1
if exist %STAMP_FILE% (
  set /p STAMP_HASH=<%STAMP_FILE%
  if not "!STAMP_HASH!"=="%SOURCE_HASH%" set NEED_BUILD=1
)
if "!NEED_BUILD!"=="1" (
  echo Building Agent Quarter...
  call npm run build
  if errorlevel 1 goto :build_failed
  <nul set /p "=%SOURCE_HASH%" >%STAMP_FILE%
)
goto :run

:run
echo.
echo Starting Agent Quarter at %URL%
echo Keep this window open while you use it. Press Ctrl+C to stop.
echo.
rem Open the browser once the server answers (background PowerShell helper).
rem AQ_NO_OPEN=1 (used by CI) skips the browser and the failure pause.
if "%AQ_NO_OPEN%"=="1" goto :serve
rem No AQ_TOKEN configured: the server generated one into
rem data\.session-token so local processes (including agent employees)
rem cannot call the API and approve their own work. The helper reads it
rem after health passes and carries it into the browser once.
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "$u='%URL%'; $open='%OPEN_URL%'; for($i=0;$i -lt 60;$i++){ try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 ($u + '/api/health') | Out-Null; if($open -notmatch 'token='){ try { $t=(Get-Content 'data\.session-token' -Raw).Trim(); if($t){ $open=$u+'/?token='+[uri]::EscapeDataString($t) } } catch {} }; Start-Process $open; break } catch { Start-Sleep -Milliseconds 500 } }"
:serve
node dist-server\server\index.js
if errorlevel 1 goto :server_failed
goto :end

:no_node
echo.
echo Agent Quarter could not start: Node.js is not installed.
echo Please install the LTS version from https://nodejs.org and then double-click this file again.
goto :pause_end

:old_node
echo.
echo Agent Quarter could not start: Node.js 20 or newer is needed.
echo Please update Node.js from https://nodejs.org and then double-click this file again.
goto :pause_end

:no_npm
echo.
echo Agent Quarter could not start: npm was not found.
echo Please reinstall Node.js ^(LTS^) from https://nodejs.org - npm is included - and try again.
goto :pause_end

:install_failed
echo.
echo Installing dependencies failed. Check your internet connection and double-click this file again.
goto :pause_end

:build_failed
echo.
echo The build failed. Please double-click this file again; if it keeps failing, see the README.
goto :pause_end

:server_failed
echo.
echo The server stopped with an error. Is port %PORT% already in use by another app?
echo Close that app ^(or set PORT to a free port^) and double-click this file again.
goto :pause_end

:pause_end
echo.
if not "%AQ_NO_OPEN%"=="1" pause

:end
endlocal
