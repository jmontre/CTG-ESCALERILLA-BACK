/**
 * Arma las semifinales del Master 2026-2 que se jugaron sin que el sistema
 * las hubiera creado, y carga sus resultados.
 *
 *   npx ts-node scripts/load-master-semis-2026-2.ts            # simula
 *   npx ts-node scripts/load-master-semis-2026-2.ts --apply    # aplica
 *
 * Por qué hace falta: el servicio crea las semis solo cuando TODOS los partidos
 * de grupo tienen resultado (`checkAndGenerateSemifinals`). En 2026-2 quedó al
 * menos un partido de grupo sin cargar en cada categoría, así que el cuadro
 * siguió en fase de grupos: no había llaves en /master ni finales para el
 * anuncio del inicio. Los partidos de grupo pendientes NO se tocan.
 *
 * Qué hace, por categoría:
 *   1. Si el cuadro no tiene semifinales, las crea con los cruces que se
 *      jugaron (o, si no se sabe el rival, con uno sacado de los grupos) y deja
 *      el cuadro en `semifinals`.
 *   2. Carga cada resultado con `MasterService.submitResult`, el MISMO camino
 *      que el admin desde la app: al completar las dos semis el servicio arma
 *      la final solo (y deja el cuadro en `final`).
 *
 * Idempotente: semis ya creadas no se duplican y los partidos ya completados se
 * saltan. No se envía ningún WhatsApp (ver load-master-results.ts).
 */
process.env.WHATSAPP_ENABLED = 'false';

import { PrismaClient } from '@prisma/client';
import { MasterService } from '../src/master/master.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { parseArgs, banner, done, normalizeName } from './lib/cli';

const SEASON_SLUG = '2026-2';

interface SemiRow {
  category: string;
  /**
   * Los dos jugadores, en cualquier orden. El rival en null = no se sabe
   * contra quién jugó: se toma de los grupos (ver `rivalFromGroups`).
   */
  players: [string, string | null];
  /** Siempre el que llegó a la final. */
  winner: string;
  score: string;
}

const SEMIS: SemiRow[] = [
  { category: 'A', players: ['Marco Román', 'Esteban Miranda'], winner: 'Marco Román', score: '6-3, 6-3' },
  { category: 'A', players: ['Ismael Soto', 'JP Morales'], winner: 'Ismael Soto', score: '6-0, 6-4' },
  { category: 'B', players: ['Robert Quezada', 'José Silva'], winner: 'Robert Quezada', score: '7-5, 6-3' },
  { category: 'B', players: ['Carlos Becerra', 'Alonso Becerra'], winner: 'Carlos Becerra', score: '6-4, 1-6, 10-5' },
  // C: la comisión pidió solo dejar a los finalistas como ganadores de su semi,
  // sin importar el rival ni el marcador (quedaban partidos de grupo sin jugar).
  { category: 'C', players: ['Gerardo Pérez', null], winner: 'Gerardo Pérez', score: 'W.O.' },
  { category: 'C', players: ['Gonzalo Carbacho', null], winner: 'Gonzalo Carbacho', score: 'W.O.' },
];

const prisma = new PrismaClient();
const master = new MasterService(prisma as unknown as PrismaService);

/**
 * ¿El nombre de la lista y el de la base son la misma persona? Igual que en
 * load-master-results.ts: mismo primer nombre (o inicial, para "JP") y al
 * menos otra palabra en común.
 */
function sameName(list: string | null, db: string): boolean {
  if (!list) return false;
  const a = normalizeName(list);
  const b = normalizeName(db);
  const firstOk = a[0] === b[0] || (a[0].length <= 2 && b[0].startsWith(a[0][0]));
  return firstOk && a.slice(1).some((w) => b.includes(w));
}

