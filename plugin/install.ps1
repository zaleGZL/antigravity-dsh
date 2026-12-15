#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$node = if ($env:AGY_DSH_NODE) { $env:AGY_DSH_NODE } else { 'node' }
$forward = foreach ($value in $args) {
  if ($value -cmatch '^-[A-Za-z][a-zA-Z]+$') {
    '--' + ($value.Substring(1) -creplace '([a-z])([A-Z])','$1-$2').ToLowerInvariant()
  } else { $value }
}
& $node (Join-Path $PSScriptRoot 'install.mjs') @forward
exit $LASTEXITCODE
