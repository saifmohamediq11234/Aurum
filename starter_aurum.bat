@echo off
title AURUM Server Controller
color 0E
start "AURUM FastAPI" cmd /k "cd /d "%~dp0backend" && python -m uvicorn main:app --host 0.0.0.0 --port 8000"
timeout /t 3 /nobreak > nul
"%~dp0cloudflared.exe" tunnel --url http://127.0.0.1:8000