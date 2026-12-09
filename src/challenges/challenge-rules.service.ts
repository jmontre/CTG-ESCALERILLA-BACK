import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LadderService } from '../ladder/ladder.service';
import { Player, Prisma } from '@prisma/client';
import { add } from 'date-fns';
import {
  getLevel,
  canChallengePosition,
  categoryOf,
  categoryBounds,
  nextCategoryDown,
} from '../common/ladder';

/** Partidos jugados de verdad que se exigen para que otro W.O. cuente. */
const MATCHES_TO_REVALIDATE_WO = 3;

/** No-respuestas antes del primer castigo de categoría. */
const NO_RESPONSES_BEFORE_DEMOTION = 2;

/**
 * Días que hay que esperar para volver a desafiar al mismo rival.
 * Cuenta desde el partido JUGADO: un rechazo o una no-respuesta no bloquean,
 * porque no hubo partido y castigar ahí dejaría al desafiante sin a quién retar.
 */
const REMATCH_COOLDOWN_DAYS = 5;

/**
 * Partido de ingreso: el puesto más alto al que puede apuntar quien entra o
 * vuelve a la escalerilla. Con 15, elige del #15 hacia abajo.
 *
 * Es configurable (`system_config.entry_match_top_limit`) porque el tope
 * razonable depende de cuánta gente tenga la escalerilla ese semestre.
 */
export const ENTRY_MATCH_TOP_LIMIT_KEY = 'entry_match_top_limit';
export const DEFAULT_ENTRY_MATCH_TOP_LIMIT = 15;

@Injectable()
export class ChallengeRulesService {
  constructor(
    private prisma: PrismaService,
    private ladder: LadderService,
  ) {}

  /**
   * Último puesto ocupado de la escalerilla. Los niveles son las filas de la
   * pirámide, y el reparto de las filas de la última categoría depende de
   * cuántos jugadores hay (no tiene tope).
   */
  async ladderSize(): Promise<number> {
    const last = await this.prisma.player.findFirst({
      where: { position: { gte: 1, lt: 1000 } },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    return last?.position ?? 0;
  }

  /**
   * HELPER: nivel (fila de la pirámide) según posición. Delega en
   * common/ladder.ts, que es la definición única compartida con el frontend.
   */
  getLevel(position: number, ladderSize: number): number {
    return getLevel(position, ladderSize);
  }

  /**
   * REGLA 1: Puede desafiar mismo nivel (si está adelante) O 1 nivel arriba
   */
  private validateLevel(
    challenger: Player,
    challenged: Player,
    ladderSize: number,
  ): void {
    if (
      canChallengePosition(challenger.position, challenged.position, ladderSize)
    )
      return;

    const mine = this.getLevel(challenger.position, ladderSize);
    const theirs = this.getLevel(challenged.position, ladderSize);

    // Mismo nivel pero el desafiado está detrás.
    if (mine === theirs) {
      throw new BadRequestException(
        `No puedes desafiar a ${challenged.name}. En tu misma fila solo puedes desafiar a quien esté por delante tuyo.`,
      );
    }
    throw new BadRequestException(
      `Solo puedes desafiar a jugadores de tu fila o de la fila inmediatamente superior. ` +
        `Tú estás en la fila ${mine} y ${challenged.name} en la ${theirs}.`,
    );
  }

  /**
   * REGLA 2: Verificar que un jugador NO esté "ocupado"
   * (tiene desafío pendiente como challenger O challenged)
   */
  private async validateNotOccupied(
    playerId: string,
    playerName: string,
  ): Promise<void> {
    const occupiedChallenge = await this.prisma.challenge.findFirst({
      where: {
        OR: [{ challenger_id: playerId }, { challenged_id: playerId }],
        status: { in: ['pending', 'accepted'] },
      },
      include: {
        challenger: true,
        challenged: true,
      },
    });

    if (occupiedChallenge) {
      const otherPlayer =
        occupiedChallenge.challenger_id === playerId
          ? occupiedChallenge.challenged.name
          : occupiedChallenge.challenger.name;

      throw new BadRequestException(
        `${playerName} ya tiene un desafío pendiente con ${otherPlayer}`,
      );
    }
  }

  /**
   * REGLA 4: Verificar inmunidad (solo para RECIBIR desafíos)
   */
  private validateImmunity(challenged: Player): void {
    if (challenged.immune_until && challenged.immune_until > new Date()) {
      const hoursLeft = Math.ceil(
        (challenged.immune_until.getTime() - Date.now()) / (1000 * 60 * 60),
      );

      throw new BadRequestException(
        `${challenged.name} tiene inmunidad por ${hoursLeft} hora(s) más`,
      );
    }
  }

  /**
   * VALIDACIÓN COMPLETA antes de crear desafío
   */
  async validateChallenge(
    challengerId: string,
    challengedId: string,
  ): Promise<{ challenger: Player; challenged: Player }> {
    // Obtener jugadores
    const [challenger, challenged] = await Promise.all([
      this.prisma.player.findUnique({ where: { id: challengerId } }),
      this.prisma.player.findUnique({ where: { id: challengedId } }),
    ]);

    if (!challenger || !challenged) {
      throw new BadRequestException('Jugador no encontrado');
    }

    // No puede desafiarse a sí mismo
    if (challengerId === challengedId) {
      throw new BadRequestException('No puedes desafiarte a ti mismo');
    }

    // NUEVA REGLA: Verificar vulnerabilidad del challenger
    this.validateNotVulnerable(challenger);

    // REGLA 1: Verificar niveles (= filas de la pirámide)
    this.validateLevel(challenger, challenged, await this.ladderSize());

    // REGLA 1 bis: no repetir el mismo cruce antes de tiempo
    await this.validateNotRecentOpponent(challenger, challenged);

    // REGLA 2: Verificar que ninguno esté ocupado
    await this.validateNotOccupied(challengerId, challenger.name);
    await this.validateNotOccupied(challengedId, challenged.name);

    // REGLA 4: Verificar inmunidad del desafiado
    this.validateImmunity(challenged);

    return { challenger, challenged };
  }

  /**
   * Obtener jugadores que un jugador puede desafiar
   */
  async getAvailableChallenges(playerId: string): Promise<Player[]> {
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
    });

    if (!player) {
      throw new BadRequestException('Jugador no encontrado');
    }

    // Verificar que el jugador no esté ocupado
    const isOccupied = await this.prisma.challenge.findFirst({
      where: {
        OR: [{ challenger_id: playerId }, { challenged_id: playerId }],
        status: { in: ['pending', 'accepted'] },
      },
    });

    if (isOccupied) {
      return []; // No puede desafiar a nadie si está ocupado
    }

    const size = await this.ladderSize();

    // Misma regla que valida la creación del desafío y que dibuja la zona de
    // desafío en el frontend: tu fila (hacia adelante) o la fila de arriba.
    // Antes acá solo salía la fila superior, así que la lista del backend y la
    // que ve el socio no coincidían.
    const candidates = await this.prisma.player.findMany({
      where: { position: { gte: 1, lt: 1000 } },
      orderBy: { position: 'asc' },
    });

    const availablePlayers: Player[] = [];
    for (const p of candidates) {
      if (!canChallengePosition(player.position, p.position, size)) continue;

      // Con quien jugó hace poco no aparece: la app no ofrece lo que después
      // va a rechazar.
      if ((await this.rematchCooldownDays(playerId, p.id)) !== null) continue;

      const occupied = await this.prisma.challenge.findFirst({
        where: {
          OR: [{ challenger_id: p.id }, { challenged_id: p.id }],
          status: { in: ['pending', 'accepted'] },
        },
      });
      const hasImmunity = p.immune_until && p.immune_until > new Date();

      if (!occupied && !hasImmunity) availablePlayers.push(p);
    }

    return availablePlayers;
  }

