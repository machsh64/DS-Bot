; Install for the current user only: the installer skips the page that asks
; "for all users or only for me" and never asks for administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!define DSB_ROLLBACK "$LOCALAPPDATA\dsbot-updater\rollback"
!define DSB_ROLLBACK_STAGING "$LOCALAPPDATA\dsbot-updater\rollback-staging"
!define DSB_LEGACY_EXECUTABLE "DeepSeek Bot.exe"
!define DSB_STAGE_DIR_NAME ".dsb-old"

; Shared path-safety and same-volume atomic staging helpers. Expanded with "un."
; in the uninstaller build and "" in the installer build so both passes reference
; every helper function and variable under makensis -WX.
!macro _dsbDefineHelpers PREFIX
  Function "${PREFIX}dsbStripTrailingSlash"
    Exch $R0
    Push $R1
    ${Do}
      ${If} $R0 == ""
        ${ExitDo}
      ${EndIf}
      StrCpy $R1 $R0 1 -1
      ${If} $R1 == "\"
      ${OrIf} $R1 == "/"
        StrCpy $R0 $R0 -1
      ${Else}
        ${ExitDo}
      ${EndIf}
    ${Loop}
    Pop $R1
    Exch $R0
  FunctionEnd

  ; Extract canonical uppercase "X:" when path begins with [A-Za-z]: followed by
  ; "", "\", or "/"; otherwise return "".
  Function "${PREFIX}dsbGetDriveLetter"
    Exch $R0
    Push $R1
    Push $R2
    Push $R3

    StrCpy $R1 $R0 1 0
    StrCpy $R2 $R0 1 1
    StrCpy $R3 $R0 1 2
    StrCpy $R0 ""

    ${If} $R2 == ":"
    ${AndIf} $R1 != ""
      ${If} $R3 == ""
      ${OrIf} $R3 == "\"
      ${OrIf} $R3 == "/"
        StrCpy $R3 0
        ${Do}
          StrCpy $R2 "ABCDEFGHIJKLMNOPQRSTUVWXYZ" 1 $R3
          ${If} $R2 == ""
            ${ExitDo}
          ${EndIf}
          ${If} $R1 == $R2
            StrCpy $R0 "$R2:"
            ${ExitDo}
          ${EndIf}
          IntOp $R3 $R3 + 1
        ${Loop}
      ${EndIf}
    ${EndIf}

    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; Return "1" only for an absolute non-root local path (X:\sub...) or non-root UNC
  ; path (\\host\share\sub...) without "." / ".." segments anywhere; else "0".
  Function "${PREFIX}dsbIsValidNonRootPath"
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5

    Push $R0
    Call "${PREFIX}dsbStripTrailingSlash"
    Pop $R1
    StrCpy $R0 "0"

    ${If} $R1 == ""
      Goto pathCheckDone
    ${EndIf}

    StrCpy $R2 0
    StrCpy $R4 ""
    ${Do}
      StrCpy $R3 $R1 1 $R2
      ${If} $R3 == ""
      ${OrIf} $R3 == "\"
      ${OrIf} $R3 == "/"
        ${If} $R4 == "."
        ${OrIf} $R4 == ".."
          Goto pathCheckDone
        ${EndIf}
        ${If} $R3 == ""
          ${ExitDo}
        ${EndIf}
        StrCpy $R4 ""
      ${Else}
        StrCpy $R4 "$R4$R3"
      ${EndIf}
      IntOp $R2 $R2 + 1
    ${Loop}

    Push $R1
    Call "${PREFIX}dsbGetDriveLetter"
    Pop $R2
    ${If} $R2 != ""
      StrLen $R3 $R1
      StrCpy $R4 $R1 1 2
      ${If} $R3 > 3
        ${If} $R4 == "\"
        ${OrIf} $R4 == "/"
          StrCpy $R5 3
          ${Do}
            StrCpy $R4 $R1 1 $R5
            ${If} $R4 == ""
              ${ExitDo}
            ${EndIf}
            ${If} $R4 != "\"
            ${AndIf} $R4 != "/"
              StrCpy $R0 "1"
              ${ExitDo}
            ${EndIf}
            IntOp $R5 $R5 + 1
          ${Loop}
        ${EndIf}
      ${EndIf}
      Goto pathCheckDone
    ${EndIf}

    StrCpy $R2 $R1 2 0
    StrCpy $R3 $R1 1 2
    ${If} $R2 == "\\"
    ${AndIf} $R3 != ""
    ${AndIf} $R3 != "\"
    ${AndIf} $R3 != "/"
      StrCpy $R3 2
      StrCpy $R4 0
      StrCpy $R5 0
      ${Do}
        StrCpy $R2 $R1 1 $R3
        ${If} $R2 == ""
          ${ExitDo}
        ${EndIf}
        ${If} $R2 == "\"
        ${OrIf} $R2 == "/"
          StrCpy $R5 0
        ${ElseIf} $R5 == 0
          StrCpy $R5 1
          IntOp $R4 $R4 + 1
        ${EndIf}
        IntOp $R3 $R3 + 1
      ${Loop}
      ${If} $R4 > 2
        StrCpy $R0 "1"
      ${EndIf}
    ${EndIf}

    pathCheckDone:
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; Recursively move files between $dsbMoveSrc and $dsbMoveDst on the same volume.
  ; In "stage" mode, skips ${DSB_STAGE_DIR_NAME} at root and stops on the first busy file.
  ; In "restore" mode, best-effort moves every file back and removes empty staging subdirs.
  Function "${PREFIX}dsbMoveTree"
    Exch $R0
    Push $R1
    Push $R2
    Push $R3

    ClearErrors
    StrCpy $R3 "$dsbMoveSrc$R0\*.*"
    FindFirst $R1 $R2 $R3

    moveLoop:
      StrCmp $R2 "" moveBreak
      StrCmp $R2 "." moveContinue
      StrCmp $R2 ".." moveContinue

      ${If} $dsbMoveMode == "stage"
      ${AndIf} $R0 == ""
      ${AndIf} $R2 == "${DSB_STAGE_DIR_NAME}"
        Goto moveContinue
      ${EndIf}

      IfFileExists "$dsbMoveSrc$R0\$R2\*.*" moveIsDir moveIsFile

      moveIsDir:
        ClearErrors
        CreateDirectory "$dsbMoveDst$R0\$R2"
        ${If} ${Errors}
        ${AndIf} $dsbMoveMode == "stage"
          StrCpy $R3 "$dsbMoveSrc$R0\$R2"
          Goto moveDone
        ${EndIf}

        Push "$R0\$R2"
        Call "${PREFIX}dsbMoveTree"
        Pop $R3

        ${If} $dsbMoveMode == "stage"
          ${If} $R3 != "0"
            Goto moveDone
          ${EndIf}
        ${Else}
          RMDir "$dsbMoveSrc$R0\$R2"
        ${EndIf}

        Goto moveContinue

      moveIsFile:
        ClearErrors
        Rename "$dsbMoveSrc$R0\$R2" "$dsbMoveDst$R0\$R2"

        !ifdef BUILD_UNINSTALLER
          ${If} $dsbMoveMode == "stage"
          ${AndIf} $R0 == ""
          ${AndIf} $R2 == "${UNINSTALL_FILENAME}"
            ClearErrors
          ${EndIf}
        !endif

        ${If} ${Errors}
        ${AndIf} $dsbMoveMode == "stage"
          StrCpy $R3 "$dsbMoveSrc$R0\$R2"
          Goto moveDone
        ${EndIf}

      moveContinue:
        FindNext $R1 $R2
        Goto moveLoop

    moveBreak:
      StrCpy $R3 "0"

    moveDone:
      FindClose $R1
      StrCpy $R0 $R3

      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
  FunctionEnd

  ; Stage a validated directory into <dir>\.dsb-old on the same volume so MoveFileW
  ; detects busy files without crossing devices, restoring all moved files on any lock.
  ; Returns "0" on success or an error description on failure.
  Function "${PREFIX}dsbAtomicRemoveSameVolume"
    Exch $R0
    Push $R1
    Push $R2

    StrCpy $R1 "$R0\${DSB_STAGE_DIR_NAME}"
    ${If} ${FileExists} "$R1"
      ; Rescue any files left behind by an interrupted staging/restore pass without
      ; clobbering existing destinations (Rename fails when target exists).
      ${If} ${FileExists} "$R1\*.*"
        StrCpy $dsbMoveSrc "$R1"
        StrCpy $dsbMoveDst "$R0"
        StrCpy $dsbMoveMode "restore"
        Push ""
        Call "${PREFIX}dsbMoveTree"
        Pop $R2
      ${EndIf}
      ClearErrors
      Delete "$R1"
      RMDir /r "$R1"
      ClearErrors
    ${EndIf}
    ${If} ${FileExists} "$R1"
      StrCpy $R0 "Can't clear staging directory $R1"
      Goto atomicRemoveDone
    ${EndIf}

    ClearErrors
    CreateDirectory "$R1"
    ${If} ${Errors}
      StrCpy $R0 "Can't create staging directory $R1"
      Goto atomicRemoveDone
    ${EndIf}

    StrCpy $dsbMoveSrc "$R0"
    StrCpy $dsbMoveDst "$R1"
    StrCpy $dsbMoveMode "stage"
    Push ""
    Call "${PREFIX}dsbMoveTree"
    Pop $R2

    ${If} $R2 != "0"
      DetailPrint "File is busy, aborting: $R2"
      StrCpy $dsbMoveSrc "$R1"
      StrCpy $dsbMoveDst "$R0"
      StrCpy $dsbMoveMode "restore"
      Push ""
      Call "${PREFIX}dsbMoveTree"
      Pop $R2
      RMDir "$R1"
      ClearErrors
      StrCpy $R0 "File is busy"
      Goto atomicRemoveDone
    ${EndIf}

    SetOutPath $TEMP
    ClearErrors
    RMDir /r "$R0"
    ClearErrors
    StrCpy $R0 "0"

    atomicRemoveDone:
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd
!macroend

