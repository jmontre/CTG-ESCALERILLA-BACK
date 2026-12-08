/**
 * Reemplaza a un jugador en un round robin del Master ya comenzado y, opcional,
 * cambia el fin del round robin. Usa la misma lógica que el panel
 * (MasterService.replaceGroupPlayer / updateDates), pero sin WhatsApp.
 *
 *   DATABASE_URL=... npx ts-node scripts/reemplazo-master-grupo.ts "Sale" "Entra" [AAAA-MM-DD]          # simula
 *   DATABASE_URL=... npx ts-node scripts/reemplazo-master-grupo.ts "Sale" "Entra" [AAAA-MM-DD] --apply  # aplica
 *
 * Antes de aplicar guarda un respaldo JSON de las filas que toca.
 */
import { PrismaClient } from '@prisma/client';
import { writeFileSync } from 'fs';
import { MasterService } from '../src/master/master.service';

const args = process.argv.slice(2).filter((a) => a !== '--apply');
const apply = process.argv.includes('--apply');
const [outName, inName, endDate] = args;

async function findPlayer(prisma: PrismaClient, name: string) {
  const found = await prisma.player.findMany({
    where: { name: { contains: name, mode: 'insensitive' }, deactivated_at: null },
  });
  if (found.length !== 1)
    throw new Error(`"${name}": ${found.length} coincidencias (${found.map((p) => p.name).join(', ')})`);
  return found[0];
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const out = await findPlayer(prisma, outName);
    const inc = await findPlayer(prisma, inName);
    const openSeason = await prisma.season.findFirst({ where: { status: 'active' } });
    const slot = await prisma.masterGroupPlayer.findFirst({
      where: { player_id: out.id, group: { season: { season_id: openSeason?.id } } },
      include: { group: { include: { season: true, matches: { include: { player1: true, player2: true } } } } },
    });
    if (!slot) throw new Error(`${out.name} no está en ningún grupo del Master de la temporada abierta`);
    const group = slot.group;
    console.log(`Cuadro: Categoría ${group.season.category} (${group.season.status}) · ${group.name}`);
    console.log(`Sale: ${out.name} (W${slot.wins}-L${slot.losses}, sets ${slot.sets_won}-${slot.sets_lost})  ·  Entra: ${inc.name} (#${inc.position})`);
    const mine = group.matches.filter((m) => m.round === 'group' && (m.player1_id === out.id || m.player2_id === out.id));
    for (const m of mine)
      console.log(`  ${m.status === 'completed' ? 'QUEDA ' : 'PASA  '} ${m.player1.name} vs ${m.player2.name} · ${m.status}${m.score ? ' · ' + m.score : ''}${m.scheduled_date ? ' · ' + m.scheduled_date.toISOString() : ''}`);
    const res = await prisma.reservation.findMany({
      where: { master_match_id: { in: mine.map((m) => m.id) }, status: 'active' },
    });
    console.log(`Reservas activas de esos partidos: ${res.length}`);
    console.log(`Fechas actuales: RR ${group.season.round_robin_start?.toISOString().slice(0, 10)} → ${group.season.round_robin_end?.toISOString().slice(0, 10)}, final ${group.season.final_date?.toISOString().slice(0, 10)}`);
    if (endDate) console.log(`Nuevo fin RR: ${endDate}`);

    if (!apply) {
      console.log('\nSimulación. Agrega --apply para aplicar.');
      return;
    }

    const file = `/tmp/ctg/respaldo-master-${Date.now()}.json`;
    writeFileSync(file, JSON.stringify({ slot, matches: mine, reservations: res, season: group.season }, null, 2));
    console.log(`Respaldo: ${file}`);

    const service = new MasterService(prisma as any);
    (service as any).notifyAsync = () => undefined; // sin WhatsApp
    console.log(await service.replaceGroupPlayer(group.id, out.id, inc.id));
    if (endDate) {
      const s = await service.updateDates(group.season.id, { round_robin_end: endDate });
      console.log(`Fin RR guardado: ${s.round_robin_end?.toISOString()}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('❌', e.message);
  process.exit(1);
});