  /**
   * REGLA 3: Corrimiento en cadena al ganar desafío
   * El ganador sube a la posición del perdedor, todos entre ellos bajan 1
   */
  async processWin(challengeId: string, winnerId: string, loserId: string) {
    // El partido de ingreso mueve distinto: el ingresante no tiene puesto del
    // que salir, se inserta en el del rival (o entra último si perdió).
    if (await this.handleIfEntryMatch(challengeId, winnerId)) return;

    const winner = await this.prisma.player.findUnique({
      where: { id: winnerId },
    });
    const loser = await this.prisma.player.findUnique({
      where: { id: loserId },
    });

    if (!winner || !loser) {
      throw new BadRequestException('Jugador no encontrado');
    }

    // Si el ganador ya está adelante del perdedor, no hay cambio de posiciones
    if (winner.position < loser.position) {
      console.log(`ℹ️  ${winner.name} ya estaba adelante, sin cambios`);
      return;
    }

    const targetPosition = loser.position;
    const oldWinnerPosition = winner.position;

    console.log(
      `📍 Moviendo ${winner.name}: ${oldWinnerPosition} → ${targetPosition}`,
    );

    // Obtener todos los jugadores entre las posiciones (inclusive)
    const affectedPlayers = await this.prisma.player.findMany({
      where: {
        position: {
          gte: targetPosition, // Desde la posición del perdedor
          lt: oldWinnerPosition, // Hasta antes de la posición del ganador
        },
      },
      orderBy: { position: 'desc' }, // ← IMPORTANTE: Orden descendente
    });

    console.log(`📍 Jugadores afectados: ${affectedPlayers.length}`);

    // Historial + corrimiento en UNA transacción (orden descendente: el
    // pivot 9999 libera la posición del ganador y cada update entra a un
    // hueco recién liberado). Las filas llevan la hora de la app, la misma
    // que `resolved_at`: así `findWinMovement` las ubica sin depender del
    // reloj de la base.
    const at = new Date();
    await this.prisma.$transaction([
      ...affectedPlayers.map((player) =>
        this.prisma.rankingHistory.create({
          data: {
            player_id: player.id,
            old_position: player.position,
            position: player.position + 1,
            reason: 'challenge_lost',
            created_at: at,
          },
        }),
      ),
      this.prisma.rankingHistory.create({
        data: {
          player_id: winner.id,
          old_position: oldWinnerPosition,
          position: targetPosition,
          reason: 'challenge_won',
          created_at: at,
        },
      }),
      this.prisma.player.update({
        where: { id: winner.id },
        data: { position: 9999 },
      }),
      ...affectedPlayers.map((player) =>
        this.prisma.player.update({
          where: { id: player.id },
          data: { position: player.position + 1 },
        }),
      ),
      this.prisma.player.update({
        where: { id: winner.id },
        data: { position: targetPosition },
      }),
    ]);

    console.log(
      `✅ Corrimiento: ${winner.name} (${oldWinnerPosition} → ${targetPosition})`,
    );
  }

