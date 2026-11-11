@echo off
chcp 65001 >nul
setlocal EnableExtensions

rem ============================================================
rem  homehub_server 地址和门牌令牌
rem  必须和服务器 config.json 里的 doorSignToken 一致
rem ============================================================
set "SERVER=http://192.168.10.11:8788"
set "TOKEN=change-this-door-sign-token"

set "STATE=%~1"
if "%STATE%"=="" (
    echo Usage: set_state.bat work ^| rest ^| game ^| idle
    echo.
    echo   work  = 工作中
    echo   rest  = 休息中
    echo   game  = 游戏中
    echo   idle  = 空
    echo.
    pause
    exit /b 1
)

set "URL=%SERVER%/api/door-sign/set?state=%STATE%&token=%TOKEN%"
echo GET %URL%
echo.
curl -s --max-time 10 "%URL%"
if errorlevel 1 (
    echo.
    echo [ERROR] 请求失败：确认 homehub_server 已启动，地址和令牌正确。
)
echo.
pause
