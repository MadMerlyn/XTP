# The portable XTP.exe: unpacks XTP to a temporary folder behind a small loading
# screen, runs it, and removes the folder again when XTP closes.
!include "common.nsh"
!include "LogicLib.nsh"

CRCCheck off
WindowIcon off
AutoCloseWindow true
ShowInstDetails nevershow
InstProgressFlags smooth
RequestExecutionLevel user
Icon "${MUI_ICON}"

!define W 380
!define H 170
!define BAR_X 70
!define BAR_Y 124
!define BAR_W 240
!define BAR_H 6

Page instfiles "" showBar

Function .onInit
  !insertmacro check64BitAndSetRegView
  InitPluginsDir
  File /oname=$PLUGINSDIR\splash.bmp "${BUILD_RESOURCES_DIR}\splash.bmp"
FunctionEnd

Function .onGUIInit
  # Turn the installer window into a plain, centred box that holds only the picture.
  System::Call 'user32::SetWindowLong(p $HWNDPARENT, i -16, i 0x82000000)'
  System::Call 'user32::SetWindowLong(p $HWNDPARENT, i -20, i 0x00040000)'
  System::Call 'user32::SetMenu(p $HWNDPARENT, p 0)'
  StrCpy $0 0
  ${Do}
    System::Call 'user32::FindWindowEx(p $HWNDPARENT, p r0, p 0, p 0) p.r0'
    ${If} $0 P<> 0
      ShowWindow $0 0
    ${EndIf}
  ${LoopUntil} $0 P= 0
  System::Call 'user32::GetSystemMetrics(i 0) i.r1'
  System::Call 'user32::GetSystemMetrics(i 1) i.r2'
  IntOp $1 $1 - ${W}
  IntOp $1 $1 / 2
  IntOp $2 $2 - ${H}
  IntOp $2 $2 / 2
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r1, i r2, i ${W}, i ${H}, i 0x24)'
  System::Call 'user32::CreateWindowEx(i 0, t "STATIC", t "", i 0x5400000E, i 0, i 0, i ${W}, i ${H}, p $HWNDPARENT, p 0, p 0, p 0) p.r3'
  System::Call 'user32::LoadImage(p 0, t "$PLUGINSDIR\splash.bmp", i 0, i 0, i 0, i 0x10) p.r4'
  SendMessage $3 0x172 0 $4
FunctionEnd

Function showBar
  # The page that holds the progress bar is shrunk to the bar itself, on top of the picture.
  FindWindow $0 "#32770" "" $HWNDPARENT
  StrCpy $1 0
  ${Do}
    System::Call 'user32::FindWindowEx(p r0, p r1, p 0, p 0) p.r1'
    ${If} $1 P<> 0
      ShowWindow $1 0
    ${EndIf}
  ${LoopUntil} $1 P= 0
  GetDlgItem $1 $0 1004
  System::Call 'uxtheme::SetWindowTheme(p r1, w " ", w " ")'
  System::Call 'user32::SetWindowLong(p r1, i -20, i 0)'
  SendMessage $1 0x409 0 0x2CD893
  SendMessage $1 0x2001 0 0x283328
  System::Call 'user32::SetWindowPos(p r0, p 0, i ${BAR_X}, i ${BAR_Y}, i ${BAR_W}, i ${BAR_H}, i 0x60)'
  System::Call 'user32::SetWindowPos(p r1, p 0, i 0, i 0, i ${BAR_W}, i ${BAR_H}, i 0x60)'
FunctionEnd

Section
  StrCpy $INSTDIR "$PLUGINSDIR\app"
  SetCompress off
  File /oname=$PLUGINSDIR\app.7z "${APP_64}"
  SetOutPath $INSTDIR
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  Delete "$PLUGINSDIR\app.7z"
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    HideWindow
    MessageBox MB_OK|MB_ICONEXCLAMATION "XTP could not unpack itself. Check that your system drive has at least 500 MB free, then try again."
    SetErrorLevel 1
    Quit
  ${EndIf}

  # XTP creates this file once its window is on screen; until then the loading screen stays.
  System::Call 'kernel32::SetEnvironmentVariable(t "XTP_READY", t "$PLUGINSDIR\ready")'
  # Where this file is, so XTP can update it.
  System::Call 'kernel32::SetEnvironmentVariable(t "XTP_EXE", t "$EXEPATH")'
  System::Call 'kernel32::SetEnvironmentVariable(t "XTP_UPDATE", t "$PLUGINSDIR\update")'
  System::Call 'user32::AllowSetForegroundWindow(i -1)'
  ${StdUtils.GetAllParameters} $R0 0
  ${StdUtils.ExecShellWaitEx} $0 $1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "$R0"
  ${If} $0 == "ok"
    StrCpy $3 0
    ${Do}
      System::Call 'kernel32::WaitForSingleObject(p r1, i 50) i.r2'
      IntOp $3 $3 + 1
      ${If} ${FileExists} "$PLUGINSDIR\ready"
      ${OrIf} $2 = 0
      ${OrIf} $3 > 400
        ${ExitDo}
      ${EndIf}
    ${Loop}
    HideWindow
    ${StdUtils.WaitForProcEx} $2 $1
    SetErrorLevel $2
  ${Else}
    HideWindow
    MessageBox MB_OK|MB_ICONEXCLAMATION "Windows did not let XTP start."
    SetErrorLevel 1
  ${EndIf}

  SetOutPath $TEMP
  StrCpy $3 0
  ${Do}
    RMDir /r $INSTDIR
    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      ${ExitDo}
    ${EndIf}
    Sleep 250
    IntOp $3 $3 + 1
  ${LoopUntil} $3 > 20

  # XTP leaves this file when a checked update is waiting beside this one as XTP.exe.new.
  # This file is locked until the launcher ends, so a hidden command keeps trying to put
  # the new one in its place, then opens it. After 30 seconds it opens the old one again.
  ${If} ${FileExists} "$PLUGINSDIR\update"
    System::Call 'kernel32::SetEnvironmentVariable(t "XTP_FROM", t "$EXEPATH.new")'
    System::Call 'kernel32::SetEnvironmentVariable(t "XTP_TO", t "$EXEPATH")'
    ExecShell "open" "$SYSDIR\cmd.exe" '/d /s /c "(for /l %i in (1,1,30) do @(move /y "%XTP_FROM%" "%XTP_TO%" >nul 2>&1 && start "" "%XTP_TO%" && exit) || ping -n 2 127.0.0.1 >nul) & start "" "%XTP_TO%" --update-failed"' SW_HIDE
  ${EndIf}
SectionEnd
