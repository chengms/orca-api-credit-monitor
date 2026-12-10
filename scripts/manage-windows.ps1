#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)]
    [ValidateSet('install','uninstall')][string]$Action,
    [switch]$DryRun,
    [switch]$StageOnly,
    [switch]$AlreadyUnregistered,
    [switch]$Development,
    [string]$OrcaCli
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is missing; use a normal Windows user profile.' }
$ledger = '.dot-credit-monitor-sha256'
$base = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Orca Credit Monitor'))
$dest = Join-Path $base 'plugin'
$bundle = Split-Path -Parent $PSScriptRoot
$stage = $null
$lock = $null
$code = 0

function Check-Directory([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and ((-not $item.PSIsContainer) -or
            ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw "Expected a normal directory, not a reparse point: $Path"
    }
}

function Test-RelativePayload([string]$Path) {
    if ($Path -cnotmatch '^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$' -or
        "/$Path/" -match '/\.\.?/') { return $false }
    return $Path -cmatch '^(orca-plugin\.json|worker\.mjs|lib/.+\.(mjs|js|json)|panel/.+\.(mjs|js|json|html|css|svg|png))$'
}

function Get-PayloadFile([string]$Root, [string]$Relative) {
    $parts = $Relative -split '/'
    $current = $Root
    Check-Directory $Root
    for ($i = 0; $i -lt $parts.Length - 1; $i++) {
        $current = Join-Path $current $parts[$i]
        Check-Directory $current
    }
    $item = Get-Item -LiteralPath (Join-Path $current $parts[-1]) -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular payload file: $Relative"
    }
    return $item.FullName
}

function Get-Hash([string]$File) {
    $stream = [IO.File]::OpenRead($File)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
}

function Read-Ledger {
    $file = Get-PayloadFile $dest $ledger
    $seen = @{}
    foreach ($line in [IO.File]::ReadAllLines($file)) {
        if ($line -cnotmatch '^([0-9a-f]{64})  (.+)$') { throw 'Invalid install ledger.' }
        $sum, $rel = $Matches[1], $Matches[2]
        if (-not (Test-RelativePayload $rel) -or $seen.ContainsKey($rel)) { throw 'Invalid install ledger path.' }
        $seen[$rel] = $true
        if ((Get-Hash (Get-PayloadFile $dest $rel)) -cne $sum) {
            throw "Modified payload file: $rel"
        }
    }
    if (-not $seen.ContainsKey('worker.mjs') -or -not $seen.ContainsKey('orca-plugin.json')) {
        throw 'Incomplete install ledger.'
    }
    return $seen
}

# Traverse ordinary directories only. Get-ChildItem -Recurse differs across PS versions.
function Get-BundleFiles([string]$Root, [string]$Relative) {
    $from = Join-Path $Root ($Relative -replace '/', [IO.Path]::DirectorySeparatorChar)
    Check-Directory $from
    foreach ($item in Get-ChildItem -LiteralPath $from -Force) {
        $rel = "$Relative/$($item.Name)"
        if ($item.Name.StartsWith('.') -or $item.Name -match '\.(test|spec|check)\.') { continue }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked payload path: $rel" }
        if ($item.PSIsContainer) { Get-BundleFiles $Root $rel }
        elseif (Test-RelativePayload $rel) { $rel }
    }
}

function Write-Release([string]$Target) {
    $entries = @('orca-plugin.json', 'worker.mjs') + @(Get-BundleFiles $bundle 'lib') + @(Get-BundleFiles $bundle 'panel')
    if ($entries.Count -lt 4) { throw 'Package is missing the lib or panel assets.' }
    $lines = foreach ($rel in $entries) {
        $source = Get-PayloadFile $bundle $rel
        $targetFile = Join-Path $Target ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($targetFile))
        [IO.File]::Copy($source, $targetFile, $false)
        "$(Get-Hash $targetFile)  $rel"
    }
    [IO.File]::WriteAllLines((Join-Path $Target $ledger), [string[]]$lines, [Text.UTF8Encoding]::new($false))
}

function Remove-EmptyPayloadParents([string[]]$Paths) {
    $parents = foreach ($rel in $Paths) {
        $dir = [IO.Path]::GetDirectoryName((Join-Path $dest ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)))
        while ($dir -ne $dest) { $dir; $dir = [IO.Path]::GetDirectoryName($dir) }
    }
    foreach ($dir in @($parents | Sort-Object -Unique | Sort-Object Length -Descending)) {
        Check-Directory $dir
        if (Test-Path -LiteralPath $dir -PathType Container) {
            try { [IO.Directory]::Delete($dir, $false) } catch [IO.IOException] {}
        }
    }
}