  /**
   * Busca el movimiento de escalerilla que dejó el resultado de un desafío
   * completado y dice si todavía se puede deshacer tal cual.
   *
   * `processWin` deja una fila `challenge_won` para el ganador (W → L) y una
   * `challenge_lost` para cada uno de los que bajó (de L..W-1 a L+1..W). El
   * movimiento se puede deshacer exacto solo si el tramo L..W sigue como lo
   * dejó: el ganador en L, los mismos jugadores en L+1..W, y ninguno de ellos
   * se volvió a mover después. Si hubo otro partido, una baja o un
   * reordenamiento en medio, deshacerlo a ciegas desordenaría ese otro cambio.
   *
   * Devuelve:
   *  · `{ kind: 'none' }` — el resultado no movió a nadie (el ganador ya estaba adelante).
   *  · `{ kind: 'swap', ... , clean }` — el corrimiento, y si se puede deshacer.
   *  · `{ kind: 'entry', clean }` — partido de ingreso.
   */
  async findWinMovement(challenge: {
    id: string;
    type?: string | null;
    challenger_id: string;
    challenged_id: string;
    winner_id: string | null;
    created_at: Date;
    resolved_at: Date | null;
    played_at?: Date | null;
  }): Promise<
    | { kind: 'none' }
    | { kind: 'entry'; clean: boolean; reason?: string }
    | {
        kind: 'swap';
        from: number; // posición del ganador antes del partido (W)
        to: number; // posición a la que subió (L)
        clean: boolean;
        reason?: string;
        movedIds: string[]; // los que bajaron uno, en orden de su puesto actual (L+1..W)
      }
  > {
    if (!challenge.winner_id) return { kind: 'none' };
    const resolvedAt =
      challenge.resolved_at ?? challenge.played_at ?? challenge.created_at;

    if (challenge.type === 'entry') {
      // El ingresante entró a la escalerilla con este partido. Deshacerlo es
      // sacarlo (los de abajo suben uno) y devolverle el derecho. Solo si no
      // jugó otro desafío desde entonces.
      const later = await this.prisma.challenge.count({
        where: {
          id: { not: challenge.id },
          created_at: { gt: challenge.created_at },
          OR: [
            { challenger_id: challenge.challenger_id },
            { challenged_id: challenge.challenger_id },
          ],
        },
      });
      return later === 0
        ? { kind: 'entry', clean: true }
        : {
            kind: 'entry',
            clean: false,
            reason:
              'El jugador que ingresó ya jugó otros desafíos después de este partido.',
          };
    }

    const winnerId = challenge.winner_id;
    // La fila del corrimiento: el primer `challenge_won` del ganador desde
    // que se resolvió el desafío. Todos los flujos fijan `resolved_at` justo
    // antes de `processWin`, también la corrección de ganador del admin, y
    // `processWin` estampa sus filas con la hora de la app, así que la fila es
    // siempre posterior a `resolved_at`. Sin margen hacia atrás a propósito:
    // con margen se tomaba la fila de una aplicación anterior del mismo
    // resultado (ya deshecha) cuando la nueva no movió a nadie. El tope de 10
    // minutos evita tomar la de un partido posterior.
    const findWon = (from: Date) =>
      this.prisma.rankingHistory.findFirst({
        where: {
          player_id: winnerId,
          reason: 'challenge_won',
          created_at: {
            gte: from,
            lte: new Date(resolvedAt.getTime() + 10 * 60 * 1000),
          },
        },
        orderBy: { created_at: 'asc' },
      });
    // (Prisma ya manda `created_at` desde la app aunque no se pase, así que
    // las filas anteriores a este cambio cumplen lo mismo.)
    const won = await findWon(resolvedAt);
    if (!won || won.old_position == null) return { kind: 'none' };

    const from = won.old_position;
    const to = won.position;
    const notClean = (reason: string) => ({
      kind: 'swap' as const,
      from,
      to,
      clean: false,
      reason,
      movedIds: [],
    });

    const slice = await this.prisma.player.findMany({
      where: { position: { gte: to, lte: from } },
      orderBy: { position: 'asc' },
      select: { id: true, name: true, position: true },
    });
    if (slice.length !== from - to + 1 || slice[0]?.id !== winnerId) {
      return notClean(
        'La escalerilla cambió desde ese partido (el ganador ya no está en el puesto que ganó).',
      );
    }

    const moved = slice.slice(1);
    const window = 2000; // mismas filas de la transacción de processWin
    const lostRows = await this.prisma.rankingHistory.findMany({
      where: {
        player_id: { in: moved.map((p) => p.id) },
        reason: 'challenge_lost',
        created_at: {
          gte: new Date(won.created_at.getTime() - window),
          lte: new Date(won.created_at.getTime() + window),
        },
      },
    });
    const allMatch = moved.every((p) =>
      lostRows.some(
        (r) =>
          r.player_id === p.id &&
          r.position === p.position &&
          r.old_position === p.position! - 1,
      ),
    );
    if (!allMatch) {
      return notClean(
        'La escalerilla cambió desde ese partido (los jugadores que bajaron ya no están donde quedaron).',
      );
    }

    // Nadie del tramo se movió después (otro partido, baja, reordenamiento).
    const lastOwnRow = Math.max(
      won.created_at.getTime(),
      ...lostRows.map((r) => r.created_at.getTime()),
    );
    const laterMoves = await this.prisma.rankingHistory.count({
      where: {
        player_id: { in: slice.map((p) => p.id) },
        created_at: { gt: new Date(lastOwnRow) },
      },
    });
    if (laterMoves > 0) {
      return notClean(
        'Alguno de los jugadores involucrados se movió en la escalerilla después de ese partido.',
      );
    }

    return {
      kind: 'swap',
      from,
      to,
      clean: true,
      movedIds: moved.map((p) => p.id),
    };
  }

