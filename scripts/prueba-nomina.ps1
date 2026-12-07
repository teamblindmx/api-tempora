# Prueba manual de la semana 9 (ADR 0018): horas extra dobles y triples por semana de nómina, aviso
# al líder cuando alguien se acerca o llega al tope de dobles, y comisiones (regla 11).
# PowerShell 5.1 o 7, en Windows.
#
# Antes, en otra terminal, en la carpeta tempora-api:
#   docker compose up -d
#   npm run db:generate
#   npm run db:migrate          <- aplica la migración nueva (horas_extra_dobles_y_comisiones)
#   npm run start:dev           <- deja esta terminal abierta: ahí salen los correos y SMS de desarrollo
#
# Luego, en esta terminal y en la misma carpeta:
#   powershell -ExecutionPolicy Bypass -File .\scripts\prueba-nomina.ps1
#
# Para no esperar días, el líder registra a mano (con hora) las jornadas de los últimos 4 días, con
# horas extra, y la semana de nómina de la compañía se mueve para que esos 4 días caigan en la misma
# semana. Al final regresa a lunes. El administrador hace también de líder.

param(
  [string]$Email = 'admin@tempora.test',
  [string]$Password = 'contrasena-larga-123',
  [string]$Phone = '+523312345680',
  [string]$PrivacyVersion = '2026-11-borrador',   # el PRIVACY_NOTICE_VERSION de tu .env
  [double]$SiteLat = 20.676667,
  [double]$SiteLng = -103.347222
)

$ErrorActionPreference = 'Stop'
$B = 'http://localhost:3000'
$H = @{ Origin = 'http://localhost:5173' }   # sin Origin de confianza, las escrituras con cookie dan 403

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
function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Show($obj) { $obj | ConvertTo-Json -Depth 8 }