; The old uninstaller may remove $INSTDIR before the new payload is extracted.
; Publish the fallback outside $INSTDIR and $PLUGINSDIR before that can happen.
!macro customInit
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
    StrCpy $R8 "${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${FileExists} "$INSTDIR\$R8"
      StrCpy $R8 "${DSB_LEGACY_EXECUTABLE}"
    ${EndIf}

    ; A retry must not replace the fallback with a partially installed version.
    ${IfNot} ${FileExists} "${DSB_ROLLBACK}\resources\app.asar"
    ${AndIf} ${FileExists} "$INSTDIR\$R8"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      RMDir /r "${DSB_ROLLBACK_STAGING}"
      IfFileExists "${DSB_ROLLBACK_STAGING}" rollbackBackupFailed
      ClearErrors
      CreateDirectory "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      CopyFiles /SILENT "$INSTDIR\*" "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      IfFileExists "${DSB_ROLLBACK_STAGING}\$R8" 0 rollbackBackupFailed
      IfFileExists "${DSB_ROLLBACK_STAGING}\resources\app.asar" 0 rollbackBackupFailed
      RMDir /r "${DSB_ROLLBACK}"
      ClearErrors
      Rename "${DSB_ROLLBACK_STAGING}" "${DSB_ROLLBACK}"
      IfErrors rollbackBackupFailed
    ${EndIf}
  ${EndIf}
  Goto rollbackBackupDone
  rollbackBackupFailed:
    DetailPrint "Could not save a rollback copy. Continuing the update."
    RMDir /r "${DSB_ROLLBACK_STAGING}"
  rollbackBackupDone:
    ClearErrors
