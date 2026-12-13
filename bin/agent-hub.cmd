@echo off
setlocal
set "AGENT_HUB_CALLER_CWD=%CD%"
cd /d "%~dp0.."
if defined WORKBUDDY_NODE_BIN (set "NODE_BIN=%WORKBUDDY_NODE_BIN%") else (set "NODE_BIN=node")
"%NODE_BIN%" "%~dp0..\dist\platform\cli.js" %*
