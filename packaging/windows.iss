[Setup]
AppId=TidingsPro
AppName=TidingsPro
AppVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\TidingsPro
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=TidingsPro-{#AppVersion}-Windows-x64-Setup
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\Tidings.exe

[Files]
Source: "{#Bundle}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Icons]
Name: "{userprograms}\TidingsPro"; Filename: "{app}\Tidings.exe"
Name: "{userdesktop}\TidingsPro"; Filename: "{app}\Tidings.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Tidings.exe"; Description: "{cm:LaunchProgram,TidingsPro}"; Flags: nowait postinstall skipifsilent