  /**
   * Deshace el movimiento de escalerilla de un resultado (lo contrario de
   * `processWin`): el ganador vuelve a su puesto de antes y los que había
   * hecho bajar suben uno. Para el partido de ingreso, el ingresante sale de
   * la escalerilla y recupera el derecho a jugarlo.
   *
   * Solo se llama con un movimiento `clean` (ver `findWinMovement`).
   */
  async revertWinMovement(
    winnerId: string,
    movement: Awaited<ReturnType<ChallengeRulesService['findWinMovement']>>,
    entrantId?: string,
  ): Promise<void> {
    if (movement.kind === 'none') return;
    if (!movement.clean)
      throw new BadRequestException(
        movement.reason ?? 'No se puede deshacer el movimiento',
      );

    if (movement.kind === 'entry') {
      if (!entrantId) return;
      const entrant = await this.prisma.player.findUnique({
        where: { id: entrantId },
        select: { position: true },
      });
      if (entrant?.position != null) {
        await this.ladder.retire(entrantId, 'result_reverted');
      }
      await this.prisma.player.update({
        where: { id: entrantId },
        data: { entry_match_available: true },
      });
      return;
    }

    const { from, to, movedIds } = movement;
    const at = new Date();
    // Los que bajaron están hoy en to+1..from (ese es el orden de movedIds) y
    // vuelven a to..from-1. Ascendente: cada uno entra al hueco que dejó el
    // anterior, después de sacar al ganador al pivot 9999.
    await this.prisma.$transaction([
      this.prisma.rankingHistory.create({
        data: {
          player_id: winnerId,
          old_position: to,
          position: from,
          reason: 'result_reverted',
          created_at: at,
        },
      }),
      ...movedIds.map((id, i) =>
        this.prisma.rankingHistory.create({
          data: {
            player_id: id,
            old_position: to + 1 + i,
            position: to + i,
            reason: 'result_reverted',
            created_at: at,
          },
        }),
      ),
      this.prisma.player.update({
        where: { id: winnerId },
        data: { position: 9999 },
      }),
      ...movedIds.map((id, i) =>
        this.prisma.player.update({
          where: { id },
          data: { position: to + i },
        }),
      ),
      this.prisma.player.update({
        where: { id: winnerId },
        data: { position: from },
      }),
    ]);
  }

  /**
   * Lo contrario de `updateStats` + `applyPostMatchStatus`: resta el partido
   * de las estadísticas y quita la inmunidad/vulnerabilidad que dejó, si
   * todavía corre.
   */
  async revertStats(winnerId: string, loserId: string) {
    const now = new Date();
    const players = await this.prisma.player.findMany({
      where: { id: { in: [winnerId, loserId] } },
      select: {
        id: true,
        wins: true,
        losses: true,
        total_matches: true,
        immune_until: true,
        vulnerable_until: true,
      },
    });
    for (const p of players) {
      const isWinner = p.id === winnerId;
      const data: Prisma.PlayerUpdateInput = {};
      if (p.total_matches > 0) data.total_matches = { decrement: 1 };
      if (isWinner && p.wins > 0) data.wins = { decrement: 1 };
      if (!isWinner && p.losses > 0) data.losses = { decrement: 1 };
      if (isWinner && p.immune_until && p.immune_until > now)
        data.immune_until = null;
      if (!isWinner && p.vulnerable_until && p.vulnerable_until > now)
        data.vulnerable_until = null;
      await this.prisma.player.update({ where: { id: p.id }, data });
    }
  }

