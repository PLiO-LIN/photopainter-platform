@echo off
rem Legacy ESP-IDF 6.1 migration host-test helper. Point IDF_PYTHON_ENV_PATH at your
rem ESP-IDF Python environment if it is not in the default per-user location.
set "IDF_PY=%IDF_PYTHON_ENV_PATH%\Scripts\python.exe"
if not defined IDF_PYTHON_ENV_PATH set "IDF_PY=%USERPROFILE%\.espressif\python_env\idf6.1_py3.14_env\Scripts\python.exe"
"%IDF_PY%" -X utf8 "%~dp0..\tests\photopainter\run_host_tests.py"
exit /b %errorlevel%
