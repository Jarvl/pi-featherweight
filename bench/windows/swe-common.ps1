# Shared by the benchmark scripts in this folder.

# A variable from the user's saved environment (so a new value works without logging out),
# else from this process.
function Get-UserVar([string]$Name) {
	$v = [Environment]::GetEnvironmentVariable($Name, "User")
	if (-not $v) { $v = [Environment]::GetEnvironmentVariable($Name, "Process") }
	return $v
}

function Get-WslArgs([string]$Distro) {
	if ($Distro) { return @("-d", $Distro, "--") } else { return @("--") }
}

function Test-WslDocker([string]$Distro) {
	$wslArgs = @(Get-WslArgs $Distro)
	& wsl.exe @wslArgs docker info *> $null
	return $LASTEXITCODE -eq 0
}

# Runs bench/swe-bg.sh <Command> in the WSL clone. Only single quotes go to bash, since
# Windows PowerShell mangles double quotes inside arguments to native programs.
function Invoke-SweBg([string]$Distro, [string]$Repo, [string]$Command) {
	if ($Repo.StartsWith("~/")) { $cd = "cd ~/'" + $Repo.Substring(2) + "'" } else { $cd = "cd '" + $Repo + "'" }
	$wslArgs = @(Get-WslArgs $Distro)
	& wsl.exe @wslArgs bash -lc "$cd && bench/swe-bg.sh $Command"
}
