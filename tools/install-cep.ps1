<#
.SYNOPSIS
    Install (or remove) the Character Scenepack Builder panel in Premiere Pro's
    CEP extensions folder on Windows, and allow unsigned panels.

.DESCRIPTION
    The Windows counterpart of tools/install-cep.sh. It links (default: a
    directory junction, no admin needed) or copies extension/ into

        %APPDATA%\Adobe\CEP\extensions\com.scenepack.builder

    and sets PlayerDebugMode=1 for the requested CEP versions so Premiere Pro
    loads an unsigned panel.

    Nothing outside the CEP extensions folder and the Adobe CSXS registry keys is
    touched. Re-running is safe: an existing install is replaced.

.PARAMETER Source
    The panel folder to install. Defaults to the extension/ folder next to this
    script (the repository checkout).

.PARAMETER Copy
    Copy the files instead of creating a junction. Use this when the panel has to
    survive the checkout moving or being deleted.

.PARAMETER System
    Install for every user under
    %CommonProgramFiles(x86)%\Adobe\CEP\extensions and write the debug keys to
    HKLM. Requires an elevated PowerShell.

.PARAMETER Remove
    Uninstall the panel folder. The extensions root and your projects are left
    alone.

.PARAMETER CepVersions
    CEP versions to set PlayerDebugMode for. Default 10, 11, 12 (Premiere 23.x
    and 24.x read CSXS.11; some builds read CSXS.12).

.PARAMETER AlsoResetDebugMode
    With -Remove, also delete the PlayerDebugMode values this script would set.

.PARAMETER DryRun
    Print what would happen without changing anything.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1 -Copy

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1 -Remove -AlsoResetDebugMode
#>
[CmdletBinding()]
param(
    [string]$Source = '',
    [switch]$Copy,
    [switch]$System,
    [switch]$Remove,
    [int[]]$CepVersions = @(10, 11, 12),
    [switch]$AlsoResetDebugMode,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$BundleId = 'com.scenepack.builder'
$PanelName = 'Character Scenepack Builder'

function Write-Step([string]$Message) {
    Write-Host ("==> " + $Message)
}

function Write-Note([string]$Message) {
    Write-Host ("    " + $Message)
}

function Write-Warn([string]$Message) {
    Write-Warning $Message
}

# ── environment guards ────────────────────────────────────────────────────────
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    throw "This installer is for Windows. On macOS run: bash tools/install-cep.sh"
}

$isAdmin = $false
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $isAdmin = (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
} catch {
    $isAdmin = $false
}

if ($System -and -not $isAdmin) {
    throw "-System writes to HKLM and %CommonProgramFiles(x86)%; re-run from an elevated PowerShell (Run as administrator)."
}

# ── paths ─────────────────────────────────────────────────────────────────────
if ([string]::IsNullOrWhiteSpace($Source)) {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    $Source = Join-Path $repoRoot 'extension'
}
# Normalise: quoted paths from the command line arrive with the quotes stripped,
# but a trailing slash or a relative path would break Join-Path below.
$Source = (Resolve-Path -LiteralPath $Source -ErrorAction Stop).ProviderPath
$manifest = Join-Path $Source (Join-Path 'CSXS' 'manifest.xml')
if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) {
    throw "No CSXS\manifest.xml in '$Source'. Pass -Source <path to the extension folder>."
}
try {
    $manifestText = Get-Content -LiteralPath $manifest -Raw -ErrorAction Stop
} catch {
    throw "Could not read '$manifest': $($_.Exception.Message)"
}
if ($manifestText -notmatch [regex]::Escape($BundleId)) {
    throw "$manifest does not declare ExtensionBundleId $BundleId; refusing to install an unrelated bundle as $BundleId."
}

if ($System) {
    $commonFiles = ${env:CommonProgramFiles(x86)}
    if ([string]::IsNullOrWhiteSpace($commonFiles)) { $commonFiles = $env:CommonProgramFiles }
    if ([string]::IsNullOrWhiteSpace($commonFiles)) {
        throw "Neither CommonProgramFiles(x86) nor CommonProgramFiles is set; cannot find the system CEP folder."
    }
    $extensionsRoot = Join-Path (Join-Path $commonFiles 'Adobe\CEP') 'extensions'
} else {
    if ([string]::IsNullOrWhiteSpace($env:APPDATA)) {
        throw "APPDATA is not set; cannot find the per-user CEP folder."
    }
    $extensionsRoot = Join-Path (Join-Path $env:APPDATA 'Adobe\CEP') 'extensions'
}
$destination = Join-Path $extensionsRoot $BundleId

Write-Step "Panel source:   $Source"
Write-Step "Extensions dir: $extensionsRoot"
Write-Step "Destination:    $destination"
if ($DryRun) { Write-Note "(dry run: nothing will be changed)" }

# ── PlayerDebugMode ───────────────────────────────────────────────────────────
function Get-DebugModeRegistryPath([int]$Version) {
    if ($System) { return "HKLM:\SOFTWARE\Adobe\CSXS.$Version" }
    return "HKCU:\SOFTWARE\Adobe\CSXS.$Version"
}

