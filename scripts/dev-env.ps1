# 在本会话加载 Rust 与 MSVC。优先使用系统工具，也支持 .tools 内的便携工具链。
$taskRoot = Split-Path -Parent $PSScriptRoot
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if (Test-Path -LiteralPath $cargoBin) { $env:PATH = "$cargoBin;$env:PATH" }
$portableRoot = Join-Path $taskRoot '.tools\msvc'
if (Test-Path -LiteralPath $portableRoot) {
    $compilerRoot = Get-ChildItem -LiteralPath (Join-Path $portableRoot 'VC\Tools\MSVC') -Directory | Sort-Object Name -Descending | Select-Object -First 1
    $sdkRoot = Join-Path $portableRoot 'Windows Kits\10'
    $sdkVersion = Get-ChildItem -LiteralPath (Join-Path $sdkRoot 'Include') -Directory | Sort-Object Name -Descending | Select-Object -First 1
    $env:VSCMD_ARG_HOST_ARCH = 'x64'
    $env:VSCMD_ARG_TGT_ARCH = 'x64'
    $env:VCToolsVersion = $compilerRoot.Name
    $env:VCToolsInstallDir = "$($compilerRoot.FullName)\"
    $env:WindowsSdkDir = "$sdkRoot\"
    $env:WindowsSDKVersion = "$($sdkVersion.Name)\"
    $env:WindowsSdkBinPath = "$sdkRoot\bin\"
    $env:PATH = "$($compilerRoot.FullName)\bin\Hostx64\x64;$sdkRoot\bin\$($sdkVersion.Name)\x64;$env:PATH"
    $env:INCLUDE = "$($compilerRoot.FullName)\include;$($sdkVersion.FullName)\ucrt;$($sdkVersion.FullName)\shared;$($sdkVersion.FullName)\um;$($sdkVersion.FullName)\winrt"
    $env:LIB = "$($compilerRoot.FullName)\lib\x64;$sdkRoot\Lib\$($sdkVersion.Name)\ucrt\x64;$sdkRoot\Lib\$($sdkVersion.Name)\um\x64"
} elseif (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere) {
        $vsRoot = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($vsRoot) {
            $vcvars = Join-Path $vsRoot 'VC\Auxiliary\Build\vcvars64.bat'
            $variables = & cmd.exe /d /s /c "`"$vcvars`" >nul && set"
            foreach ($line in $variables) {
                if ($line -match '^([^=]+)=(.*)$') { Set-Item -LiteralPath "Env:$($matches[1])" -Value $matches[2] }
            }
        }
    }
}
