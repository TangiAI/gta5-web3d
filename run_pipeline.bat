@echo off
cd /d "%~dp0"
where python >nul 2>&1
if %errorlevel%==0 (
    set "PY_CMD=python"
) else (
    where py >nul 2>&1
    if %errorlevel%==0 (
        set "PY_CMD=py -3"
    ) else (
        echo [ERROR] Python 3 not found in PATH. Please install Python 3.10+.
        pause
        exit /b 1
    )
)
if "%~1"=="" (
    %PY_CMD% -u run_pipeline.py --all --resume --interactive
) else (
    %PY_CMD% -u run_pipeline.py --all --resume --workers %~1
)
pause
