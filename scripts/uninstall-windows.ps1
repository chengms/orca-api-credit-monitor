#requires -Version 5.1
[CmdletBinding()]
param([switch]$DryRun, [switch]$AlreadyUnregistered, [switch]$Development, [string]$OrcaCli)
& (Join-Path $PSScriptRoot 'manage-windows.ps1') -Action uninstall @PSBoundParameters
exit $LASTEXITCODE
