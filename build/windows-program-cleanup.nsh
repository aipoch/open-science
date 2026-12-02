!ifndef OPEN_SCIENCE_PROGRAM_CLEANUP_INCLUDED
!define OPEN_SCIENCE_PROGRAM_CLEANUP_INCLUDED

!include "LogicLib.nsh"
!include "FileFunc.nsh"

# The native uninstall helper (build/windows-uninstall-helper.cs) is AnyCPU, including in
# universal installers. It embeds the publication helper's InstallDirectory code.
!macro extractUninstallHelper
  !ifdef APP_64
    File "${PROJECT_DIR}\out\windows-installer\x64\windows-uninstall-helper.exe"
  !else ifdef APP_ARM64
    File "${PROJECT_DIR}\out\windows-installer\arm64\windows-uninstall-helper.exe"
  !else
    File "${PROJECT_DIR}\out\windows-installer\ia32\windows-uninstall-helper.exe"
  !endif
!macroend

!include "${BUILD_RESOURCES_DIR}\windows-install-diagnostics.nsh"

!macro returnIfProgramDataPath CANDIDATE ROOT DONE
  ${if} "${ROOT}" != ""
    StrLen $R4 "${ROOT}"
    StrCpy $R3 "${CANDIDATE}" $R4
    ${if} $R3 == "${ROOT}"
      StrCpy $R3 "${CANDIDATE}" 1 $R4
      ${if} $R3 == ""
      ${orIf} $R3 == "\"
        StrCpy $R3 0
        Goto ${DONE}
      ${endif}
    ${endif}
  ${endif}
!macroend

!ifdef BUILD_UNINSTALLER
Var programSourceRoot
Var programTargetRoot
Var programStagingDirectory
Var programConfigRoot
Var programConfigTarget
Var programDataRoot
Var programDataTarget
Var programMoveOperation
Var programMoveError
Var programMovePath
Var programOwnDiagnostic
Var programCleanupArguments

Function un.persistCleanupFailure
  ${if} $programOwnDiagnostic == "1"
    # Manual uninstalls can run elevated. Resolve the current user's local log root before
    # launching the helper so diagnostics do not land in the administrator profile.
    SetShellVarContext current
    StrCpy $R1 "$APPDATA\..\Local\Open-Science\logs\installer"
    Push $R0
    nsExec::ExecToLog '"$PLUGINSDIR\windows-uninstall-helper.exe" diagnostics --action finalize --report-path "$cleanupReport" --reports-directory "$PLUGINSDIR" --install-path "$INSTDIR" --exit-code 2 --app-version "${OPEN_SCIENCE_DIAGNOSTIC_VERSION}" --product-name "${OPEN_SCIENCE_DIAGNOSTIC_PRODUCT}" --language $LANGUAGE --log-directory "$R1"'
    Pop $R0
    Pop $R0
  ${endif}
FunctionEnd

Function un.recordCleanupFailure
  # $R0 often holds the failed path or helper result. Diagnostics must not change that verdict.
  Push $R0
  nsExec::ExecToLog '"$PLUGINSDIR\windows-uninstall-helper.exe" diagnostics --action record --report-path "$cleanupReport" --operation "$programMoveOperation" --failed-path "$programMovePath" --native-error-code $programMoveError'
  Pop $R0
  Pop $R0
FunctionEnd

!macro recordProgramMoveBack RESULT
  Push $R0
  nsExec::ExecToLog '"$PLUGINSDIR\windows-uninstall-helper.exe" diagnostics --action record --report-path "$cleanupReport" --move-back ${RESULT} --operation "$programMoveOperation" --failed-path "$programMovePath" --native-error-code $programMoveError'
  Pop $R0
  Pop $R0
!macroend

