import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Lo mínimo de un jugador para el anuncio: es público, nada de contacto. */
const FINALS_PLAYER_SELECT = {
  id: true,
  name: true,
  avatar_url: true,
} as const;

/**
 * Anuncio de las finales del Master y votación de favorito.
 *
 * El anuncio (semis jugadas y quiénes llegaron a la final) es público: es lo
 * mismo que se manda al grupo de WhatsApp del club. La votación no: solo la
 * ven y la usan los socios con sesión.
 *
 * Todo sale de la temporada abierta, así que la categoría cuya semi todavía no
 * se juega aparece con la final "por definir" y se completa sola al cargar el
 * resultado.
 */
@Injectable()
export class MasterFinalsService {
  constructor(private prisma: PrismaService) {}

  private async activeSeason() {
    return this.prisma.season.findFirst({
      where: { status: 'active' },
      orderBy: { started_at: 'desc' },
    });
  }

  /** GET /master/finals (público). */
  async finals() {
    const season = await this.activeSeason();
    if (!season) return { season: null, categories: [] };

    const cuadros = await this.prisma.masterSeason.findMany({
      where: { season_id: season.id },
      orderBy: { category: 'asc' },
      include: {
        matches: {
          where: { round: { in: ['semifinal', 'final'] } },
          orderBy: { created_at: 'asc' },
          include: {
            player1: { select: FINALS_PLAYER_SELECT },
            player2: { select: FINALS_PLAYER_SELECT },
          },
        },
      },
    });

    const toMatch = (m: (typeof cuadros)[number]['matches'][number]) => ({
      id: m.id,
      status: m.status,
      score: m.score,
      winner_id: m.winner_id,
      player1: m.player1,
      player2: m.player2,
    });

    return {
      season: { slug: season.slug, name: season.name },
      categories: cuadros
        // Sin semifinales todavía no hay nada que anunciar en esa categoría.
        .filter((c) => c.matches.some((m) => m.round === 'semifinal'))
        .map((c) => {
          const final = c.matches.find((m) => m.round === 'final');
          return {
            category: c.category,
            status: c.status,
            // Día guardado a medianoche UTC: el front lo muestra con timeZone UTC.
            final_date: c.final_date,
            semifinals: c.matches
              .filter((m) => m.round === 'semifinal')
              .map(toMatch),
            final: final ? toMatch(final) : null,
          };
        }),
    };
  }

  private async voterFor(userId: string) {
    const voter = await this.prisma.player.findUnique({
      where: { user_id: userId },
      select: { id: true, deactivated_at: true },
    });
    if (!voter || voter.deactivated_at)
      throw new ForbiddenException('Solo los socios pueden votar.');
    return voter;
  }

  /** GET /master/finals/votes (socios con sesión). */
  async votes(userId: string) {
    const voter = await this.prisma.player.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    const season = await this.activeSeason();
    if (!season) return [];

    const finals = await this.prisma.masterMatch.findMany({
      where: { round: 'final', season: { season_id: season.id } },
      select: {
        id: true,
        player1_id: true,
        player2_id: true,
        final_votes: { select: { voter_id: true, voted_for_id: true } },
      },
    });

    return finals.map((f) => {
      const counts: Record<string, number> = {
        [f.player1_id]: 0,
        [f.player2_id]: 0,
      };
      for (const v of f.final_votes) {
        // Un voto por alguien que ya no está en la final (reemplazo) no cuenta.
        if (v.voted_for_id in counts) counts[v.voted_for_id]++;
      }
      const mine = voter
        ? f.final_votes.find((v) => v.voter_id === voter.id)
        : undefined;
      return {
        match_id: f.id,
        total: counts[f.player1_id] + counts[f.player2_id],
        counts,
        my_vote: mine && mine.voted_for_id in counts ? mine.voted_for_id : null,
      };
    });
  }

  /**
   * POST /master/finals/:matchId/vote. Un voto por socio y final; votar de
   * nuevo cambia el voto. Se cierra cuando la final tiene resultado.
   */
  async vote(matchId: string, userId: string, votedForId: string) {
    const voter = await this.voterFor(userId);
    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: { season: { include: { season: true } } },
    });
    if (!match || match.round !== 'final')
      throw new NotFoundException('Final no encontrada.');
    if (match.season.season?.status !== 'active')
      throw new BadRequestException('Esa final es de una temporada cerrada.');
    if (match.status !== 'pending' || match.winner_id)
      throw new BadRequestException(
        'La final ya se jugó: la votación está cerrada.',
      );
    if (votedForId !== match.player1_id && votedForId !== match.player2_id)
      throw new BadRequestException('Ese jugador no está en la final.');

    await this.prisma.masterFinalVote.upsert({
      where: { match_id_voter_id: { match_id: matchId, voter_id: voter.id } },
      create: {
        match_id: matchId,
        voter_id: voter.id,
        voted_for_id: votedForId,
      },
      update: { voted_for_id: votedForId },
    });

    const all = await this.votes(userId);
    return all.find((v) => v.match_id === matchId);
  }
}
