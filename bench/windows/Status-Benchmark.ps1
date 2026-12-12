# Says whether the SWE-bench run is going, how many runs are done, and the last lines of its log.
param(
	[string]$Repo = $(if ($env:FW_SWE_WSL_REPO) { $env:FW_SWE_WSL_REPO } else { "~/pi-featherweight" }),
	[string]$Distro = $(if ($env:FW_SWE_DISTRO) { $env:FW_SWE_DISTRO } else { "" })
)
. (Join-Path $PSScriptRoot "swe-common.ps1")
Invoke-SweBg -Distro $Distro -Repo $Repo -Command "status" | Out-Host
