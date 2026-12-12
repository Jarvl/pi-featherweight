@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Status-Benchmark.ps1" %*
pause
