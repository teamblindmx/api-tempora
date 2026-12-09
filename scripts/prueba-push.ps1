# Prueba manual de la semana 12 (ADR 0021): notificaciones push de los avisos y el código de acceso
# con "mándamelo por SMS".
# PowerShell 5.1 o 7, en Windows.
#
# Antes, en otra terminal, en la carpeta tempora-api:
#   docker compose up -d
#   npm install                 <- la semana trae web-push
#   npm run db:generate
#   npm run db:migrate          <- aplica la migración nueva (push_y_whatsapp)
#   npm run start:dev           <- deja esta terminal abierta: ahí salen los SMS y los push de desarrollo
#
# Con PUSH_PROVIDER=console (el de omisión) la API no manda nada a un teléfono: imprime en esa terminal
# "[push de desarrollo] ..." con lo que diría la notificación. La suscripción de esta prueba es falsa
# (no hay navegador); la de verdad la crea la PWA con su service worker.
#
# Luego, en esta terminal y en la misma carpeta:
#   powershell -ExecutionPolicy Bypass -File .\scripts\prueba-push.ps1
#
# Personas: el administrador (también líder de la sede) y un trabajador por teléfono. Usa un número
# distinto de los de las otras pruebas.

param(
  [string]$Email = 'admin@tempora.test',
  [string]$Password = 'contrasena-larga-123',
  [string]$Phone = '+523312345693',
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
function Look($text) { Read-Host "Revisa la terminal de la API: $text. Enter para seguir" | Out-Null }

# Hora actual en CDMX (Windows usa el id "Central Standard Time (Mexico)"; PowerShell 7 acepta el IANA).
function MexicoNow {
  foreach ($id in @('Central Standard Time (Mexico)', 'America/Mexico_City')) {
    try { return [System.TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, $id) } catch { }
  }
  throw 'No encontré la zona horaria de CDMX'
}
# Bytes al azar en base64url, como las llaves de una suscripción del navegador.
function B64Url([byte[]]$bytes) { [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
function RandomBytes([int]$n) { $b = New-Object byte[] $n; (New-Object Random).NextBytes($b); $b }
function FakeSubscription([string]$name) {
  $p256dh = RandomBytes 65; $p256dh[0] = 4   # llave pública P-256 sin comprimir
  @{
    endpoint = "https://fcm.googleapis.com/fcm/send/prueba-tempora-$name"
    keys = @{ p256dh = (B64Url $p256dh); auth = (B64Url (RandomBytes 16)) }
  }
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

Step '2. Compañía y sede nuevas; el administrador es de SU compañía y además líder de la sede'
$suffix = Get-Random -Maximum 99999
$company = Call Post '/api/auth/axeda/company/create' $admin @{ slug = "acme-$suffix"; name = 'Acme Industrial' }
$site = Call Post '/api/auth/axeda/site/create' $admin @{ companyId = $company.id; slug = 'gdl'; name = 'Guadalajara' }
$roles = (Call Get '/api/auth/axeda/role/list?limit=100' $admin).items
$role = @{}; foreach ($r in $roles) { $role[$r.key] = $r.id }
Call Post '/api/auth/axeda/assignment/create' $admin @{
  userId = $adminId; roleId = $role['company-admin']; scope = @{ type = 'company'; id = $company.id }
} | Out-Null
# Los push de cada aviso van a quien está asignado EN la sede (líder o encargado), no a los
# administradores de toda la compañía (ADR 0021).
Call Post '/api/auth/axeda/assignment/create' $admin @{
  userId = $adminId; roleId = $role['leader']; scope = @{ type = 'site'; id = $site.id }
} | Out-Null
$S = "/sites/$($site.id)"
Call Put $S $admin @{
  latitude = $SiteLat; longitude = $SiteLng; radiusM = 300
  shiftStart = '08:00'; shiftEnd = '17:00'; lateToleranceMin = 10; restDays = @(0)
} | Out-Null
Write-Host "Compañía $($company.id)  Sede $($site.id)"

Step '3. Invitar al trabajador por teléfono (la invitación va primero por SMS)'
Call Post '/api/auth/axeda/invitation/create' $admin @{
  phoneNumber = $Phone; scope = @{ type = 'site'; id = $site.id }; roleIds = @($role['worker'])
} | Out-Null
$token = Read-Host 'Pega el token de la invitación (lo que va después de token= en el SMS de la consola)'

Step '4. El código de acceso: primero el normal (WhatsApp si está encendido) y luego "mándamelo por SMS"'
Call Post '/api/auth/phone-number/send-otp' $worker @{ phoneNumber = $Phone } | Out-Null
Write-Host 'Con WHATSAPP_PROVIDER=meta este primero sale por WhatsApp; en desarrollo, en la consola.'
Call Post '/api/auth/phone-number/send-otp?channel=sms' $worker @{ phoneNumber = $Phone } | Out-Null
Write-Host 'Este segundo va primero por SMS (Twilio). Vale el último código: el primero ya no sirve.'
$otp = Read-Host 'Pega el código de 6 dígitos del ÚLTIMO SMS de desarrollo'
Call Post '/api/auth/phone-number/verify' $worker @{ phoneNumber = $Phone; code = $otp } | Out-Null
Call Post '/api/auth/axeda/invitation/accept' $worker @{ token = $token } | Out-Null
Call Post "$S/privacy-notice/accept" $worker @{ version = $PrivacyVersion } | Out-Null

Step '5. Llave pública VAPID (sin sesión). Con PUSH_PROVIDER=console, enabled = false'
Show (Invoke-RestMethod -Uri "$B/push/public-key")

Step '6. El líder registra "su navegador" (una suscripción falsa de Chrome); dos veces es la misma'
$sub = FakeSubscription "$suffix"
Show (Call Put "$S/push-subscriptions" $admin $sub)
Show (Call Put "$S/push-subscriptions" $admin $sub)
Write-Host 'Una URL que no es de un servicio de push conocido se rechaza (422):'
TryCall Put "$S/push-subscriptions" $admin @{ endpoint = 'https://169.254.169.254/latest'; keys = $sub.keys }
Write-Host 'El trabajador no ve avisos, así que no se suscribe (403):'
TryCall Put "$S/push-subscriptions" $worker $sub

Step '7. Notificación de prueba a mis navegadores'
Show (Call Post "$S/push-subscriptions/test" $admin @{})
Look '"[push de desarrollo] fcm.googleapis.com: Tempora — Las notificaciones de avisos están activas..."'

# El último día hábil antes de hoy (la sede descansa en domingo).
$d = (MexicoNow).Date.AddDays(-1); if ($d.DayOfWeek -eq 'Sunday') { $d = $d.AddDays(-1) }
$day = $d.ToString('yyyy-MM-dd')

Step "8. El trabajador justifica su falta del ${day}: el líder recibe el push"
$j = Call Post "$S/justifications" $worker @{ workDate = $day; kind = 'absence'; reason = 'Cita en el IMSS' }
Look '"[push de desarrollo] ...: Justificación nueva — Guadalajara: llegó una justificación..." (sin el nombre)'

Step '9. El líder la rechaza y el trabajador la disputa: push de "Justificación en disputa"'
Call Post "$S/justifications/$($j.id)/reject" $admin @{ comment = 'No trajo comprobante' } | Out-Null
Call Post "$S/justifications/$($j.id)/dispute" $worker @{ comment = 'Sí llevé el comprobante' } | Out-Null
Look '"[push de desarrollo] ...: Justificación en disputa — ..." (al líder, y si hay, a RH)'
(Call Get "$S/notices" $admin).items | Select-Object kind, workDate, readAt | Format-Table -AutoSize

Step '10. Al cerrar sesión se quita la suscripción: la prueba ya no manda nada'
Call Delete "$S/push-subscriptions" $admin @{ endpoint = $sub.endpoint } | Out-Null
Show (Call Post "$S/push-subscriptions/test" $admin @{})

Write-Host "`nListo. Para probar en un teléfono de verdad hace falta la PWA con su service worker y" -ForegroundColor Green
Write-Host 'PUSH_PROVIDER=webpush con llaves de: npx web-push generate-vapid-keys' -ForegroundColor Green
