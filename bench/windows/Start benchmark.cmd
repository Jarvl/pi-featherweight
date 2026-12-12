@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-Benchmark.ps1" %*
pause
