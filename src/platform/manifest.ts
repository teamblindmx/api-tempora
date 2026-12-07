import type { Manifiesto } from '@teamblindmx/gestor-global-contrato';
import { LIMITS } from './entitlements.js';

/**
 * Lo que Tempora le declara a GestorGlobal (§6 del contrato, ADR 0022): los límites con que se arman
 * sus planes, las métricas (solo conteos de uso, nunca horas, nombres ni dinero), cómo se recupera el
 * acceso del propietario y que sabe transferir la propiedad.
 */
export const TEMPORA_MANIFEST = {
  producto: 'tempora',
  contrato: '1',
  limites: [
    {
      clave: LIMITS.activeWorkers,
      nombre: 'Trabajadores activos',
      descripcion:
        'Personas que registran jornada (cualquier rol que marca asistencia), más invitaciones pendientes.',
    },
    {
      clave: LIMITS.activeSites,
      nombre: 'Sedes activas',
      descripcion: 'Sedes de la compañía que no están borradas.',
    },
  ],
  funciones: [],
  metricas: [
    { clave: LIMITS.activeWorkers, nombre: 'Trabajadores activos', tipo: 'medida', unidad: 'trabajadores' },
    { clave: LIMITS.activeSites, nombre: 'Sedes activas', tipo: 'medida', unidad: 'sedes' },
    { clave: 'entradas_del_dia', nombre: 'Entradas registradas', tipo: 'contador', unidad: 'entradas' },
    { clave: 'ultimo_uso', nombre: 'Última entrada', tipo: 'fecha' },
  ],
  recuperacion: ['enviar_codigo', 'cambiar_telefono'],
  activacion: ['codigo_por_telefono'],
  transferenciaDePropiedad: true,
} satisfies Manifiesto;
