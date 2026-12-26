$ErrorActionPreference = 'Stop'
$setup = Get-Item "dist/TidingsPro-$env:VERSION-Windows-x64-Setup.exe"
$hash = (Get-FileHash $setup.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ((Get-Content dist/SHA256SUMS.txt -Raw).Trim() -cne "$hash  $($setup.Name)") {
    throw 'Installer checksum mismatch'
}
$dest = Join-Path $env:RUNNER_TEMP 'Tidings 测试'
$profileDir = Join-Path $env:RUNNER_TEMP ('测试阅读库 ' + [guid]::NewGuid())
$exe = Join-Path $dest 'Tidings.exe'
function Install-TidingsPackage($file, $legacy = $false) {
    Write-Host "Installing $(Split-Path $file -Leaf)"
    $install = Start-Process $file -ArgumentList "/VERYSILENT /NORESTART /SUPPRESSMSGBOXES /DIR=`"$dest`" /LANG=chinesesimp" -Wait -PassThru
    if ($install.ExitCode -ne 0) { throw "Installation failed with code $($install.ExitCode)" }
    $appFile = if ($legacy) { 'resources/app/main.js' } else { 'resources/app.asar' }
    foreach ($relative in 'Tidings.exe', $appFile) {
        if (!(Test-Path "$dest/$relative")) { throw "Missing $relative" }
    }
}
function Test-InstalledReader($stage) {
    node tests/windows-installed.js "$exe" "$profileDir" "$stage"
    if ($LASTEXITCODE -ne 0) { throw "Installed app failed during $stage" }
}
if ($env:UPGRADE_FROM -eq '2.0.0') {
    $previous = Get-Item 'TidingsPro-2.0.0-Windows-x64-Setup.exe'
    if ((Get-FileHash $previous.FullName -Algorithm SHA256).Hash -ne 'aaed06d1bcb1977cb8951952017495407686d0f3c620b30bae70c28c044e4d25') {
        throw 'Previous installer checksum mismatch'
    }
    Install-TidingsPackage $previous.FullName $true
} else {
    Install-TidingsPackage $setup.FullName
}
Test-InstalledReader 'seed'
Install-TidingsPackage $setup.FullName
$info = (Get-Item $exe).VersionInfo
if ($info.ProductName -ne 'TidingsPro' -or $info.ProductVersion -ne $env:VERSION) { throw 'Incorrect executable metadata' }
Test-InstalledReader 'upgrade'
Test-InstalledReader 'restart'
Write-Host 'Checking silent uninstall and retained reading data'
$uninstall = Start-Process "$dest/unins000.exe" -ArgumentList '/VERYSILENT /NORESTART' -Wait -PassThru
if ($uninstall.ExitCode -ne 0 -or (Test-Path $exe)) { throw 'Uninstall failed' }
foreach ($file in 'tidings-data.json','tidings-entries.sqlite3','tidings-notes.sqlite3') {
    if (!(Test-Path "$profileDir/$file")) { throw "Uninstall removed $file" }
}
