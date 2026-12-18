<#
  Replica en uno o varios Fire TV Stick la configuracion ADB del Stick de referencia
  (probado en AFTMA08C15, Fire OS 8.1.8.6, Fully Kiosk 1.61.4).

  Antes, en cada Stick: activar "Depuracion ADB" en Opciones para desarrolladores y
  aceptar en la tele el aviso de autorizacion de este PC (marcar "permitir siempre").

  Uso:
    .\tools\configurar-firetv.ps1 -Ip 192.168.137.183
    .\tools\configurar-firetv.ps1 -Ip 192.168.137.183,192.168.137.184 -Referencia 192.168.137.182
  -Referencia: Stick ya configurado del que copiar el APK de Fully si falta en el destino.

  El icono de microfono: SystemUI lo pinta si una app que no es de sistema tiene un servicio
  en primer plano de tipo microfono (Fully lo tiene), aunque no grabe. La solucion es la lista
  de exencion sysui_mic_disclosure_exempt. Como tambien oculta el aviso si Fully grabase,
  aqui se le deniega el microfono.
#>
param(
  [Parameter(Mandatory = $true)][string[]]$Ip,
  [string]$Referencia
)

$Fully = 'de.ozerov.fully'

function Invoke-Adb([string]$Serie, [string]$Comando) {
  (& adb -s $Serie shell $Comando | Out-String).Trim()
}

function Connect-Stick([string]$Direccion) {
  $serie = "${Direccion}:5555"
  & adb connect $serie | Out-Null
  if ((& adb -s $serie get-state) -ne 'device') { return $null }
  $serie
}

function Wait-Boot([string]$Serie) {
  foreach ($i in 1..48) {
    Start-Sleep -Seconds 5
    & adb connect $Serie | Out-Null
    # 2>$null: mientras reinicia, adb responde "device offline"
    if ((& adb -s $Serie shell getprop sys.boot_completed 2>$null) -eq '1') { Start-Sleep -Seconds 30; return $true }
  }
  $false
}

function Install-Fully([string]$Serie) {
  if (Invoke-Adb $Serie "pm path $Fully") { return $true }
  if (-not $Referencia) { Write-Warning 'Fully no esta instalado. Repite con -Referencia <ip del Stick bueno>.'; return $false }
  $origen = Connect-Stick $Referencia
  if (-not $origen) { Write-Warning "No se puede conectar con la referencia $Referencia."; return $false }
  $apk = Join-Path $env:TEMP 'fully-referencia.apk'
  $ruta = (Invoke-Adb $origen "pm path $Fully") -replace '^package:', ''
  & adb -s $origen pull $ruta $apk | Out-Null
  & adb -s $Serie install -r $apk | Out-Null
  [bool](Invoke-Adb $Serie "pm path $Fully")
}

$resumen = foreach ($direccion in $Ip) {
  Write-Host "`n=== $direccion ===" -ForegroundColor Cyan
  $s = Connect-Stick $direccion
  if (-not $s) {
    Write-Warning 'Sin conexion o sin autorizar (mira la tele).'
    [pscustomobject]@{ IP = $direccion; Resultado = 'SIN CONEXION' }; continue
  }
  if (-not (Install-Fully $s)) { [pscustomobject]@{ IP = $direccion; Resultado = 'SIN FULLY' }; continue }

  Write-Host 'Desactivando el asistente de voz (vizzini)...'
  Invoke-Adb $s 'pm disable-user --user 0 com.amazon.vizzini' | Out-Host

  Write-Host 'Permisos de Fully...'
  Invoke-Adb $s "pm revoke $Fully android.permission.RECORD_AUDIO" | Out-Host
  Invoke-Adb $s "appops set --uid $Fully RECORD_AUDIO ignore" | Out-Host
  Invoke-Adb $s "appops set $Fully RECORD_AUDIO ignore" | Out-Host
  foreach ($p in 'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'CAMERA', 'READ_EXTERNAL_STORAGE') {
    Invoke-Adb $s "pm grant $Fully android.permission.$p" | Out-Host
  }
  foreach ($op in 'SYSTEM_ALERT_WINDOW', 'WRITE_SETTINGS', 'REQUEST_INSTALL_PACKAGES') {
    Invoke-Adb $s "appops set $Fully $op allow" | Out-Host
  }
  Invoke-Adb $s "dumpsys deviceidle whitelist +$Fully" | Out-Host

  Write-Host 'Ajustes del sistema...'
  Invoke-Adb $s 'settings put system screen_off_timeout 2147483647' | Out-Host

  # Exencion del indicador de microfono (se conserva lo que ya hubiera en la lista)
  $actual = Invoke-Adb $s 'settings get global sysui_mic_disclosure_exempt'
  $lista = @($actual -split ',' | Where-Object { $_ -and $_ -ne 'null' })
  if ($lista -notcontains $Fully) { $lista += $Fully }
  Invoke-Adb $s "settings put global sysui_mic_disclosure_exempt $($lista -join ',')" | Out-Host

  Write-Host 'Reiniciando (SystemUI solo lee la exencion al arrancar)...'
  & adb -s $s reboot
  if (-not (Wait-Boot $s)) { [pscustomobject]@{ IP = $direccion; Resultado = 'NO VUELVE TRAS REINICIAR' }; continue }

  # Volumen multimedia (stream 3) al maximo, despues del reinicio.
  # Por HDMI Fire OS usa volumen fijo (ya sale al 100 %): el volumen audible se ajusta en la tele.
  Invoke-Adb $s 'cmd media_session volume --stream 3 --set 15' | Out-Host

  Invoke-Adb $s "am start -n $Fully/.MainActivity" | Out-Null
  Start-Sleep -Seconds 20

  $ventanas = Invoke-Adb $s 'dumpsys window windows'
  $resultado =
    if ($ventanas -notmatch 'FullyActivity') { 'REVISAR: Fully no esta en pantalla' }
    elseif ($ventanas -match 'MicrophoneCaptureIndicator') { 'REVISAR: sigue el icono de microfono' }
    else { 'OK' }
  [pscustomobject]@{ IP = $direccion; Resultado = $resultado }
}

Write-Host ''
$resumen | Format-Table -AutoSize
Write-Host 'Pendiente a mano en cada Stick (ADB no puede escribir los ajustes internos de Fully):'
Write-Host '  - URL de inicio con su id (?id=tvNN), arranque al encender y licencia PLUS.'