function Set-PlayerDebugMode([int[]]$Versions) {
    foreach ($version in $Versions) {
        $regPath = Get-DebugModeRegistryPath $version
        if ($DryRun) {
            Write-Note "would set $regPath\PlayerDebugMode = 1"
            continue
        }
        try {
            if (-not (Test-Path -LiteralPath $regPath)) {
                New-Item -Path $regPath -Force | Out-Null
            }
            New-ItemProperty -Path $regPath -Name 'PlayerDebugMode' -Value '1' `
                -PropertyType String -Force | Out-Null
            Write-Note "PlayerDebugMode=1  $regPath"
        } catch {
            Write-Warn ("Could not write " + $regPath + "\PlayerDebugMode (" + $_.Exception.Message + "). " +
                "A group policy may lock this key; enable 'Allow unsigned extensions' manually, " +
                "or ask IT to set PlayerDebugMode=1 for CSXS.$version.")
        }
    }
}

function Reset-PlayerDebugMode([int[]]$Versions) {
    foreach ($version in $Versions) {
        $regPath = Get-DebugModeRegistryPath $version
        if (-not (Test-Path -LiteralPath $regPath)) { continue }
        if ($DryRun) {
            Write-Note "would remove $regPath\PlayerDebugMode"
            continue
        }
        try {
            # Check for the value first: Remove-ItemProperty raises different
            # exception types across PowerShell 5.1/7 for a missing value.
            $key = Get-Item -LiteralPath $regPath
            if ($null -eq $key.PSObject.Properties['PlayerDebugMode']) {
                Write-Note "nothing to reset  $regPath"
                continue
            }
            Remove-ItemProperty -Path $regPath -Name 'PlayerDebugMode' -ErrorAction Stop
            Write-Note "removed PlayerDebugMode  $regPath"
        } catch {
            Write-Warn ("Could not remove " + $regPath + "\PlayerDebugMode (" + $_.Exception.Message + ").")
        }
    }
}

# ── remove ────────────────────────────────────────────────────────────────────
if ($Remove) {
    if (-not (Test-Path -LiteralPath $destination)) {
        Write-Step "Nothing to remove: $destination does not exist."
    } elseif ($DryRun) {
        Write-Step "would delete $destination"
    } else {
        try {
            # A junction is removed with Remove-Item; that deletes the link, not
            # the checkout it points at (PowerShell 5.1 does this correctly for
            # junctions; for a real directory it deletes the copy).
            $item = Get-Item -LiteralPath $destination -Force
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                [System.IO.Directory]::Delete($destination, $false)
                Write-Step "Removed the junction $destination (the source checkout is untouched)."
            } else {
                Remove-Item -LiteralPath $destination -Recurse -Force
                Write-Step "Removed the copied panel $destination."
            }
        } catch {
            throw "Could not remove '$destination': $($_.Exception.Message)"
        }
    }
    if ($AlsoResetDebugMode) { Reset-PlayerDebugMode $CepVersions }
    Write-Host ""
    Write-Host "Restart Premiere Pro. The extension will no longer appear under Window > Extensions."
    exit 0
}

# ── install ───────────────────────────────────────────────────────────────────
if ($DryRun) {
    Write-Note "would create $extensionsRoot (if missing)"
    if ($Copy) { Write-Note "would copy $Source -> $destination" }
    else { Write-Note "would junction $destination -> $Source" }
} else {
    if (-not (Test-Path -LiteralPath $extensionsRoot)) {
        New-Item -ItemType Directory -Path $extensionsRoot -Force | Out-Null
        Write-Note "created $extensionsRoot"
    }

    if (Test-Path -LiteralPath $destination) {
        try {
            $existing = Get-Item -LiteralPath $destination -Force
            if ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                [System.IO.Directory]::Delete($destination, $false)
            } else {
                Remove-Item -LiteralPath $destination -Recurse -Force
            }
            Write-Note "replaced the previous install"
        } catch {
            throw "An existing '$destination' could not be replaced: $($_.Exception.Message). Close Premiere Pro and try again."
        }
    }

    if ($Copy) {
        Copy-Item -LiteralPath $Source -Destination $destination -Recurse -Force
        Write-Step "Copied the panel to $destination"
    } else {
        try {
            New-Item -ItemType Junction -Path $destination -Target $Source | Out-Null
            Write-Step "Junctioned $destination -> $Source"
        } catch {
            Write-Warn ("Could not create a junction (" + $_.Exception.Message + "); copying instead.")
            Copy-Item -LiteralPath $Source -Destination $destination -Recurse -Force
            Write-Step "Copied the panel to $destination"
        }
    }
}

Set-PlayerDebugMode $CepVersions

Write-Host ""
Write-Host "Next:"
Write-Host "  1) Restart Premiere Pro 2024."
Write-Host "  2) Window > Extensions > $PanelName"
Write-Host "  3) Optional DevTools: http://localhost:8092 while the panel is open"
Write-Host "     (only when the installed copy contains the .debug port file)."
if ($DryRun) { Write-Host ""; Write-Host "Dry run complete: no files or registry values were changed." }
