; Agent Sidecar NSIS 自定义卸载钩子。
; electron-builder 默认会结束主进程；这里额外用 /T 结束其子进程树
; （Sidecar 以 ELECTRON_RUN_AS_NODE 复用同一个 exe 镜像名运行）。
!macro customUnInstall
  ExecWait 'taskkill /IM "${PRODUCT_FILENAME}.exe" /T /F'
  ExecWait 'taskkill /IM "Agent Sidecar.exe" /T /F'

  ; app.setLoginItemSettings 写入 HKCU Run；卸载时清理，避免残留自启项。
  ; Electron/Windows 实际使用的值名是 appId / AppUserModelId：com.agentsidecar.desktop。
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.agentsidecar.desktop"
  ; Windows 10/11 的自启开关状态也可能在同一值名下留有记录。
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "com.agentsidecar.desktop"

  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_NAME}"
  !ifdef PRODUCT_FILENAME
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_FILENAME}"
  !endif
  !ifdef APP_PACKAGE_NAME
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_PACKAGE_NAME}"
  !endif
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Agent Sidecar"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AgentSidecar"

  ; 注意：这里不删除 $LOCALAPPDATA\AgentSidecar，
  ; 因为 sidecar-home 里可能有未合并的 step worktree（见 README）。
!macroend
