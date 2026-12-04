import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, InternalServerErrorException, type OnModuleDestroy } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import type { RequestContext } from '../tenancy/request-context.js';
import { type BasePrisma, type TransactionClient, withCompany } from './prisma-client.js';

export const PRISMA_BASE = Symbol('PRISMA_BASE');

/**
 * Único acceso a las tablas de Tempora. Toda operación corre en una transacción con la compañía de
 * la petición fijada para RLS. Solo la usan los repositorios; los controladores nunca tocan Prisma.
 */
@Injectable()
export class TenantDb implements OnModuleDestroy {
  /** Lo que espera al commit de la transacción en curso (ADR 0021). */
  private readonly pending = new AsyncLocalStorage<(() => void)[]>();

  constructor(
    @Inject(PRISMA_BASE) private readonly base: BasePrisma,
    private readonly cls: ClsService<RequestContext>,
  ) {}

  /** Compañía de la petición. Falla si la ruta no pasó por PermissionGuard con una compañía. */
  companyId(): string {
    const companyId = this.cls.isActive() ? this.cls.get('companyId') : undefined;
    if (!companyId) throw new InternalServerErrorException('Operación de datos sin compañía en el contexto');
    return companyId;
  }

  /** Transacción con la compañía de la petición actual. */
  async run<T>(fn: (tx: TransactionClient, companyId: string) => Promise<T>): Promise<T> {
    const companyId = this.companyId();
    const after: (() => void)[] = [];
    const result = await this.pending.run(after, () =>
      withCompany(this.base, companyId, (tx) => fn(tx, companyId)),
    );
    for (const f of after) f();
    return result;
  }

  /**
   * Corre `f` cuando la transacción en curso de `run` haga commit (si se revierte, nunca). Para lo
   * que sale de la base y no se puede deshacer, como una notificación push. `f` no debe lanzar.
   * Fuera de una transacción de `run` no hace nada: quien lo use debe tolerar que no corra.
   */
  afterCommit(f: () => void): void {
    this.pending.getStore()?.push(f);
  }

  async onModuleDestroy() {
    await this.base.$disconnect();
  }
}
