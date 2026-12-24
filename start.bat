@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem 清除可能从父进程继承的干扰变量（否则 electron.exe 会退化为纯 Node 模式，app 为 undefined）
set "ELECTRON_RUN_AS_NODE="

rem ZShell 启动脚本：优先使用本地 Electron 运行时，免全局依赖
set "ELECTRON=node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON%" set "ELECTRON=node_modules\electron\dist\ZShell.exe"

if exist "%ELECTRON%" (
  echo 正在启动 ZShell...
  "%ELECTRON%" . %*
  if errorlevel 1 (
    echo.
    echo [ZShell] 启动失败，请查看上方错误信息。
    pause
  )
  exit /b
)

echo [ZShell] 未找到 Electron 运行时：%ELECTRON%
echo.
echo 请先在项目目录执行依赖安装：
echo   npm install
echo.
echo 若 electron 二进制下载被网络/策略拦截，请在有网环境单独补装：
echo   npm install electron@31
echo.
echo 现在尝试通过 npm start 启动：
echo.
call npm start
if errorlevel 1 (
  echo.
  echo [ZShell] npm start 也失败了，请先完成 npm install。
  pause
)
