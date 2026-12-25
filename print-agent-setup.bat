@echo off
title Savita Print Agent - Setup
cd /d %~dp0
echo ================================================
echo  Savita Jan Seva Kendra - Print Agent Setup
echo ================================================
echo.
if not exist print-agent.ps1 (
  echo print-agent.ps1 isi folder me nahi mila.
  echo Dashboard se script download karke is file ke saath rakhein.
  pause
  exit /b 1
)
echo Agent chalu ho raha hai. Pehli baar Agent Key paste karni hogi
echo ^(Dashboard: https://savita-qr-print.vercel.app/#admin - Print Agent hisse se key banayein^).
echo.
echo Ye window khuli rakhein - band karne par auto-print ruk jayega.
echo Computer chalu hote hi agent apne aap chale, iske liye guide dekhein.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0print-agent.ps1"
pause
