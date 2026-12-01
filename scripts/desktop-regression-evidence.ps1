param(
    [ValidateSet('Metadata','Snapshot','Dump','Cleanup')][string]$Action,
    [int]$OwnerPid,
    [string]$ExpectedExe,
    [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding

if ($Action -eq 'Metadata') {
    $os = Get-CimInstance Win32_OperatingSystem
    $versions = @('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\*','HKCU:\Software\Microsoft\EdgeUpdate\Clients\*') |
        ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } |
        Where-Object { $_.name -like '*WebView2*' } | Select-Object name,pv
    $version = (Get-Item -LiteralPath $ExpectedExe).VersionInfo
    @{ windows = @{caption=$os.Caption;version=$os.Version;build=$os.BuildNumber;architecture=$os.OSArchitecture}; webview2Registry=@($versions); exeVersion=$version.ProductVersion; fileVersion=$version.FileVersion; interactive=[Environment]::UserInteractive; sessionId=(Get-Process -Id $PID).SessionId } | ConvertTo-Json -Depth 6
    exit
}

$expected = [IO.Path]::GetFullPath($ExpectedExe)
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (-not $output.StartsWith([IO.Path]::GetDirectoryName($expected) + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw '证据目录必须位于本次 EXE 副本目录内' }
New-Item -ItemType Directory -Path $output -Force | Out-Null
$all = @(Get-CimInstance Win32_Process)
$owner = $all | Where-Object ProcessId -EQ $OwnerPid
if (-not $owner -or -not [string]::Equals($owner.ExecutablePath,$expected,[StringComparison]::OrdinalIgnoreCase)) { throw '主进程归属不匹配；不采集或终止未知进程' }
$owned = @($owner)
do {
    $ids = @($owned | ForEach-Object ProcessId)
    $next = @($all | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids -and $_.CreationDate -ge $owner.CreationDate })
    $owned += $next
} while ($next.Count -gt 0)
$owned | Select-Object ProcessId,ParentProcessId,Name,CreationDate,ExecutablePath | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'processes.json') -Encoding utf8

if ($Action -eq 'Cleanup') {
    # Recheck creation time and executable to protect against PID reuse. Never kill by name.
    foreach ($item in @($owned | Sort-Object ProcessId -Descending)) {
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId)"
        if ($current -and $current.CreationDate -eq $item.CreationDate -and $current.ExecutablePath -eq $item.ExecutablePath) { Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    @{cleaned=@($owned.ProcessId)} | ConvertTo-Json
    exit
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class RegressionEvidence {
 [StructLayout(LayoutKind.Sequential)] public struct Rect {public int L,T,R,B;}
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("dbghelp.dll",SetLastError=true)] public static extern bool MiniDumpWriteDump(IntPtr p,uint pid,IntPtr file,uint type,IntPtr e,IntPtr u,IntPtr c);
}
'@
if ($Action -eq 'Snapshot') {
    Add-Type -AssemblyName System.Drawing
    $process = Get-Process -Id $OwnerPid
    $rect = New-Object RegressionEvidence+Rect
    if (-not [RegressionEvidence]::GetWindowRect($process.MainWindowHandle,[ref]$rect)) { throw '无可截图窗口' }
    [uint32]$foregroundPid = 0
    [void][RegressionEvidence]::GetWindowThreadProcessId([RegressionEvidence]::GetForegroundWindow(),[ref]$foregroundPid)
    $w=$rect.R-$rect.L; $h=$rect.B-$rect.T
    if ($w -lt 100 -or $h -lt 100 -or $w -gt 10000 -or $h -gt 10000 -or $rect.L -lt 0 -or $rect.T -lt 0) { throw '窗口最小化或不在可捕获屏幕内' }
    $bitmap = New-Object Drawing.Bitmap $w,$h
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($rect.L,$rect.T,0,0,$bitmap.Size)
        $bitmap.Save((Join-Path $output 'desktop.png'),[Drawing.Imaging.ImageFormat]::Png)
        $bins=@{}; $count=0; $dark=0
        for ($y=32; $y -lt $h-12; $y+=12) { for ($x=12; $x -lt $w-12; $x+=12) {
            $c=$bitmap.GetPixel($x,$y); $key="$([int]($c.R/16)),$([int]($c.G/16)),$([int]($c.B/16))"
            $bins[$key]=1+$bins[$key]; $count++; if (($c.R+$c.G+$c.B) -lt 60) {$dark++}
        }}
        $dominant=($bins.Values | Measure-Object -Maximum).Maximum / [Math]::Max(1,$count)
        @{foregroundOwned=($foregroundPid -eq $OwnerPid);width=$w;height=$h;dominantRatio=$dominant;darkRatio=$dark/[Math]::Max(1,$count);suspiciousSolid=($dominant -gt 0.985);method='foreground window rectangle CopyFromScreen; occlusion must be checked by operator'} | ConvertTo-Json
    } finally {$graphics.Dispose();$bitmap.Dispose()}
} elseif ($Action -eq 'Dump') {
    # One host plus at most one renderer; bounded by the caller's 20s child timeout.
    $targets=@($owner)+@($owned | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*--type=renderer*' } | Select-Object -First 1)
    $results=@()
    foreach ($item in $targets) {
        $current=Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId)"
        if (-not $current -or $current.CreationDate -ne $item.CreationDate) {continue}
        $p=Get-Process -Id $item.ProcessId
        $file=Join-Path $output "$($item.ProcessId).dmp"
        $stream=[IO.File]::Open($file,[IO.FileMode]::CreateNew)
        try {$ok=[RegressionEvidence]::MiniDumpWriteDump($p.Handle,$item.ProcessId,$stream.SafeFileHandle.DangerousGetHandle(),0,[IntPtr]::Zero,[IntPtr]::Zero,[IntPtr]::Zero);$results+=@{pid=$item.ProcessId;success=$ok;win32Error=$(if($ok){0}else{[Runtime.InteropServices.Marshal]::GetLastWin32Error()});kind='MiniDumpNormal'}} finally {$stream.Dispose()}
    }
    $results | ConvertTo-Json -Depth 4
}