Function un.loadProgramDataPaths
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  # Manual uninstall owns a local context too. Upgrade children receive a private parent path.
  ${GetParameters} $R0
  ${GetOptions} $R0 "--cleanup-report=" $cleanupReport
  ${if} $cleanupReport == ""
    StrCpy $cleanupReport "$PLUGINSDIR\cleanup-attempt-manual.json"
    StrCpy $programOwnDiagnostic "1"
  ${endif}
  !insertmacro extractUninstallHelper
  nsExec::ExecToLog '"$PLUGINSDIR\windows-uninstall-helper.exe" program-data-paths --install-path "$INSTDIR" --output "$PLUGINSDIR\program-data-paths.txt" --max-line-length ${NSIS_MAX_STRLEN}'
  Pop $R0
  ${if} $R0 != 0
    DetailPrint `Open-Science windows-uninstall-helper program-data-paths exit code=$R0 phase=resolve-configured-data-locations`
    StrCpy $programMoveOperation "resolve-configured-data-locations"
    StrCpy $programMovePath $INSTDIR
    StrCpy $programMoveError -1
    Call un.recordCleanupFailure
    Call un.persistCleanupFailure
    SetErrorLevel 2
    Abort "Could not resolve the configured data locations."
  ${endif}
  ClearErrors
  FileOpen $R1 "$PLUGINSDIR\program-data-paths.txt" r
  FileReadUTF16LE $R1 $programConfigRoot
  FileReadUTF16LE $R1 $programConfigTarget
  FileReadUTF16LE $R1 $programDataRoot
  FileReadUTF16LE $R1 $programDataTarget
  FileClose $R1
  ${if} ${Errors}
    StrCpy $programMoveOperation "read-configured-data-locations"
    StrCpy $programMovePath "$PLUGINSDIR\program-data-paths.txt"
    StrCpy $programMoveError -1
    Call un.recordCleanupFailure
    Call un.persistCleanupFailure
    SetErrorLevel 2
    Abort "Could not read the configured data locations."
  ${endif}
  # The helper writes exactly four UTF-16LE lines without a BOM, including empty paths.
  StrCpy $programConfigRoot $programConfigRoot -2
  StrCpy $programConfigTarget $programConfigTarget -2
  StrCpy $programDataRoot $programDataRoot -2
  StrCpy $programDataTarget $programDataTarget -2
FunctionEnd

!macro returnIfProgramDataAncestor CANDIDATE ROOT
  StrLen $R4 "${CANDIDATE}"
  StrCpy $R3 "${ROOT}" $R4
  ${if} $R3 == "${CANDIDATE}"
    StrCpy $R3 "${ROOT}" 1 $R4
    ${if} $R3 == "\"
      StrCpy $R3 0
      Goto programMove_done
    ${endif}
  ${endif}
!macroend

# Assisted NSIS uninstallers otherwise leak a trailing error flag as exit code 2. Only a
# completed uninstall normalizes success; Abort from cleanup must retain its failure result.
Function un.onUninstSuccess
  SetErrorLevel 0
FunctionEnd

# Move individual program files on the installation volume before deleting any of them. A busy
# file can then abort with the old payload restored. Directory links move as entries, never targets.
Function un.moveProgramTree
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  ${if} $programSourceRoot == $INSTDIR
    !insertmacro returnIfProgramDataPath "$programSourceRoot\$R0" $programConfigRoot programMove_done
    !insertmacro returnIfProgramDataPath "$programSourceRoot\$R0" $programConfigTarget programMove_done
    !insertmacro returnIfProgramDataPath "$programSourceRoot\$R0" $programDataRoot programMove_done
    !insertmacro returnIfProgramDataPath "$programSourceRoot\$R0" $programDataTarget programMove_done
  ${endif}
  System::Call 'kernel32::GetFileAttributes(t "$programSourceRoot\$R0") i.R3 ?e'
  Pop $R4
  ${if} $R3 == -1
    ${if} $R4 == 2
    ${orIf} $R4 == 3
      StrCpy $R3 0
    ${else}
      StrCpy $programMoveOperation "read-move-source-attributes"
      StrCpy $programMovePath "$programSourceRoot\$R0"
      StrCpy $programMoveError $R4
      StrCpy $R3 "$programSourceRoot\$R0"
    ${endif}
    Goto programMove_done
  ${endif}
  IntOp $R4 $R3 & 0x400
  ${if} $R4 != 0
  ${andIf} $programSourceRoot == $INSTDIR
    # Keep a junction needed to reach a configured descendant, even if its target is external.
    !insertmacro returnIfProgramDataAncestor "$programSourceRoot\$R0" $programConfigRoot
    !insertmacro returnIfProgramDataAncestor "$programSourceRoot\$R0" $programConfigTarget
    !insertmacro returnIfProgramDataAncestor "$programSourceRoot\$R0" $programDataRoot
    !insertmacro returnIfProgramDataAncestor "$programSourceRoot\$R0" $programDataTarget
    # The comparison macros use $R3, so reload attributes before selecting directory traversal.
    System::Call 'kernel32::GetFileAttributes(t "$programSourceRoot\$R0") i.R3'
  ${endif}
  IntOp $R3 $R3 & 0x410
  ${if} $R3 == 16
    ClearErrors
    CreateDirectory "$programTargetRoot\$R0"
    ${if} ${Errors}
      StrCpy $programMoveOperation "create-move-target-directory"
      StrCpy $programMovePath "$programTargetRoot\$R0"
      StrCpy $programMoveError -1
      StrCpy $R3 "$programTargetRoot\$R0"
      Goto programMove_done
    ${endif}
    ClearErrors
    FindFirst $R1 $R2 "$programSourceRoot\$R0\*.*"
    ${if} ${Errors}
      StrCpy $programMoveOperation "enumerate-move-source"
      StrCpy $programMovePath "$programSourceRoot\$R0"
      StrCpy $programMoveError -1
      StrCpy $R3 "$programSourceRoot\$R0"
      Goto programMove_done
    ${endif}
    programMove_next:
      StrCmp $R2 "" programMove_close
      StrCmp $R2 "." programMove_continue
      StrCmp $R2 ".." programMove_continue
      Push "$R0\$R2"
      Call un.moveProgramTree
      Pop $R3
      ${if} $R3 != 0
        FindClose $R1
        Goto programMove_done
      ${endif}
      programMove_continue:
        FindNext $R1 $R2
        Goto programMove_next
    programMove_close:
      FindClose $R1
      StrCpy $R3 0
  ${else}
    # Same non-replacing move as Rename, with the actual Win32 result retained for diagnosis.
    System::Call 'kernel32::MoveFile(t "$programSourceRoot\$R0", t "$programTargetRoot\$R0") i.R3 ?e'
    Pop $R4
    ${if} $R3 == 0
      StrCpy $programMoveOperation "move-program-file"
      StrCpy $programMovePath "$programSourceRoot\$R0"
      StrCpy $programMoveError $R4
      StrCpy $R3 "$programSourceRoot\$R0"
    ${else}
      StrCpy $R3 0
    ${endif}
  ${endif}
  programMove_done:
    StrCpy $R0 $R3
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
FunctionEnd

