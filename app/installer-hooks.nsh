; Remote Server's additions to Tauri's installer. The server is a separate node.exe inside the install folder, so it
; is stopped before files change and started again after an upgrade. Accounts and backups are outside the install
; folder, in %LOCALAPPDATA%\Remote\dashboard: they are removed only when someone at the uninstaller says so, never by
; a silent or passive run.

; Names for installer.nsi.
!define REMOTE_INSTALL_NAME "Remote Server"
!define REMOTE_STABLE_NAME "Remote Server"

!define REMOTE_DATA "$LOCALAPPDATA\Remote\dashboard"
!define REMOTE_CLI '"$INSTDIR\node\node.exe" "$INSTDIR\server\apps\server\cli\main.ts"'

; --remember lets the next install start it again (resume). A copy from before that option is stopped without it.
!macro REMOTE_STOP_SERVER
  ${If} ${FileExists} "$INSTDIR\node\node.exe"
  ${AndIf} ${FileExists} "$INSTDIR\server\apps\server\cli\main.ts"
    DetailPrint "Stopping Remote Server"
    nsExec::ExecToLog /TIMEOUT=90000 '${REMOTE_CLI} stop --remember --json'
    Pop $0
    ${If} $0 != 0
      nsExec::ExecToLog /TIMEOUT=90000 '${REMOTE_CLI} stop --json'
      Pop $0
    ${EndIf}
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Remote Server couldn't be stopped. Restart this computer, then try again." /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  ${EndIf}
!macroend

; A firewall rule that couldn't be removed is said in the log and on the installer's standard output.
!macro REMOTE_CHECK_RULE_GONE
  nsExec::Exec '"$SYSDIR\netsh.exe" advfirewall firewall show rule name="Remote Server"'
  Pop $0
  ${If} $0 = 0
    StrCpy $0 'The Windows Firewall rule "Remote Server" was not removed. An administrator can remove it.'
    DetailPrint "$0"
    StrLen $1 "$0"
    IntOp $1 $1 + 2
    System::Call 'kernel32::GetStdHandle(i -11) p .r2'
    System::Call 'kernel32::WriteFile(p r2, m "$0$\r$\n", i r1, *i .r3, p 0)'
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro REMOTE_STOP_SERVER
!macroend

; `remote-server` by name in new terminals. The app edits PATH (src/path.rs), since NSIS cuts long values short.
!macro REMOTE_PATH ARGUMENT
  ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" ${ARGUMENT}' $0
  ${If} ${Errors}
  ${OrIf} $0 <> 0
    DetailPrint "PATH was not changed. The remote-server command is in $INSTDIR\bin."
  ${EndIf}
  ClearErrors
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Where 1.0.0 had the command.
  Delete "$INSTDIR\remote-server.cmd"
  !insertmacro REMOTE_PATH "--path-add"

  ; Not nsExec: the server it starts would keep nsExec's output pipe open.
  ExecShellWait "open" "$INSTDIR\node\node.exe" '"$INSTDIR\server\apps\server\cli\main.ts" resume --json' SW_HIDE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro REMOTE_STOP_SERVER
  ${If} $UpdateMode <> 1
    !insertmacro REMOTE_PATH "--path-remove"

    ; Start with Windows, which the app sets and an upgrade keeps.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Remote Server"

    ; The firewall rule was added with administrator approval, so removing it needs that too.
    nsExec::Exec '"$SYSDIR\netsh.exe" advfirewall firewall show rule name="Remote Server"'
    Pop $0
    ${If} $0 = 0
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        ; Works when already elevated; otherwise the rule stays, and nothing listens behind it.
        nsExec::Exec '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Remote Server"'
        Pop $0
      ${Else}
        MessageBox MB_OK|MB_ICONINFORMATION "Remote Server added a Windows Firewall rule so your other devices could reach it. Windows asks once to remove it. Choose Yes."
        ExecShellWait "runas" "$SYSDIR\netsh.exe" 'advfirewall firewall delete rule name="Remote Server"' SW_HIDE
      ${EndIf}
      !insertmacro REMOTE_CHECK_RULE_GONE
    ${EndIf}

    ; The localhost certificate someone let Windows trust. Its key is deleted first, so a certificate that stays, because
    ; nobody is there to answer Windows or the answer is no, can't be used by anyone.
    ${If} ${FileExists} "${REMOTE_DATA}\tls\localhost-trust.json"
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        nsExec::ExecToLog /TIMEOUT=60000 '${REMOTE_CLI} certificate untrust --quiet --json'
        Pop $0
      ${Else}
        MessageBox MB_OK|MB_ICONINFORMATION "Windows trusts the certificate Remote Server uses on this computer. Windows asks you to remove it. Choose Yes."
        nsExec::ExecToLog '${REMOTE_CLI} certificate untrust --json'
        Pop $0
      ${EndIf}
    ${EndIf}

    ${IfNot} ${Silent}
    ${AndIf} $PassiveMode <> 1
    ${AndIf} ${FileExists} "${REMOTE_DATA}\*.*"
      MessageBox MB_YESNO|MB_ICONQUESTION "Keep your accounts and backups? Choose Yes if you might install Remote Server again.$\n$\nThey are in ${REMOTE_DATA}" /SD IDYES IDYES remote_keep_data
      RMDir /r "${REMOTE_DATA}"
      remote_keep_data:
    ${EndIf}
  ${EndIf}
!macroend
