$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$env:Path="$env:USERPROFILE\.cargo\bin;$env:Path"
cargo build --locked --release
if ($LASTEXITCODE) {throw "Ошибка сборки"}
$source=(Resolve-Path target/release/nexusmc.exe).Path
$test=Start-Process -FilePath $source -ArgumentList '--self-test' -WindowStyle Hidden -Wait -PassThru
if ($test.ExitCode -ne 0) {throw "Самопроверка завершилась с кодом $($test.ExitCode)"}
$preview=Start-Process -FilePath $source -ArgumentList '--self-test','--tour' -WindowStyle Hidden -Wait -PassThru
if ($preview.ExitCode -ne 0) {throw "Ошибка теста обучения $($preview.ExitCode)"}
New-Item -ItemType Directory -Force dist/NexusMC-Rust | Out-Null
$running=@(Get-Process -Name NexusMC -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path)
$release=Join-Path $PSScriptRoot 'dist/NexusMC.exe'
if ($release -in $running) {
    $release=Join-Path $PSScriptRoot ('dist/NexusMC-'+(Get-Date -Format yyyyMMddHHmmss)+'.exe')
}
Copy-Item -LiteralPath $source -Destination $release -Force
$portable=Join-Path $PSScriptRoot 'dist/NexusMC-Rust/NexusMC.exe'
if ($portable -notin $running) {
    Copy-Item -LiteralPath $source -Destination $portable -Force
} else { Write-Warning "Открытый файл оставлен без изменений: $portable" }
$tourPath=Join-Path $PSScriptRoot 'dist/NexusMC-Tour.cmd'
$command='@start "" "%~dp0'+[IO.Path]::GetFileName($release)+'" --tour'
Set-Content -LiteralPath $tourPath -Value $command -Encoding ascii
Compress-Archive -LiteralPath @($release,$tourPath) -DestinationPath dist/NexusMC-Rust.zip -Force
Copy-Item -LiteralPath $source -Destination dist/NexusMC-Setup.exe -Force
Write-Output "NexusMC OK $release"
