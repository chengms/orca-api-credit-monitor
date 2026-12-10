#requires -Version 5.1
[CmdletBinding()]
param([switch]$DryRun, [switch]$StageOnly, [switch]$Development, [string]$OrcaCli)
& (Join-Path $PSScriptRoot 'manage-windows.ps1') -Action install @PSBoundParameters
exit $LASTEXITCODE
