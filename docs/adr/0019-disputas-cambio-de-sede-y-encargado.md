# ADR 0019: Disputa de justificaciones con RH, cambio de sede y reglas del encargado

- Estado: propuesta (para revisión de Noel)
- Fecha: 2026-12-03

## Contexto

Semana 10 del plan. La regla 12 pide que, si el trabajador y el líder no están de acuerdo con una
justificación, decida Recursos Humanos. La regla 14 pide que el cambio de sede de un trabajador deje
historial y avise. Y Axeda deja al encargado (ADR 0007) sin las reglas propias de Tempora: cuánto dura,
que sea de la misma sede y que se avise al administrador.

## Decisión

**Justificaciones: dos caminos y una disputa.**

1. El trabajador la escribe (como hasta ahora) y el líder la aprueba o la rechaza.
2. El líder la escribe por un trabajador de su sede (`POST .../justifications/for-worker`) y el
   **trabajador** la confirma (`/confirm`, queda aprobada) o la disputa. Nadie más la resuelve: ni quien
   la escribió ni un administrador (`TEMPORA_JUSTIFICATION_WRONG_PARTY`). Así un líder no se aprueba
   solo lo que escribió.

El trabajador disputa (`/dispute` con comentario) un **rechazo** o lo que escribió su líder, a lo más
**7 días** después del rechazo o de que se escribió. Queda en estado `disputed` y los líderes de la
sede reciben el aviso `justification-dispute`. Decide quien tenga `justification:arbitrate` (rol
nuevo **Recursos Humanos**, `hr`, y los administradores), siempre que no sea parte (el trabajador,
quien la escribió o quien la resolvió). La decisión de RH, aprobada o rechazada con comentario, es
**final**: no se disputa otra vez. RH ve su bandeja en
`GET /companies/:companyId/justifications/disputed` o por negocio.

El rol `hr` lee sedes, empleados y asistencia, exporta y arbitra; no marca, no corrige y no aprueba en
primera instancia. Lo otorga un administrador de negocio o de compañía (`GRANT_POLICY`).

La base lo asegura con CHECK: quien resuelve no es quien escribió; si la escribió otro, la resuelve el
trabajador; quien arbitra no es parte; los estados y sus columnas van juntos.

**Cambio de sede.** `POST /sites/:siteId/employees/:userId/transfer { toSiteId, reason }` con
`employee:manage` en la sede de origen y también en la de destino (administradores, no el líder). La
sede de destino debe ser de la misma compañía y estar configurada en Tempora. En Axeda, los roles de la
persona en la sede de origen se otorgan en la de destino (con el mismo vencimiento) y luego se quitan
en la de origen; quien mueve debe poder otorgarlos según `GRANT_POLICY`. El rol de encargado no se
mueve: se quita, y su designación termina. Si falla a la mitad se deshace lo otorgado.

- Con una jornada **abierta** en la sede de origen no se mueve (409 `TEMPORA_TRANSFER_OPEN_JOURNEY`):
  primero se registra su salida. Las jornadas pasadas se quedan en la sede donde ocurrieron, y una
  salida pendiente la sigue cerrando el líder de esa sede.
- Queda una fila en `site_transfer` (historial, `GET /sites/:siteId/transfers`), la auditoría
  `employee.transfer`, el perfil de empleado apunta a la nueva sede, y las dos sedes reciben el aviso
  `site-change` (`detail: ['out' | 'in', origen, destino]`).

**Encargado.** Se designa solo por Tempora (`POST /sites/:siteId/acting-leaders`, permiso nuevo
`acting-leader:designate`, del líder y los administradores; el encargado no lo tiene). Las rutas de
Axeda que otorgan, invitan o quitan el rol de encargado responden 403 `TEMPORA_ACTING_LEADER_ROUTE`.

- **Misma sede**: la persona debe estar en la plantilla de la sede. No a uno mismo.
- **Uno a la vez** por sede (409 `TEMPORA_ACTING_LEADER_EXISTS`); para cambiarlo se revoca el vigente.
- **Duración máxima**: hasta el fin del día local de la sede, o hasta el cierre del turno si el turno
  cruza la medianoche. Sin `until`, ese es el vencimiento. Se otorga en Axeda con `expiresAt`, así que
  vence solo.
- Revocar antes (`/revoke` con motivo) quita el rol en Axeda y deja la fila marcada.
- **Aviso al administrador**: cada designación o revocación crea el aviso `acting-leader` en la sede
  (`detail: ['designated' | 'revoked', hasta cuándo]`), que ven el líder y los administradores, y
  queda en la auditoría (`acting-leader.designate`, `acting-leader.revoke`).

## Consecuencias

- Migración `disputas_cambio_de_sede_y_encargado`: columnas de disputa y arbitraje en
  `justification`, tablas `site_transfer` (solo inserción) y `acting_leader` (sin `DELETE`), con RLS
  forzado y CHECK; el CHECK de `notice` acepta los tres tipos nuevos.
- Dos permisos y un rol nuevos (`justification:arbitrate`, `acting-leader:designate`, `hr`). Axeda los
  sincroniza al arrancar.
- La justificación gana `author`, `submittedBy`, los campos de disputa y arbitraje y `disputable`. El
  frontend debe tratar `disputed` como un estado más (en el Excel: "en disputa (RH)").
- Quien hoy otorgaba el encargado por `/api/auth/axeda/assignment/create` debe usar la ruta nueva.
- Pendiente: marcar en la auditoría "como encargado de" cuando quien actúa lo hace con el rol prestado,
  y que la designación pueda pedir confirmación del administrador si Noel lo quiere más estricto.
