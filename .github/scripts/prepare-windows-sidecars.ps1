$ErrorActionPreference = "Stop"

$repoRoot = if ($env:GITHUB_WORKSPACE) { $env:GITHUB_WORKSPACE } else { Resolve-Path "$PSScriptRoot\..\.." }
$binaryDir = Join-Path $repoRoot "course-ai\src-tauri\binaries"
$tempDir = Join-Path $env:RUNNER_TEMP "coursepilot-sidecars"
$target = "x86_64-pc-windows-msvc"

New-Item -ItemType Directory -Force -Path $binaryDir | Out-Null
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

# 下载失败（GitHub 偶尔 5xx、连接被重置）重试几次，间隔逐次加长；给了 Sha256 就校验，对不上直接失败（不重试）。
function Download-File {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [string]$Sha256 = "",
    [int]$Attempts = 5
  )
  for ($attempt = 1; ; $attempt++) {
    Write-Host "Downloading $Url (attempt $attempt/$Attempts)"
    try {
      Invoke-WebRequest -Uri $Url -OutFile $OutFile -MaximumRedirection 10
      break
    } catch {
      if ($attempt -ge $Attempts) { throw }
      $delay = 5 * $attempt
      Write-Warning "Download failed: $($_.Exception.Message); retrying in $delay s"
      Start-Sleep -Seconds $delay
    }
  }
  if ($Sha256) {
    $actual = (Get-FileHash -Algorithm SHA256 $OutFile).Hash.ToLower()
    if ($actual -ne $Sha256.ToLower()) {
      throw "SHA-256 mismatch for $Url`n  expected $Sha256`n  actual   $actual"
    }
  }
}

function Copy-FirstMatch {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$Pattern,
    [Parameter(Mandatory = $true)][string]$Destination
  )
  $match = Get-ChildItem -Path $Root -Filter $Pattern -Recurse | Select-Object -First 1
  if (-not $match) {
    throw "Could not find $Pattern under $Root"
  }
  Copy-Item $match.FullName $Destination -Force
}

# ffmpeg：和 macOS 同一个固定版本（eugeneware/ffmpeg-static，见 prepare-macos-sidecars.sh 的
# FFMPEG_RELEASE），单个静态 exe（gzip 压缩），校验 SHA-256。原先取 BtbN 的「latest」每日构建，
# 那个地址随发布轮换，出过 404 把整个 Windows 构建卡住。升级时两个脚本一起改版本号和哈希。
$ffmpegRelease = "b6.1.1"
$ffmpegSha256 = "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77"
$ffmpegGz = Join-Path $tempDir "ffmpeg-win32-x64.gz"
$ffmpegExe = Join-Path $binaryDir "ffmpeg-$target.exe"
Download-File "https://github.com/eugeneware/ffmpeg-static/releases/download/$ffmpegRelease/ffmpeg-win32-x64.gz" $ffmpegGz -Sha256 $ffmpegSha256
$gzIn = [System.IO.File]::OpenRead($ffmpegGz)
try {
  $gunzip = New-Object System.IO.Compression.GZipStream($gzIn, [System.IO.Compression.CompressionMode]::Decompress)
  $exeOut = [System.IO.File]::Create($ffmpegExe)
  try { $gunzip.CopyTo($exeOut) } finally { $exeOut.Dispose(); $gunzip.Dispose() }
} finally {
  $gzIn.Dispose()
}
$ffmpegVersion = & $ffmpegExe -hide_banner -version
if ($LASTEXITCODE -ne 0) {
  throw "ffmpeg $ffmpegRelease did not run (exit $LASTEXITCODE)"
}
Write-Host ($ffmpegVersion | Select-Object -First 1)

# yt-dlp：官方的「目录版」（yt-dlp_win.zip，yt-dlp.exe + _internal\ 库目录），作为资源整个
# 放进安装目录的 yt-dlp-dist\（tauri.windows.conf.json）。单文件版 yt-dlp.exe 每次启动都把自己
# 解压到新的临时目录，再被杀毒扫一遍；虚拟机里实测单文件版每次约 3 秒，目录版 0.4 秒。
$ytdlpZip = Join-Path $tempDir "yt-dlp_win.zip"
$ytdlpDist = Join-Path $binaryDir "yt-dlp-dist"
Download-File "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_win.zip" $ytdlpZip
if (Test-Path $ytdlpDist) { Remove-Item -Recurse -Force $ytdlpDist }
Expand-Archive -Path $ytdlpZip -DestinationPath $ytdlpDist -Force
if (-not (Test-Path (Join-Path $ytdlpDist "yt-dlp.exe"))) {
  throw "yt-dlp_win.zip did not contain yt-dlp.exe at its top level"
}
& (Join-Path $ytdlpDist "yt-dlp.exe") --version

