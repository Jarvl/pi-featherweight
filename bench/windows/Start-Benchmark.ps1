# Starts (or resumes) the SWE-bench run in WSL, detached from this window: closing it, or the
# app that started it, doesn't stop the run. Stop it with Stop-Benchmark.ps1. Runs already in
# results.jsonl are skipped, so starting again picks up where it stopped; when the run is done,
# it grades the patches. Progress: bench/results/swe-bg/run.log in the WSL clone.
#
# API keys are read from your Windows user environment variables (LLAMA_API_KEY, STUDIO_API_KEY
# by default) and passed to WSL by name; they are never written to a file or a command line.
param(
	# The run's options (see bench/README.md).
	[string]$RunArgs = $(if ($env:FW_SWE_RUN_ARGS) { $env:FW_SWE_RUN_ARGS } else { "--only-models qwen4,ornith --limit 20 --runs 1 --remote-lanes 2" }),
	# The pi-featherweight clone inside WSL.
	[string]$Repo = $(if ($env:FW_SWE_WSL_REPO) { $env:FW_SWE_WSL_REPO } else { "~/pi-featherweight" }),
	# The WSL distro ("" for the default one).
	[string]$Distro = $(if ($env:FW_SWE_DISTRO) { $env:FW_SWE_DISTRO } else { "" }),
	# Environment variables holding API keys, passed to WSL by name.
	[string[]]$Keys = @("LLAMA_API_KEY", "STUDIO_API_KEY")
)
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "swe-common.ps1")

if (-not (Test-WslDocker $Distro)) {
	$desktop = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
	if (-not (Test-Path $desktop)) { throw "Docker isn't reachable from WSL and Docker Desktop isn't at $desktop. Start Docker, then try again." }
	Write-Host "Starting Docker Desktop..."
	Start-Process $desktop
	$deadline = (Get-Date).AddMinutes(4)
	while (-not (Test-WslDocker $Distro)) {
		if ((Get-Date) -gt $deadline) { throw "Docker didn't come up within 4 minutes." }
		Start-Sleep -Seconds 5
	}
	Write-Host "Docker is up."
}

Invoke-SweBg -Distro $Distro -Repo $Repo -Command "status" | Out-Host
if ($LASTEXITCODE -eq 0) {
	Write-Host "The benchmark is already running. Stop it first with Stop-Benchmark."
	exit 1
}

$missing = $Keys | Where-Object { -not (Get-UserVar $_) }
if ($missing) { Write-Warning "Not set in your environment: $($missing -join ', ')" }

# Launch through WMI, so the run doesn't belong to this window or to whatever started it.
$launcher = Join-Path $PSScriptRoot "swe-launch.ps1"
$cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`" -RunArgs `"$RunArgs`" -Repo `"$Repo`" -Keys `"$($Keys -join ',')`""
if ($Distro) { $cmd += " -Distro `"$Distro`"" }
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
if ($res.ReturnValue -ne 0) { throw "Couldn't start the launcher (Win32_Process.Create returned $($res.ReturnValue))." }
Write-Host "Started: $RunArgs"
Write-Host "Progress: bench/results/swe-bg/run.log in $Repo (WSL). Stop it with Stop-Benchmark."
