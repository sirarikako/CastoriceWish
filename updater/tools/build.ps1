param([switch]$TestTrust)
$ErrorActionPreference = 'Stop'
$repositoryRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $repositoryRoot 'scripts\dev-env.ps1')
$previousFlags = $env:RUSTFLAGS
$previousTarget = $env:CARGO_TARGET_DIR
try {
    # Standalone PE: no separately installed VC++ runtime is required.
    $env:RUSTFLAGS = '-C target-feature=+crt-static'
    if ($TestTrust) {
        $env:CARGO_TARGET_DIR = Join-Path $repositoryRoot '.qa\updater-test-target'
        cargo build --locked --manifest-path (Join-Path $repositoryRoot 'updater\Cargo.toml') --target x86_64-pc-windows-msvc --features test-trust --bin CastoriceWish-Updater
        $profileName = 'debug'
    } else {
        $env:CARGO_TARGET_DIR = Join-Path $repositoryRoot 'updater\target'
        cargo build --locked --manifest-path (Join-Path $repositoryRoot 'updater\Cargo.toml') --target x86_64-pc-windows-msvc --release --bin CastoriceWish-Updater
        $profileName = 'release'
    }
    if ($LASTEXITCODE -ne 0) { throw '独立更新助手编译失败' }
    Join-Path $env:CARGO_TARGET_DIR "x86_64-pc-windows-msvc\$profileName\CastoriceWish-Updater.exe"
} finally {
    $env:RUSTFLAGS = $previousFlags
    $env:CARGO_TARGET_DIR = $previousTarget
}