!macroend

!macro customInstall
  IfFileExists "${DSB_ROLLBACK}\resources\app.asar" 0 rollbackCleanupDone
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 rollbackCleanupDone
  IfFileExists "$INSTDIR\resources\app.asar" 0 rollbackCleanupDone
  ClearErrors
  Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"
  IfErrors rollbackCleanupDone
  RMDir /r "${DSB_ROLLBACK_STAGING}"
  rollbackCleanupDone:

  ; #3581: uninstaller.nsh removes $INSTDIR and fires SHChangeNotify before the new
  ; executable is extracted, so kept shortcuts can cache a broken or stale icon.
  ; Re-bind existing shortcuts in place (never recreating ones the user removed) and
  ; notify Shell once the new executable is on disk.
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    !ifdef APP_ID
      !ifdef APP_DESCRIPTION
        ${If} ${isUpdated}
          SetOutPath "$INSTDIR"
          !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
            ${If} $newStartMenuLink != ""
            ${AndIf} ${FileExists} "$newStartMenuLink"
              CreateShortCut "$newStartMenuLink" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 "" "" "${APP_DESCRIPTION}"
              ClearErrors
              WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
              ClearErrors
            ${EndIf}
          !endif
          !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
            ${IfNot} ${isNoDesktopShortcut}
              ${If} $newDesktopLink != ""
              ${AndIf} ${FileExists} "$newDesktopLink"
                CreateShortCut "$newDesktopLink" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 "" "" "${APP_DESCRIPTION}"
                ClearErrors
                WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
                ClearErrors
              ${EndIf}
            ${EndIf}
          !endif
        ${EndIf}
      !endif
    !endif
    ; SHCNE_UPDATEITEM (0x00002000), SHCNF_PATHW | SHCNF_FLUSHNOWAIT (0x3005)
    Push $0
    !ifdef APP_ID
      ${If} $newStartMenuLink != ""
      ${AndIf} ${FileExists} "$newStartMenuLink"
        StrCpy $0 "$newStartMenuLink"
        System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x3005, w r0, p 0)'
      ${EndIf}
      ${If} $newDesktopLink != ""
      ${AndIf} ${FileExists} "$newDesktopLink"
        StrCpy $0 "$newDesktopLink"
        System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x3005, w r0, p 0)'
      ${EndIf}
    !endif
    StrCpy $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x3005, w r0, p 0)'
    Pop $0
  ${EndIf}
  ; SHCNE_ASSOCCHANGED (0x08000000), SHCNF_IDLIST (0)
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ClearErrors
!macroend