  /**
   * REGLA 4: Aplicar inmunidad y vulnerabilidad post-partido
   */
  /**
   * Inmunidad al ganador y vulnerabilidad al perdedor.
   *
   * `grantImmunity: false` para las victorias por W.O. (rechazo o no-respuesta):
   * la inmunidad premia haber jugado y ganado, no que el rival no se presentara.
   * El que desaira igual queda vulnerable — perdió el desafío.
   */
  async applyPostMatchStatus(
    winnerId: string,
    loserId: string,
    { grantImmunity = true }: { grantImmunity?: boolean } = {},
  ) {
    const winner = await this.prisma.player.findUnique({
      where: { id: winnerId },
    });
    const loser = await this.prisma.player.findUnique({
      where: { id: loserId },
    });

    if (!winner || !loser) {
      throw new BadRequestException('Jugador no encontrado');
    }

    // Ganador obtiene inmunidad 24 hrs (EXCEPTO si es pos 1 o ganó por W.O.)
    if (!grantImmunity) {
      console.log(`🚫 ${winner.name} ganó por W.O. — SIN inmunidad`);
    } else if (winner.position !== 1) {
      await this.prisma.player.update({
        where: { id: winnerId },
        data: {
          immune_until: add(new Date(), { hours: 24 }),
        },
      });
      console.log(
        `🛡️  ${winner.name} tiene inmunidad por 24 hrs (pos ${winner.position})`,
      );
    } else {
      console.log(`👑 ${winner.name} es #1 - SIN inmunidad`);
    }

    // Perdedor queda vulnerable 24 hrs
    await this.prisma.player.update({
      where: { id: loserId },
      data: {
        vulnerable_until: add(new Date(), { hours: 24 }),
      },
    });
    console.log(`⚠️  ${loser.name} vulnerable por 24 hrs`);
  }

  /**
   * REGLA 5: Verificar que el challenger NO esté vulnerable
   * (solo puede RECIBIR desafíos, no crear)
   */
  private validateNotVulnerable(challenger: Player): void {
    if (
      challenger.vulnerable_until &&
      challenger.vulnerable_until > new Date()
    ) {
      const hoursLeft = Math.ceil(
        (challenger.vulnerable_until.getTime() - Date.now()) / (1000 * 60 * 60),
      );

      throw new BadRequestException(
        `No puedes desafiar mientras estés vulnerable. Podrás desafiar de nuevo en ${hoursLeft} hora(s).`,
      );
    }
  }

  /**
   * Actualizar estadísticas de ambos jugadores
   */
  async updateStats(winnerId: string, loserId: string) {
    await this.prisma.player.update({
      where: { id: winnerId },
      data: {
        total_matches: { increment: 1 },
        wins: { increment: 1 },
      },
    });

    await this.prisma.player.update({
      where: { id: loserId },
      data: {
        total_matches: { increment: 1 },
        losses: { increment: 1 },
      },
    });

    // Un partido jugado de verdad limpia el historial de ausencias de ambos:
    // el castigo apunta a quien se ausenta seguido, no a quien falló una vez.
    await this.prisma.player.updateMany({
      where: { id: { in: [winnerId, loserId] } },
      data: { no_response_count: 0 },
    });
  }

  /**
   * Último partido JUGADO entre dos jugadores, si fue dentro del período de
   * espera. Devuelve los días que faltan, o null si ya puede volver a retarlo.
   */
  async rematchCooldownDays(
    playerId: string,
    opponentId: string,
  ): Promise<number | null> {
    const since = new Date(
      Date.now() - REMATCH_COOLDOWN_DAYS * 24 * 60 * 60 * 1000,
    );
    const last = await this.prisma.challenge.findFirst({
      where: {
        status: 'completed',
        winner_id: { not: null },
        played_at: { gte: since },
        OR: [
          { challenger_id: playerId, challenged_id: opponentId },
          { challenger_id: opponentId, challenged_id: playerId },
        ],
      },
      orderBy: { played_at: 'desc' },
      select: { played_at: true },
    });
    if (!last?.played_at) return null;

    const transcurridos =
      (Date.now() - last.played_at.getTime()) / (24 * 60 * 60 * 1000);
    const faltan = Math.ceil(REMATCH_COOLDOWN_DAYS - transcurridos);
    return faltan > 0 ? faltan : null;
  }

