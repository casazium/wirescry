# Wirescry's Windows test PC: starts Docker Desktop and the GitHub runner in runner's session,
# if they aren't running. A scheduled task runs it as runner at sign-in and every 10 minutes.
#
# Why not the Startup folder: Windows runs a user's Startup folder and Run key only once
# Explorer gets to them, and not while the session is disconnected. Windows 11 Pro allows one
# session, so signing in over Remote Desktop soon after a restart disconnects runner's
# Autologon session before they run (Dec 3, 2026). A scheduled task doesn't wait on Explorer.
# The 10-minute check also brings the runner back if it stops on its own.
#
# To pause it, create C:\ProgramData\wirescry-runner\paused, then stop the runner.
#
# Copied from docs/windows-runner-start.ps1 to C:\ProgramData\wirescry-runner\start.ps1, which
# runner can read but not change, so a job can't change this script or the pause file. (A job
# can still change C:\actions-runner, as it can the guard; everything here runs as runner.)
# See docs/WINDOWS-TEST-PC.md.

# The parameters are for test/windows-runner-start.test.ts; the task uses the defaults.
param(
  [string]$RunnerDir = 'C:\actions-runner',
  [string]$Docker = 'C:\Program Files\Docker\Docker\Docker Desktop.exe',
  [string]$Paused = 'C:\ProgramData\wirescry-runner\paused',
  [string]$Log = (Join-Path $env:LOCALAPPDATA 'wirescry-runner-start.log')
)

$RunnerDir = $RunnerDir.TrimEnd('\')

function Note([string]$text) {
  Add-Content -Path $Log -Value "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss')) $text"
}

if (Test-Path $Paused) { exit 0 }

$session = (Get-Process -Id $PID).SessionId
$mine = @(Get-CimInstance Win32_Process -Filter "SessionId = $session")

if (-not ($mine | Where-Object { $_.ExecutablePath -eq $Docker })) {
  if (Test-Path $Docker) {
    try {
      Start-Process -FilePath $Docker -ErrorAction Stop
      Note 'started Docker Desktop'
    } catch {
      Note "couldn't start Docker Desktop: $_"
    }
  } else {
    Note "Docker Desktop not found at $Docker"
  }
}

# The runner is running if its listener is, or if the run.cmd this starts is between listeners
# (it starts the listener again after an update). Another runner on this PC doesn't count. A
# run.cmd started by hand by its short name isn't seen between listeners.
$listener = $mine | Where-Object {
  $_.Name -eq 'Runner.Listener.exe' -and $_.ExecutablePath -like "$RunnerDir\*"
}
$wrapper = $mine | Where-Object {
  $_.Name -eq 'cmd.exe' -and $_.CommandLine -like "*$RunnerDir\run.cmd*"
}
if (-not $listener -and -not $wrapper) {
  try {
    Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "`"$RunnerDir\run.cmd`"" `
      -WorkingDirectory $RunnerDir -WindowStyle Minimized -ErrorAction Stop
    Note 'started the runner'
  } catch {
    Note "couldn't start the runner: $_"
  }
}
