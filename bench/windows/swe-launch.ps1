# Started by Start-Benchmark.ps1 (hidden, through WMI). Hands the API keys to WSL by name and
# runs bench/swe-bg.sh in the foreground until the run and the grading end or Stop-Benchmark stops them.
param([string]$RunArgs, [string]$Repo, [string]$Distro = "", [string]$Keys = "LLAMA_API_KEY,STUDIO_API_KEY")
. (Join-Path $PSScriptRoot "swe-common.ps1")
$names = @()
foreach ($name in ($Keys -split ",") | Where-Object { $_ }) {
	$value = Get-UserVar $name
	if ($value) {
		Set-Item -Path "Env:$name" -Value $value
		$names += "$name/u"
	}
}
# WSLENV lists variables that WSL copies from Windows into Linux, by name.
$env:WSLENV = (@($env:WSLENV) + $names | Where-Object { $_ }) -join ":"
$log = Join-Path $env:TEMP "fw-swe-launch.log"
"$(Get-Date -Format s) launching: $RunArgs" | Out-File -Append -Encoding utf8 $log
Invoke-SweBg -Distro $Distro -Repo $Repo -Command "run $RunArgs" *>> $log
"$(Get-Date -Format s) ended with exit code $LASTEXITCODE" | Out-File -Append -Encoding utf8 $log
