# Prueba manual de la semana 11 (ADR 0020): cuadrillas con sus propios días de descanso (regla 16),
# reporte en PDF y contadores de intentos guardados en la base.
# PowerShell 5.1 o 7, en Windows.
#
# Antes, en otra terminal, en la carpeta tempora-api:
#   docker compose up -d
#   npm install                 <- la semana trae pdfkit
#   npm run db:generate
#   npm run db:migrate          <- aplica la migración nueva (cuadrillas_y_contadores)
#   npx tsx scripts/migrate-auth.ts   <- crea la tabla de límites de Better Auth en la base
#   npm run start:dev           <- deja esta terminal abierta: ahí salen los correos y SMS de desarrollo
#
# Luego, en esta terminal y en la misma carpeta:
#   powershell -ExecutionPolicy Bypass -File .\scripts\prueba-cuadrillas.ps1
#
# Personas: el administrador (hace también de líder) y un trabajador por teléfono. Usa un número distinto
# de los de las otras pruebas.

param(
  [string]$Email = 'admin@tempora.test',
  [string]$Password = 'contrasena-larga-123',
  [string]$Phone = '+523312345692',
  [string]$PrivacyVersion = '2026-11-borrador',   # el PRIVACY_NOTICE_VERSION de tu .env
  [double]$SiteLat = 20.676667,
  [double]$SiteLng = -103.347222
)

$ErrorActionPreference = 'Stop'
$B = 'http://localhost:3000'
$H = @{ Origin = 'http://localhost:5175' }   # sin Origin de confianza, las escrituras con cookie dan 403

function Call($method, $path, $session, $body) {
  $p = @{ Method = $method; Uri = "$B$path"; Headers = $H; WebSession = $session }
  if ($null -ne $body) {
    $p.ContentType = 'application/json; charset=utf-8'
    $p.Body = ($body | ConvertTo-Json -Depth 8 -Compress)
  }
  try { Invoke-RestMethod @p }
  catch {
    Write-Host "  $method $path -> $($_.ErrorDetails.Message)" -ForegroundColor Red
    throw
  }
}
function TryCall($method, $path, $session, $body) {
  try { Call $method $path $session $body } catch { Write-Host '  (error esperado, el script sigue)' -ForegroundColor Yellow }
}
# Solo el código HTTP, sin imprimir el error (para contar intentos).
function StatusOf($method, $path, $session, $body) {
  $p = @{
    Method = $method; Uri = "$B$path"; Headers = $H; WebSession = $session
    ContentType = 'application/json; charset=utf-8'; Body = ($body | ConvertTo-Json -Depth 8 -Compress)
  }
  try { Invoke-RestMethod @p | Out-Null; 200 } catch { [int]$_.Exception.Response.StatusCode }
}
function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Show($obj) { $obj | ConvertTo-Json -Depth 8 }

# Hora actual en CDMX (Windows usa el id "Central Standard Time (Mexico)"; PowerShell 7 acepta el IANA).
function MexicoNow {
  foreach ($id in @('Central Standard Time (Mexico)', 'America/Mexico_City')) {
    try { return [System.TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, $id) } catch { }
  }
  throw 'No encontré la zona horaria de CDMX'
}
function Crews {
  $l = Call Get "$S/crews" $admin
  Write-Host "Descansos de la sede: $($l.siteRestDays -join ', ')"
  $l.items | Select-Object @{ n = 'cuadrilla'; e = { $_.crew.name } }, @{ n = 'descansa'; e = { $_.crew.restDays -join ', ' } },
    @{ n = 'gente'; e = { ($_.members | ForEach-Object { $_.phoneNumber }) -join ', ' } } | Format-Table -AutoSize
  Write-Host "Sin cuadrilla: $(($l.withoutCrew | ForEach-Object { if ($_.phoneNumber) { $_.phoneNumber } else { $_.name } }) -join ', ')"
}
function Panel {
  $panel = Call Get "$S/attendance/day" $admin
  Write-Host "Esperados: $($panel.summary.expected)  Faltan: $($panel.summary.missing)  Descansan: $($panel.summary.dayOff)"
  $panel.entries | Select-Object @{ n = 'persona'; e = { $_.person.phoneNumber } }, status | Format-Table -AutoSize
}

$admin = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$worker = New-Object Microsoft.PowerShell.Commands.WebRequestSession

Step '1. Administrador (si ya existe de las otras pruebas, el registro falla y se sigue)'
TryCall Post '/api/auth/sign-up/email' $admin @{ email = $Email; password = $Password; name = 'Admin' } | Out-Null
Write-Host 'Si es nuevo: abre el enlace "[correo de desarrollo] Verificación..." de la consola de la API.'
Read-Host 'Enter para seguir' | Out-Null
npm run bootstrap:admin -- $Email
$signIn = Call Post '/api/auth/sign-in/email' $admin @{ email = $Email; password = $Password }
$adminId = [string]$signIn.user.id

Step '2. Compañía y sede nuevas (la sede descansa en domingo); el administrador es de SU compañía'
$suffix = Get-Random -Maximum 99999
$company = Call Post '/api/auth/axeda/company/create' $admin @{ slug = "acme-$suffix"; name = 'Acme Industrial' }
$site = Call Post '/api/auth/axeda/site/create' $admin @{ companyId = $company.id; slug = 'gdl'; name = 'Guadalajara' }
$roles = (Call Get '/api/auth/axeda/role/list?limit=100' $admin).items
$role = @{}; foreach ($r in $roles) { $role[$r.key] = $r.id }
Call Post '/api/auth/axeda/assignment/create' $admin @{
  userId = $adminId; roleId = $role['company-admin']; scope = @{ type = 'company'; id = $company.id }
} | Out-Null
$S = "/sites/$($site.id)"
Call Put $S $admin @{
  latitude = $SiteLat; longitude = $SiteLng; radiusM = 300
  shiftStart = '08:00'; shiftEnd = '17:00'; lateToleranceMin = 10; restDays = @(0)
} | Out-Null
Write-Host "Compañía $($company.id)  Sede $($site.id)"

