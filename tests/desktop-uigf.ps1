# Requires an interactive Windows desktop with WebView2. Only touches an isolated synthetic archive.
param([Parameter(Mandatory)][string]$Executable, [Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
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
    $script:app = Start-Process $exe -WorkingDirectory $work -PassThru
    $script:window = Wait-For 'application window' {
        $app.Refresh()
        if ($app.HasExited) { throw "Application exited: $($app.ExitCode)" }
        if ($app.MainWindowHandle -ne 0) { $element::FromHandle($app.MainWindowHandle) }
    }
}
function Press-Button($parent, [string]$name) {
    $condition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button),
        [System.Windows.Automation.PropertyCondition]::new($element::NameProperty, $name))
    $button = Wait-For "button $name" {
        $match = $parent.FindFirst($tree::Descendants, $condition)
        if ($match -and $match.Current.IsEnabled) { $match }
    }
    $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Select-File([string]$title, [string]$file) {
    $dialog = Wait-For $title {
        $match = Find-Property $root $tree::Children $element::NameProperty $title
        if ($match -and $match.Current.ProcessId -eq $app.Id) { $match }
    }
    $edit = Wait-For 'native filename edit' { Find-Property $dialog $tree::Descendants $element::AutomationIdProperty '1001' }
    $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($file)
    $confirm = Find-Property $dialog $tree::Descendants $element::AutomationIdProperty '1'
    $confirm.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Close-App {
    Press-Button $window '关闭'
    if (!$app.WaitForExit(30000)) { throw 'Archive did not finish closing' }
}
$work = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))).FullName
$data = New-Item -ItemType Directory -Path (Join-Path $work 'CastoriceWish_Data')
$exe = Join-Path $work 'CastoriceWish.exe'
Copy-Item $Executable $exe
$output = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$sample = Join-Path $output 'UIGF-v4.2-synthetic.json'
$state = Get-Content "$PSScriptRoot/fixtures/storage-v1.json" -Raw | ConvertFrom-Json -AsHashtable
$state.accounts = @()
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
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
try {
    Start-App
    Press-Button $window '设置'
    Press-Button $window '导入'
    Select-File '导入 UIGF / SRGF 抽卡记录' $inputFile
    Wait-For 'two saved accounts' { (Get-Content $archive -Raw | ConvertFrom-Json).accounts.Count -eq 2 } | Out-Null
    Close-App
    Start-App
    Press-Button $window '设置'
    Press-Button $window '导出'
    Select-File '导出抽卡记录' $sample
    Wait-For 'exported JSON file' { (Test-Path $sample) -and (Get-Item $sample).Length -gt 0 } | Out-Null
    Close-App
    node "$PSScriptRoot/verify-desktop-uigf.mjs" $inputFile $sample
    if ($LASTEXITCODE -ne 0) { throw 'Desktop export validation failed' }
} finally {
    if ($app -and !$app.HasExited) { $app.Kill(); $app.WaitForExit() }
}
