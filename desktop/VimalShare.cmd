@echo off
setlocal
cd /d "%~dp0"
if exist "node.exe" goto launch
echo VimalShare needs its private Node.js runtime for the first launch.
echo The download comes from nodejs.org. Later nearby transfers work offline.
choice /M "Download the runtime now"
if errorlevel 2 exit /b 1
curl.exe --fail --location --output "node.download" "https://nodejs.org/dist/v24.23.0/win-x64/node.exe"
if errorlevel 1 goto failed
powershell.exe -NoProfile -Command "if ((Get-FileHash -Algorithm SHA256 -LiteralPath 'node.download').Hash -ne '1a86b01b32f129527aaf4226c334a8f75a0d318fd021c9f05112f3b8bac08c25') { exit 1 }; Move-Item -LiteralPath 'node.download' -Destination 'node.exe'"
if errorlevel 1 goto failed
:launch
node.exe --env-file-if-exists=.env launch.mjs
if errorlevel 1 pause
exit /b
:failed
echo Could not install and verify the runtime. Check your connection and try again.
pause
exit /b 1
