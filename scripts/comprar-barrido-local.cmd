@echo off
rem Barrido de COMPR.AR desde la PC (tarea programada "VALARG - Barrido COMPR.AR").
rem Ver scripts\comprar-barrido-local.ts. El log queda en logs\comprar-barrido.log.
cd /d "%~dp0.."
if not exist logs mkdir logs
call npx tsx scripts\comprar-barrido-local.ts %* >> logs\comprar-barrido.log 2>&1
exit /b %ERRORLEVEL%
