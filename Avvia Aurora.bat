@echo off
cd /d "%~dp0"
where py >nul 2>nul && (py avvia.py) || (python avvia.py)
pause
