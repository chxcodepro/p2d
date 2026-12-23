[Setup]
AppId=com.p2d.desktop
AppName=P2D
AppVersion={#BuildVersion}
AppPublisher=P2D
DefaultDirName={code:SuggestedDir}
DefaultGroupName=P2D
DisableProgramGroupPage=yes
DisableDirPage=no
UsePreviousAppDir=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
MinVersion=6.1sp1
#if BuildArch == "x64"
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
UninstallDisplayIcon={app}\P2D.exe
UninstallFilesDir={app}\uninstall
OutputDir={#OutDir}
OutputBaseFilename={#OutName}
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
SetupLogging=no

[Languages]
#if FileExists(CompilerPath + "Languages\ChineseSimplified.isl")
Name: "zhcn"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#else
Name: "en"; MessagesFile: "compiler:Default.isl"
#endif

[Files]
; Only packaged files are tracked for uninstall. The runtime data directory is never packaged.
Source: "{#SourceDir}\*"; DestDir: "{app}"; Excludes: "data\*,resources\portable.flag"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\P2D"; Filename: "{app}\P2D.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\P2D"; Filename: "{app}\P2D.exe"; WorkingDir: "{app}"

[Run]
Filename: "{app}\P2D.exe"; Description: "{cm:LaunchProgram,P2D}"; Flags: postinstall nowait skipifsilent runasoriginaluser

[UninstallRun]
Filename: "{app}\resources\core\p2d-core.exe"; Parameters: "secure-disable"; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "P2DSecureDisable"

[Code]
function DriveType(Root: String): Cardinal;
  external 'GetDriveTypeW@kernel32.dll stdcall';

function SuggestedDir(Param: String): String;
var
  Drive: String;
  I: Integer;
begin
  Result := ExpandConstant('{autopf}\P2D');
  for I := 65 to 90 do begin
    Drive := Chr(I) + ':\';
    if (CompareText(Drive, Copy(ExpandConstant('{win}'), 1, 3)) <> 0) and
       (DriveType(Drive) = 3) and not FileExists(Drive + 'P2D\Uninstall P2D.exe') then begin
      Result := Drive + 'P2D';
      Exit;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if FileExists(ExpandConstant('{app}\Uninstall P2D.exe')) or
     FileExists(ExpandConstant('{app}\resources\portable.flag')) then
    Result := '此目录已有旧版或便携版 P2D，请换一个目录，或先退出并卸载旧版。';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Value: String;
  Key: String;
begin
  if CurUninstallStep = usUninstall then begin
    Key := 'Software\Microsoft\Windows\CurrentVersion\Run';
    if RegQueryStringValue(HKCU, Key, 'p2d', Value) and
       (Pos(Lowercase('"' + ExpandConstant('{app}\P2D.exe') + '"'), Lowercase(Value)) = 1) then
      RegDeleteValue(HKCU, Key, 'p2d');
  end;
end;
