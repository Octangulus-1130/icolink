@echo off
rem icolink 启动入口：优先用装好的成品，其次用 npm 装的 Electron 以开发方式启动。
rem 装好的成品在用户目录，不在工作区里——工作区那棵树会被宿主的进程创建策略掐掉。
setlocal
chcp 65001 >nul 2>nul
title icolink
cd /d "%~dp0"

rem LOCALAPPDATA 正常都有；万一没有，不能让它退化成「当前盘根目录」，
rem 那样会去执行 \Programs\icolink\icolink.exe——随便一个可写盘都能放个假的。
if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\Programs\icolink\icolink.exe" (
  start "" /d "%LOCALAPPDATA%\Programs\icolink" "%LOCALAPPDATA%\Programs\icolink\icolink.exe"
  exit /b 0
)

if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" .
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   没有找到 Node.js，也没有安装桌面运行时。
  echo   先装 Node.js 20 或更高版本，再在项目目录执行 npm install。
  echo.
  pause
  exit /b 1
)

echo.
echo   没有找到桌面运行时（node_modules\electron）。
echo   请在项目目录执行：npm install
echo.
pause
exit /b 1
