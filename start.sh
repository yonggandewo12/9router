#!/usr/bin/env sh
# Local Docker helper (POSIX shells). Windows users: run the same four
# docker commands from PowerShell, or use WSL with this script.
set -e
docker stop 9router 2>/dev/null || true
docker rm 9router 2>/dev/null || true
docker build -t 9router .
docker run -d --name 9router -p 20128:20128 --env-file .env -v 9router-data:/app/data 9router
