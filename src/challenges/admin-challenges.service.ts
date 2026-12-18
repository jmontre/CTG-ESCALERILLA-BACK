import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ChallengeRulesService } from './challenge-rules.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AchievementsService } from '../achievements/achievements.service';
import { whatsappService } from '../notifications/whatsapp.service';

@Injectable()
export class AdminChallengesService {
  constructor(
    private prisma: PrismaService,
    private rules: ChallengeRulesService,
    private notificationsService: NotificationsService,
    private achievements: AchievementsService,
  ) {}

  /** Dispara notificaciones sin bloquear la respuesta HTTP (igual que ChallengesService). */
  private notifyAsync(task: () => Promise<void>) {
    void task().catch((e) =>
      console.error('⚠️ Error notificaciones (async):', e),
    );
  }

  private loadWithPlayers(challengeId: string) {
    return this.prisma.challenge.findUnique({
      where: { id: challengeId },
      include: { challenger: true, challenged: true },
    });
  }

  async resolveChallenge(
    challengeId: string,
    winnerId: string,
    score: string,
    opts: { keepPositions?: boolean } = {},
  ) {
    const challenge = await this.prisma.challenge.findUnique({
      where: { id: challengeId },
      include: { challenger: true, challenged: true },
    });
    if (!challenge) throw new NotFoundException('Desafío no encontrado');

    if (
      winnerId !== challenge.challenger_id &&
      winnerId !== challenge.challenged_id
    ) {
      throw new BadRequestException(
        'El ganador debe ser uno de los jugadores del desafío',
      );
    }
    // Ya completado ("Editar resultado" en el panel, o el segundo clic de
    // una resolución lenta): NO se vuelve a aplicar encima. Volver a correr
    // updateStats sumaba otra victoria y otra derrota cada vez — pasó 4 veces
    // en una semana. Con el mismo ganador solo se corrige el marcador; con
    // otro ganador se deshace el resultado anterior y se aplica el nuevo.
    if (challenge.status === 'completed') {
      if (challenge.winner_id !== winnerId) {
        return this.changeWinner(challenge, winnerId, score, opts);
      }
      return this.prisma.challenge.update({
        where: { id: challengeId },
        data: { final_score: score },
        include: { challenger: true, challenged: true },
      });
    }

    const loserId =
      winnerId === challenge.challenger_id
        ? challenge.challenged_id
        : challenge.challenger_id;
    // Posiciones ANTES del corrimiento (processWin) — para detectar si hubo swap.
    const oldWinnerPosition =
      winnerId === challenge.challenger_id
        ? challenge.challenger.position
        : challenge.challenged.position;
    const oldLoserPosition =
      loserId === challenge.challenger_id
        ? challenge.challenger.position
        : challenge.challenged.position;

    // Claim atómico ANTES de cualquier efecto (ver CLAUDE.md): el UPDATE
    // condicionado por el estado leído es la exclusión mutua. Si dos peticiones
    // leyeron el mismo estado, solo una lo reclama; la otra no aplica nada.
    const now = new Date();
    const claimed = await this.prisma.challenge.updateMany({
      where: { id: challengeId, status: challenge.status },
      data: {
        status: 'completed',
        winner_id: winnerId,
        final_score: score,
        resolved_at: now,
        played_at: challenge.played_at || now,
      },
    });
    if (claimed.count === 0) {
      throw new ConflictException(
        'Este desafío acaba de ser resuelto por otra solicitud. Recarga el panel para ver el resultado.',
      );
    }

    let updated: Awaited<ReturnType<typeof this.loadWithPlayers>>;
    try {
      // Misma lógica que el flujo normal: corrimiento + historial + inmunidad/vulnerabilidad + stats
      await this.rules.processWin(challengeId, winnerId, loserId);
      await this.rules.applyPostMatchStatus(winnerId, loserId);
      await this.rules.updateStats(winnerId, loserId);

      // Logros: mismo trato que el flujo normal de doble confirmación.
      await this.achievements.evaluateAfterChallenge({
        winnerId,
        loserId,
        score,
        oldWinnerPosition,
        oldLoserPosition,
      });

      // Liberar la reserva del desafío (igual que processDoubleConfirmation)
      await this.prisma.reservation.updateMany({
        where: { challenge_id: challengeId, status: 'active' },
        data: {
          status: 'cancelled',
          cancelled_at: new Date(),
          cancel_reason: 'Partido completado',
        },
      });

      // Relectura para tener las posiciones ya corridas (el estado lo fijó el claim).
      updated = await this.loadWithPlayers(challengeId);
      if (!updated) throw new NotFoundException('Desafío no encontrado');
    } catch (error) {
      console.error('❌ Error resolviendo desafío desde admin:', error);
      // Soltar el claim, igual que processDoubleConfirmation: si no, el desafío
      // quedaba "completado" sin estadísticas, y el reintento caía en "ya
      // completado, solo corrijo el marcador" — nunca se aplicaban. Solo se
      // revierte si sigue siendo el estado que dejó este claim.
      await this.prisma.challenge
        .updateMany({
          where: { id: challengeId, status: 'completed', winner_id: winnerId },
          data: {
            status: challenge.status,
            winner_id: challenge.winner_id ?? null,
            final_score: challenge.final_score ?? null,
            played_at: challenge.played_at ?? null,
            resolved_at: challenge.resolved_at ?? null,
          },
        })
        .catch((e) => console.error('⚠️ Error soltando el claim:', e));
      throw error;
    }

    const winnerName =
      winnerId === updated.challenger_id
        ? updated.challenger.name
        : updated.challenged.name;
    const loserName =
      loserId === updated.challenger_id
        ? updated.challenger.name
        : updated.challenged.name;
    const winnerPosition =
      winnerId === updated.challenger_id
        ? updated.challenger.position
        : updated.challenged.position;
    const loserPosition =
      loserId === updated.challenger_id
        ? updated.challenger.position
        : updated.challenged.position;

    this.notifyAsync(async () => {
      // El resultado se anuncia al grupo igual que en el flujo normal. Antes
      // solo lo hacía `processDoubleConfirmation`, así que un partido resuelto
      // por la comisión —una disputa, o un resultado cargado a mano— no se
      // enteraba nadie: la escalerilla cambiaba sin explicación.
      const groupId = process.env.WHATSAPP_GROUP_ID;
      if (groupId) {
        await whatsappService.sendGroupMessage(
          groupId,
          `🎾 *Escalerilla CTG — Resultado*\n\n` +
            `🏆 *${winnerName}* venció a *${loserName}*\n` +
            `📊 Score: *${score}*\n\n` +
            `📈 Nuevas posiciones:\n` +
            `  • ${winnerName}: #${winnerPosition}\n` +
            `  • ${loserName}: #${loserPosition}`,
        );
      }

      // positionsSwapped: misma condición que ChallengeRulesService.processWin.
      await this.notificationsService.notifyMatchResult({
        winnerId,
        loserId,
        winnerName,
        loserName,
        score,
        positionsSwapped: oldWinnerPosition > oldLoserPosition,
        winnerPosition,
        loserPosition,
      });
    });

    return updated;
  }