  /**
   * REGLA: no repetir el mismo cruce antes de que pasen los días de espera.
   * Empuja a variar de rival en vez de insistirle al mismo.
   */
  private async validateNotRecentOpponent(
    challenger: Player,
    challenged: Player,
  ): Promise<void> {
    const faltan = await this.rematchCooldownDays(challenger.id, challenged.id);
    if (faltan === null) return;
    throw new BadRequestException(
      `Ya jugaste con ${challenged.name} hace poco. Puedes volver a desafiarlo en ` +
        `${faltan} ${faltan === 1 ? 'día' : 'días'}.`,
    );
  }

  // ───────────────────── Partido de ingreso ─────────────────────

  /**
   * El puesto más alto al que puede apuntar un partido de ingreso.
   * Configurable desde el panel de admin.
   */
  async entryMatchTopLimit(): Promise<number> {
    const config = await this.prisma.systemConfig.findUnique({
      where: { key: ENTRY_MATCH_TOP_LIMIT_KEY },
    });
    const value = Number(config?.value);
    return Number.isFinite(value) && value >= 1
      ? Math.floor(value)
      : DEFAULT_ENTRY_MATCH_TOP_LIMIT;
  }

  async setEntryMatchTopLimit(limit: number): Promise<number> {
    if (!Number.isFinite(limit) || limit < 1)
      throw new BadRequestException('El tope debe ser un puesto válido (≥ 1)');
    const value = String(Math.floor(limit));
    await this.prisma.systemConfig.upsert({
      where: { key: ENTRY_MATCH_TOP_LIMIT_KEY },
      update: { value, updated_at: new Date() },
      create: { key: ENTRY_MATCH_TOP_LIMIT_KEY, value },
    });
    return Math.floor(limit);
  }

  /**
   * Rivales a los que puede apuntar quien tiene su partido de ingreso
   * pendiente: cualquiera de la escalerilla del tope hacia abajo, que no esté
   * ocupado con otro desafío ni inmune.
   */
  async getEntryMatchTargets(entrantId: string) {
    const entrant = await this.prisma.player.findUnique({
      where: { id: entrantId },
      select: { id: true, name: true, entry_match_available: true },
    });
    if (!entrant) throw new BadRequestException('Jugador no encontrado');

    const limit = await this.entryMatchTopLimit();
    if (!entrant.entry_match_available)
      return { available: false, pending: null, top_limit: limit, targets: [] };

    // Si ya lo pidió, la pantalla muestra el partido en curso en vez de la
    // lista: no puede elegir dos rivales.
    const pending = await this.prisma.challenge.findFirst({
      where: {
        challenger_id: entrantId,
        type: 'entry',
        status: { in: ['pending', 'accepted'] },
      },
      select: {
        id: true,
        status: true,
        accept_deadline: true,
        play_deadline: true,
        challenged: { select: { id: true, name: true, position: true } },
      },
    });
    if (pending)
      return { available: true, pending, top_limit: limit, targets: [] };

    const candidates = await this.prisma.player.findMany({
      where: { position: { gte: limit, lt: 1000 } },
      orderBy: { position: 'asc' },
      select: {
        id: true,
        name: true,
        position: true,
        avatar_url: true,
        immune_until: true,
      },
    });

    const busy = await this.prisma.challenge.findMany({
      where: { status: { in: ['pending', 'accepted'] } },
      select: { challenger_id: true, challenged_id: true },
    });
    const occupied = new Set(
      busy.flatMap((c) => [c.challenger_id, c.challenged_id]),
    );

    const now = new Date();
    return {
      available: true,
      pending: null,
      top_limit: limit,
      targets: candidates
        .filter(
          (p) =>
            !occupied.has(p.id) && !(p.immune_until && p.immune_until > now),
        )
        .map(({ immune_until, ...p }) => p),
    };
  }

  /**
   * Validación del partido de ingreso. No corren las reglas normales de
   * escalerilla (fila, vulnerabilidad, rematch): el ingresante no tiene puesto
   * todavía, justamente lo está jugando.
   */
  async validateEntryChallenge(entrantId: string, targetId: string) {
    const [entrant, target] = await Promise.all([
      this.prisma.player.findUnique({ where: { id: entrantId } }),
      this.prisma.player.findUnique({ where: { id: targetId } }),
    ]);
    if (!entrant || !target)
      throw new BadRequestException('Jugador no encontrado');
    if (entrantId === targetId)
      throw new BadRequestException('No puedes desafiarte a ti mismo');

    if (!entrant.entry_match_available)
      throw new BadRequestException(
        'No tienes un partido de ingreso disponible. Se habilita al entrar al ' +
          'club o al reincorporarte a la escalerilla.',
      );
    if (entrant.position != null)
      throw new BadRequestException(
        'Ya estás en la escalerilla: te toca desafiar con las reglas normales.',
      );
    if (target.position == null || target.position >= 1000)
      throw new BadRequestException(
        `${target.name} no está en la escalerilla.`,
      );

    const limit = await this.entryMatchTopLimit();
    if (target.position < limit)
      throw new BadRequestException(
        `El partido de ingreso se juega del puesto #${limit} hacia abajo. ` +
          `${target.name} está #${target.position}.`,
      );

    await this.validateNotOccupied(entrantId, entrant.name);
    await this.validateNotOccupied(targetId, target.name);
    this.validateImmunity(target);

    return { entrant, target };
  }