# llama-server（本地识别 Qwen3-ASR 用的引擎，llama.cpp）：官方的 Windows Vulkan 预编译包。
# Vulkan 在 NVIDIA、AMD、Intel 显卡上都能用，显卡驱动自带运行库，用户不用装 CUDA。
# CPU 后端按指令集拆成多个 ggml-cpu-*.dll、Vulkan 后端单独一个 ggml-vulkan.dll，运行时按需加载：
# 没有 Vulkan 驱动的机器加载 Vulkan 后端失败，照样用 CPU 跑。
# 只拷识别要用的文件（llama-server 和它加载的库），其余几十个命令行工具不要。
# 与 macOS 用同一个版本（prepare-macos-sidecars.sh 的 LLAMA_CPP_TAG）。升级时一起改版本号和哈希。
$llamaTag = if ($env:LLAMA_CPP_TAG) { $env:LLAMA_CPP_TAG } else { "b12428" }
$llamaSha256 = "598b0672b20784752a6fbea3b73523f0905f094326b13b0d734ee47e94e6b986"
$llamaZip = Join-Path $tempDir "llama.zip"
$llamaOut = Join-Path $tempDir "llama"
# 用环境变量换了版本时没有对应的哈希，就不校验。
$llamaExpected = if ($env:LLAMA_CPP_TAG) { "" } else { $llamaSha256 }
Download-File "https://github.com/ggml-org/llama.cpp/releases/download/$llamaTag/llama-$llamaTag-bin-win-vulkan-x64.zip" $llamaZip -Sha256 $llamaExpected
Expand-Archive -Path $llamaZip -DestinationPath $llamaOut -Force
Copy-FirstMatch $llamaOut "llama-server.exe" (Join-Path $binaryDir "llama-server-$target.exe")
Get-ChildItem -Path $llamaOut -Filter "*.dll" -Recurse |
  Where-Object { $_.Name -notmatch '^llama-.+-impl\.dll$' -or $_.Name -eq 'llama-server-impl.dll' } |
  ForEach-Object { Copy-Item $_.FullName (Join-Path $binaryDir $_.Name) -Force }
foreach ($required in @("llama-server-impl.dll", "llama.dll", "mtmd.dll", "ggml.dll", "ggml-base.dll", "ggml-vulkan.dll", "ggml-cpu-x64.dll")) {
  if (-not (Test-Path (Join-Path $binaryDir $required))) {
    throw "llama.cpp package is missing $required"
  }
}

# 打进安装包的原生程序是 MSVC 编的，依赖 VC++ 运行库（还有 OpenMP 的 vcomp140）。
# 干净的 Windows 默认没装运行库，程序一启动就报 0xc0000135（找不到 DLL）。
# 从 runner 上 Visual Studio 的可再发行目录拷 x64 版本，和 exe 放在一起。
$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
$vsRoot = & $vswhere -latest -products * -property installationPath
$redistRoot = Get-ChildItem -Path (Join-Path $vsRoot "VC\Redist\MSVC") -Directory |
  Where-Object { $_.Name -match '^\d+\.\d+' } |
  Sort-Object { [version]$_.Name } -Descending |
  Select-Object -First 1
if (-not $redistRoot) {
  throw "MSVC redist directory not found under $vsRoot"
}
$crtDir = Get-ChildItem -Path (Join-Path $redistRoot.FullName "x64") -Directory -Filter "Microsoft.VC14*.CRT" | Select-Object -First 1
$ompDir = Get-ChildItem -Path (Join-Path $redistRoot.FullName "x64") -Directory -Filter "Microsoft.VC14*.OpenMP" | Select-Object -First 1
foreach ($dll in @(
    (Join-Path $crtDir.FullName "msvcp140.dll"),
    (Join-Path $crtDir.FullName "vcruntime140.dll"),
    (Join-Path $crtDir.FullName "vcruntime140_1.dll"),
    (Join-Path $ompDir.FullName "vcomp140.dll")
  )) {
  if (-not (Test-Path $dll)) {
    throw "MSVC runtime DLL not found: $dll"
  }
  Copy-Item $dll $binaryDir -Force
}

