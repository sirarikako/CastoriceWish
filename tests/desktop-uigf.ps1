# Requires an interactive Windows desktop with WebView2. Only touches an isolated synthetic archive.
param([Parameter(Mandatory)][string]$Executable, [Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
Start-Transcript -Path .qa/uigf-desktop.log
$node = (Get-Command node.exe).Source
Write-Host "Node: $node" 
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$tree = [System.Windows.Automation.TreeScope]
$element = [System.Windows.Automation.AutomationElement]
$root = $element::RootElement
function Find-Property($parent, $scope, $property, $value) {
    $condition = [System.Windows.Automation.PropertyCondition]::new($property, $value)
    $parent.FindFirst($scope, $condition)
}
function Wait-For($description, [scriptblock]$probe) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    do {
        $found = & $probe
        if ($found) { return $found }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out waiting for $description"
}
function Start-App {
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $probe.Start()
    $script:port = $probe.LocalEndpoint.Port
    $probe.Stop()
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $work
    $start.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = "--force-renderer-accessibility --remote-debugging-port=$port --remote-debugging-address=127.0.0.1"
    $script:app = [Diagnostics.Process]::Start($start)
}
function Press-Button([string]$action) {
    Write-Host "Desktop action $action (pid $($app.Id), port $port)"
    if ($action -eq 'settings') {
        Start-Sleep -Seconds 8
        $app.Refresh()
        Write-Host "Session $($app.SessionId) interactive $([Environment]::UserInteractive) main: $($app.MainWindowHandle) $($app.MainWindowTitle)"
        $owned = $root.FindAll($tree::Children, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.ProcessId -eq $app.Id }
        foreach ($w in $owned) {
            Write-Host "Window $($w.Current.ClassName) $($w.Current.Name) $($w.Current.BoundingRectangle)"
            $w.FindAll($tree::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | Select-Object -First 100 | ForEach-Object { Write-Host "$($_.Current.ControlType.ProgrammaticName) $($_.Current.Name)" }
        }
        $runtime = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like "*$work*" -and $_.CommandLine -notlike '*--type=*' }
        Write-Host "Browser process command: $($runtime.CommandLine)"
    }
    node "$PSScriptRoot/helpers/uigf-button.mjs" $port $action
    if ($LASTEXITCODE -ne 0) { throw "WebView2 action failed: $action, window: $($app.MainWindowTitle)" }
}
function Select-File([string]$title, [string]$file) {
    $dialog = Wait-For $title {
        $app.Refresh()
        $match = Find-Property $root ($tree::Children) ($element::NameProperty) $title
        if ($match -and $match.Current.ProcessId -eq $app.Id) { return $match }
        if ($app.MainWindowHandle -ne 0) {
            Find-Property ($element::FromHandle($app.MainWindowHandle)) ($tree::Descendants) ($element::NameProperty) $title
        }
    }
    $edit = Wait-For 'native filename edit' { Find-Property $dialog ($tree::Descendants) ($element::AutomationIdProperty) '1001' }
    $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($file)
    $confirm = Find-Property $dialog ($tree::Descendants) ($element::AutomationIdProperty) '1'
    $confirm.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Close-App {
    Press-Button 'close'
    if (!$app.WaitForExit(30000)) { throw 'Archive did not finish closing' }
}
$work = (New-Item -ItemType Directory -Path (Join-Path (Split-Path (Resolve-Path $Executable)) ([guid]::NewGuid()))).FullName
$data = New-Item -ItemType Directory -Path (Join-Path $work 'CastoriceWish_Data')
$exe = Join-Path $work 'CastoriceWish.exe'
Copy-Item $Executable $exe
$output = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$sample = Join-Path $output 'UIGF-v4.2-synthetic.json'
$state = Get-Content "$PSScriptRoot/fixtures/storage-v1.json" -Raw | ConvertFrom-Json -AsHashtable
$state = @{ version = 1; accounts = @(); settings = $state.settings; updatedAt = $null }
$state.settings.appearanceIntroSeen = $true
$state.settings.bannerManifestUrl = 'http://127.0.0.1:0/public/v1/manifest.json'
$archive = Join-Path $data 'state.json'
$state | ConvertTo-Json -Depth 25 | Set-Content $archive -Encoding utf8NoBOM
$inputFile = Join-Path $work 'synthetic.json'
$common = @{item_id='99999999'; time='2024-02-29 23:59:59'; id='9999999999999999999'}
$inputData = @{
    info=@{version='v4.2'; export_timestamp=1; export_app='Synthetic fixture'; export_app_version='1'}
    hk4e=@(@{uid='1'; timezone=8; list=@($common + @{gacha_type='400'; uigf_gacha_type='301'})})
    hkrpg=@(@{uid='1'; timezone=-5; list=@($common + @{gacha_type='21'; gacha_id='00123'})})
}
$inputData | ConvertTo-Json -Depth 8 | Set-Content $inputFile -Encoding utf8NoBOM

try {
    Start-App
    Press-Button 'settings'
    Press-Button 'import'
    Select-File '导入 UIGF / SRGF 抽卡记录' $inputFile
    Wait-For 'two saved accounts' { (Get-Content $archive -Raw | ConvertFrom-Json).accounts.Count -eq 2 } | Out-Null
    Close-App
    Start-App
    Press-Button 'settings'
    Press-Button 'export'
    Select-File '导出抽卡记录' $sample
    Wait-For 'exported JSON file' { (Test-Path $sample) -and (Get-Item $sample).Length -gt 0 } | Out-Null
    Close-App
    node "$PSScriptRoot/verify-desktop-uigf.mjs" $inputFile $sample
    if ($LASTEXITCODE -ne 0) { throw 'Desktop export validation failed' }
} catch {
    if ($app) { Write-Host "Application window: $($app.MainWindowTitle)" }
    Get-Content (Join-Path $data 'diagnostic.jsonl') -Tail 30 -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like "*$work*" } | Select-Object ProcessId,CommandLine | Format-List
    Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Format-Table
    Get-ChildItem $data -Name | Write-Host
    throw
} finally {
    if ($app -and !$app.HasExited) { $app.Kill(); $app.WaitForExit() }
}
