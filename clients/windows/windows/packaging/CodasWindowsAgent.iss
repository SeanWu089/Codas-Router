#ifdef DceStandalone
  #define AppName "Codas DCE"
  #ifdef DceWorkspaceTools
    #define AppVersion "0.2.0-dce-standalone.2"
    #define OutputName "Codas-Windows-DCE-0.2.0-standalone.2-x64-Setup"
  #else
    #define AppVersion "0.2.0-dce-standalone.1"
    #define OutputName "Codas-Windows-DCE-0.2.0-standalone.1-x64-Setup"
  #endif
  #define AppIdentity "9CEBC9D8-304B-4E56-A4A0-43B9FBF25A7A"
  #define AppFolder "CodasWindowsDce"
  #define AppMutexName "Local\CodasWindowsAgent-UI-v1"
  #define ShortcutName "Codas DCE"
#elif defined NetworkOnboardingPreview
  #define AppName "Codas Network Preview"
  #define AppVersion "0.2.0-network-preview.1"
  #define AppIdentity "76C60582-D82C-48CF-9641-D54EC0E60633"
  #define AppFolder "CodasWindowsNetworkPreview"
  #define AppMutexName "Local\CodasWindowsNetworkPreview-UI-v1"
  #define ShortcutName "Codas Network Preview"
  #define OutputName "Codas-Windows-Network-0.2.0-preview.1-x64-Setup"
#else
  #define AppName "Codas for Windows"
  #define AppVersion "0.2.0-rc.9"
  #define AppIdentity "D66D0B7E-09B9-444A-A9BA-4886F70DFA13"
  #define AppFolder "CodasWindowsAgent"
  #define AppMutexName "Local\CodasWindowsAgent-UI-v1"
  #define ShortcutName "Codas"
  #define OutputName "Codas-Windows-Agent-0.2.0-rc.9-x64-Setup"
#endif
[Setup]
AppId={{{#AppIdentity}}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=Codas
DefaultDirName={localappdata}\Programs\{#AppFolder}
DefaultGroupName={#ShortcutName}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\..\dist
OutputBaseFilename={#OutputName}
SetupIconFile=..\runner\resources\app_icon.ico
UninstallDisplayIcon={app}\CodasWindowsAgent.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
AppMutex={#AppMutexName}
#if defined NetworkOnboardingPreview || defined DceStandalone
CloseApplications=no
#else
CloseApplications=yes
#endif
RestartApplications=no
[Files]
Source: "..\..\build\windows\x64\runner\Release\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef DceStandalone
Source: "README-DCE.txt"; DestDir: "{app}"; Flags: ignoreversion
#else
Source: "README-Agent.txt"; DestDir: "{app}"; Flags: ignoreversion
#endif
[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
[Icons]
Name: "{group}\{#ShortcutName}"; Filename: "{app}\CodasWindowsAgent.exe"
Name: "{userdesktop}\{#ShortcutName}"; Filename: "{app}\CodasWindowsAgent.exe"; Tasks: desktopicon
[Run]
Filename: "{app}\CodasWindowsAgent.exe"; Description: "Open Codas"; Flags: nowait postinstall skipifsilent unchecked
