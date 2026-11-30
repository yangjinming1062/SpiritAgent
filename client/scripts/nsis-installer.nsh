; 唤生桌面端的凭据、配置、缓存、日志与 Runner 都在 $LOCALAPPDATA\SpiritAgent；卸载时一并删除，避免重装后恢复旧账户。

!include LogicLib.nsh

!macro spiritagentKillHomeProcesses
  ; 只结束可执行文件位于 Home 下的进程，避免误杀同机其他 Python/Electron；PowerShell 不可用时跳过，删除仍尽力执行。
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$root = [IO.Path]::Combine($$env:LOCALAPPDATA, 'SpiritAgent'); Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$root, 'OrdinalIgnoreCase') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
!macroend

!macro customUnInstall
  ; 升级时安装器以 --updated 执行旧卸载器，此时必须保留本机数据。
  ${ifNot} ${isUpdated}
    DetailPrint "正在删除本地数据…"
    !insertmacro spiritagentKillHomeProcesses
    Sleep 500
    RMDir /r /REBOOTOK "$LOCALAPPDATA\SpiritAgent"
    ; 早期版本可能使用 Electron 默认 userData 位置；存在时一并清理
    RMDir /r /REBOOTOK "$APPDATA\SpiritAgent"
  ${endif}
!macroend
