[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$Config = 'config.json',
    [string]$Pythonw = 'pythonw.exe',
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$taskName = 'QuadAgentBridge-' + $identity.User.Value
if ($Uninstall) {
    if ((Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) -and
        $PSCmdlet.ShouldProcess($taskName, 'Remove the current-user logon task')) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    return
}
$configFile = (Resolve-Path -LiteralPath $Config).ProviderPath
$python = (Get-Command -Name $Pythonw -CommandType Application -ErrorAction Stop).Source
if ([IO.Path]::GetFileName($python) -ine 'pythonw.exe') { throw 'Choose pythonw.exe for the logon task.' }
$launcher = Join-Path $PSScriptRoot 'windows-quiet.pyw'
$arguments = '-B "{0}" ensure-http --config "{1}"' -f $launcher, $configFile
$action = New-ScheduledTaskAction -Execute $python -Argument $arguments -WorkingDirectory (Split-Path -Parent $configFile)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$trigger.Delay = 'PT5S'
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
if ($PSCmdlet.ShouldProcess($taskName, 'Register the current-user logon task')) {
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
}
