@echo off
REM Mock claude CLI for testing session resume behavior.
REM Logs arguments to a file and outputs expected JSON shapes.

set LOGFILE=%TEMP%\mock-claude-args.log
set SESSION_FILE=%TEMP%\mock-claude-session.txt

REM Append command line to log
echo [%DATE% %TIME%] claude %* >> "%LOGFILE%"

REM Parse args
set RESUME_ID=
set MODEL=
set EFFORT=
set INPUT_FILE=%TEMP%\mock-claude-stdin.txt

:parse
if "%~1"=="" goto :done_parse
if "%~1"=="--resume" (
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
if "%~1"=="--effort" (
    set EFFORT=%~2
    shift
    shift
    goto :parse
)
shift
goto :parse
:done_parse

REM Read stdin and save it for verification
(copy con "%INPUT_FILE%" > nul 2>&1) <&0

REM Determine if this is a resume call
if "%RESUME_ID%"=="" (
    REM Fresh call - generate new session_id
    set SESSION_ID=claude-session-%RANDOM%
) else (
    REM Resume call - claude returns a NEW session_id on each resume
    set SESSION_ID=claude-session-resumed-%RANDOM%
)

REM Save session_id for test verification
echo %SESSION_ID% > "%SESSION_FILE%"

REM Count stdin bytes for the test to verify delta size
for %%I in ("%INPUT_FILE%") do set STDIN_SIZE=%%~zI
echo STDIN_SIZE=%STDIN_SIZE% >> "%LOGFILE%"

REM Output JSON response
echo {"result":"Mock claude advice (RESUME=%RESUME_ID%, MODEL=%MODEL%, EFFORT=%EFFORT%, STDIN=%STDIN_SIZE% bytes)","session_id":"%SESSION_ID%"}
exit /b 0
