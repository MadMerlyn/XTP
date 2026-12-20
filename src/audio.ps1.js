'use strict';
// Runs inside Windows PowerShell, which can reach the audio converter built into
// Windows. Reads one base64 JSON request per line and answers the same way.
module.exports = String.raw`
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFolder, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.FileProperties.MusicProperties, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Transcoding.MediaTranscoder, Windows.Media, ContentType = WindowsRuntime]
$null = [Windows.Media.Transcoding.PrepareTranscodeResult, Windows.Media, ContentType = WindowsRuntime]
$null = [Windows.Media.MediaProperties.MediaEncodingProfile, Windows.Media, ContentType = WindowsRuntime]
$tasks = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$opTask = ($tasks | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${'`'}1' })[0]
$progTask = ($tasks | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncActionWithProgress${'`'}1' })[0]
$dict = [Collections.Generic.IDictionary[string, object]]; $getItem = $dict.GetMethod('get_Item')
function Wait-Op($op, $type) { $t = $opTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.GetAwaiter().GetResult() }
function Get-File($p) { Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile]) }
function Get-Info($p) {
  $f = Get-File $p; $disc = ''; $by = ''
  try { # PowerShell takes this dictionary apart if a function returns it, so it is read in place
    $x = $opTask.MakeGenericMethod($dict).Invoke($null, @($f.Properties.RetrievePropertiesAsync([string[]]@('System.Music.PartOfSet', 'System.Music.Artist')))).GetAwaiter().GetResult()
    $disc = [string]$getItem.Invoke($x, @('System.Music.PartOfSet')); $by = @($getItem.Invoke($x, @('System.Music.Artist'))) -join ', '
  } catch { }
  $m = Wait-Op ($f.Properties.GetMusicPropertiesAsync()) ([Windows.Storage.FileProperties.MusicProperties])
  @{ title = [string]$m.Title; artist = $(if ($by) { $by } else { [string]$m.Artist }); album = [string]$m.Album; albumArtist = [string]$m.AlbumArtist; disc = $disc; track = [int]$m.TrackNumber; ms = [int64]$m.Duration.TotalMilliseconds }
}
function Convert-Song($from, $to) {
  $src = Get-File $from
  $dir = Wait-Op ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync([IO.Path]::GetDirectoryName($to))) ([Windows.Storage.StorageFolder])
  $dst = Wait-Op ($dir.CreateFileAsync([IO.Path]::GetFileName($to), [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) ([Windows.Storage.StorageFile])
  $p = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateWma([Windows.Media.MediaProperties.AudioEncodingQuality]::Medium)
  $p.Audio.Subtype = 'WMA8'; $p.Audio.SampleRate = 44100; $p.Audio.ChannelCount = 2; $p.Audio.BitsPerSample = 16; $p.Audio.Bitrate = 128000
  $t = New-Object Windows.Media.Transcoding.MediaTranscoder
  $t.AlwaysReencode = $true
  $r = Wait-Op ($t.PrepareFileTranscodeAsync($src, $dst, $p)) ([Windows.Media.Transcoding.PrepareTranscodeResult])
  if (-not $r.CanTranscode) { throw "Windows cannot convert this file ($($r.FailureReason))" }
  $null = $progTask.MakeGenericMethod([double]).Invoke($null, @($r.TranscodeAsync())).GetAwaiter().GetResult()
  @{ ok = $true }
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line) { continue }
  $q = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  try { $a = if ($q.op -eq 'convert') { Convert-Song $q.path $q.out } else { Get-Info $q.path } }
  catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; $a = @{ error = $e.Message.Trim() } }
  $a.id = $q.id
  [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($a | ConvertTo-Json -Compress))))
}`;
