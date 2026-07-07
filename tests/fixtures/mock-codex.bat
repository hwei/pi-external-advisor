@echo off
REM Mock codex CLI for testing session resume behavior.
REM Logs arguments to a file and outputs expected JSONL shapes.

set LOGFILE=%TEMP%\mock-codex-args.log

REM Append command line to log
echo [%DATE% %TIME%] codex %* >> "%LOGFILE%"

REM Parse args
set IS_RESUME=0
set RESUME_ID=
set MODEL=
set INPUT_FILE=%TEMP%\mock-codex-stdin.txt

:parse
if "%~1"=="" goto :done_parse
if "%~1"=="resume" (
    set IS_RESUME=1
    set RESUME_ID=%~2
    shift
    shift
    goto :parse
)
if "%~1"=="--model" (
    set MODEL=%~2
    shift
    shift
    goto :parse
)
shift
goto :parse
:done_parse

REM Read stdin and save it for verification
(copy con "%INPUT_FILE%" > nul 2>&1) <&0

REM Generate thread_id (stable for codex)
if "%IS_RESUME%"=="1" (
    set THREAD_ID=codex-thread-resumed
) else (
    set THREAD_ID=codex-thread-1
)

REM Log stdin size
for %%I in ("%INPUT_FILE%") do set STDIN_SIZE=%%~zI
echo STDIN_SIZE=%STDIN_SIZE% >> "%LOGFILE%"

REM Output JSONL: thread started + agent message
echo {"type":"thread.started","thread_id":"%THREAD_ID%"}
echo {"type":"item.completed","item":{"type":"agent_message","text":"Mock codex advice (RESUME=%IS_RESUME%, THREAD=%THREAD_ID%, MODEL=%MODEL%, STDIN=%STDIN_SIZE% bytes)"}}
exit /b 0
