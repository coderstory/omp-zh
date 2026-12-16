@echo off
setlocal
cd /d "%~dp0"
set "ROOT=%~dp0"
set "HTTP_PROXY=http://127.0.0.1:10808"
set "HTTPS_PROXY=http://127.0.0.1:10808"
set "ALL_PROXY=http://127.0.0.1:10808"
set "OMP_PROXY=http://127.0.0.1:10808"
set "BUN="
where bun >nul 2>nul && set "BUN=bun"
if not defined BUN if exist "%USERPROFILE%\.bun\bin\bun.exe" set "BUN=%USERPROFILE%\.bun\bin\bun.exe"
if not defined BUN if exist "D:\SoftWare\npm-global\bun.exe" set "BUN=D:\SoftWare\npm-global\bun.exe"
if not defined BUN for /d %%D in ("%TEMP%\bun-node-*") do if exist "%%~fD\bun.exe" set "BUN=%%~fD\bun.exe"
if not defined BUN if exist "C:\Users\Administrator\AppData\Local\Temp\bun-node-a7733435c\bun.exe" set "BUN=C:\Users\Administrator\AppData\Local\Temp\bun-node-a7733435c\bun.exe"
if defined BUN goto ready
echo bun not found. Install bun and add to PATH.
pause
exit /b 1

:ready
if not "%~1"=="" goto direct

:menu
echo.
echo ================ omp-zh 汉化总入口 ================
echo   1. 全自动流程（同步源码→提取→翻译队列→应用→校验→测试→构建）
echo   2. 克隆/同步上游源码到 target（git clone/pull，代理 10808）
echo   3. 提取界面文案候选 （extract）
echo   4. 生成待翻译队列 （translate）
echo   5. 应用词典汉化源码与测试 （apply）
echo   6. 校验残留与占位符守恒 （verify）
echo   7. 运行流水线单测 （test）
echo   8. 构建可执行文件 （build）
echo   9. 查看当前状态 （status）
echo   0. 退出
echo ====================================================
choice /c 1234567890 /n /m "请输入操作编号: "
set "SEL=%ERRORLEVEL%"
if "%SEL%"=="10" exit /b 0
set "CMD="
if "%SEL%"=="1" set "CMD=auto"
if "%SEL%"=="2" set "CMD=prepare"
if "%SEL%"=="3" set "CMD=extract"
if "%SEL%"=="4" set "CMD=translate"
if "%SEL%"=="5" set "CMD=apply"
if "%SEL%"=="6" set "CMD=verify"
if "%SEL%"=="7" set "CMD=test"
if "%SEL%"=="8" set "CMD=build"
if "%SEL%"=="9" set "CMD=status"
"%BUN%" "%ROOT%run.ts" %CMD%
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" echo [run.bat] 执行失败，退出码 %RC%
pause
goto menu

:direct
"%BUN%" "%ROOT%run.ts" %*
set "RC=%ERRORLEVEL%"
if not "%~1"=="" if not "%RC%"=="0" (
  echo [run.bat] 执行失败，退出码 %RC%
  if not defined OMP_NO_PAUSE pause
)
exit /b %RC%
