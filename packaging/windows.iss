[Setup]
AppId=TidingsPro
AppName=TidingsPro
AppVersion={#AppVersion}
AppPublisher=TidingsPro contributors
AppPublisherURL=https://github.com/K-zhaochao/TidingsPro
AppUpdatesURL=https://github.com/K-zhaochao/TidingsPro/releases
VersionInfoVersion={#AppVersion}.0
VersionInfoDescription=TidingsPro Setup
DefaultDirName={localappdata}\Programs\TidingsPro
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=TidingsPro-{#AppVersion}-Windows-x64-Setup
SetupIconFile={#Bundle}\Tidings.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes
ShowLanguageDialog=auto
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\Tidings.exe

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimp"; MessagesFile: "compiler:Default.isl,ChineseSimplified.isl"

[Files]
Source: "{#Bundle}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Icons]
Name: "{userprograms}\TidingsPro"; Filename: "{app}\Tidings.exe"; WorkingDir: "{app}"; AppUserModelID: "org.tidings.reader"
Name: "{userdesktop}\TidingsPro"; Filename: "{app}\Tidings.exe"; WorkingDir: "{app}"; AppUserModelID: "org.tidings.reader"; Tasks: desktopicon

[Run]
Filename: "{app}\Tidings.exe"; Description: "{cm:LaunchProgram,TidingsPro}"; Flags: nowait postinstall skipifsilent