# Remove only empty scaffolding. Never delete a file or follow a reparse entry here.
Function un.removeEmptyProgramDirectories
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  !insertmacro returnIfProgramDataPath "$R0" $programConfigRoot programTree_done
  !insertmacro returnIfProgramDataPath "$R0" $programConfigTarget programTree_done
  !insertmacro returnIfProgramDataPath "$R0" $programDataRoot programTree_done
  !insertmacro returnIfProgramDataPath "$R0" $programDataTarget programTree_done
  System::Call 'kernel32::GetFileAttributes(t R0) i.R3 ?e'
  Pop $R4
  ${if} $R3 == -1
    ${if} $R4 == 2
    ${orIf} $R4 == 3
      StrCpy $R3 0
    ${else}
      StrCpy $R3 $R0
    ${endif}
    Goto programTree_done
  ${endif}
  IntOp $R3 $R3 & 0x400
  ${if} $R3 != 0
    StrCpy $R3 0
    Goto programTree_done
  ${endif}
  FindFirst $R1 $R2 "$R0\*.*"
  programTree_next:
    StrCmp $R2 "" programTree_close
    StrCmp $R2 "." programTree_continue
    StrCmp $R2 ".." programTree_continue
    System::Call 'kernel32::GetFileAttributes(t "$R0\$R2") i.R3'
    IntOp $R3 $R3 & 0x10
    ${if} $R3 != 0
      Push "$R0\$R2"
      Call un.removeEmptyProgramDirectories
      Pop $R3
    ${else}
      StrCpy $R3 0
    ${endif}
    ${if} $R3 != 0
      FindClose $R1
      Goto programTree_done
    ${endif}
    programTree_continue:
      FindNext $R1 $R2
      Goto programTree_next
  programTree_close:
    FindClose $R1
    ClearErrors
    RMDir "$R0"
    StrCpy $R3 0
  programTree_done:
    StrCpy $R0 $R3
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
FunctionEnd
!endif

