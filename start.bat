@echo off
rem Agent Quarter - double-click start (Windows).
rem Checks Node, installs and builds on first run, starts the local server,
rem and opens your browser. Your data and API key stay on this computer.
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Agent Quarter

if "%PORT%"=="" set PORT=4600
set URL=http://127.0.0.1:%PORT%

where node >nul 2>nul
if errorlevel 1 goto :no_node
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 20 goto :old_node
where npm >nul 2>nul
if errorlevel 1 goto :no_npm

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
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "$u='%URL%'; for($i=0;$i -lt 60;$i++){ try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 ($u + '/api/health') | Out-Null; Start-Process $u; break } catch { Start-Sleep -Milliseconds 500 } }"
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
