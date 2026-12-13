# Draws PDF pages as PNG files with Windows' own PDF engine (Windows.Data.Pdf), so no extra program is needed.
# Used by lib/books.js. Paths come in environment variables, never in the command line.
#   SVV_PDF   the PDF file          SVV_OUT    the folder for p-<n>.png (n counts from 1)
#   SVV_FROM / SVV_TO  which pages  SVV_WIDTH  picture width in pixels
# Prints one line of JSON: { "pages": N } or { "error": "..." }
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $m = [System.WindowsRuntimeSystemExtensions].GetMethods()
  $asTaskOf = ($m | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  $asTask = ($m | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
  function Wait-Of($op, $type) { $t = $asTaskOf.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait() | Out-Null; $t.Result }
  $file = Wait-Of ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:SVV_PDF)) ([Windows.Storage.StorageFile])
  $pdf = Wait-Of ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $to = [Math]::Min([int]$env:SVV_TO, [int]$pdf.PageCount)
  for ($i = [int]$env:SVV_FROM; $i -le $to; $i++) {
    $out = Join-Path $env:SVV_OUT "p-$i.png"
    if (Test-Path -LiteralPath $out) { continue }
    $page = $pdf.GetPage($i - 1)
    $opt = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $opt.DestinationWidth = [uint32]$env:SVV_WIDTH
    $mem = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $asTask.Invoke($null, @($page.RenderToStreamAsync($mem, $opt))).Wait() | Out-Null
    $mem.Seek(0)
    $net = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($mem)
    $fs = [System.IO.File]::Create("$out.part"); $net.CopyTo($fs); $fs.Close(); $net.Dispose(); $page.Dispose()
    [System.IO.File]::Move("$out.part", $out)
  }
  Write-Output ('{"pages":' + [int]$pdf.PageCount + '}')
} catch {
  $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
  Write-Output (ConvertTo-Json @{ error = "$($e.Message)".Trim() } -Compress)
}