try {
    Check-Directory $env:LOCALAPPDATA
    Check-Directory $base
    Check-Directory $dest
    if ($StageOnly -and $Action -ne 'install') { throw '-StageOnly is install-only.' }
    if ($AlreadyUnregistered -and $Action -ne 'uninstall') { throw '-AlreadyUnregistered is uninstall-only.' }
    if ($OrcaCli) {
        if (-not [IO.Path]::IsPathRooted($OrcaCli) -or -not (Test-Path -LiteralPath $OrcaCli -PathType Leaf)) {
            throw '-OrcaCli must point to the local Orca CLI executable.'
        }
        $cli = (Get-Item -LiteralPath $OrcaCli).FullName
    } else {
        $commands = @(Get-Command -Name 'orca.exe','orca' -CommandType Application -ErrorAction SilentlyContinue)
        $cli = if ($commands.Count -gt 0) { $commands[0].Source } else { $null }
    }

    if ($Action -eq 'install') {
        $manifest = Get-Content -LiteralPath (Get-PayloadFile $bundle 'orca-plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($manifest.id -cne 'api-credit-monitor') { throw 'Unexpected plugin id.' }
        Write-Host "Package location: $dest"
    } elseif (-not (Test-Path -LiteralPath $dest -PathType Container)) {
        Write-Host 'No installed payload found.'
        exit 0
    } else {
        $null = Read-Ledger
        Write-Host "Uninstall only managed payload: $dest"
    }
    if ($DryRun) {
        Write-Host 'Dry run: no files changed and Orca not called.'
        exit 0
    }
    [void][IO.Directory]::CreateDirectory($base)
    $lockPath = Join-Path $base '.lock'
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)

    if ($Action -eq 'install') {
        if (Test-Path -LiteralPath $dest) {
            $old = Read-Ledger
            foreach ($rel in $old.Keys) {
                if ((Get-Hash (Get-PayloadFile $dest $rel)) -cne (Get-Hash (Get-PayloadFile $bundle $rel))) {
                    throw 'Existing payload differs. Unregister and uninstall it before updating. No files overwritten.'
                }
            }
            Write-Host 'Existing payload verified; no files overwritten.'
        } else {
            $stage = Join-Path $base ('.stage.' + [Guid]::NewGuid().ToString('N'))
            [void][IO.Directory]::CreateDirectory($stage)
            Write-Release $stage
            [IO.Directory]::Move($stage, $dest)
            $stage = $null
        }
        if ($StageOnly -or -not $cli) {
            Write-Host 'Staged only. Register Orca CLI in Settings -> General -> Orca CLI, then rerun this installer.'
            Write-Host "Or use Settings -> Plugins -> Development folders -> Add; choose $dest, review and enable. Uninstall such a folder with -Development."
        } else {
            & $cli plugin validate $dest
            $code = $LASTEXITCODE
            if ($code -eq 0) {
                if ($Development) { & $cli plugin dev load $dest --environment local }
                else { & $cli plugin install $dest --environment local }
                $code = $LASTEXITCODE
                if ($code -eq 3) { Write-Host 'Read the review and run the exact approval command Orca showed, if you agree.' }
                elseif ($code -ne 0) { Write-Host 'Registration not verified. The staged payload was retained.' }
            }
        }
    } else {
        if (-not $AlreadyUnregistered) {
            if (-not $cli) {
                throw 'Clear this plugin key in its panel, then remove the plugin in Orca. Re-run with -AlreadyUnregistered.'
            }
            Write-Host 'Clear the encrypted key in the plugin panel before unregistering if it is still configured.'
            if ($Development) { & $cli plugin dev unload $dest --environment local }
            else { & $cli plugin uninstall local.api-credit-monitor --environment local }
            $code = $LASTEXITCODE
        }
        if ($code -eq 0) {
            $files = Read-Ledger
            foreach ($rel in $files.Keys) { [IO.File]::Delete((Get-PayloadFile $dest $rel)) }
            [IO.File]::Delete((Get-PayloadFile $dest $ledger))
            Remove-EmptyPayloadParents @($files.Keys)
            try { [IO.Directory]::Delete($dest, $false) }
            catch [IO.IOException] { Write-Host 'Unmanaged or Orca-generated files were left in place.' }
            Write-Host 'Managed payload removed. Orca-owned plugin data and unrelated files were not deleted.'
        }
    }
} catch {
    Write-Error -ErrorAction Continue $_
    $code = 1
} finally {
    if ($stage -and (Test-Path -LiteralPath $stage -PathType Container)) {
        Remove-Item -LiteralPath $stage -Force -Recurse -ErrorAction SilentlyContinue
    }
    if ($lock) {
        $lock.Dispose()
        Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
    }
}
exit $code
