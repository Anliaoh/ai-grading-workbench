@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "ELECTRON_RUN_AS_NODE="
REM 用本地安装的 electron 启动；若 electron 在 PATH 里也可直接写 electron .
if exist "node_modules\electron\dist\electron.exe" (
  "node_modules\electron\dist\electron.exe" .
) else (
  electron .
)