# Tesseract OCR. Install on the runner, then bundle the runtime files we need.
choco install tesseract --yes --no-progress
$tesseractRoot = "C:\Program Files\Tesseract-OCR"
if (-not (Test-Path $tesseractRoot)) {
  throw "Tesseract install path not found: $tesseractRoot"
}
Copy-Item (Join-Path $tesseractRoot "tesseract.exe") (Join-Path $binaryDir "tesseract-$target.exe") -Force
Get-ChildItem -Path $tesseractRoot -Filter "*.dll" | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $binaryDir $_.Name) -Force
}
$tessdataOut = Join-Path $binaryDir "tessdata"
New-Item -ItemType Directory -Force -Path $tessdataOut | Out-Null
foreach ($lang in @("eng", "chi_sim")) {
  $trainedData = Join-Path $tesseractRoot "tessdata\$lang.traineddata"
  if (Test-Path $trainedData) {
    Copy-Item $trainedData $tessdataOut -Force
  } elseif ($lang -eq "chi_sim") {
    Download-File "https://github.com/tesseract-ocr/tessdata_fast/raw/main/chi_sim.traineddata" (Join-Path $tessdataOut "chi_sim.traineddata")
  } else {
    Write-Warning "Missing $trainedData"
  }
}

# sherpa-onnx 动态库（本地中文识别 SenseVoice / Qwen3-ASR）：DLL 放在 binaries/ 下，由
# tauri.windows.conf.json 的 "binaries/*.dll" 装到 exe 旁边。版本要和 Cargo.lock 里的 sherpa-onnx-sys 一致。
$sherpaVersion = "2.0.1"
$cargoLock = Join-Path $repoRoot "course-ai\src-tauri\Cargo.lock"
$lockedSherpa = (Select-String -Path $cargoLock -Pattern '^name = "sherpa-onnx-sys"$' -Context 0,1).Context.PostContext[0] -replace 'version = |"', ''
if ($lockedSherpa -ne $sherpaVersion) {
  throw "Cargo.lock 里 sherpa-onnx-sys 是 $lockedSherpa，这里打包的是 $sherpaVersion：两边要一起升级"
}
$sherpaAsset = "sherpa-onnx-v$sherpaVersion-win-x64-shared-MT-Release-lib"
$sherpaArchive = Join-Path $tempDir "$sherpaAsset.tar.bz2"
Download-File "https://github.com/k2-fsa/sherpa-onnx/releases/download/v$sherpaVersion/$sherpaAsset.tar.bz2" $sherpaArchive -Sha256 "afa4de3ca4ab0afd53bb4aab40d28ee15608364b549ffc0fe0caf6489bfc39a5"
$sherpaOut = Join-Path $tempDir "sherpa-onnx"
New-Item -ItemType Directory -Force -Path $sherpaOut | Out-Null
tar -xjf $sherpaArchive -C $sherpaOut
# binaries/sherpa-onnx 放整个 lib 目录（链接要 .lib 导入库，运行要 .dll），DLL 另拷一份到 binaries/ 下打进安装包。
$sherpaLib = Join-Path $binaryDir "sherpa-onnx"
if (Test-Path $sherpaLib) { Remove-Item -Recurse -Force $sherpaLib }
Copy-Item -Recurse (Join-Path $sherpaOut "$sherpaAsset\lib") $sherpaLib
Get-ChildItem -Path $sherpaLib -Filter "*.dll" | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $binaryDir $_.Name) -Force
}
# 链接也用这份库：Rust 绑定自己下的那份在 target/sherpa-onnx-prebuilt，CI 的 rust-cache 不缓存它，
# 缓存回来的构建记录又让它的构建脚本不再重跑——链接时就找不到 sherpa-onnx-c-api.lib（LNK1181）。
if ($env:GITHUB_ENV) {
  "SHERPA_ONNX_LIB_DIR=$sherpaLib" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
}

Write-Host "Prepared sidecars:"
Get-ChildItem -Path $binaryDir -Recurse | Select-Object FullName, Length
