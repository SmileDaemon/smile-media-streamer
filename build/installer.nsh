; Smile Media Streamer — custom installer steps (included by electron-builder, see package.json "nsis.include").
;
; The app keeps its data (accounts, tags, watch history, thumbnails, settings) in "<installation folder>\data".
; electron-builder's uninstaller normally deletes the whole installation folder, and it also runs during
; every update. This replaces that step: remove everything EXCEPT the "data" folder.

; The app's own folder is "SmileVideoViewer" (no spaces): the default is %LOCALAPPDATA%\Programs\SmileVideoViewer,
; and whatever folder is picked in the wizard gets a "SmileVideoViewer" subfolder (picking F:\ installs to
; F:\SmileVideoViewer). electron-builder takes both from APP_FILENAME, which would otherwise be the product
; name with spaces. This file is included before electron-builder's own installer scripts, so the
; redefinition applies to them. Existing installs keep their folder: updates use the location in the registry.
!ifdef APP_FILENAME
  !undef APP_FILENAME
!endif
!define APP_FILENAME "SmileVideoViewer"

; electron-builder's installer always leaves a copy of itself in %LOCALAPPDATA%\smile-video-viewer-updater
; (for electron-updater, which this app doesn't use: it has its own updates, see Settings → Updates).
; The app keeps nothing outside its own folder, so remove that copy at the end of the install.
!macro customInstall
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\smile-video-viewer-updater"
!macroend

!macro customRemoveFiles
  ; step out of $INSTDIR so its contents can be removed
  SetOutPath $TEMP
  ClearErrors
  FindFirst $R8 $R9 "$INSTDIR\*.*"
  svv_rm_loop:
    StrCmp $R9 "" svv_rm_done
    StrCmp $R9 "." svv_rm_next
    StrCmp $R9 ".." svv_rm_next
    StrCmp $R9 "data" svv_rm_next          ; keep the user's data
    IfFileExists "$INSTDIR\$R9\*.*" svv_rm_dir svv_rm_file
  svv_rm_dir:
    RMDir /r "$INSTDIR\$R9"
    Goto svv_rm_next
  svv_rm_file:
    Delete "$INSTDIR\$R9"
  svv_rm_next:
    ClearErrors
    FindNext $R8 $R9
    IfErrors svv_rm_done svv_rm_loop
  svv_rm_done:
  FindClose $R8
  ; removes the folder only if it is now empty (i.e. there was no data folder)
  RMDir $INSTDIR
!macroend
