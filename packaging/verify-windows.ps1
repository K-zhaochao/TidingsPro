param(
    [ValidateSet('all', 'seed', 'upgrade', 'restart', 'uninstall', 'benchmark')]
    [string]$Stage = 'all',
    [ValidateSet('previous', 'current')]
    [string]$Label = 'current'
)
$ErrorActionPreference = 'Stop'
$setup = Get-Item "dist/TidingsPro-$env:VERSION-Windows-x64-Setup.exe"
$hash = (Get-FileHash $setup.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ((Get-Content dist/SHA256SUMS.txt -Raw).Trim() -cne "$hash  $($setup.Name)") {
    throw 'Installer checksum mismatch'
}
$dest = Join-Path $env:RUNNER_TEMP 'Tidings 测试'
$runKey = if ($Stage -eq 'all') { [guid]::NewGuid() } else { "$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT" }
$profileDir = Join-Path $env:RUNNER_TEMP "测试阅读库 $runKey"
$exe = Join-Path $dest 'Tidings.exe'
function Install-TidingsPackage($file, $legacy = $false) {
    Write-Host "Installing $(Split-Path $file -Leaf)"
    $install = Start-Process $file -ArgumentList "/VERYSILENT /NORESTART /NOCLOSEAPPLICATIONS /NORESTARTAPPLICATIONS /SUPPRESSMSGBOXES /DIR=`"$dest`" /LANG=chinesesimp" -PassThru
    if (!$install.WaitForExit(90000)) { throw 'Installation timed out' }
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

if ($Stage -in 'all', 'seed') {
    if ($env:UPGRADE_FROM) {
        $digests = @{
            '2.0.0' = 'aaed06d1bcb1977cb8951952017495407686d0f3c620b30bae70c28c044e4d25'
            '2.1.0' = '684b0d77fa05bef7eaf91ee5297bbb7ab60308a7be9853bfccf9c470e00907b8'
            '2.3.0' = '25a87f133f01da3a6f6ec064bf4b8071bc7452e5d76d8b59f5f47d7ad5ae3304'
            '2.3.2' = '79f1be8e810faf4b0ff68ee38c279b5936faae7f9bc5fc1b7e7a4f56dd5d93cc'
            '2.3.1' = 'a657e74cc927dde0b9a0aa145d37e19ca15ac0cddf3aad324d2da2e92f85df10'
            '2.2.0' = '55e26aac81ca14c4d0d12088e3039e9180afb69720789e9117956caa9a069de7'
            '2.1.1' = '5eb587d0887e4f8b0c97fb935ca98387976ba0b6cc0bfbcf573b6424d3db6aab'
        }
        if (!$digests.ContainsKey($env:UPGRADE_FROM)) { throw 'No checksum for upgrade fixture' }
        $previous = Get-Item "TidingsPro-$env:UPGRADE_FROM-Windows-x64-Setup.exe"
        if ((Get-FileHash $previous.FullName -Algorithm SHA256).Hash -ne $digests[$env:UPGRADE_FROM]) {
            throw 'Previous installer checksum mismatch'
        }
        Install-TidingsPackage $previous.FullName ($env:UPGRADE_FROM -eq '2.0.0')
    } else {
        Install-TidingsPackage $setup.FullName
    }
    Test-InstalledReader 'seed'
}

if ($Stage -in 'all', 'upgrade') {
    if ($env:UPGRADE_FROM -and $env:GITHUB_ACTIONS -eq 'true') {
        # Seed has already closed the previous reader and saved the library.
        # Feed our locally built candidate through the real updater and Inno.
        node tests/windows-update-install.js
        if ($LASTEXITCODE -ne 0) { throw 'Staged automatic installation failed' }
        if (!(Test-Path "$dest/resources/app.asar")) { throw 'Missing installed app.asar' }
    } else {
        Install-TidingsPackage $setup.FullName
    }
    $info = (Get-Item $exe).VersionInfo
    if ($info.ProductName -ne 'TidingsPro' -or $info.ProductVersion -ne $env:VERSION) { throw 'Incorrect executable metadata' }
    Test-InstalledReader 'upgrade'
}

if ($Stage -in 'all', 'restart') {
    Test-InstalledReader 'restart'
}

if ($Stage -in 'all', 'uninstall') {
    Write-Host 'Checking silent uninstall and retained reading data'
    $uninstall = Start-Process "$dest/unins000.exe" -ArgumentList '/VERYSILENT /NORESTART' -PassThru
    if (!$uninstall.WaitForExit(90000)) { throw 'Uninstall timed out' }
    if ($uninstall.ExitCode -ne 0 -or (Test-Path $exe)) { throw 'Uninstall failed' }
    foreach ($file in 'tidings-data.json','tidings-entries.sqlite3','tidings-notes.sqlite3') {
        if (!(Test-Path "$profileDir/$file")) { throw "Uninstall removed $file" }
    }
}

if ($Stage -eq 'benchmark') {
    $reportDir = Join-Path $env:RUNNER_TEMP "desktop-performance/$Label"
    New-Item -ItemType Directory -Force -Path $reportDir | Out-Null
    $failed = $false
    foreach ($suite in 'renderer', 'media-radar', 'list-scroll') {
        $file = Join-Path $reportDir "$suite.json"
        node "tests/perf/${suite}-perf.js" --installed "$exe" > $file
        $code = $LASTEXITCODE
        $json = Get-Content $file -Raw
        Write-Host $json
        $report = $json | ConvertFrom-Json
        if (!$report.generatedAt -or ($code -and !$report.failures.Count)) {
            throw "No complete $suite report for $Label"
        }
        if ($report.failures.Count) {
            Write-Warning "$Label $suite failed checks: $($report.failures -join ', ')"
            $failed = $true
        }
    }
    if ($Label -eq 'current') {
        # Reuse the existing Playwright assertions for 10, 50, 200 and 2,000 notes.
        $env:TIDINGS_NOTES_INSTALLED = $exe
        $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reportDir 'notes.json'
        node node_modules/@playwright/test/cli.js test tests/e2e/notes.spec.js --workers=1 --grep 'notes render a bounded page' '--reporter=list,json'
        if ($LASTEXITCODE) { $failed = $true }
        $notes = Get-Content $env:PLAYWRIGHT_JSON_OUTPUT_FILE -Raw | ConvertFrom-Json
        if ($notes.stats.expected -ne 4) { $failed = $true }
    }
    # Keep the old release as a reference. Save both reports and verify
    # uninstall before failing the optional comparison for a slow candidate.
    if ($failed -and $Label -eq 'current') {
        if (!$env:GITHUB_OUTPUT) { throw "Candidate performance checks failed" }
        "failed=true" >> $env:GITHUB_OUTPUT
    }
    exit 0
}
