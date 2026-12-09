/**
 * Enlace de confirmación de correo que va en el mensaje. Better Auth lo arma con el `callbackURL` que
 * le pasa el cliente y, si no le pasan ninguno (registro por la API, sin frontend), usa "/": al
 * confirmar, redirige a la raíz de la API, que responde 404 aunque el correo sí quedó confirmado.
 * Un `callbackURL` relativo se manda al frontend: "/" a la pantalla /correo-verificado y cualquier otra
 * ruta a esa misma ruta del frontend. Uno absoluto se respeta (Better Auth ya lo valida contra
 * TRUSTED_ORIGINS al abrir el enlace).
 */
export function verificationLink(url: string, appUrl: string): string {
  const link = new URL(url);
  const callback = link.searchParams.get('callbackURL') ?? '/';
  if (callback.startsWith('/') && !callback.startsWith('//')) {
    const base = appUrl.replace(/\/+$/, '');
    link.searchParams.set('callbackURL', `${base}${callback === '/' ? '/correo-verificado' : callback}`);
  }
  return link.toString();
}