# Hora actual en CDMX (Windows usa el id "Central Standard Time (Mexico)"; PowerShell 7 acepta el IANA).
function MexicoNow {
  foreach ($id in @('Central Standard Time (Mexico)', 'America/Mexico_City')) {
    try { return [System.TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, $id) } catch { }
  }
  throw 'No encontré la zona horaria de CDMX'
}
# Un instante en UTC, minutos desde ahora, como lo pide la API ("2026-12-08T14:05:00Z").
function UtcIso([double]$minutesFromNow) {
  [DateTime]::UtcNow.AddMinutes($minutesFromNow).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
}
function Week($w) {
  Write-Host "Semana $($w.weekStart) a $($w.weekEnd) (inicio: $($w.payrollWeekStart))"
  foreach ($p in $w.items) {
    Write-Host "  $($p.person.phoneNumber): dobles $($p.totals.doubleMinutes) min, triples $($p.totals.tripleMinutes) min, le quedan $($p.doubleRemainingMinutes) min dobles -> $($p.limit)"
    $p.days | Select-Object date, extraMinutes, authorizedMinutes, doubleMinutes, tripleMinutes | Format-Table -AutoSize
  }
}
function OvertimeNotices {
  (Call Get "$S/notices?status=all" $admin).items | Where-Object { $_.kind -eq 'overtime-limit' } |
    Select-Object kind, workDate, @{ n = 'nivel'; e = { $_.detail -join ', ' } }, readAt | Format-Table -AutoSize
}
# Jornada registrada por el líder: 08:00 a 17:00 más $extraMin minutos, hora de CDMX (UTC-6).
function ManualDay([string]$date, [int]$extraMin) {
  $out = [DateTimeOffset]::Parse("$($date)T17:00:00-06:00", [Globalization.CultureInfo]::InvariantCulture).AddMinutes($extraMin)
  Call Post "$S/attendance/manual/check-in" $admin @{
    userId = $workerId; comment = 'Prueba de horas extra'; at = "$($date)T08:00:00-06:00"
  } | Out-Null
  Call Post "$S/attendance/manual/check-out" $admin @{
    userId = $workerId; workDate = $date; comment = 'Prueba de horas extra'
    at = $out.ToString("yyyy-MM-dd'T'HH:mm:sszzz", [Globalization.CultureInfo]::InvariantCulture)
  } | Out-Null
  Write-Host "  $date con $extraMin min extra"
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

Step '2. Compañía y sede nuevas; el administrador queda como administrador de SU compañía'
$suffix = Get-Random -Maximum 99999
$company = Call Post '/api/auth/axeda/company/create' $admin @{ slug = "acme-$suffix"; name = 'Acme Industrial' }
$site = Call Post '/api/auth/axeda/site/create' $admin @{ companyId = $company.id; slug = 'gdl'; name = 'Guadalajara' }
$roles = (Call Get '/api/auth/axeda/role/list?limit=100' $admin).items
$role = @{}; foreach ($r in $roles) { $role[$r.key] = $r.id }
Call Post '/api/auth/axeda/assignment/create' $admin @{
  userId = $adminId; roleId = $role['company-admin']; scope = @{ type = 'company'; id = $company.id }
} | Out-Null
$S = "/sites/$($site.id)"
Write-Host "Compañía $($company.id)  Sede $($site.id)"

Step '3. Horario de la sede: 08:00 a 17:00, radio de 300 m'
Call Put $S $admin @{
  latitude = $SiteLat; longitude = $SiteLng; radiusM = 300
  shiftStart = '08:00'; shiftEnd = '17:00'; lateToleranceMin = 10; restDays = @(0)
} | Out-Null

Step '4. Invitar al trabajador por teléfono, que entre y acepte el aviso de privacidad'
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
$day = @{}; foreach ($i in 1..4) { $day[$i] = $mx.Date.AddDays(-$i).ToString('yyyy-MM-dd') }
$today = $mx.ToString('yyyy-MM-dd')

Step '5. Ajustes de la compañía: la semana de nómina empieza hace 4 días (solo para la prueba)'
Call Get "/companies/$($company.id)/settings" $admin | Format-List
$startDay = [int]$mx.Date.AddDays(-4).DayOfWeek
Show (Call Put "/companies/$($company.id)/settings" $admin @{ payrollWeekStart = $startDay })

Step '6. El líder registra 3 días con 2, 3 y 3 horas extra: 8 horas dobles -> aviso "near"'
ManualDay $day[4] 120
ManualDay $day[3] 180
ManualDay $day[2] 180
Week (Call Get "$S/overtime/week?date=$($day[2])" $admin)
OvertimeNotices

Step '7. Un día más con 2 horas: 1 doble y 1 triple -> el mismo aviso sube a "reached"'
ManualDay $day[1] 120
Week (Call Get "$S/overtime/week?date=$($day[1])" $admin)
OvertimeNotices

Step '8. El trabajador no ve la semana de los demás (403)'
TryCall Get "$S/overtime/week" $worker $null

Step '9. Comisión de hoy desde las 08:00, sin hora de fin: el panel lo muestra "en comisión", no como falta'
$c = Call Post "$S/commissions" $admin @{
  userId = $workerId; startsAt = "$($today)T08:00:00-06:00"; reason = 'Entrega de material con el cliente'
}
Show $c
$panel = Call Get "$S/attendance/day" $admin
Write-Host "En comisión: $($panel.summary.commission)  Faltan: $($panel.summary.missing)"
$panel.entries | Select-Object @{ n = 'persona'; e = { $_.person.phoneNumber } }, status, late | Format-Table -AutoSize

Step '10. Su calendario: hoy es "commission" (cuenta como trabajado)'
$cal = Call Get "$S/attendance/users/$workerId/calendar" $admin
$cal.days | Where-Object { $_.date -eq $today } | Select-Object date, status | Format-Table -AutoSize
Write-Host "Días en comisión sin jornada: $($cal.totals.commissionDays)"

Step '11. Otra comisión el mismo día es 409; se cancela con motivo y ya se puede marcar otra'
TryCall Post "$S/commissions" $admin @{ userId = $workerId; startsAt = "$($today)T09:00:00-06:00"; reason = 'Otra comisión' }
Show (Call Post "$S/commissions/$($c.id)/cancel" $admin @{ reason = 'Se marcó por error' })
Show (Call Post "$S/commissions" $admin @{
  userId = $workerId; startsAt = "$($today)T08:00:00-06:00"; reason = 'Capacitación en la oficina central'
})
(Call Get "$S/commissions" $admin).items |
  Select-Object @{ n = 'motivo'; e = { $_.commission.reason } }, @{ n = 'cancelada'; e = { $_.commission.cancelledAt } } | Format-Table -AutoSize

Step '12. Nadie se marca en comisión a sí mismo (403)'
TryCall Post "$S/commissions" $admin @{ userId = $adminId; startsAt = "$($today)T08:00:00-06:00"; reason = 'Yo mismo de comisión' }

Step '13. Excel de los 5 días: columnas de dobles y triples y la hoja "Comisiones"'
$file = Join-Path (Get-Location) "tempora-nomina-$today.xlsx"
Invoke-WebRequest -Uri "$B$S/attendance/export?from=$($day[4])&to=$today" -WebSession $admin -Headers $H -OutFile $file
Write-Host "Guardado en $file" -ForegroundColor Green

Step '14. La semana de nómina vuelve a lunes'
Show (Call Put "/companies/$($company.id)/settings" $admin @{ payrollWeekStart = 1 })

Step '15. Auditoría de la compañía'
Call Get "/companies/$($company.id)/audit?limit=25" $admin |
  Select-Object occurredAt, action, targetType, reason | Format-Table -AutoSize
