param([switch]$Remove, [switch]$Pause, [switch]$Resume, [switch]$Preview, [switch]$SessionOnly)
$ErrorActionPreference = 'Stop'
if (([int]$Remove.IsPresent + [int]$Pause.IsPresent + [int]$Resume.IsPresent + [int]$Preview.IsPresent + [int]$SessionOnly.IsPresent) -gt 1) { throw 'Choose one action.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$taskName = 'NaukriProfileScheduler'
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Resolve-TaskSid([string]$identity) {
    if (!$identity) { return '' }
    if ($identity -match '^S-\d+-') { return $identity }
    return ([System.Security.Principal.NTAccount]::new($identity)).Translate([System.Security.Principal.SecurityIdentifier]).Value
}
function Assert-TaskOwner($existingTask) {
    $principal = Resolve-TaskSid $existingTask.Definition.Principal.UserId
    if ($principal -ne $sid -or $existingTask.Definition.Actions.Item(1).WorkingDirectory -ne $projectRoot) {
        throw 'The existing scheduled task belongs to a different Windows user or checkout.'
    }
}
function Assert-SignedNode($file) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -ne 'OpenJS Foundation') {
        throw 'Expected a Windows Node executable with a valid OpenJS Foundation signature.'
    }
}
$wakeSubscription = "<QueryList><Query Id='0' Path='System'><Select Path='System'>*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]</Select></Query></QueryList>"
function Assert-TaskAction($existingTask, $entryPoint) {
    Assert-TaskOwner $existingTask
    $storedAction = $existingTask.Definition.Actions.Item(1)
    $expectedLauncher = Join-Path $projectRoot 'scripts\run-scheduler-hidden.vbs'
    $expectedWorker = Join-Path $projectRoot ("src\" + $entryPoint)
    $expectedArgs = '//B //NoLogo "' + $expectedLauncher + '" "' + $nodePath + '" "' + $expectedWorker + '"'
    if ($existingTask.Definition.Actions.Count -ne 1 -or
        [int]$existingTask.Definition.Principal.LogonType -ne 3 -or
        [int]$existingTask.Definition.Principal.RunLevel -ne 0 -or
        $storedAction.Path -ne (Join-Path $env:SystemRoot 'System32\wscript.exe') -or
        $storedAction.Arguments -ne $expectedArgs) {
        throw 'The installed task action differs from the audited paths. Reinstall both tasks before resuming.'
    }
    $expectedTypes = if ($entryPoint -eq 'scheduler-cli.js') { '0,1,9,11' } else { '0,9' }
    $triggers = @($existingTask.Definition.Triggers | ForEach-Object {
        if (!$_.Enabled) { throw 'An installed scheduler trigger is disabled. Reinstall both tasks.' }
        $trigger = $_
        switch ([int]$trigger.Type) {
            0 { if ($trigger.Subscription -cne $wakeSubscription) { throw 'The wake subscription has changed.' } }
            1 { if ($trigger.Repetition.Interval -ne 'PT5M' -or $trigger.Repetition.Duration -or !$trigger.StartBoundary) { throw 'The watchdog timing has changed.' } }
            9 { if ((Resolve-TaskSid $trigger.UserId) -ne $sid) { throw 'The sign-in user has changed.' } }
            11 { if ((Resolve-TaskSid $trigger.UserId) -ne $sid -or [int]$trigger.StateChange -ne 8) { throw 'The unlock trigger has changed.' } }
        }
        if ($_.EndBoundary -or $_.Delay -or $_.RandomDelay) { throw 'The trigger timing has changed.' }
        [int]$_.Type
    } | Sort-Object)
    $expectedLimit = if ($entryPoint -eq 'scheduler-cli.js') { 'PT0S' } else { 'PT1M' }
    $storedSettings = $existingTask.Definition.Settings
    if ([int]$storedSettings.MultipleInstances -ne 2 -or $storedSettings.ExecutionTimeLimit -ne $expectedLimit -or
        $storedSettings.DisallowStartIfOnBatteries -or $storedSettings.StopIfGoingOnBatteries -or
        $storedSettings.StartWhenAvailable -or $storedSettings.WakeToRun -or $storedSettings.RestartCount -ne 0) {
        throw 'Installed task settings have changed. Reinstall both tasks.'
    }
    if (($triggers -join ',') -ne $expectedTypes) { throw 'Installed task triggers have changed. Reinstall both tasks.' }
}
if ($Remove) {
    $task = $folder.GetTasks(0) | Where-Object Name -eq $taskName
    if ($task) { Assert-TaskOwner $task }
    $marker = $folder.GetTasks(0) | Where-Object Name -eq "$taskName-Session"
    if ($marker) { Assert-TaskOwner $marker }
    if ($task) {
        $task.Enabled = $false
        $folder.DeleteTask($taskName, 0)
    }
    if ($marker) { $folder.DeleteTask("$taskName-Session", 0) }
    Write-Output 'Schedule removed. An active reserved attempt may finish; the worker then exits.'
    exit
}
if ($Pause) {
    $task = $folder.GetTask($taskName)
    Assert-TaskOwner $task
    $task.Enabled = $false
    Write-Output 'Schedule paused. An active reserved attempt may finish; the worker then exits.'
    exit
}
$nodePath = Join-Path $projectRoot '.local\scheduled-runtime\node.exe'
if (-not $Preview) {
    $accessCheck = Join-Path $PSScriptRoot 'assert-task-access.ps1'
    if (!(Test-Path -LiteralPath $nodePath)) {
        if ($Resume) { throw 'The protected Node runtime is missing. Reinstall the tasks before resuming.' }
        $sourceNode = (Get-Command node.exe).Source
        & $accessCheck -ProjectRoot $projectRoot -NodePath $sourceNode
        $runtimeDirectory = Split-Path -Parent $nodePath
        $null = New-Item -ItemType Directory -Path $runtimeDirectory -Force
        $candidate = Join-Path $runtimeDirectory ("node-" + [guid]::NewGuid().ToString('N') + '.exe')
        try {
            Copy-Item -LiteralPath $sourceNode -Destination $candidate
            Assert-SignedNode $candidate
            [IO.File]::Move($candidate, $nodePath)
        } finally {
            if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate }
        }
    }
    & $accessCheck -ProjectRoot $projectRoot -NodePath $nodePath
    Assert-SignedNode $nodePath
}
if (-not $Preview -and -not $SessionOnly) {
    & $nodePath (Join-Path $projectRoot 'src\check-automation-cli.js')
    if ($LASTEXITCODE -ne 0) { throw 'Check local configuration and site permission before installing.' }
}
if ($Resume) {
    $task = $folder.GetTask($taskName)
    $marker = $folder.GetTasks(0) | Where-Object Name -eq "$taskName-Session"
    if (!$marker -or !$marker.Enabled) { throw 'The sign-in and wake task is missing or disabled. Reinstall both tasks.' }
    Assert-TaskAction $task 'scheduler-cli.js'
    Assert-TaskAction $marker 'windows-session-cli.js'
    $task.Enabled = $true
    $null = $task.Run($null)
    Write-Output 'Schedule resumed. The activation flag and existing budget still apply.'
    exit
}
if (-not $Preview) {
    $folder.GetTasks(0) | Where-Object Name -in @($taskName, "$taskName-Session") | ForEach-Object { Assert-TaskOwner $_ }
}
$definition = $service.NewTask(0)
$definition.RegistrationInfo.Description = 'Local profile runner at sign-in and resume. The dashboard switch controls hourly profile updates.'
$definition.Principal.UserId = $sid
$definition.Principal.LogonType = 3 # InteractiveToken; never run before sign-in.
$definition.Principal.RunLevel = 0 # Least privilege.
$settings = $definition.Settings
$settings.Enabled = $true
$settings.MultipleInstances = 2 # IgnoreNew.
$settings.ExecutionTimeLimit = 'PT0S' # Do not kill restoration at a time limit.
$settings.DisallowStartIfOnBatteries = $false
$settings.StopIfGoingOnBatteries = $false
$settings.StartWhenAvailable = $false
$settings.WakeToRun = $false
$settings.RestartCount = 0
$logon = $definition.Triggers.Create(9)
$logon.UserId = $sid
$logon.Enabled = $true
$unlock = $definition.Triggers.Create(11)
$unlock.UserId = $sid
$unlock.StateChange = 8 # Session unlock.
$unlock.Enabled = $true
$resumeTrigger = $definition.Triggers.Create(0)
$resumeTrigger.Subscription = $wakeSubscription
$resumeTrigger.Enabled = $true
# A watchdog repairs an orderly worker exit/resume race. It never replays missed
# profile cycles; the worker's persisted budget still decides every attempt.
$watchdog = $definition.Triggers.Create(1)
$watchdog.StartBoundary = (Get-Date).AddMinutes(5).ToString('yyyy-MM-ddTHH:mm:ss')
$watchdog.Repetition.Interval = 'PT5M'
$watchdog.Enabled = $true
$action = $definition.Actions.Create(0)
$action.Path = Join-Path $env:SystemRoot 'System32\wscript.exe'
$launcher = Join-Path $projectRoot 'scripts\run-scheduler-hidden.vbs'
$worker = Join-Path $projectRoot 'src\scheduler-cli.js'
$action.Arguments = '//B //NoLogo "' + $launcher + '" "' + $nodePath + '" "' + $worker + '"'
$action.WorkingDirectory = $projectRoot
if ($Preview) { Write-Output $definition.XmlText; exit }
$workerXml = $definition.XmlText
$definition.Triggers.Remove(4) # The backup timer must never reset the hourly window.
$definition.Triggers.Remove(2) # Unlock alone is not a new sign-in or wake.
$definition.Settings.ExecutionTimeLimit = 'PT1M'
$definition.RegistrationInfo.Description = 'Records Windows sign-in or wake for the profile scheduler.'
$sessionWorker = Join-Path $projectRoot 'src\windows-session-cli.js'
$definition.Actions.Item(1).Arguments = '//B //NoLogo "' + $launcher + '" "' + $nodePath + '" "' + $sessionWorker + '"'
$null = $folder.RegisterTaskDefinition("$taskName-Session", $definition, 6, $sid, $null, 3, $null)
$marker = $folder.GetTask("$taskName-Session")
Assert-TaskAction $marker 'windows-session-cli.js'
if ($SessionOnly) {
    if (!$marker.Enabled) {
        throw 'Installed session task did not match the expected configuration.'
    }
    Write-Output 'Session task installed and verified: enabled, sign-in and wake triggers, local marker action.'
    exit
}
$definition = $service.NewTask(0)
$definition.XmlText = $workerXml
$task = $folder.RegisterTaskDefinition($taskName, $definition, 6, $sid, $null, 3, $null)
Assert-TaskAction $task 'scheduler-cli.js'
$null = $task.Run($null)
Write-Output 'Schedule installed and worker started. Workflow On/Off and the durable budget control all attempts.'