; The LANG_* symbols exist only after addLangs, which runs just before this
; hook; a LangString for a language the build does not load would create a
; phantom language table (makensis warning 6040, treated as error).
!macro customHeader
  !ifdef LANG_SIMPCHINESE
    LangString dsbInstDirNotWritable ${LANG_SIMPCHINESE} "无法写入「$dsbCheckTarget」。请换一个位置。"
  !endif
  !ifdef LANG_ENGLISH
    LangString dsbInstDirNotWritable ${LANG_ENGLISH} "Cannot write to $dsbCheckTarget. Choose another location."
  !endif

  Var /GLOBAL dsbMoveSrc
  Var /GLOBAL dsbMoveDst
  Var /GLOBAL dsbMoveMode

  !ifdef BUILD_UNINSTALLER
    !insertmacro _dsbDefineHelpers "un."
  !else
    !insertmacro _dsbDefineHelpers ""

    ; #3203: existing v0.4.2-0.4.7 uninstallers stage files via Rename into
    ; $PLUGINSDIR\old-install, which fails across volumes (ERROR_NOT_SAME_DEVICE,
    ; exit code 2). Recover only when updating silently across drives with a verified
    ; rollback copy and DS Bot markers in $INSTDIR, still failing on real file locks.
    Function dsbTryCrossDriveCleanup
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4

      StrCpy $R4 $R0
      StrCpy $R0 "0"

      ${IfNot} ${FileExists} "${DSB_ROLLBACK}\resources\app.asar"
        Goto cleanupDone
      ${EndIf}
      ${IfNot} ${FileExists} "${DSB_ROLLBACK}\${APP_EXECUTABLE_FILENAME}"
      ${AndIfNot} ${FileExists} "${DSB_ROLLBACK}\${DSB_LEGACY_EXECUTABLE}"
        Goto cleanupDone
      ${EndIf}

      Push $INSTDIR
      Call dsbStripTrailingSlash
      Pop $R1

      Push $R1
      Call dsbIsValidNonRootPath
      Pop $R2
      ${If} $R2 != "1"
        Goto cleanupDone
      ${EndIf}

      ${If} $R4 == "HKEY_CURRENT_USER"
        ReadRegStr $R4 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${Else}
        ReadRegStr $R4 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${EndIf}
      ClearErrors
      ${If} $R4 != ""
        Push $R4
        Call dsbStripTrailingSlash
        Pop $R4
        ${If} $R4 != $R1
          Goto cleanupDone
        ${EndIf}
      ${EndIf}

      Push $R1
      Call dsbGetDriveLetter
      Pop $R2
      Push $PLUGINSDIR
      Call dsbGetDriveLetter
      Pop $R3
      ${If} $R2 != ""
      ${AndIf} $R3 != ""
        ${If} $R2 == $R3
          Goto cleanupDone
        ${EndIf}
      ${ElseIf} $R2 == ""
      ${AndIf} $R3 != ""
        ; $R1 passed dsbIsValidNonRootPath without a drive letter, so it is a UNC path
        ; while $PLUGINSDIR is on a local drive.
        StrCpy $R2 "UNC"
      ${ElseIf} $R2 != ""
      ${AndIf} $R3 == ""
        StrCpy $R4 $PLUGINSDIR 2 0
        ${If} $R4 != "\\"
          Goto cleanupDone
        ${EndIf}
        StrCpy $R3 "UNC"
      ${Else}
        Goto cleanupDone
      ${EndIf}

      ${IfNot} ${FileExists} "$R1\resources\app.asar"
        Goto cleanupDone
      ${EndIf}
      ${IfNot} ${FileExists} "$R1\${APP_EXECUTABLE_FILENAME}"
      ${AndIfNot} ${FileExists} "$R1\${DSB_LEGACY_EXECUTABLE}"
        Goto cleanupDone
      ${EndIf}

      DetailPrint "Old uninstaller failed across drives ($R2 vs $R3); cleaning $R1 on the same volume."
      Push $R1
      Call dsbAtomicRemoveSameVolume
      Pop $R4
      ${If} $R4 == "0"
        StrCpy $R0 "1"
      ${EndIf}

      cleanupDone:
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
    FunctionEnd
  !endif