  /** El desafío es un partido de ingreso, o `null` si es uno normal. */
  private async entryChallenge(challengeId: string) {
    const challenge = await this.prisma.challenge.findUnique({
      where: { id: challengeId },
      select: {
        id: true,
        type: true,
        challenger_id: true,
        challenged_id: true,
      },
    });
    return challenge?.type === 'entry' ? challenge : null;
  }

  /**
   * Movimiento del partido de ingreso: si el ingresante gana toma el puesto
   * del rival (que baja uno, junto con todos los de abajo); si pierde, entra
   * último de toda la escalerilla. En los dos casos gasta su única oportunidad.
   *
   * Es distinto del corrimiento normal porque el ingresante no tiene puesto
   * del que salir: no se "sube" desde ningún lado, se inserta.
   */
  async processEntryOutcome(
    entrantId: string,
    targetId: string,
    entrantWon: boolean,
  ) {
    const target = await this.prisma.player.findUnique({
      where: { id: targetId },
      select: { position: true },
    });

    if (entrantWon && target?.position != null) {
      await this.ladder.insertAt(entrantId, target.position, 'entry_match_won');
    } else {
      await this.ladder.sendToBottom(entrantId, 'entry_match_lost');
    }

    // Una sola oportunidad: gane o pierda, el derecho se gasta.
    await this.prisma.player.update({
      where: { id: entrantId },
      data: { entry_match_available: false },
    });
  }

  /**
   * Si el desafío es de ingreso, aplica su movimiento y avisa que ya está
   * resuelto. Los flujos normales (resultado, rechazo, no-respuesta, cron)
   * llaman a esto primero y así no duplican la regla en cinco lugares.
   */
  async handleIfEntryMatch(
    challengeId: string,
    winnerId: string,
  ): Promise<boolean> {
    const entry = await this.entryChallenge(challengeId);
    if (!entry) return false;
    await this.processEntryOutcome(
      entry.challenger_id,
      entry.challenged_id,
      winnerId === entry.challenger_id,
    );
    return true;
  }

  // ───────────────── Desaires: rechazo y no-respuesta ─────────────────

  /**
   * Movimiento cuando el desafiado se desaira (rechaza o deja vencer el plazo).
   *
   * El que desaira BAJA al puesto del desafiante y todos los del medio suben
   * uno para tapar el hueco. Ojo: no es lo mismo que ganar un partido — el
   * desafiante sube un solo puesto, no salta al del rival.
   *
   *   #10 desafía al #6 y el #6 desaira:
   *     #6 Beltrán → #10   ·   #7,#8,#9 suben uno   ·   #10 desafiante → #9
   *
   * Todo dentro de una transacción, con pivot a 9999 para no colisionar
   * (las posiciones son únicas por convención, sin constraint que lo imponga).
   */
  async processDecline(
    challengeId: string,
    challengerId: string,
    declinerId: string,
    reason: 'challenge_rejected' | 'challenge_not_answered',
  ): Promise<void> {
    // Desairar un partido de ingreso lo pierde: el ingresante toma el puesto.
    if (await this.handleIfEntryMatch(challengeId, challengerId)) return;

    const challenger = await this.prisma.player.findUnique({
      where: { id: challengerId },
    });
    const decliner = await this.prisma.player.findUnique({
      where: { id: declinerId },
    });
    if (!challenger || !decliner) {
      throw new BadRequestException('Jugador no encontrado');
    }
    if (challenger.position == null || decliner.position == null) {
      return; // alguno está fuera de la escalerilla: nada que mover
    }
    // Si el que desaira ya estaba más abajo, no hay nada que corregir.
    if (decliner.position >= challenger.position) return;

    const targetPosition = challenger.position;
    const vacated = decliner.position;

    // Todos los que quedan entre el hueco y el desafiante (ambos incluidos)
    // suben un puesto. Orden ascendente: cada uno entra al hueco que dejó el
    // anterior.
    const shifting = await this.prisma.player.findMany({
      where: { position: { gt: vacated, lte: targetPosition } },
      orderBy: { position: 'asc' },
    });

    await this.prisma.$transaction([
      ...shifting.map((p) =>
        this.prisma.rankingHistory.create({
          data: {
            player_id: p.id,
            old_position: p.position,
            position: p.position - 1,
            reason,
          },
        }),
      ),
      this.prisma.rankingHistory.create({
        data: {
          player_id: decliner.id,
          old_position: vacated,
          position: targetPosition,
          reason,
        },
      }),
      // Pivot: libera el puesto del que desaira antes de correr al resto.
      this.prisma.player.update({
        where: { id: decliner.id },
        data: { position: 9999 },
      }),
      ...shifting.map((p) =>
        this.prisma.player.update({
          where: { id: p.id },
          data: { position: p.position - 1 },
        }),
      ),
      this.prisma.player.update({
        where: { id: decliner.id },
        data: { position: targetPosition },
      }),
    ]);

    console.log(
      `📍 ${decliner.name} desairó (${reason}): #${vacated} → #${targetPosition}, ` +
        `${shifting.length} jugador(es) suben uno`,
    );
  }

