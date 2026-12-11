param([switch]$NetworkOnboardingPreview, [switch]$HotRestartBundle, [switch]$DceAcceptanceBundle, [switch]$DceStandalone, [switch]$DceWorkspaceTools, [switch]$RendererOnly)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Push-Location $root
try {
    if ($DceStandalone -and $NetworkOnboardingPreview) { throw 'Conflicting build modes' }
    if (($DceWorkspaceTools -or $RendererOnly) -and !$DceStandalone) { throw 'DCE standalone renderer required' }
    $flutter = (Get-Command flutter -ErrorAction Stop).Source
    & $flutter pub get
    if ($LASTEXITCODE -ne 0) { throw 'flutter pub get failed' }
    & $flutter analyze
    if ($LASTEXITCODE -ne 0) { throw 'flutter analyze failed' }
    & $flutter test
    if ($LASTEXITCODE -ne 0) { throw 'flutter test failed' }
    $buildNumber = if ($DceStandalone) { 12 } elseif ($DceAcceptanceBundle) { 11 } elseif ($NetworkOnboardingPreview) { 9 } else { 10 }
    $previewArgs = if ($DceStandalone) { @('--dart-define=CODAS_DCE_STANDALONE=true') } elseif ($NetworkOnboardingPreview) { @('--dart-define=CODAS_NETWORK_ONBOARDING=true') } else { @() }
    if ($DceWorkspaceTools) { $previewArgs = @($previewArgs) + @('--dart-define=CODAS_DCE_WORKSPACE_TOOLS=true') }
    $mode = if ($HotRestartBundle) { "debug" } else { "release" }
    & $flutter build windows "--$mode" --target lib/agent_desktop.dart --build-name 0.2.0 --build-number $buildNumber @previewArgs
    if ($LASTEXITCODE -ne 0) { throw 'Windows build failed' }

    $release = Join-Path $root ('build\windows\x64\runner\'+$(if ($HotRestartBundle) { 'Debug' } else { 'Release' }))
    foreach ($file in @('CodasWindowsAgent.exe', 'flutter_windows.dll', 'data\flutter_assets')) {
        if (-not (Test-Path (Join-Path $release $file))) { throw "Incomplete build: $file" }
    }
    if ($RendererOnly) {
        $output = Join-Path $root ('dist\renderer-'+$mode+'-'+[guid]::NewGuid().ToString('N').Substring(0,8))
        New-Item -ItemType Directory -Path $output | Out-Null
        # Only compiler output: never copy the already-built runtime or state.
        Get-ChildItem -LiteralPath $release -File | Where-Object { $_.Name -eq 'CodasWindowsAgent.exe' -or $_.Extension -eq '.dll' } | Copy-Item -Destination $output
        Copy-Item -LiteralPath (Join-Path $release 'data') -Destination $output -Recurse
        $rows = @(Get-ChildItem -LiteralPath $output -File -Recurse | ForEach-Object { [ordered]@{file=$_.FullName.Substring($output.Length+1).Replace('\','/');sha256=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()} })
        [ordered]@{version=1;kind='dce-renderer-only';mode=$mode;workspaceTools=[bool]$DceWorkspaceTools;runtimeContract='detached-host-v1';files=$rows} | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $output 'renderer-manifest.json')
        Get-Item $output
        return
    }
    $nodeHome = $env:CODAS_NODE_HOME
    if (-not $nodeHome -or -not (Test-Path (Join-Path $nodeHome 'node.exe'))) {
        throw 'Verified official Node distribution is required.'
    }
    $node = Join-Path $nodeHome 'node.exe'
    $npm = Join-Path $nodeHome 'npm.cmd'
    if ((Get-FileHash $node -Algorithm SHA256).Hash -ne '9c9245166b4a8e182e0b797da9c20136117ff24368eaff1fec8343a123c8db0e') { throw 'Node executable pin mismatch' }
    if ((& $node --version) -ne 'v22.23.3') { throw 'Unexpected Node version' }

    Push-Location (Join-Path $root 'runtime')
    try {
        & $npm ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Runtime dependencies failed' }
        & $node --test test/policy.test.mjs test/session.test.mjs test/proxy.test.mjs test/managed-backend.test.mjs test/runtime-session.test.mjs test/runtime-bridge-native.test.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Agent tests failed' }
    } finally { Pop-Location }

    # App-local Microsoft CRT from the installed VS toolchain's redistributable directory.
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $vs) { throw 'Visual Studio CRT redistributables unavailable.' }
    # VS also provides toolset aliases such as v145, which are not System.Version values.
    # Rank only complete x64 CRT directories by the actual Microsoft runtime file version.
    $requiredCrt = @('msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll')
    $crt = Get-ChildItem (Join-Path $vs 'VC\Redist\MSVC') -Directory | ForEach-Object {
        Get-ChildItem (Join-Path $_.FullName 'x64') -Directory -Filter 'Microsoft.VC*.CRT' -ErrorAction SilentlyContinue
    } | Where-Object {
        $candidate = $_.FullName
        @($requiredCrt | Where-Object { -not (Test-Path -LiteralPath (Join-Path $candidate $_) -PathType Leaf) }).Count -eq 0
    } | Sort-Object -Property @{Expression={ (Get-Item -LiteralPath (Join-Path $_.FullName 'vcruntime140.dll')).VersionInfo.FileVersionRaw };Descending=$true},FullName | Select-Object -First 1
    if (-not $crt) { throw 'MSVC app-local CRT directory missing' }
    Copy-Item (Join-Path $crt.FullName '*.dll') $release -Force
    foreach ($name in @('msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll')) {
        if (-not (Test-Path (Join-Path $release $name))) { throw "Missing app-local CRT: $name" }
    }
    $runtime = Join-Path $release 'runtime'
    if (Test-Path $runtime) { throw 'Build runtime output already exists. Use a clean build.' }
    New-Item -ItemType Directory $runtime | Out-Null
    Copy-Item $node (Join-Path $runtime 'node.exe')
    Copy-Item (Join-Path $crt.FullName '*.dll') $runtime -Force
    Copy-Item (Join-Path $nodeHome 'LICENSE') (Join-Path $runtime 'NODE-LICENSE.txt')
    foreach ($file in @('desktop-worker.mjs', 'desktop-policy.mjs','managed-backend.mjs','backend-preload.mjs','session-generations.mjs','package.json','package-lock.json')) {
        Copy-Item (Join-Path $root "runtime\$file") $runtime
    }
    foreach ($file in @('desktop-runtime-bridge.mjs','runtime-session.mjs')) {
        Copy-Item (Join-Path $root "runtime\$file") $runtime
    }
    Copy-Item (Join-Path $root 'runtime\core') $runtime -Recurse
    & {
        $repo = (Resolve-Path (Join-Path $root '..\..')).Path
        Push-Location $repo
        try {
            & $npm ci --ignore-scripts --omit=optional --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw 'Locked Router dependencies failed' }
        } finally { Pop-Location }
        & $node (Join-Path $repo 'scripts\windows\stage-network-router.mjs') (Join-Path $runtime 'network-router')
        if ($LASTEXITCODE -ne 0) { throw 'Network Router staging failed' }
        foreach ($file in @('network-onboarding-worker.mjs','network-state-acl.mjs','dce-provisioning-import.mjs','dce-select-existing.mjs','dce-workspace-grant-import.mjs')) {
            Copy-Item (Join-Path $root "runtime\$file") $runtime
        }
        Push-Location $repo
        try {
            & $node --test test/network-onboarding.test.js test/onboarding-controller.test.js test/network-router-staging.test.js test/network-ingress.test.js test/network-presence.test.js test/network-directory-grant.test.js test/dce-production-issuer.test.js test/dce-production-profile.test.js test/dce-desktop-candidate.test.js test/dce-router-service.test.js test/dce-steady-core-performance.test.js test/dce-router-election-integration.test.js test/dce-runtime-admission.test.js test/dce-public-access.test.js test/dce-mcp-ingress.test.js test/dce-workspace-tool-policy.test.js test/dce-workspace-router.test.js test/dce-existing-state.test.js test/dce-mobile-core-compat.test.js clients/windows/runtime/test/network-state-acl.test.mjs clients/windows/runtime/test/network-native-integration.test.mjs
            if ($LASTEXITCODE -ne 0) { throw 'Network onboarding contract failed' }
        } finally { Pop-Location }
    }
    New-Item -ItemType Directory (Join-Path $runtime 'node_modules') | Out-Null
    Copy-Item (Join-Path $root 'runtime\node_modules\jsonc-parser') (Join-Path $runtime 'node_modules') -Recurse
    $vendor = $env:CODAS_BACKEND_VENDOR
    if (-not $vendor -or -not (Test-Path (Join-Path $vendor 'devspace\node_modules\@waishnav\devspace\dist\cli.js'))) {
        throw 'Pinned offline DevSpace vendor payload is required.'
    }
    Copy-Item (Join-Path $vendor 'devspace') $runtime -Recurse
    if ((Get-FileHash (Join-Path $runtime 'devspace\node_modules\@waishnav\devspace\dist\cli.js') -Algorithm SHA256).Hash -ne '6028e1940c3fb728b270cb384f4f617b50fbf60e87783cf0c971d97b15c02ff5') { throw 'DevSpace CLI pin mismatch' }
    if ((Get-FileHash (Join-Path $runtime 'devspace\node_modules\better-sqlite3\build\Release\better_sqlite3.node') -Algorithm SHA256).Hash -ne 'c4b95a94a963258a9ef41b12fd3bb86f0b08a2ac5c5b499fe94de57a5443682d') { throw 'SQLite native binary pin mismatch' }
    if (Get-ChildItem $runtime -File -Recurse | Where-Object { $_.Name -in @('agent.json','auth.json','profile.json','router.json','devices.json','bindings.json','core-active.lock','dce-client.private.json','dce-observation.json','dce-public-auth.json','production-enrollment.private.json','dce-owner-trust.json','dce-production-bundle.json','selection.json','device.private.json','mac-enrollment.private.json','session.json') -or $_.Name -like 'dce-revision-*.json' }) {
        throw 'Disallowed runtime state in package'
    }
    $manifest = [ordered]@{
        version = $(if ($DceWorkspaceTools) { '0.2.0-dce-standalone.2' } elseif ($DceStandalone) { '0.2.0-dce-standalone.1' } elseif ($DceAcceptanceBundle) { '0.2.0-dce-preview.1' } elseif ($NetworkOnboardingPreview) { '0.2.0-network-preview.1' } else { '0.2.0-rc.9' })
        dceStandalone = [bool]$DceStandalone
        workspaceToolsSupported = [bool]$DceWorkspaceTools
        runtimeLifecycle = 'independent per-user host; identical in Standard and Debug'
        networkOnboardingPreview = [bool]$NetworkOnboardingPreview
        dceCandidate = 'opt-in owner-provisioned local-router or membership-only; no legacy state migration or automatic public ingress'
        ingress = $(if ($DceStandalone) { 'existing selected DCE identity, shared WSS only; no SSE fallback' } else { 'user-selected validated HTTPS origin; shared WSS for explicit DCE profile, legacy SSE otherwise' })
        coreSource = 'd67b37b069725b29c4bc829860c9bb33a590715f'
        coreAdapter = 'explicit local session grant, existing tool allowlist, stop guard and redirect rejection'
        nodeVersion = '22.23.3'
        devspaceBundled = $true
        devspaceVersion = '1.1.0-beta.4'
        devspaceProfile = 'Codas Workspace Lite'
        devspaceVendorSource = 'a9c8e888b3c82491e892b7d428f05660ae4717e4'
        privateState = $(if ($NetworkOnboardingPreview) { 'CodasWindowsNetworkPreview/network-v2' } else { 'state-v3' })
        backendPort = 29676
        startupTask = $false
    }
    $manifest | ConvertTo-Json | Set-Content (Join-Path $runtime 'release-manifest.json') -Encoding UTF8
    if ($DceWorkspaceTools -and $env:GITHUB_ACTIONS -eq 'true') {
        $repo = (Resolve-Path (Join-Path $root '..\..')).Path
        & (Join-Path $runtime 'node.exe') (Join-Path $repo 'scripts\windows\agent-ci\dce-lite-contract.mjs') $runtime
        if ($LASTEXITCODE -ne 0) { throw 'Full DCE/DevSpace Lite tool contract failed' }
    }

    if ($HotRestartBundle) {
        if (!(Test-Path (Join-Path $release "data\flutter_assets\kernel_blob.bin"))) { throw "Debug kernel missing" }
        Get-Item $release
        return
    }
    # The DCE acceptance build is a portable preview, not an upgrade to an
    # installed production node. Release and Debug contain the same runtime.
    if ($DceAcceptanceBundle) {
        Get-Item $release
        return
    }
    $compiler = $env:CODAS_ISCC
    if (-not $compiler -or -not (Test-Path -LiteralPath $compiler)) { throw 'Pinned Inno Setup 7 compiler required' }
    $longest = Get-ChildItem -LiteralPath $release -File -Recurse | Sort-Object { $_.FullName.Length } -Descending | Select-Object -First 1
    Write-Host "Longest canonical input path: $($longest.FullName.Length) characters"
    $compilerArgs = if ($DceStandalone) { @('/DDceStandalone=1') } elseif ($NetworkOnboardingPreview) { @('/DNetworkOnboardingPreview=1') } else { @() }
    if ($DceWorkspaceTools) { $compilerArgs = @($compilerArgs) + @('/DDceWorkspaceTools=1') }
    & $compiler @compilerArgs (Join-Path $PSScriptRoot 'CodasWindowsAgent.iss')
    if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed' }
    $installerName = if ($DceWorkspaceTools) { 'Codas-Windows-DCE-0.2.0-standalone.2-x64-Setup.exe' } elseif ($DceStandalone) { 'Codas-Windows-DCE-0.2.0-standalone.1-x64-Setup.exe' } elseif ($NetworkOnboardingPreview) { 'Codas-Windows-Network-0.2.0-preview.1-x64-Setup.exe' } else { 'Codas-Windows-Agent-0.2.0-rc.9-x64-Setup.exe' }
    $installer = Join-Path $root ('dist\'+$installerName)
    if (-not (Test-Path $installer)) { throw 'Installer output missing' }
    $hash = (Get-FileHash $installer -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $(Split-Path $installer -Leaf)" | Set-Content -Encoding ascii "$installer.sha256"
    Get-Item $installer
} finally { Pop-Location }