  /**
   * Revisa si el movimiento de escalerilla de un resultado se puede deshacer.
   * Si no (la escalerilla cambió después) y el admin no pidió dejar las
   * posiciones como están, responde 409 con `code: 'LADDER_CHANGED'` para que
   * el panel le pregunte.
   */
  private async movementOrConflict(
    challenge: NonNullable<Awaited<ReturnType<typeof this.loadWithPlayers>>>,
    keepPositions: boolean,
  ) {
    const movement = await this.rules.findWinMovement(challenge);
    if (movement.kind !== 'none' && !movement.clean && !keepPositions) {
      throw new ConflictException({
        statusCode: 409,
        code: 'LADDER_CHANGED',
        message:
          `${movement.reason} Las posiciones no se pueden devolver solas sin desordenar ` +
          'esos otros cambios. Puedes seguir dejando las posiciones como están ' +
          '(y corregirlas a mano en el editor de la escalerilla).',
      });
    }
    return movement;
  }

  /** Puestos de ambos jugadores, para los avisos. */
  private async positionsOf(ids: string[]) {
    const players = await this.prisma.player.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, position: true },
    });
    return new Map(players.map((p) => [p.id, p]));
  }

  /**
   * Cambia el ganador de un desafío ya completado (el resultado se cargó al
   * revés). Deshace el resultado anterior —posiciones, estadísticas,
   * inmunidad/vulnerabilidad— y aplica el nuevo igual que el flujo normal.
   */
  private async changeWinner(
    challenge: NonNullable<Awaited<ReturnType<typeof this.loadWithPlayers>>>,
    winnerId: string,
    score: string,
    { keepPositions = false }: { keepPositions?: boolean },
  ) {
    const oldWinnerId = challenge.winner_id!;
    const oldLoserId =
      oldWinnerId === challenge.challenger_id
        ? challenge.challenged_id
        : challenge.challenger_id;
    const loserId = oldWinnerId; // el nuevo perdedor es el ganador anterior

    const movement = await this.movementOrConflict(challenge, keepPositions);

    // Claim: solo una petición cambia el ganador (doble clic del admin).
    const now = new Date();
    const claimed = await this.prisma.challenge.updateMany({
      where: { id: challenge.id, status: 'completed', winner_id: oldWinnerId },
      data: { winner_id: winnerId, final_score: score, resolved_at: now },
    });
    if (claimed.count === 0) {
      throw new ConflictException(
        'Este resultado acaba de ser modificado por otra solicitud. Recarga el panel.',
      );
    }

    if (!keepPositions) {
      await this.rules.revertWinMovement(
        oldWinnerId,
        movement,
        challenge.challenger_id,
      );
    }
    await this.rules.revertStats(oldWinnerId, oldLoserId);

    if (!keepPositions) {
      await this.rules.processWin(challenge.id, winnerId, loserId);
    }
    await this.rules.applyPostMatchStatus(winnerId, loserId);
    await this.rules.updateStats(winnerId, loserId);

    const updated = await this.loadWithPlayers(challenge.id);
    if (!updated) throw new NotFoundException('Desafío no encontrado');
    const pos = await this.positionsOf([winnerId, loserId]);
    const winner = pos.get(winnerId)!;
    const loser = pos.get(loserId)!;

    this.notifyAsync(async () => {
      const groupId = process.env.WHATSAPP_GROUP_ID;
      if (groupId) {
        await whatsappService.sendGroupMessage(
          groupId,
          `🎾 *Escalerilla CTG — Resultado corregido*\n\n` +
            `La comisión corrigió el partido ${winner.name} vs ${loser.name}.\n` +
            `🏆 Ganó *${winner.name}* · 📊 Score: *${score}*\n\n` +
            (keepPositions
              ? `Las posiciones no cambiaron.`
              : `📈 Posiciones:\n  • ${winner.name}: #${winner.position}\n  • ${loser.name}: #${loser.position}`),
        );
      }
      for (const p of [winner, loser]) {
        await this.notificationsService.create(p.id, {
          type: 'result_confirmed',
          title: 'Resultado corregido',
          body:
            `La comisión corrigió tu partido: ganó ${winner.name} (${score}).` +
            (p.position != null ? ` Tu posición: #${p.position}.` : ''),
          action_path: '/historial',
        });
      }
    });

    return updated;
  }

  /**
   * Borra el resultado de un desafío (se cargó mal): el desafío vuelve a
   * "por jugar" con los resultados vacíos, para que los jugadores lo vuelvan
   * a ingresar. Si ya estaba completado, se deshace todo lo que hizo el
   * resultado: posiciones, estadísticas, inmunidad y vulnerabilidad.
   *
   * El plazo para jugar se estira a 48 h si ya venció, o el cron lo vencería
   * en la siguiente pasada y castigaría al desafiante por "no jugar".
   */
  async deleteResult(
    challengeId: string,
    {
      keepPositions = false,
      playerId,
    }: { keepPositions?: boolean; playerId?: string } = {},
  ) {
    const challenge = await this.loadWithPlayers(challengeId);
    if (!challenge) throw new NotFoundException('Desafío no encontrado');
    if (playerId) return this.deletePlayerReport(challenge, playerId);

    const hasPartialResult =
      challenge.status === 'accepted' &&
      (challenge.challenger_result != null ||
        challenge.challenged_result != null);
    if (
      challenge.status !== 'completed' &&
      challenge.status !== 'disputed' &&
      !hasPartialResult
    ) {
      throw new BadRequestException(
        'Este desafío no tiene un resultado ingresado que borrar.',
      );
    }
    if (challenge.status === 'completed' && !challenge.winner_id) {
      throw new BadRequestException('Este desafío no tiene ganador cargado.');
    }

    const wasCompleted = challenge.status === 'completed';
    const movement = wasCompleted
      ? await this.movementOrConflict(challenge, keepPositions)
      : ({ kind: 'none' } as const);

    const now = new Date();
    const minDeadline = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    const playDeadline =
      challenge.play_deadline > minDeadline
        ? challenge.play_deadline
        : minDeadline;

    const claimed = await this.prisma.challenge.updateMany({
      where: {
        id: challengeId,
        status: challenge.status,
        winner_id: challenge.winner_id,
      },
      data: {
        status: 'accepted',
        winner_id: null,
        final_score: null,
        challenger_result: Prisma.DbNull,
        challenged_result: Prisma.DbNull,
        results_match: null,
        first_result_at: null,
        played_at: null,
        resolved_at: null,
        play_deadline: playDeadline,
        accepted_at: challenge.accepted_at ?? now,
      },
    });
    if (claimed.count === 0) {
      throw new ConflictException(
        'Este desafío acaba de cambiar. Recarga el panel y vuelve a intentarlo.',
      );
    }

    if (wasCompleted) {
      const winnerId = challenge.winner_id!;
      const loserId =
        winnerId === challenge.challenger_id
          ? challenge.challenged_id
          : challenge.challenger_id;
      if (!keepPositions) {
        await this.rules.revertWinMovement(
          winnerId,
          movement,
          challenge.challenger_id,
        );
      }
      await this.rules.revertStats(winnerId, loserId);
    }

    const pos = await this.positionsOf([
      challenge.challenger_id,
      challenge.challenged_id,
    ]);
    const a = pos.get(challenge.challenger_id)!;
    const b = pos.get(challenge.challenged_id)!;
    const positionsReverted =
      wasCompleted && !keepPositions && movement.kind !== 'none';

    this.notifyAsync(async () => {
      if (wasCompleted) {
        const groupId = process.env.WHATSAPP_GROUP_ID;
        if (groupId) {
          await whatsappService.sendGroupMessage(
            groupId,
            `🎾 *Escalerilla CTG — Resultado anulado*\n\n` +
              `La comisión borró el resultado de ${a.name} vs ${b.name} porque se ingresó mal. ` +
              `El partido queda pendiente de resultado.` +
              (positionsReverted
                ? `\n\n📈 Posiciones restauradas:\n  • ${a.name}: #${a.position}\n  • ${b.name}: #${b.position}`
                : ''),
          );
        }
      }
      for (const p of [a, b]) {
        await this.notificationsService.create(p.id, {
          type: 'result_disputed',
          title: 'Resultado borrado',
          body:
            `La comisión borró el resultado de tu desafío ${a.name} vs ${b.name}. ` +
            `Vuelvan a ingresarlo en la app.`,
          action_path: '/fixture',
        });
      }
    });

    return {
      message: wasCompleted
        ? positionsReverted
          ? 'Resultado borrado. Posiciones y estadísticas restauradas; el desafío vuelve a estar por jugar.'
          : 'Resultado borrado y estadísticas restauradas; el desafío vuelve a estar por jugar.' +
            (keepPositions ? ' Las posiciones quedaron como estaban.' : '')
        : 'Resultados ingresados borrados; los jugadores pueden volver a ingresarlo.',
      positions_reverted: positionsReverted,
      challenge: await this.loadWithPlayers(challengeId),
    };
  }

  /**
   * Borra solo lo que ingresó UN jugador (se equivocó al cargarlo), dejando
   * el del otro. Solo mientras el desafío no está completado: si estaba en
   * disputa vuelve a "por jugar" con el reporte que queda, y el que se borró
   * puede volver a ingresarlo. Si queda un reporte, su plazo de 4 h para la
   * auto-validación vuelve a contar desde ahora, para que el otro alcance a
   * corregir el suyo.
   */
  private async deletePlayerReport(
    challenge: NonNullable<Awaited<ReturnType<typeof this.loadWithPlayers>>>,
    playerId: string,
  ) {
    const isChallenger = playerId === challenge.challenger_id;
    if (!isChallenger && playerId !== challenge.challenged_id)
      throw new BadRequestException('Ese jugador no es parte del desafío.');
    if (challenge.status === 'completed')
      throw new BadRequestException(
        'Este desafío ya está completado: borra el resultado completo.',
      );
    if (challenge.status !== 'accepted' && challenge.status !== 'disputed')
      throw new BadRequestException(
        'Este desafío no tiene resultados ingresados que borrar.',
      );
    const own = isChallenger
      ? challenge.challenger_result
      : challenge.challenged_result;
    const other = isChallenger
      ? challenge.challenged_result
      : challenge.challenger_result;
    if (own == null)
      throw new BadRequestException('Ese jugador no ha ingresado resultado.');

    const claimed = await this.prisma.challenge.updateMany({
      where: {
        id: challenge.id,
        status: challenge.status,
        [isChallenger ? 'challenger_result' : 'challenged_result']: {
          not: Prisma.DbNull,
        },
      },
      data: {
        status: 'accepted',
        [isChallenger ? 'challenger_result' : 'challenged_result']:
          Prisma.DbNull,
        results_match: null,
        first_result_at: other != null ? new Date() : null,
      },
    });
    if (claimed.count === 0)
      throw new ConflictException(
        'Este desafío acaba de cambiar. Recarga el panel y vuelve a intentarlo.',
      );

    const name = isChallenger
      ? challenge.challenger.name
      : challenge.challenged.name;
    this.notifyAsync(async () => {
      await this.notificationsService.create(playerId, {
        type: 'result_disputed',
        title: 'Resultado borrado',
        body:
          `La comisión borró el resultado que ingresaste en el desafío ` +
          `${challenge.challenger.name} vs ${challenge.challenged.name}. Vuelve a ingresarlo en la app.`,
        action_path: '/fixture',
      });
    });

    return {
      message: `Se borró el resultado que ingresó ${name}. Puede volver a ingresarlo.`,
      positions_reverted: false,
      challenge: await this.loadWithPlayers(challenge.id),
    };
  }

  /**
   * Anula los desafíos abiertos de un jugador, **sin efectos**: nadie sube,
   * nadie baja, nadie gana por W.O. y no se tocan las estadísticas.
   *
   * La usa la baja de cuenta. Sin esto, el desafío quedaba vivo y el cron lo
   * vencía igual: movía posiciones por un partido contra alguien que ya no
   * está en el club, dándole un W.O. al rival o penalizándolo por no jugar.
   *
   * Al rival se le avisa, porque estaba esperando ese partido.
   */
  async cancelOpenForPlayer(playerId: string, reason: string) {
    const abiertos = await this.prisma.challenge.findMany({
      where: {
        OR: [{ challenger_id: playerId }, { challenged_id: playerId }],
        status: { in: ['pending', 'accepted'] },
      },
      include: {
        challenger: { select: { id: true, name: true } },
        challenged: { select: { id: true, name: true } },
      },
    });

    const rivales: string[] = [];
    for (const challenge of abiertos) {
      // Claim atómico: si el cron lo está venciendo en este mismo momento, uno
      // de los dos pierde y no se procesa dos veces (ver CLAUDE.md).
      const claimed = await this.prisma.challenge.updateMany({
        where: { id: challenge.id, status: { in: ['pending', 'accepted'] } },
        data: {
          status: 'cancelled',
          resolved_at: new Date(),
          final_score: reason,
          // Sin fecha: el partido no se va a jugar, y dejarla puesta hacía que
          // el fixture mostrara día y hora de un desafío ya anulado.
          scheduled_date: null,
        },
      });
      if (claimed.count === 0) continue;

      // La cancha que hubieran reservado para jugarlo queda libre, sin importar
      // cuál de los dos la sacó.
      await this.prisma.reservation.updateMany({
        where: { challenge_id: challenge.id, status: 'active' },
        data: {
          status: 'cancelled',
          cancelled_at: new Date(),
          cancel_reason: reason,
        },
      });

      const rival =
        challenge.challenger_id === playerId
          ? challenge.challenged
          : challenge.challenger;
      rivales.push(rival.name);

      this.notifyAsync(async () => {
        await this.notificationsService.create(rival.id, {
          type: 'challenge_cancelled',
          title: 'Desafío anulado',
          body:
            `Tu desafío con ${challenge.challenger_id === playerId ? challenge.challenger.name : challenge.challenged.name} ` +
            `se anuló porque dejó el club. No cuenta como partido y no cambia tu posición.`,
          action_path: '/fixture',
        });
      });
    }

    return { cancelled: rivales.length, rivals: rivales };
  }

  async cancelChallenge(challengeId: string) {
    const challenge = await this.prisma.challenge.findUnique({
      where: { id: challengeId },
      include: { challenger: true, challenged: true },
    });

    if (!challenge) {
      throw new NotFoundException('Desafío no encontrado');
    }

    // Si estaba completado, revertir estadísticas
    if (challenge.status === 'completed' && challenge.winner_id) {
      const winnerId = challenge.winner_id;
      const loserId =
        winnerId === challenge.challenger_id
          ? challenge.challenged_id
          : challenge.challenger_id;

      const winner = await this.prisma.player.findUnique({
        where: { id: winnerId },
      });
      if (winner && winner.wins > 0 && winner.total_matches > 0) {
        await this.prisma.player.update({
          where: { id: winnerId },
          data: { wins: { decrement: 1 }, total_matches: { decrement: 1 } },
        });
      }

      const loser = await this.prisma.player.findUnique({
        where: { id: loserId },
      });
      if (loser && loser.losses > 0 && loser.total_matches > 0) {
        await this.prisma.player.update({
          where: { id: loserId },
          data: { losses: { decrement: 1 }, total_matches: { decrement: 1 } },
        });
      }
    }

    await this.prisma.challenge.update({
      where: { id: challengeId },
      data: { status: 'cancelled', resolved_at: new Date() },
    });

    return {
      message: 'Desafío cancelado correctamente',
      note:
        challenge.status === 'completed'
          ? 'Estadísticas revertidas. NOTA: Los cambios de ranking NO fueron revertidos automáticamente.'
          : null,
    };
  }

  /**
   * Eliminar el registro del desafío completamente de la DB.
   * Usar solo para datos de prueba o errores administrativos.
   */
  async forceDelete(challengeId: string) {
    const challenge = await this.prisma.challenge.findUnique({
      where: { id: challengeId },
    });

    if (!challenge) {
      throw new NotFoundException('Desafío no encontrado');
    }

    await this.prisma.challenge.delete({
      where: { id: challengeId },
    });

    return { message: 'Desafío eliminado permanentemente' };
  }

  async extendDeadline(
    challengeId: string,
    hours: number,
    type: 'accept' | 'play',
  ) {
    const challenge = await this.prisma.challenge.findUnique({
      where: { id: challengeId },
    });

    if (!challenge) {
      throw new NotFoundException('Desafío no encontrado');
    }

    const updateData: any = {};

    if (type === 'accept') {
      const newDeadline = new Date(challenge.accept_deadline);
      newDeadline.setHours(newDeadline.getHours() + hours);
      updateData.accept_deadline = newDeadline;
    } else if (type === 'play') {
      const newDeadline = new Date(challenge.play_deadline);
      newDeadline.setHours(newDeadline.getHours() + hours);
      updateData.play_deadline = newDeadline;
    }

    const updated = await this.prisma.challenge.update({
      where: { id: challengeId },
      data: updateData,
      include: { challenger: true, challenged: true },
    });

    return {
      message: `Plazo ${type === 'accept' ? 'para aceptar' : 'para jugar'} extendido ${hours} horas`,
      challenge: updated,
    };
  }
}