# An external reader can deny rename on the bundled runtime. Detect that before staging
# thousands of files. Only a definite sharing conflict takes the normal uninstall retry.
!macro probeBundledNodeSharing
  StrCpy $R0 0
  StrCpy $R2 "$INSTDIR\resources\node-runtime\node.exe"
  !insertmacro returnIfProgramDataPath $R2 $programConfigRoot nodeSharing_done
  !insertmacro returnIfProgramDataPath $R2 $programConfigTarget nodeSharing_done
  !insertmacro returnIfProgramDataPath $R2 $programDataRoot nodeSharing_done
  !insertmacro returnIfProgramDataPath $R2 $programDataTarget nodeSharing_done
  # The mover treats junctions as entries. Never probe a child through one.
  !define NODE_DIRECTORY_ATTRIBUTES 0x410 ; FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\resources") i.R1'
  IntOp $R1 $R1 & ${NODE_DIRECTORY_ATTRIBUTES}
  StrCmp $R1 16 0 nodeSharing_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\resources\node-runtime") i.R1'
  IntOp $R1 $R1 & ${NODE_DIRECTORY_ATTRIBUTES}
  StrCmp $R1 16 0 nodeSharing_done
  !undef NODE_DIRECTORY_ATTRIBUTES
  # DELETE access also covers rename. Share everything, open the leaf itself and close
  # immediately. Missing runtimes and other errors fall through to the normal mover.
  System::Call 'kernel32::CreateFileW(w R2, i 0x10000, i 7, p 0, i 3, i 0x200000, p 0) p.R1 ?e'
  Pop $R3
  ${if} $R1 != -1
    System::Call 'kernel32::CloseHandle(p R1)'
  ${elseIf} $R3 == 32
  ${orIf} $R3 == 33
    StrCpy $R0 $R3
  ${endif}
  nodeSharing_done:
!macroend

!macro stageProgramEntry NAME
  Push "${NAME}"
  Call un.moveProgramTree
  Pop $R0
  ${if} $R0 != 0
    DetailPrint `Could not stage application file: $R0`
    Call un.recordCleanupFailure
    Goto programCleanup_rollback
  ${endif}
!macroend

