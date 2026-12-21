param([string]$IdfRoot = $(if ($env:IDF_PATH) { $env:IDF_PATH } else { Join-Path $HOME 'esp\v6.1\esp-idf' }))
$ErrorActionPreference = 'Stop'
$expected = 'fff9895c82d744c7237be8847347bdd1b07c6643'
if (!(Test-Path -LiteralPath "$IdfRoot/export.ps1")) { throw "IDF missing: $IdfRoot" }
$actual = git -C $IdfRoot rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $actual.Trim() -ne $expected) { throw "Unexpected IDF revision: $actual" }
$idfPy = if ($env:IDF_PYTHON_ENV_PATH) { Join-Path $env:IDF_PYTHON_ENV_PATH 'Scripts' } else { Join-Path $HOME '.espressif\python_env\idf6.1_py3.14_env\Scripts' }
$env:PATH = "$idfPy;$env:PATH"
. "$IdfRoot/export.ps1"
$env:CMAKE_NINJA_FORCE_RESPONSE_FILE = '1'
$env:PYTHONUTF8 = '1'
