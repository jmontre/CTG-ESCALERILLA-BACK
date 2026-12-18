/**
 * Arma y carga las semifinales del Master 2026-2 (ver
 * src/master/fixes/master-semis-2026-2.ts). El backend ya lo aplica solo al
 * arrancar (una vez); este script queda para correrlo a mano.
 *
 *   npx ts-node scripts/load-master-semis-2026-2.ts            # simula
 *   npx ts-node scripts/load-master-semis-2026-2.ts --apply    # aplica
 */
process.env.WHATSAPP_ENABLED = 'false';

import { PrismaClient } from '@prisma/client';
import { MasterService } from '../src/master/master.service';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  runMasterSemis2026_2,
  MASTER_SEMIS_FIX_SEASON,
} from '../src/master/fixes/master-semis-2026-2';
import { parseArgs, banner, done } from './lib/cli';

const prisma = new PrismaClient();
const master = new MasterService(prisma as unknown as PrismaService);

const { apply } = parseArgs(process.argv.slice(2));
banner(`Semifinales Master — temporada ${MASTER_SEMIS_FIX_SEASON}`, apply);

runMasterSemis2026_2(prisma, master, apply)
  .then(() => done(apply))
  .catch((e) => {
    console.error('❌', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
