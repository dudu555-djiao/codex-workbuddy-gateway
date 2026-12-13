@echo off
setlocal
cd /d "%~dp0.."
if defined WORKBUDDY_NODE_BIN (set "NODE_BIN=%WORKBUDDY_NODE_BIN%") else (set "NODE_BIN=node")
"%NODE_BIN%" "%~dp0..\dist\desktop-worker-cli.js" %*
