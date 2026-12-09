# Prueba manual de la semana 10 (ADR 0019): disputa de justificaciones con Recursos Humanos (regla 12),
# encargado con sus reglas y cambio de sede con historial y aviso (regla 14).
# PowerShell 5.1 o 7, en Windows.
#
# Antes, en otra terminal, en la carpeta tempora-api:
#   docker compose up -d
#   npm run db:generate
#   npm run db:migrate          <- aplica la migración nueva (disputas_cambio_de_sede_y_encargado)
#   npm run start:dev           <- deja esta terminal abierta: ahí salen los correos y SMS de desarrollo
#
# Luego, en esta terminal y en la misma carpeta:
#   powershell -ExecutionPolicy Bypass -File .\scripts\prueba-disputas.ps1
#
# Personas: el administrador (hace también de líder), un trabajador y alguien de Recursos Humanos, los
# dos últimos por teléfono. Usa dos números distintos de los de las otras pruebas.

param(
  [string]$Email = 'admin@tempora.test',
  [string]$Password = 'contrasena-larga-123',
  [string]$Phone = '+523312345690',
  [string]$PhoneRh = '+523312345691',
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
function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Show($obj) { $obj | ConvertTo-Json -Depth 8 }

# Hora actual en CDMX (Windows usa el id "Central Standard Time (Mexico)"; PowerShell 7 acepta el IANA).
function MexicoNow {
  foreach ($id in @('Central Standard Time (Mexico)', 'America/Mexico_City')) {
    try { return [System.TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, $id) } catch { }
  }
  throw 'No encontré la zona horaria de CDMX'
}
# Entra por teléfono con una invitación: pide el token del SMS y el código.
function PhoneUser($session, [string]$phone, [string]$who) {
  $token = Read-Host "Pega el token de la invitación de $who (lo que va después de token= en el SMS de la consola)"
  Call Post '/api/auth/phone-number/send-otp' $session @{ phoneNumber = $phone } | Out-Null
  $otp = Read-Host "Pega el código de 6 dígitos del SMS de desarrollo de $who"
  Call Post '/api/auth/phone-number/verify' $session @{ phoneNumber = $phone; code = $otp } | Out-Null
  Call Post '/api/auth/axeda/invitation/accept' $session @{ token = $token } | Out-Null
  [string](Call Get '/api/auth/get-session' $session).user.id
}
function Justification($j) {
  $j | Select-Object kind, workDate, status, author, disputable, resolutionComment, disputeComment, arbitrationComment |
    Format-List
}
function Notices($siteId, [string]$kind) {
  (Call Get "/sites/$siteId/notices?status=all" $admin).items | Where-Object { $_.kind -eq $kind } |
    Select-Object kind, workDate, @{ n = 'detalle'; e = { $_.detail -join ', ' } }, readAt | Format-Table -AutoSize
}

$admin = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$worker = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$rh = New-Object Microsoft.PowerShell.Commands.WebRequestSession

Step '1. Administrador (si ya existe de las otras pruebas, el registro falla y se sigue)'
TryCall Post '/api/auth/sign-up/email' $admin @{ email = $Email; password = $Password; name = 'Admin' } | Out-Null
Write-Host 'Si es nuevo: abre el enlace "[correo de desarrollo] Verificación..." de la consola de la API.'
Read-Host 'Enter para seguir' | Out-Null
npm run bootstrap:admin -- $Email
$signIn = Call Post '/api/auth/sign-in/email' $admin @{ email = $Email; password = $Password }
$adminId = [string]$signIn.user.id

Step '2. Compañía nueva con dos sedes (Guadalajara y Monterrey); el administrador es de SU compañía'
$suffix = Get-Random -Maximum 99999
$company = Call Post '/api/auth/axeda/company/create' $admin @{ slug = "acme-$suffix"; name = 'Acme Industrial' }
$gdl = Call Post '/api/auth/axeda/site/create' $admin @{ companyId = $company.id; slug = 'gdl'; name = 'Guadalajara' }
$mty = Call Post '/api/auth/axeda/site/create' $admin @{ companyId = $company.id; slug = 'mty'; name = 'Monterrey' }
$roles = (Call Get '/api/auth/axeda/role/list?limit=100' $admin).items
$role = @{}; foreach ($r in $roles) { $role[$r.key] = $r.id }
Call Post '/api/auth/axeda/assignment/create' $admin @{
  userId = $adminId; roleId = $role['company-admin']; scope = @{ type = 'company'; id = $company.id }
} | Out-Null
foreach ($s in @($gdl, $mty)) {
  Call Put "/sites/$($s.id)" $admin @{
    latitude = $SiteLat; longitude = $SiteLng; radiusM = 300
    shiftStart = '08:00'; shiftEnd = '17:00'; lateToleranceMin = 10; restDays = @(0)
  } | Out-Null
}
$S = "/sites/$($gdl.id)"
Write-Host "Compañía $($company.id)  Guadalajara $($gdl.id)  Monterrey $($mty.id)"

Step '3. Invitar al trabajador (Guadalajara) y a Recursos Humanos (toda la compañía), por teléfono'
Call Post '/api/auth/axeda/invitation/create' $admin @{
  phoneNumber = $Phone; scope = @{ type = 'site'; id = $gdl.id }; roleIds = @($role['worker'])
} | Out-Null
Call Post '/api/auth/axeda/invitation/create' $admin @{
  phoneNumber = $PhoneRh; scope = @{ type = 'company'; id = $company.id }; roleIds = @($role['hr'])
} | Out-Null
$workerId = PhoneUser $worker $Phone 'el trabajador'
Call Post "$S/privacy-notice/accept" $worker @{ version = $PrivacyVersion } | Out-Null
$rhId = PhoneUser $rh $PhoneRh 'Recursos Humanos'
Write-Host "Trabajador $workerId  RH $rhId"

# Los dos últimos días hábiles antes de hoy (la sede descansa en domingo).
$mx = MexicoNow
$days = @(); $d = $mx.Date
while ($days.Count -lt 2) { $d = $d.AddDays(-1); if ($d.DayOfWeek -ne 'Sunday') { $days += $d.ToString('yyyy-MM-dd') } }

Step "4. El trabajador justifica su falta del $($days[0]) y el líder la rechaza con comentario"
$j = Call Post "$S/justifications" $worker @{ workDate = $days[0]; kind = 'absence'; reason = 'Cita en el IMSS' }
$j = Call Post "$S/justifications/$($j.id)/reject" $admin @{ comment = 'No trajo comprobante' }
Justification $j

Step '5. El trabajador no está de acuerdo: la lleva a Recursos Humanos; el líder recibe aviso'
$j = Call Post "$S/justifications/$($j.id)/dispute" $worker @{ comment = 'Sí llevé el comprobante, lo tiene RH' }
Justification $j
Notices $gdl.id 'justification-dispute'

Step '6. El líder resolvió, así que no decide la disputa (403). RH ve su bandeja y decide; es final'
TryCall Post "$S/justifications/$($j.id)/arbitrate" $admin @{ decision = 'approved'; comment = 'Me equivoqué' }
(Call Get "/companies/$($company.id)/justifications/disputed" $rh).items |
  Select-Object siteName, @{ n = 'persona'; e = { $_.person.phoneNumber } }, workDate, disputeComment | Format-Table -AutoSize
$j = Call Post "$S/justifications/$($j.id)/arbitrate" $rh @{ decision = 'approved'; comment = 'El comprobante está en el expediente' }
Justification $j
TryCall Post "$S/justifications/$($j.id)/dispute" $worker @{ comment = 'Ya la ganamos, otra vez' }

Step "7. El líder justifica por el trabajador su falta del $($days[1]); el trabajador la confirma"
$k = Call Post "$S/justifications/for-worker" $admin @{
  userId = $workerId; workDate = $days[1]; kind = 'absence'; reason = 'Lo mandé a la otra bodega'
}
Justification $k
Write-Host 'El líder no aprueba lo que él mismo escribió (403):'
TryCall Post "$S/justifications/$($k.id)/approve" $admin @{ comment = 'Aprobada' }
Justification (Call Post "$S/justifications/$($k.id)/confirm" $worker @{})

Step '8. Encargado: el líder designa al trabajador; sin hora de fin vence al terminar el día'
$a = Call Post "$S/acting-leaders" $admin @{ userId = $workerId; reason = 'Voy a junta en la oficina central' }
$a | Select-Object userId, until, active, reason | Format-List
Write-Host 'Uno a la vez por sede (409):'
TryCall Post "$S/acting-leaders" $admin @{ userId = $workerId; reason = 'Otra designación' }
Write-Host 'Por las rutas de Axeda ya no se otorga el encargado (403 TEMPORA_ACTING_LEADER_ROUTE):'
TryCall Post '/api/auth/axeda/assignment/create' $admin @{
  userId = $workerId; roleId = $role['acting-leader']; scope = @{ type = 'site'; id = $gdl.id }
}
Write-Host 'Con el rol prestado, el trabajador ya genera el código del día:'
Call Post "$S/daily-code" $worker @{ ttlMinutes = 30 } | Select-Object code, expiresAt | Format-List
Notices $gdl.id 'acting-leader'

Step '9. Se revoca antes de tiempo, con motivo'
Call Post "$S/acting-leaders/$($a.id)/revoke" $admin @{ reason = 'Ya regresé de la junta' } |
  Select-Object active, revokedAt, revokeReason | Format-List
(Call Get "$S/acting-leaders" $admin).items |
  Select-Object @{ n = 'persona'; e = { $_.person.phoneNumber } }, @{ n = 'hasta'; e = { $_.actingLeader.until } },
  @{ n = 'vigente'; e = { $_.actingLeader.active } } | Format-Table -AutoSize

Step '10. Cambio de sede: el trabajador pasa de Guadalajara a Monterrey'
$t = Call Post "$S/employees/$workerId/transfer" $admin @{ toSiteId = $mty.id; reason = 'Se abre turno en Monterrey' }
Show $t
Write-Host 'Historial de Guadalajara:'
(Call Get "$S/transfers" $admin).items | Select-Object fromSiteName, toSiteName, roleKeys, reason, movedAt | Format-Table -AutoSize
Write-Host 'Aviso en Guadalajara (sale) y en Monterrey (llega):'
Notices $gdl.id 'site-change'
Notices $mty.id 'site-change'
Write-Host 'Ya no está en Guadalajara: moverlo otra vez desde ahí es 422:'
TryCall Post "$S/employees/$workerId/transfer" $admin @{ toSiteId = $mty.id; reason = 'Otra vez a Monterrey' }
Write-Host 'En Monterrey ya puede aceptar el aviso de privacidad y marcar:'
Show (Call Get "/sites/$($mty.id)/privacy-notice" $worker)

Step '11. Auditoría de la compañía'
Call Get "/companies/$($company.id)/audit?limit=25" $admin |
  Select-Object occurredAt, action, targetType, reason | Format-Table -AutoSize
