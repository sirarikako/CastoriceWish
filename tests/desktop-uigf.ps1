# Requires an interactive Windows desktop with WebView2. Only touches an isolated synthetic archive.
param([Parameter(Mandatory)][string]$Executable, [Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$tree = [System.Windows.Automation.TreeScope]
$element = [System.Windows.Automation.AutomationElement]
$root = $element::RootElement
Add-Type -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public static class WishWindow {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window, out Rectangle bounds);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
}
'@ -ReferencedAssemblies System.Drawing.Primitives
[WishWindow]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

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
        $root.FindAll($tree::Children, [System.Windows.Automation.Condition]::TrueCondition) |
            Where-Object { $_.Current.ProcessId -eq $app.Id -and $_.Current.ClassName -eq 'Tauri Window' -and $_.Current.BoundingRectangle.Width -ge 900 } |
            Select-Object -First 1
    }

}
# The records page keeps the two game tabs on the left and file buttons at the
# right edge. Check the dialog title and the exported account after each click.
function Press-Button([string]$name) {
    $app.Refresh()
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    [WishWindow]::SetForegroundWindow($handle) | Out-Null
    $bounds = [Drawing.Rectangle]::Empty
    if (![WishWindow]::GetClientRect($handle, [ref]$bounds)) { throw 'No application client area' }
    $point = switch ($name) {
        'genshin' { [Drawing.Point]::new(105, 251) }
        'starrail' { [Drawing.Point]::new(105, 326) }
        'import' { [Drawing.Point]::new($bounds.Width - 294, 128) }
        'export' { [Drawing.Point]::new($bounds.Width - 217, 128) }
    }
    [WishWindow]::ClientToScreen($handle, [ref]$point) | Out-Null
    Write-Host "Click $name in $bounds at $point ($($window.Current.Name))"
    if ($bounds.Width -lt 900) { throw 'Window client area not ready' }
    [WishWindow]::SetCursorPos($point.X, $point.Y) | Out-Null
    [WishWindow]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [WishWindow]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
}
function Select-File([string]$title, [string]$file) {
    $dialog = Wait-For $title {
        $match = Find-Property $root ($tree::Children) ($element::NameProperty) $title
        if ($match -and $match.Current.ProcessId -eq $app.Id) { return $match }
        Find-Property $window ($tree::Descendants) ($element::NameProperty) $title
    }
    Write-Host "Found native dialog $title"
    $edit = Wait-For 'native filename edit' {
        $edits = $dialog.FindAll($tree::Descendants, [System.Windows.Automation.PropertyCondition]::new(
            $element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit))
        $edits | Where-Object {
            $_.Current.IsEnabled -and ($_.Current.AutomationId -eq '1148' -or $_.Current.Name -match 'File name|文件名')
        } | Select-Object -First 1
    }
    $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($file)
    $condition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button),
        [System.Windows.Automation.PropertyCondition]::new($element::AutomationIdProperty, '1'))
    $confirm = Wait-For 'native confirmation button' { $dialog.FindFirst($tree::Descendants, $condition) }
    $confirm.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Close-App {
    if (!$app.CloseMainWindow()) { throw 'Could not request application close' }
    if (!$app.WaitForExit(30000)) { throw 'Archive did not finish closing' }
}
$work = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))).FullName
$data = New-Item -ItemType Directory -Path (Join-Path $work 'CastoriceWish_Data')
$exe = Join-Path $work 'CastoriceWish.exe'
Copy-Item $Executable $exe
$output = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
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
    Press-Button 'genshin'
    Start-Sleep -Milliseconds 300
    Press-Button 'import'
    Select-File '导入 UIGF / SRGF 抽卡记录' $inputFile
    Wait-For 'two saved accounts' { (Get-Content $archive -Raw | ConvertFrom-Json).accounts.Count -eq 2 } | Out-Null
    Close-App
    Start-App
    foreach ($game in @('genshin', 'starrail')) {
        Press-Button $game
        Start-Sleep -Milliseconds 300
        Press-Button 'export'
        $sample = Join-Path $output "UIGF-v4.2-$game-synthetic.json"
        Select-File '导出抽卡记录' $sample
        Wait-For 'exported JSON file' { (Test-Path $sample) -and (Get-Item $sample).Length -gt 0 } | Out-Null
        node "$PSScriptRoot/verify-desktop-uigf.mjs" $inputFile $sample $game
        if ($LASTEXITCODE -ne 0) { throw 'Desktop export validation failed' }
    }
    Close-App
} catch {
    if ($app) { Write-Host "Application window: $($app.MainWindowTitle)" }
    Get-Content (Join-Path $data 'diagnostic.jsonl') -Tail 5 -ErrorAction SilentlyContinue
    throw
} finally {
    if ($app -and !$app.HasExited) { $app.Kill(); $app.WaitForExit() }
}
