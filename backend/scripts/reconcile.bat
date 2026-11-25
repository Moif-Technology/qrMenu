@echo off
REM Runs the stuck-payment reconciler. Scheduled every 5 minutes via Task Scheduler.
REM Path-independent: %~dp0 is this file's folder (backend\scripts\), so we cd to backend\.
cd /d "%~dp0.."
node scripts\reconcile-pending-payments.js >> "%~dp0reconcile.log" 2>&1
