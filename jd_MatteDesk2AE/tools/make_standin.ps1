# jd_MatteDesk2AE: neutral stand-in clip for tests (a red ball over a gradient), no real footage.
# Writes test-data\_generated\standin\standin_1001.png ... (git-ignored). Needs ffmpeg on PATH.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\make_standin.ps1 [-Frames 48] [-Fps 24]
param([int]$Frames = 48, [int]$Fps = 24, [int]$Width = 1280, [int]$Height = 720)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'test-data\_generated\standin'
New-Item -ItemType Directory -Force -Path $out | Out-Null
Get-ChildItem $out -Filter 'standin_*.png' -ErrorAction SilentlyContinue | Remove-Item -Force
$dur = [math]::Ceiling($Frames / $Fps) + 1
$bg = "gradients=s=${Width}x${Height}:c0=0x23405a:c1=0x8fa89a:x0=0:y0=0:x1=${Width}:y1=${Height}:speed=0:d=${dur}:r=${Fps}"
$ball = "color=c=0xdc2828:s=160x160:d=${dur}:r=${Fps},format=rgba,geq=r='220':g='40':b='40':a='if(lt(hypot(X-80,Y-80),76),255,0)'"
$fc = "[0][1]overlay=x='160+t*420':y='280+90*sin(t*3)',format=rgb24"
& ffmpeg -hide_banner -loglevel error -y -f lavfi -i $bg -f lavfi -i $ball -filter_complex $fc `
    -start_number 1001 -frames:v $Frames (Join-Path $out 'standin_%04d.png')
if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed ($LASTEXITCODE)" }
$n = (Get-ChildItem $out -Filter 'standin_*.png').Count
Write-Output "Wrote $n frames to $out (first frame 1001, $Fps fps, ${Width}x${Height})."
