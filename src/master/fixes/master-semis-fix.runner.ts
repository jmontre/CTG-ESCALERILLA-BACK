import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterService } from '../master.service';
import {
  MASTER_SEMIS_FIX_SEASON,
  SEMIS,
  runMasterSemis2026_2,
} from './master-semis-2026-2';

/** Marca en system_config: una vez aplicado, no se vuelve a correr. */
const DONE_KEY = 'fix_master_semis_2026_2';

/**
 * Aplica `runMasterSemis2026_2` una sola vez, al arrancar, para no depender de
 * que alguien lo corra a mano contra producción. Corre antes de que WhatsApp
 * se conecte (main.ts lo inicializa después de `listen`), así que no manda
 * avisos de partidos ya jugados. Si falla, solo lo registra: la API sigue
 * arriba y en el próximo arranque lo intenta de nuevo (es idempotente).
 *
 * Se puede borrar cuando cierre la temporada 2026-2.
 */
@Injectable()
export class MasterSemisFixRunner implements OnApplicationBootstrap {
  private readonly logger = new Logger('MasterSemisFix');

  constructor(
    private prisma: PrismaService,
    private master: MasterService,
  ) {}

  async onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test') return;
    try {
      const done = await this.prisma.systemConfig.findUnique({
        where: { key: DONE_KEY },
      });
      if (done) return;
      await runMasterSemis2026_2(this.prisma, this.master, true, {
        log: (msg: string) => this.logger.log(msg),
      });
      // Se marca como hecho solo si las tres categorías quedaron con final:
      // si un nombre no calzó, el próximo arranque lo vuelve a intentar.
      const cats = [...new Set(SEMIS.map((r) => r.category))];
      const finals = await this.prisma.masterMatch.count({
        where: {
          round: 'final',
          season: {
            category: { in: cats },
            season: { slug: MASTER_SEMIS_FIX_SEASON },
          },
        },
      });
      if (finals < cats.length) {
        this.logger.warn(
          `Quedaron ${finals} de ${cats.length} finales: se reintenta en el próximo arranque.`,
        );
        return;
      }
      await this.prisma.systemConfig.create({
        data: { key: DONE_KEY, value: new Date().toISOString() },
      });
    } catch (e) {
      this.logger.error(
        `No se pudo aplicar el arreglo de semis 2026-2: ${(e as Error).message}`,
      );
    }
  }
}
