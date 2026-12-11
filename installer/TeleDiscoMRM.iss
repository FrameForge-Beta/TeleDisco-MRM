#define AppName "TeleDisco MRM"
#define AppVersion "1.1.3"
#define AppPublisher "FrameForge-Beta / TheKillerMRM"
#define AppExeName "TeleDisco MRM.exe"

[Setup]
AppId={{8E3C6F72-9A2B-4B91-A71C-3D5C1B2E4F10}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\TeleDisco MRM
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64
OutputDir=C:\Users\TheKillerMRM\Desktop\O projeto em teste\TeleDisco-MRM\releases-v1.1.3
OutputBaseFilename=TeleDisco-MRM-Setup
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
Uninstallable=yes
SetupIconFile=C:\Users\TheKillerMRM\Desktop\O projeto em teste\TeleDisco-MRM\v0.9.2-portatil\resources\icon.ico

[Tasks]
Name: "desktopicon"; Description: "Criar um atalho na área de trabalho"; GroupDescription: "Atalhos:"

[Files]
Source: "C:\Users\TheKillerMRM\Desktop\O projeto em teste\TeleDisco-MRM\v0.9.2-portatil\*"; DestDir: "{app}"; Excludes: "NUL,portable.flag,resources\src,resources\src\*,resources\renderer,resources\renderer\*,resources\node_modules,resources\node_modules\*,resources\assets,resources\assets\*,resources\main.js,resources\preload.js,resources\package.json,resources\package-lock.json"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Abrir {#AppName}"; Flags: nowait postinstall skipifsilent
