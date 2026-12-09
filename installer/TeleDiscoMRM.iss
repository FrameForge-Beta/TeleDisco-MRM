#define AppName "TeleDisco MRM"
#define AppVersion "1.0.0"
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
OutputDir=c:\Users\TheKillerMRM\Desktop\O projeto em teste\dist-teledisco-mrm
OutputBaseFilename=TeleDisco-MRM-Setup
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
Uninstallable=yes
SetupIconFile=c:\Users\TheKillerMRM\Desktop\O projeto em teste\TeleDisco-MRM-0.9.2-portatil\resources\icon.ico

[Tasks]
Name: "desktopicon"; Description: "Criar um atalho na área de trabalho"; GroupDescription: "Atalhos:"

[Files]
Source: "c:\Users\TheKillerMRM\Desktop\O projeto em teste\TeleDisco-MRM-0.9.2-portatil\*"; DestDir: "{app}"; Excludes: "NUL,portable.flag,resources\app.asar.extracted,resources\app.asar.extracted\*"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Abrir {#AppName}"; Flags: nowait postinstall skipifsilent
