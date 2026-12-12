# Stops the SWE-bench run and its grading, and removes their containers. Start-Benchmark.ps1
# resumes it later; the run that was going when it stopped starts over then.
param(
	[string]$Repo = $(if ($env:FW_SWE_WSL_REPO) { $env:FW_SWE_WSL_REPO } else { "~/pi-featherweight" }),
	[string]$Distro = $(if ($env:FW_SWE_DISTRO) { $env:FW_SWE_DISTRO } else { "" })
)
. (Join-Path $PSScriptRoot "swe-common.ps1")
Invoke-SweBg -Distro $Distro -Repo $Repo -Command "stop" | Out-Host