!macro customRemoveFiles
  GetFullPathName $INSTDIR "$INSTDIR"
  programCleanup_normalize:
    StrLen $R0 $INSTDIR
    IntCmp $R0 3 programCleanup_normalized programCleanup_normalized
    StrCpy $R0 $INSTDIR 1 -1
    StrCmp $R0 "\" 0 programCleanup_normalized
    StrCpy $INSTDIR $INSTDIR -1
    Goto programCleanup_normalize
  programCleanup_normalized:
  Call un.loadProgramDataPaths
  !ifdef isUpdated
    ${if} ${isUpdated}
      !insertmacro probeBundledNodeSharing
      ${if} $R0 != 0
        StrCpy $programMoveOperation "check-bundled-node-sharing"
        StrCpy $programMovePath $R2
        StrCpy $programMoveError $R0
        Call un.recordCleanupFailure
        Call un.persistCleanupFailure
        SetErrorLevel 2
        Abort
      ${endif}
    ${endif}
  !endif
  SetOutPath $TEMP
  ClearErrors
  GetTempFileName $programStagingDirectory "$INSTDIR"
  ${ifNot} ${Errors}
    Delete "$programStagingDirectory"
    CreateDirectory "$programStagingDirectory"
  ${endif}
  ${if} ${Errors}
    StrCpy $programMoveOperation "prepare-program-staging"
    StrCpy $programMovePath $INSTDIR
    StrCpy $programMoveError -1
    Call un.recordCleanupFailure
    Call un.persistCleanupFailure
    SetErrorLevel 2
    Abort "Could not prepare application cleanup."
  ${endif}
  StrCpy $programSourceRoot $INSTDIR
  StrCpy $programTargetRoot $programStagingDirectory
  # Stage only reserved application payload paths. Unknown files and directories (including
  # root-level workspaces and custom data locations) remain in place; never sweep $INSTDIR.
  !insertmacro stageProgramEntry resources
  !insertmacro stageProgramEntry locales
  !insertmacro stageProgramEntry chrome_100_percent.pak
  !insertmacro stageProgramEntry chrome_200_percent.pak
  !insertmacro stageProgramEntry d3dcompiler_47.dll
  !insertmacro stageProgramEntry dxcompiler.dll
  !insertmacro stageProgramEntry dxil.dll
  !insertmacro stageProgramEntry ffmpeg.dll
  !insertmacro stageProgramEntry icudtl.dat
  !insertmacro stageProgramEntry libEGL.dll
  !insertmacro stageProgramEntry libGLESv2.dll
  !insertmacro stageProgramEntry LICENSE.electron.txt
  !insertmacro stageProgramEntry LICENSES.chromium.html
  !insertmacro stageProgramEntry resources.pak
  !insertmacro stageProgramEntry snapshot_blob.bin
  !insertmacro stageProgramEntry v8_context_snapshot.bin
  !insertmacro stageProgramEntry vk_swiftshader_icd.json
  !insertmacro stageProgramEntry vk_swiftshader.dll
  !insertmacro stageProgramEntry vulkan-1.dll
  !insertmacro stageProgramEntry uninstallerIcon.ico
  # The installer's --install-cli run inherits the updater's working directory, so Chromium can
  # leave its debug.log in $INSTDIR after updater-driven upgrades. Reserve the name so uninstall
  # removes it; the entry is skipped when the file was never written.
  !insertmacro stageProgramEntry debug.log
  !insertmacro stageProgramEntry "${APP_EXECUTABLE_FILENAME}"
  # A direct uninstaller cannot move its own executable while it is running. During an update the
  # old uninstaller runs from $PLUGINSDIR, so the installed copy is safe to stage and replace.
  !ifdef isUpdated
    ${if} ${isUpdated}
      !insertmacro stageProgramEntry "${UNINSTALL_FILENAME}"
    ${endif}
  !endif
  # Hold all deletion dispositions until the complete program payload can be removed. A late
  # access/sharing failure cancels earlier dispositions, leaving every byte available to restore.
  StrCpy $programCleanupArguments ""
  !ifdef isUpdated
    ${if} ${isUpdated}
      StrCpy $programCleanupArguments "--upgrade"
    ${endif}
  !endif
  # Silent manual uninstalls retain one attempt. Only the explicit update flag opts in.
  nsExec::ExecToLog '"$PLUGINSDIR\windows-uninstall-helper.exe" program-cleanup --staging-path "$programStagingDirectory" --report "$cleanupReport" $programCleanupArguments'
  Pop $R0
  ${if} $R0 != 0
    DetailPrint `Open-Science windows-uninstall-helper program-cleanup exit code=$R0 phase=remove-staged-program-files`
    DetailPrint `Could not commit program cleanup: $R0`
    Goto programCleanup_rollback
  ${endif}
  # Data roots stay in the source tree. Remove only empty program scaffolding around them.
  Push "$INSTDIR\resources"
  Call un.removeEmptyProgramDirectories
  Pop $R0
  Push "$INSTDIR\locales"
  Call un.removeEmptyProgramDirectories
  Pop $R0
  StrCpy $R5 10
  programCleanup_removeEmptyStaging:
    Push $programStagingDirectory
    Call un.removeEmptyProgramDirectories
    Pop $R0
    IfFileExists "$programStagingDirectory" 0 programCleanup_removedStaging
    IntOp $R5 $R5 - 1
    ${if} $R5 > 0
      Sleep 100
      Goto programCleanup_removeEmptyStaging
    ${endif}
    DetailPrint `Program files removed; empty staging directories remain: $programStagingDirectory`
  programCleanup_removedStaging:
  # Remove an empty installation directory only. A directory containing user data is retained.
  RMDir "$INSTDIR"
  ClearErrors
  Goto programCleanup_done

  programCleanup_rollback:
    StrCpy $programSourceRoot $programStagingDirectory
    StrCpy $programTargetRoot $INSTDIR
    # Retry only this run's staged files; never discover or sweep another run's staging.
    StrCpy $R5 10
    programCleanup_restoreAttempt:
      Push ""
      Call un.moveProgramTree
      Pop $R0
      ${if} $R0 == 0
        Push $programStagingDirectory
        Call un.removeEmptyProgramDirectories
        Pop $R0
        IfFileExists "$programStagingDirectory" 0 +2
        StrCpy $R0 $programStagingDirectory
        ${if} $R0 != 0
          StrCpy $programMoveOperation "remove-empty-staging"
          StrCpy $programMovePath $R0
          StrCpy $programMoveError -1
        ${endif}
      ${endif}
      ${if} $R0 != 0
        IntOp $R5 $R5 - 1
        ${if} $R5 > 0
          Sleep 100
          Goto programCleanup_restoreAttempt
        ${endif}
        DetailPrint `Could not restore or clean up application file: $R0. Remaining program files: $programStagingDirectory`
        !insertmacro recordProgramMoveBack failed
      ${else}
        StrCpy $programMoveOperation ""
        StrCpy $programMovePath ""
        StrCpy $programMoveError -1
        !insertmacro recordProgramMoveBack succeeded
      ${endif}
    Call un.persistCleanupFailure
    SetErrorLevel 2
    Abort
  programCleanup_done:
!macroend

!endif
