@echo off
chcp 65001 >nul
title Air Math Canvas — http://localhost:8080/
echo ========================================================
echo   Air Math Canvas — Локальный сервер
echo   Адрес: http://localhost:8080/
echo   Для остановки закройте это окно или нажмите Ctrl+C
echo ========================================================
echo.
start "" "http://localhost:8080/"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root=(Get-Location).Path; $l=New-Object System.Net.HttpListener; $l.Prefixes.Add('http://localhost:8080/'); $l.Start(); $m=@{'.html'='text/html; charset=utf-8';'.css'='text/css; charset=utf-8';'.js'='application/javascript; charset=utf-8';'.json'='application/json; charset=utf-8';'.png'='image/png';'.svg'='image/svg+xml'}; try { while ($l.IsListening) { $c=$l.GetContext(); $r=$c.Request.Url.AbsolutePath.TrimStart('/'); if (-not $r) { $r='index.html' }; $f=Join-Path $root $r; if (Test-Path $f -PathType Leaf) { $e=[IO.Path]::GetExtension($f).ToLower(); $c.Response.ContentType=if($m.ContainsKey($e)){$m[$e]}else{'application/octet-stream'}; $b=[IO.File]::ReadAllBytes($f); $c.Response.ContentLength64=$b.Length; $c.Response.OutputStream.Write($b,0,$b.Length) } else { $c.Response.StatusCode=404 }; $c.Response.Close() } } finally { $l.Stop() }"