Step '3. Invitar al trabajador por teléfono, que entre y acepte el aviso de privacidad'
Call Post '/api/auth/axeda/invitation/create' $admin @{
  phoneNumber = $Phone; scope = @{ type = 'site'; id = $site.id }; roleIds = @($role['worker'])
} | Out-Null
$token = Read-Host 'Pega el token de la invitación (lo que va después de token= en el SMS de la consola)'
Call Post '/api/auth/phone-number/send-otp' $worker @{ phoneNumber = $Phone } | Out-Null
$otp = Read-Host 'Pega el código de 6 dígitos del SMS de desarrollo'
Call Post '/api/auth/phone-number/verify' $worker @{ phoneNumber = $Phone; code = $otp } | Out-Null
Call Post '/api/auth/axeda/invitation/accept' $worker @{ token = $token } | Out-Null
Call Post "$S/privacy-notice/accept" $worker @{ version = $PrivacyVersion } | Out-Null
$workerId = [string](Call Get '/api/auth/get-session' $worker).user.id

$mx = MexicoNow
$today = $mx.ToString('yyyy-MM-dd')
$dow = [int]$mx.DayOfWeek   # 0 = domingo ... 6 = sábado
$names = @('domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado')

Step '4. Panel de hoy sin cuadrillas: el trabajador aparece como "missing" (si hoy no es domingo)'
Panel

Step "5. Cuadrilla 'Turno B' que descansa hoy ($($names[$dow])); el nombre se repite -> 409"
$crew = Call Post "$S/crews" $admin @{ name = 'Turno B'; restDays = @($dow) }
Show $crew
TryCall Post "$S/crews" $admin @{ name = 'Turno B'; restDays = @(1) }

Step '6. El trabajador entra a la cuadrilla; nadie se mete a sí mismo (403)'
Show (Call Put "$S/crews/$($crew.id)/members/$workerId" $admin $null)
TryCall Put "$S/crews/$($crew.id)/members/$adminId" $admin $null
Crews

Step '7. Panel de hoy: el trabajador "day-off" (descansa con su cuadrilla), ya no cuenta como falta'
Panel

Step '8. Su calendario del mes: hoy sale como día de descanso'
$cal = Call Get "$S/attendance/users/$workerId/calendar" $admin
$cal.days | Where-Object { $_.date -eq $today } | Format-List

Step "9. La cuadrilla cambia: ahora descansa $($names[($dow + 1) % 7]); una cuadrilla con gente no se borra (409)"
Show (Call Put "$S/crews/$($crew.id)" $admin @{ name = 'Turno B'; restDays = @(($dow + 1) % 7) })
TryCall Delete "$S/crews/$($crew.id)" $admin $null
Panel

Step '10. Sale de la cuadrilla (vuelve a los descansos de la sede) y la cuadrilla vacía se borra'
Call Delete "$S/crews/$($crew.id)/members/$workerId" $admin $null | Out-Null
Call Delete "$S/crews/$($crew.id)" $admin $null | Out-Null
Crews

Step '11. Reporte PDF de hoy: resumen y una hoja por persona con renglones para firmar'
$file = Join-Path (Get-Location) "tempora-asistencia-$today.pdf"
Invoke-WebRequest -Uri "$B$S/attendance/export/pdf?from=$today&to=$today" -WebSession $admin -Headers $H -OutFile $file
Write-Host "Guardado en $file (ábrelo)" -ForegroundColor Green
$file2 = Join-Path (Get-Location) "tempora-compania-$today.pdf"
Invoke-WebRequest -Uri "$B/companies/$($company.id)/attendance/export/pdf?from=$today&to=$today" -WebSession $admin -Headers $H -OutFile $file2
Write-Host "Y el de toda la compañía en $file2" -ForegroundColor Green

Step '12. Contador de intentos en la base: 10 códigos equivocados pasan, el 11 da 429'
$codes = @()
foreach ($i in 1..11) {
  $codes += StatusOf Post "$S/attendance/check-in" $worker @{
    code = [string](200000 + $i); location = @{ latitude = $SiteLat; longitude = $SiteLng; accuracyM = 15 }
  }
}
Write-Host "Respuestas: $($codes -join ', ')"
Write-Host 'Reinicia la API (Ctrl+C y npm run start:dev) y vuelve a intentar: sigue en 429 durante el minuto,'
Write-Host 'porque el contador vive en la tabla app.attempt_counter y no en la memoria del proceso.'
Read-Host 'Enter cuando la API esté arriba otra vez' | Out-Null
Write-Host "Intento 12: $(StatusOf Post "$S/attendance/check-in" $worker @{ code = '200012'; location = @{ latitude = $SiteLat; longitude = $SiteLng; accuracyM = 15 } })"

Step '13. Auditoría de la compañía'
Call Get "/companies/$($company.id)/audit?limit=25" $admin |
  Select-Object occurredAt, action, targetType, reason | Format-Table -AutoSize