!macroend

; #3203: replace electron-builder's uninstaller removal block so cross-volume and UNC
; installs stage atomically on the same volume instead of calling Rename into $PLUGINSDIR.
!macro customRemoveFiles
  Push $R0
  Push $R1
  Push $R2
  Push $R3

  Push $INSTDIR
  Call un.dsbStripTrailingSlash
  Pop $R1

  Push $R1
  Call un.dsbIsValidNonRootPath
  Pop $R2

  ${If} $R2 != "1"
    DetailPrint "Skipping removal of invalid install directory: $INSTDIR"
    ${If} ${isUpdated}
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      Abort `Refusing to remove invalid install directory "$INSTDIR".`
    ${EndIf}
  ${Else}
    ${If} ${FileExists} "$R1\*.*"
      StrCpy $R3 "0"
      ${If} ${FileExists} "$R1\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$R1\${DSB_LEGACY_EXECUTABLE}"
      ${OrIf} ${FileExists} "$R1\${UNINSTALL_FILENAME}"
      ${OrIf} ${FileExists} "$R1\resources\app.asar"
        StrCpy $R3 "1"
      ${EndIf}

      ${If} $R3 != "1"
        DetailPrint "Skipping removal of directory without DS Bot files: $INSTDIR"
        ${If} ${isUpdated}
          Pop $R3
          Pop $R2
          Pop $R1
          Pop $R0
          Abort `Refusing to remove unexpected install directory "$INSTDIR".`
        ${EndIf}
      ${Else}
        ${If} ${isUpdated}
          InitPluginsDir
          Push $R1
          Call un.dsbGetDriveLetter
          Pop $R2
          Push $PLUGINSDIR
          Call un.dsbGetDriveLetter
          Pop $R3

          ${If} $R2 != ""
          ${AndIf} $R3 != ""
          ${AndIf} $R2 == $R3
            ; Same volume: keep electron-builder's atomic staging in $PLUGINSDIR\old-install
            ; and keep un.atomicRMDir/un.restoreFiles referenced under makensis -WX.
            CreateDirectory "$PLUGINSDIR\old-install"

            Push ""
            Call un.atomicRMDir
            Pop $R0

            ${If} $R0 != 0
              DetailPrint "File is busy, aborting: $R0"

              Push ""
              Call un.restoreFiles
              Pop $R0

              Pop $R3
              Pop $R2
              Pop $R1
              Pop $R0
              Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
            ${EndIf}

            SetOutPath $TEMP
            RMDir /r "$R1"
          ${Else}
            Push $R1
            Call un.dsbAtomicRemoveSameVolume
            Pop $R0

            ${If} $R0 != "0"
              DetailPrint "Cross-volume uninstall aborted: $R0"
              Pop $R3
              Pop $R2
              Pop $R1
              Pop $R0
              Abort `Can't remove "$INSTDIR" on same volume.`
            ${EndIf}
          ${EndIf}
        ${Else}
          SetOutPath $TEMP
          RMDir /r "$R1"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro _dsbHandleUninstallResult ROOT_KEY
  ${If} ${Errors}
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
  ${ElseIf} $R0 != 0
    Push $R1
    StrCpy $R1 "0"
    ${If} ${Silent}
    ${AndIf} ${isUpdated}
    ${AndIf} $R0 == 2
      Push "${ROOT_KEY}"
      Call dsbTryCrossDriveCleanup
      Pop $R1
    ${EndIf}

    ${If} $R1 == "1"
      Pop $R1
      ClearErrors
      StrCpy $R0 0
    ${Else}
      Pop $R1
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstallCheck
  !insertmacro _dsbHandleUninstallResult "SHELL_CONTEXT"
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro _dsbHandleUninstallResult "HKEY_CURRENT_USER"
!macroend

