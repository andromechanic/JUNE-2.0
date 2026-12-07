@echo off
rem fullstack-agent: give your AI a full stack - memory, voice, face, hands.
rem Copyright (C) 2026 Akhil
rem
rem This program is free software: you can redistribute it and/or modify
rem it under the terms of the GNU Affero General Public License as published
rem by the Free Software Foundation, either version 3 of the License, or
rem (at your option) any later version.
rem
rem This program is distributed in the hope that it will be useful,
rem but WITHOUT ANY WARRANTY; without even the implied warranty of
rem MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
rem GNU Affero General Public License for more details.
rem
rem You should have received a copy of the GNU Affero General Public License
rem along with this program. If not, see <https://www.gnu.org/licenses/>.
rem
rem SPDX-License-Identifier: AGPL-3.0-or-later

rem Stops all June processes: voice line (backtalk), face (ai-visualizer).
rem Optionally stops Ollama too if you pass /ollama.
rem
rem   stop.bat           voice + face only  (Ollama stays running)
rem   stop.bat /ollama   voice + face + Ollama

echo.
echo   Stopping June...
echo.

rem ---- Voice line (backtalk) ---------------------------------------------
echo   [voice] stopping backtalk...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='python.exe'\" | Where-Object { $_.CommandLine -match 'backtalk' } | ForEach-Object { Write-Host ('    killed PID ' + $_.ProcessId + ': ' + $_.CommandLine.Substring(0, [Math]::Min(60, $_.CommandLine.Length))); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

rem ---- Face (ai-visualizer) ----------------------------------------------
echo   [face]  stopping ai-visualizer...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='python.exe'\" | Where-Object { $_.CommandLine -match 'server\.py' } | ForEach-Object { Write-Host ('    killed PID ' + $_.ProcessId + ': ' + $_.CommandLine.Substring(0, [Math]::Min(60, $_.CommandLine.Length))); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

rem ---- Node.js (if visualizer spawned it) --------------------------------
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Where-Object { $_.CommandLine -match 'ai-visualizer' } | ForEach-Object { Write-Host ('    killed node PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

rem ---- Ollama (optional) -------------------------------------------------
if /i "%1"=="/ollama" (
  echo   [ollama] stopping...
  taskkill /IM ollama.exe /F >nul 2>&1
  if errorlevel 1 (
    echo   [ollama] was not running.
  ) else (
    echo   [ollama] stopped.
  )
) else (
  echo   [ollama] left running.  Use  stop.bat /ollama  to stop it too.
)

echo.
echo   Done. Run start.bat to bring June back up.
echo.