  /**
   * Castigo por ausencias repetidas. A la 2ª no-respuesta el jugador cae al
   * último puesto de su categoría; de ahí en adelante, cada no-respuesta lo
   * manda al último de la categoría siguiente, hasta el fondo de la escalerilla.
   *
   * Devuelve la posición nueva, o null si todavía no corresponde castigo.
   */
  async applyNoResponsePenalty(
    playerId: string,
    scheme: 'legacy4' | 'v2' = 'v2',
  ): Promise<number | null> {
    const player = await this.prisma.player.update({
      where: { id: playerId },
      data: { no_response_count: { increment: 1 } },
    });
    if (
      player.position == null ||
      player.no_response_count < NO_RESPONSES_BEFORE_DEMOTION
    ) {
      return null;
    }

    // La 2ª no-respuesta cae al fondo de su categoría; cada una siguiente baja
    // una categoría más.
    const extraDrops = player.no_response_count - NO_RESPONSES_BEFORE_DEMOTION;
    let category = categoryOf(player.position, scheme);
    if (!category) return null;
    for (let i = 0; i < extraDrops; i++) {
      const below = nextCategoryDown(category, scheme);
      if (!below) break; // ya está en la última categoría
      category = below;
    }

    const bounds = categoryBounds(category, scheme);
    if (!bounds) return null;

    const lastActive = await this.prisma.player.findFirst({
      where: { position: { gte: 1, lt: 1000 } },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const ladderEnd = lastActive?.position ?? player.position;
    // El fondo de la categoría, sin pasarse del final real de la escalerilla.
    const target = Math.min(bounds.to ?? ladderEnd, ladderEnd);

    if (target <= player.position) return null; // ya estaba igual o más abajo

    await this.dropTo(
      player.id,
      player.position,
      target,
      'no_response_penalty',
    );
    console.log(
      `⬇️  ${player.name}: ${player.no_response_count}ª no-respuesta → ` +
        `último de categoría ${category} (#${target})`,
    );
    return target;
  }

  /**
   * Baja a un jugador hasta `target`, subiendo un puesto a todos los que
   * quedan en el medio. Mismo patrón de pivot que processDecline.
   */
  private async dropTo(
    playerId: string,
    from: number,
    to: number,
    reason: string,
  ): Promise<void> {
    const shifting = await this.prisma.player.findMany({
      where: { position: { gt: from, lte: to } },
      orderBy: { position: 'asc' },
    });

    await this.prisma.$transaction([
      ...shifting.map((p) =>
        this.prisma.rankingHistory.create({
          data: {
            player_id: p.id,
            old_position: p.position,
            position: p.position - 1,
            reason,
          },
        }),
      ),
      this.prisma.rankingHistory.create({
        data: { player_id: playerId, old_position: from, position: to, reason },
      }),
      this.prisma.player.update({
        where: { id: playerId },
        data: { position: 9999 },
      }),
      ...shifting.map((p) =>
        this.prisma.player.update({
          where: { id: p.id },
          data: { position: p.position - 1 },
        }),
      ),
      this.prisma.player.update({
        where: { id: playerId },
        data: { position: to },
      }),
    ]);
  }

  // ────────────────────────── Validez del W.O. ──────────────────────────

  /**
   * ¿Le cuenta a este desafiante un W.O.?
   *
   * Después de ganar uno necesita 3 partidos jugados de verdad para que otro
   * valga; si no, nadie escalaría a punta de rivales que no contestan. Cuando
   * no cuenta, el desafío se anula y no se mueve nadie (tampoco se castiga al
   * ausente).
   */
  async canClaimWalkover(challengerId: string): Promise<boolean> {
    const player = await this.prisma.player.findUnique({
      where: { id: challengerId },
      select: { last_wo_win_at: true },
    });
    if (!player?.last_wo_win_at) return true; // nunca ganó por W.O.

    const playedSince = await this.prisma.challenge.count({
      where: {
        status: 'completed',
        winner_id: { not: null },
        played_at: { gt: player.last_wo_win_at },
        OR: [{ challenger_id: challengerId }, { challenged_id: challengerId }],
      },
    });
    return playedSince >= MATCHES_TO_REVALIDATE_WO;
  }

  /** Marca que este jugador acaba de ganar por W.O. (arranca su contador). */
  async recordWalkoverWin(challengerId: string): Promise<void> {
    await this.prisma.player.update({
      where: { id: challengerId },
      data: { last_wo_win_at: new Date() },
    });
  }
}