async function main() {
  const { apply } = parseArgs(process.argv.slice(2));
  banner(`Semifinales Master — temporada ${SEASON_SLUG}`, apply);

  const season = await prisma.season.findUnique({ where: { slug: SEASON_SLUG } });
  if (!season) throw new Error(`No existe la temporada ${SEASON_SLUG}`);

  const allPlayers = await prisma.player.findMany({ where: { deactivated_at: null } });

  for (const category of [...new Set(SEMIS.map((s) => s.category))]) {
    const rows = SEMIS.filter((s) => s.category === category);
    const cuadro = await prisma.masterSeason.findFirst({
      where: { season_id: season.id, category },
      include: {
        groups: { include: { players: { include: { player: true } }, matches: true } },
      },
    });
    console.log(`── Categoría ${category} ──`);
    if (!cuadro) {
      console.log(`  ⚠️  no hay cuadro Master de la categoría ${category} en ${SEASON_SLUG}`);
      continue;
    }

    const pending = cuadro.groups.flatMap((g) =>
      g.matches.filter((m) => m.round === 'group' && m.status !== 'completed'),
    );
    console.log(`  estado ${cuadro.status}, partidos de grupo sin resultado: ${pending.length}`);

    // Se busca primero entre los jugadores del cuadro (los de los grupos) y,
    // si no está ahí, entre todos los socios activos. Tiene que haber uno solo.
    const groupPlayers = cuadro.groups.flatMap((g) => g.players.map((p) => p.player));
    const find = (name: string) => {
      const inGroups = groupPlayers.filter((p) => sameName(name, p.name));
      if (inGroups.length === 1) return inGroups[0];
      if (inGroups.length > 1) return null;
      const all = allPlayers.filter((p) => sameName(name, p.name));
      if (all.length === 1) console.log(`  ℹ️  ${name} no está en los grupos; uso ${all[0].name}`);
      return all.length === 1 ? all[0] : null;
    };

    /**
     * Rival de un finalista cuando no se sabe contra quién jugó: el mejor de la
     * tabla del OTRO grupo (victorias, diferencia de sets, sets ganados) que no
     * sea finalista ni esté ya en otra semi. Mismo espíritu del cruce 1A-2B.
     */
    const finalistIds = new Set<string>();
    const used = new Set<string>();
    const rivalFromGroups = (finalist: { id: string }) => {
      const own = cuadro.groups.find((g) => g.players.some((p) => p.player_id === finalist.id));
      const others = cuadro.groups.filter((g) => g !== own);
      const ranked = others
        .flatMap((g) => g.players)
        .filter((p) => !finalistIds.has(p.player_id) && !used.has(p.player_id))
        .sort(
          (a, b) =>
            b.wins - a.wins ||
            b.sets_won - b.sets_lost - (a.sets_won - a.sets_lost) ||
            b.sets_won - a.sets_won,
        );
      return ranked[0]?.player ?? null;
    };

    // 1. Crear las semis si no existen
    let semis = await prisma.masterMatch.findMany({
      where: { season_id: cuadro.id, round: 'semifinal' },
      include: { player1: true, player2: true },
    });
    if (semis.length === 0) {
      const first = rows.map((r) => find(r.players[0]));
      first.forEach((p) => p && finalistIds.add(p.id));
      const pairs = rows.map((r, i) => {
        const p1 = first[i];
        const p2 = r.players[1] ? find(r.players[1]) : p1 ? rivalFromGroups(p1) : null;
        if (p1) used.add(p1.id);
        if (p2) used.add(p2.id);
        return [p1, p2] as const;
      });
      const missing = rows.flatMap((r, i) =>
        r.players.map((n, j) => (pairs[i][j] ? null : n ?? 'rival desde los grupos')).filter(Boolean),
      );
      if (missing.length) {
        console.log(`  ❌ no encontré en los grupos (o hay más de uno): ${missing.join(', ')}. No se crea nada.`);
        continue;
      }
      for (const [p1, p2] of pairs) {
        console.log(`  ${apply ? '➕' : '·'} crear semi: ${p1!.name} vs ${p2!.name}`);
      }
      if (apply) {
        await prisma.$transaction([
          prisma.masterMatch.createMany({
            data: pairs.map(([p1, p2]) => ({
              season_id: cuadro.id,
              round: 'semifinal',
              player1_id: p1!.id,
              player2_id: p2!.id,
              status: 'pending',
            })),
          }),
          prisma.masterSeason.update({ where: { id: cuadro.id }, data: { status: 'semifinals' } }),
        ]);
        semis = await prisma.masterMatch.findMany({
          where: { season_id: cuadro.id, round: 'semifinal' },
          include: { player1: true, player2: true },
        });
      } else {
        console.log('  (en la simulación no se cargan resultados: las semis todavía no existen)');
        continue;
      }
    } else {
      console.log(`  ⏭️  ya tiene ${semis.length} semifinales`);
    }

    // 2. Cargar resultados
    for (const row of rows) {
      const match = semis.find((m) =>
        row.players[1]
          ? (sameName(row.players[0], m.player1.name) && sameName(row.players[1], m.player2.name)) ||
            (sameName(row.players[1], m.player1.name) && sameName(row.players[0], m.player2.name))
          : sameName(row.players[0], m.player1.name) || sameName(row.players[0], m.player2.name),
      );
      if (!match) {
        console.log(`  ⚠️  no encontré la semi ${row.players[0]} vs ${row.players[1] ?? '(rival)'}`);
        continue;
      }
      if (match.status === 'completed') {
        console.log(`  ⏭️  ya cargada: ${match.player1.name} vs ${match.player2.name}`);
        continue;
      }
      const winner = sameName(row.winner, match.player1.name) ? match.player1 : match.player2;
      if (!sameName(row.winner, winner.name)) {
        console.log(`  ❌ el ganador "${row.winner}" no juega esa semi`);
        continue;
      }
      console.log(`  ${apply ? '✅' : '·'} ${match.player1.name} vs ${match.player2.name} → ${winner.name} (${row.score})`);
      if (apply) await master.submitResult(match.id, winner.id, row.score);
    }
    console.log('');
  }

  console.log('── ESTADO ──');
  const cuadros = await prisma.masterSeason.findMany({
    where: { season_id: season.id },
    orderBy: { category: 'asc' },
    include: { matches: { where: { round: 'final' }, include: { player1: true, player2: true } } },
  });
  for (const c of cuadros) {
    const f = c.matches[0];
    console.log(`  [${c.category}] ${c.status.padEnd(10)} ${f ? `final: ${f.player1.name} vs ${f.player2.name}` : 'sin final'}`);
  }
}

main()
  .then(() => done(process.argv.includes('--apply')))
  .catch((e) => {
    console.error('❌', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
