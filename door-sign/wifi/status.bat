@echo off
chcp 65001 >nul
setlocal EnableExtensions

set "SERVER=http://192.168.10.11:8788"
set "TOKEN=change-this-door-sign-token"

set "URL=%SERVER%/api/door-sign/status?token=%TOKEN%"
echo GET %URL%
echo.
curl -s --max-time 10 "%URL%"
if errorlevel 1 (
    echo.
    echo [ERROR] 请求失败：确认 homehub_server 已启动，地址和令牌正确。
)
echo.
pause