; #626: the installer never asks for administrator rights, so a folder the user
; cannot write to only fails halfway through the install, with a misleading
; error. A content-less page between the directory page and the install checks
; that the chosen folder can be created and written to, and sends the user back
; to the directory page when it cannot.
!macro customPageAfterChangeDir
  !ifdef allowToChangeInstallationDirectory
    Var /GLOBAL dsbCheckTarget

    ; The builder's default instFilesPre appends APP_FILENAME when the chosen path
    ; lacks the new product name. An upgrade must keep the registered folder instead.
    !define /redef MUI_PAGE_CUSTOMFUNCTION_PRE dsbInstFilesPre

    Function dsbResolveInstDir
      StrCpy $dsbCheckTarget $INSTDIR
      ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $0 != ""
      ${AndIf} $0 == $INSTDIR
        Return
      ${EndIf}
      Push $INSTDIR
      Call instFilesPre
      StrCpy $dsbCheckTarget $INSTDIR
      Pop $INSTDIR
    FunctionEnd

    Function dsbInstFilesPre
      Call dsbResolveInstDir
      StrCpy $INSTDIR $dsbCheckTarget
    FunctionEnd

    Page custom dsbCheckInstDir

    Function dsbCheckInstDir
      ${if} ${isUpdated}
        Abort
      ${endif}

      ; Probe the same destination that the install page will use.
      Call dsbResolveInstDir

      ; $R1: the nearest ancestor that exists. Folders this check creates are
      ; removed again below, and only as far up as this ancestor.
      StrCpy $R1 $dsbCheckTarget
      ${Do}
        ${If} ${FileExists} "$R1"
          ${ExitDo}
        ${EndIf}
        ${StdUtils.GetParentPath} $R2 "$R1"
        ${If} $R2 == ""
        ${OrIf} $R2 == $R1
          ${ExitDo}
        ${EndIf}
        StrCpy $R1 $R2
      ${Loop}

      ; what the install does right after this: create the folder, write files
      StrCpy $R3 0
      ${IfNot} ${FileExists} "$dsbCheckTarget"
        ClearErrors
        CreateDirectory "$dsbCheckTarget"
        ${If} ${Errors}
          StrCpy $R3 1
        ${EndIf}
      ${EndIf}
      ${If} $R3 == 0
        ClearErrors
        GetTempFileName $R2 "$dsbCheckTarget"
        ${If} ${Errors}
        ${OrIf} $R2 == ""
          StrCpy $R3 1
        ${Else}
          ; updates replace files, so a folder must also allow deleting them
          ClearErrors
          Delete "$R2"
          ${If} ${Errors}
            StrCpy $R3 1
          ${EndIf}
        ${EndIf}
      ${EndIf}

      StrCpy $R4 $dsbCheckTarget
      ${DoWhile} $R4 != $R1
        RMDir "$R4"
        ${StdUtils.GetParentPath} $R2 "$R4"
        ${If} $R2 == ""
        ${OrIf} $R2 == $R4
          ${ExitDo}
        ${EndIf}
        StrCpy $R4 $R2
      ${Loop}

      ${If} $R3 != 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(dsbInstDirNotWritable)"
        SendMessage $HWNDPARENT 0x408 -1 0
      ${EndIf}
      Abort
    FunctionEnd
  !endif
!macroend
