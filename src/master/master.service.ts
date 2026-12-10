import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { categoryBounds } from '../common/ladder';
import { seasonLabel, seasonYear } from '../common/periods';
import { whatsappService } from '../notifications/whatsapp.service';
import { toChileDateStr, chileWeekBoundsFromStr } from '../common/dates';

/**
 * Estructura del cuadro por categoría (desde el 2do semestre 2026):
 *   · puestos 1-4 del rango  → clasifican directo al round robin
 *   · puestos 5-12           → playoff a partido único, salen 4
 *   · puestos 13-14          → eliminados
 * Los 8 resultantes se reparten en Grupo A y Grupo B por paridad de posición.
 */
const MASTER_SLOTS = 14;
const DIRECT_QUALIFIERS = 4;
const PLAYOFF_SLOTS = 8; // puestos 5 al 12
const MIN_PLAYERS = DIRECT_QUALIFIERS + PLAYOFF_SLOTS; // 12

/**
 * Rondas sin grupo: se devuelven en `masterSeason.matches`. El playoff faltaba
 * acá y la página del Master no tenía cómo mostrarlo (ni agendarlo, ni cargar
 * su resultado) aunque el cuadro estuviera generado.
 */
export const ROUNDS_OUTSIDE_GROUPS = ['playoff', 'semifinal', 'final'] as const;

/**
 * Fecha del cuadro para los mensajes. Las fechas del Master son días que se
 * guardan a medianoche UTC: formateadas en la zona del servidor (Chile) salían
 * un día antes ("Final: viernes 18" para el sábado 19).
 */
export function formatMasterDay(date: string | Date, long = false): string {
  return new Date(date).toLocaleDateString(
    'es-CL',
    long
      ? { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }
      : { timeZone: 'UTC' },
  );
}

/** Rango de posiciones de la categoría, acotado a los 14 cupos del Master. */
function masterRange(category: string): [number, number] | null {
  const bounds = categoryBounds(category);
  if (!bounds) return null;
  // La última categoría no tiene tope, así que se corta en los 14 cupos.
  return [bounds.from, bounds.to ?? bounds.from + MASTER_SLOTS - 1];
}

// Slots de alta demanda (mantener sincronizado con challenges.service y reservations.service)
const HIGH_DEMAND: Record<string, string[]> = {
  verano: ['07:45', '09:30', '18:15', '20:00'],
  invierno: ['09:30', '11:15', '16:30', '18:15'],
};

// Campos de jugador seguros para los endpoints públicos del Master (findAll /
// findByCategory). NO incluir email, phone ni has_debt. Los métodos que envían
// WhatsApp siguen usando el player completo (necesitan phone).
export const MASTER_PUBLIC_PLAYER_SELECT: Prisma.PlayerSelect = {
  id: true,
  name: true,
  avatar_url: true,
  position: true,
  wins: true,
  losses: true,
  total_matches: true,
  member_type: true,
};

/** Cruce sin orden (quién es player1 da lo mismo). */
function pairKey(a: string, b: string) {
  return [a, b].sort().join('+');
}

@Injectable()
export class MasterService {
  constructor(private prisma: PrismaService) {}

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Dispara notificaciones sin bloquear la respuesta HTTP. */
  private notifyAsync(task: () => Promise<void>) {
    void task().catch((e) =>
      console.error('⚠️ Error notificaciones (async):', e),
    );
  }

  private async sendWsp(phone: string | null | undefined, message: string) {
    if (!phone) return;
    try {
      // sendMessage devuelve false (no lanza) si WhatsApp no está listo: antes
      // se registraba "enviado" igual y parecía que los avisos salían.
      const sent = await whatsappService.sendMessage(phone, message);
      if (sent) console.log(`📱 WhatsApp enviado a ${phone}`);
      else console.log(`📱 [NO ENVIADO → ${phone}]\n${message}`);
    } catch {
      console.log(`📱 [LOG WSP → ${phone}]\n${message}`);
    }
  }

  private async sendWspGroup(message: string) {
    const groupId = process.env.WHATSAPP_GROUP_ID;
    if (!groupId) {
      console.log(`📱 [LOG GRUPO]\n${message}`);
      return;
    }
    try {
      await whatsappService.sendGroupMessage(groupId, message);
    } catch {
      console.log(`📱 [LOG GRUPO]\n${message}`);
    }
  }

  /**
   * Temporada de escalerilla abierta. El Master siempre se mira "parado" en
   * una temporada: sin esto la página devolvía el cuadro más reciente que
   * existiera, aunque fuera del semestre anterior.
   */
  private async activeSeason() {
    return this.prisma.season.findFirst({
      where: { status: 'active' },
      orderBy: { started_at: 'desc' },
    });
  }

  /**
   * Temporada sobre la que se responde: la pedida por slug, o la abierta.
   * Devuelve `null` si el slug no existe (el llamador responde vacío en vez de
   * caerse: un filtro con un slug viejo no debería romper la página).
   */
  private async resolveSeason(slug?: string) {
    if (!slug || slug === 'active') return this.activeSeason();
    return this.prisma.season.findUnique({ where: { slug } });
  }

  /**
   * Temporadas que se pueden elegir en el filtro del Master: todas las que
   * tienen cuadro, más la abierta aunque todavía no lo tenga (ahí la página
   * muestra el aviso de "aún no disponible" en vez del cuadro del semestre
   * pasado).
   */
  async seasons() {
    const seasons = await this.prisma.season.findMany({
      orderBy: { started_at: 'desc' },
      include: {
        master_seasons: {
          select: { category: true, status: true },
          orderBy: { category: 'asc' },
        },
      },
    });

    return seasons
      .filter((s) => s.master_seasons.length > 0 || s.status === 'active')
      .map((s) => {
        const year = seasonYear(s);
        return {
          slug: s.slug,
          name: s.name,
          label: seasonLabel(s.name, year),
          year,
          is_active: s.status === 'active',
          category_scheme: s.category_scheme,
          categories: s.master_seasons.map((m) => m.category),
          /** Falso = todavía no se generan los cuadros de esta temporada. */
          has_master: s.master_seasons.length > 0,
          // `every` sobre lista vacía da true: sin cuadros no hay nada
          // completado.
          completed:
            s.master_seasons.length > 0 &&
            s.master_seasons.every((m) => m.status === 'completed'),
        };
      });
  }

  async findAll(seasonSlug?: string) {
    const season = await this.resolveSeason(seasonSlug);
    if (!season) return [];
    return this.prisma.masterSeason.findMany({
      where: { season_id: season.id },
      include: {
        groups: {
          include: {
            players: {
              include: { player: { select: MASTER_PUBLIC_PLAYER_SELECT } },
            },
            matches: {
              include: {
                player1: { select: MASTER_PUBLIC_PLAYER_SELECT },
                player2: { select: MASTER_PUBLIC_PLAYER_SELECT },
                winner: { select: MASTER_PUBLIC_PLAYER_SELECT },
              },
            },
          },
        },
        // Playoff, semifinal y final no tienen group_id, así que no aparecen en
        // groups.matches: van en la lista del cuadro.
        matches: {
          where: { round: { in: [...ROUNDS_OUTSIDE_GROUPS] } },
          include: {
            player1: { select: MASTER_PUBLIC_PLAYER_SELECT },
            player2: { select: MASTER_PUBLIC_PLAYER_SELECT },
            winner: { select: MASTER_PUBLIC_PLAYER_SELECT },
          },
          orderBy: { created_at: 'asc' },
        },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  async findByCategory(category: string, seasonSlug?: string) {
    const season = await this.resolveSeason(seasonSlug);
    if (!season) return null;
    return this.prisma.masterSeason.findFirst({
      where: { category, season_id: season.id },
      orderBy: { created_at: 'desc' },
      include: {
        groups: {
          include: {
            players: {
              include: { player: { select: MASTER_PUBLIC_PLAYER_SELECT } },
              orderBy: [{ wins: 'desc' }, { sets_won: 'desc' }],
            },
            matches: {
              include: {
                player1: { select: MASTER_PUBLIC_PLAYER_SELECT },
                player2: { select: MASTER_PUBLIC_PLAYER_SELECT },
                winner: { select: MASTER_PUBLIC_PLAYER_SELECT },
              },
              orderBy: { created_at: 'asc' },
            },
          },
        },
        // Playoff, semifinal y final no tienen group_id, así que no aparecen en
        // groups.matches: van en la lista del cuadro.
        matches: {
          where: { round: { in: [...ROUNDS_OUTSIDE_GROUPS] } },
          include: {
            player1: { select: MASTER_PUBLIC_PLAYER_SELECT },
            player2: { select: MASTER_PUBLIC_PLAYER_SELECT },
            winner: { select: MASTER_PUBLIC_PLAYER_SELECT },
          },
          orderBy: { created_at: 'asc' },
        },
      },
    });
  }

  async generateMaster(data: {
    category: string;
    name?: string;
    round_robin_start?: string;
    round_robin_end?: string;
    final_date?: string;
    /** Jugadores de la categoría que no juegan este Master (avisaron, no
     *  están, etc.). Se saltan y el cuadro se arma con los siguientes. */
    exclude_player_ids?: string[];
  }) {
    const bounds = categoryBounds(data.category);
    if (!bounds)
      throw new BadRequestException('Categoría inválida. Usa A, B o C.');

    // El cuadro pertenece a la temporada abierta. Sin temporada abierta no hay
    // Master que generar: sería un cuadro huérfano, imposible de filtrar después.
    const ladderSeason = await this.activeSeason();
    if (!ladderSeason)
      throw new BadRequestException(
        'No hay una temporada de escalerilla abierta. Ábrela antes de generar el Master.',
      );

    // El nombre se deriva de la temporada: escribirlo a mano era la vía por la
    // que el cierre no encontraba los cuadros (buscaba por nombre exacto).
    const name = data.name?.trim() || ladderSeason.name;

    const existing = await this.prisma.masterSeason.findFirst({
      where: { category: data.category, season_id: ladderSeason.id },
    });
    if (existing)
      throw new BadRequestException(
        `La Categoría ${data.category} ya tiene su cuadro en ${ladderSeason.name}. ` +
          `Elimínalo antes de volver a generarlo.`,
      );

    // Rango de la categoría. La última no tiene tope: con jugadores
    // excluidos, el cuadro tiene que poder tomar a los que siguen (en 2026-2
    // la C entró hasta el 44°). Los admins viven en el puesto ≥ 1000.
    const positionRange = {
      gte: bounds.from,
      ...(bounds.to === null ? { lt: 1000 } : { lte: bounds.to }),
    };

    const exclude = [...new Set(data.exclude_player_ids ?? [])];
    if (exclude.length > 0) {
      const found = await this.prisma.player.findMany({
        where: { id: { in: exclude }, position: positionRange },
        select: { id: true },
      });
      if (found.length !== exclude.length)
        throw new BadRequestException(
          `Algún jugador excluido no está en la Categoría ${data.category}.`,
        );
    }

    const players = await this.prisma.player.findMany({
      where: {
        position: positionRange,
        ...(exclude.length > 0 ? { id: { notIn: exclude } } : {}),
      },
      orderBy: { position: 'asc' },
      take: MASTER_SLOTS,
    });

    if (players.length < MIN_PLAYERS) {
      throw new BadRequestException(
        `La Categoría ${data.category} tiene solo ${players.length} jugadores. ` +
          `Se necesitan al menos ${MIN_PLAYERS} (4 clasificados directos + 8 de playoff).`,
      );
    }

    // Los que entran al playoff: del 5° al 12° del rango. Del 13° en adelante
    // quedan eliminados sin jugar.
    const playoffPlayers = players.slice(
      DIRECT_QUALIFIERS,
      DIRECT_QUALIFIERS + PLAYOFF_SLOTS,
    );

    const season = await this.prisma.masterSeason.create({
      data: {
        name,
        season_id: ladderSeason.id,
        category: data.category,
        status: 'playoffs',
        seed_player_ids: players
          .slice(0, DIRECT_QUALIFIERS + PLAYOFF_SLOTS)
          .map((p) => p.id),
        round_robin_start: data.round_robin_start
          ? new Date(data.round_robin_start)
          : null,
        round_robin_end: data.round_robin_end
          ? new Date(data.round_robin_end)
          : null,
        final_date: data.final_date ? new Date(data.final_date) : null,
      },
    });

    // Playoff a partido único: se cruzan el mejor con el peor (5°v12°,
    // 6°v11°, 7°v10°, 8°v9°) para que el mejor sembrado tenga el rival más
    // accesible, como en cualquier llave.
    for (let i = 0; i < PLAYOFF_SLOTS / 2; i++) {
      await this.prisma.masterMatch.create({
        data: {
          season_id: season.id,
          round: 'playoff',
          player1_id: playoffPlayers[i].id,
          player2_id: playoffPlayers[PLAYOFF_SLOTS - 1 - i].id,
          status: 'pending',
        },
      });
    }

    const directNames = players
      .slice(0, DIRECT_QUALIFIERS)
      .map((p) => `${p.name} (#${p.position})`)
      .join('\n  • ');
    const eliminated = players.slice(DIRECT_QUALIFIERS + PLAYOFF_SLOTS);

    this.notifyAsync(async () => {
      for (const player of players.slice(0, DIRECT_QUALIFIERS)) {
        await this.sendWsp(
          player.phone,
          `🏆 *Master CTG — Categoría ${data.category}*\n\n` +
            `¡Clasificaste DIRECTO al round robin!\n\n` +
            `Te saltas el playoff. Espera a que se definan los 4 cupos restantes ` +
            `para conocer tu grupo.`,
        );
        await this.sleep(500);
      }
      for (let i = 0; i < PLAYOFF_SLOTS / 2; i++) {
        const p1 = playoffPlayers[i];
        const p2 = playoffPlayers[PLAYOFF_SLOTS - 1 - i];
        for (const [player, rival] of [
          [p1, p2],
          [p2, p1],
        ]) {
          await this.sendWsp(
            player.phone,
            `🏆 *Master CTG — Categoría ${data.category}*\n\n` +
              `Juegas el PLAYOFF por un cupo al round robin.\n\n` +
              `⚔️ Tu rival: *${rival.name}* (#${rival.position})\n\n` +
              `Coordina la fecha e ingresa el resultado en la app.`,
          );
          await this.sleep(500);
        }
      }
      for (const player of eliminated) {
        await this.sendWsp(
          player.phone,
          `🏆 *Master CTG — Categoría ${data.category}*\n\n` +
            `Este semestre quedaste fuera del cuadro por posición (#${player.position}). ` +
            `¡A escalar en la escalerilla para el próximo!`,
        );
        await this.sleep(500);
      }

      const playoffLines = Array.from(
        { length: PLAYOFF_SLOTS / 2 },
        (_, i) =>
          `  • ${playoffPlayers[i].name} vs ${playoffPlayers[PLAYOFF_SLOTS - 1 - i].name}`,
      ).join('\n');

      await this.sendWspGroup(
        `🏆 *Master CTG — Categoría ${data.category} generado*\n\n` +
          `*Clasificados directos:*\n  • ${directNames}\n\n` +
          `*Playoff por los 4 cupos restantes:*\n${playoffLines}\n\n` +
          `📅 Round Robin: ${data.round_robin_start ? formatMasterDay(data.round_robin_start) : '?'} al ${data.round_robin_end ? formatMasterDay(data.round_robin_end) : '?'}\n` +
          `🎾 Final: ${data.final_date ? formatMasterDay(data.final_date, true) : '?'}`,
      );
    });

    return this.findByCategory(data.category);
  }

  async scheduleMatch(
    matchId: string,
    userId: string,
    scheduledDate: Date,
    courtId?: string,
  ) {
    const player = await this.prisma.player.findUnique({
      where: { user_id: userId },
      include: { children: true },
    });
    if (!player) throw new BadRequestException('Jugador no encontrado');

    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: {
        player1: true,
        player2: true,
        season: { select: { category: true } },
      },
    });

    if (!match) throw new NotFoundException('Partido no encontrado');
    if (match.status === 'completed')
      throw new BadRequestException('Este partido ya está completado');
    if (match.player1_id !== player.id && match.player2_id !== player.id) {
      throw new BadRequestException(
        'Solo los jugadores del partido pueden fijar la fecha',
      );
    }
    if (scheduledDate <= new Date())
      throw new BadRequestException('La fecha debe ser en el futuro');

    const setter =
      match.player1_id === player.id ? match.player1 : match.player2;
    const other =
      match.player1_id === player.id ? match.player2 : match.player1;

    // ── Reserva automática (si se eligió cancha) ──────────────────────────────
    if (courtId) {
      const court = await this.prisma.court.findUnique({
        where: { id: courtId },
      });
      if (!court || !court.is_active)
        throw new BadRequestException('Cancha no disponible.');

      const timeStr = scheduledDate.toLocaleTimeString('es-CL', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'America/Santiago',
      });
      const [h, m] = timeStr.split(':');
      const slot = `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
      const chileDate = toChileDateStr(scheduledDate);
      const dateChile = new Date(`${chileDate}T00:00:00`);

      // Slot ocupado por otra reserva (que no sea de este partido)
      const slotBusy = await this.prisma.reservation.findFirst({
        where: {
          court_id: courtId,
          date: dateChile,
          time_slot: slot,
          status: 'active',
          NOT: { master_match_id: matchId },
        },
      });
      if (slotBusy)
        throw new BadRequestException(
          'Ese horario ya está ocupado en esa cancha.',
        );

      // Otra reserva activa del jugador (OR explícito por master_match_id nullable)
      const otherActive = await this.prisma.reservation.findFirst({
        where: {
          player_id: player.id,
          status: 'active',
          OR: [
            { master_match_id: null },
            { master_match_id: { not: matchId } },
          ],
        },
      });
      if (otherActive)
        throw new BadRequestException(
          'Ya tienes una reserva activa. Cancélala antes de fijar fecha.',
        );

      // Cupo de alta demanda
      const config = await this.prisma.systemConfig.findUnique({
        where: { key: 'season' },
      });
      const season = config?.value || 'verano';
      const isHighDemand = HIGH_DEMAND[season]?.includes(slot) ?? false;

      if (isHighDemand) {
        const { weekStart, weekEnd } = chileWeekBoundsFromStr(chileDate);
        const playerIds = [
          player.id,
          ...(player.children?.map((c) => c.id) || []),
        ];
        const extraSlots = player.extra_high_demand_slots ?? 0;
        const familyLimit =
          player.member_type === 'hijo_socio'
            ? 1
            : 2 + (player.children?.length || 0) + extraSlots;
        const used = await this.prisma.reservation.count({
          where: {
            player_id: { in: playerIds },
            is_high_demand: true,
            status: 'active',
            date: { gte: weekStart, lte: weekEnd },
            NOT: { master_match_id: matchId },
          },
        });
        if (used >= familyLimit)
          throw new BadRequestException(
            `Ya usaste los ${familyLimit} turnos de alta demanda de esta semana.`,
          );
      }

      // Cancelar reserva anterior de este partido + crear la nueva + fijar fecha, atómico.
      try {
        await this.prisma.$transaction([
          this.prisma.reservation.updateMany({
            where: { master_match_id: matchId, status: 'active' },
            data: {
              status: 'cancelled',
              cancelled_at: new Date(),
              cancel_reason: 'Fecha reprogramada',
            },
          }),
          this.prisma.reservation.create({
            data: {
              player_id: player.id,
              court_id: courtId,
              date: dateChile,
              time_slot: slot,
              is_high_demand: isHighDemand,
              has_guest: false,
              partner_name: other.name,
              is_master: true,
              master_match_id: matchId,
              status: 'active',
            },
          }),
          this.prisma.masterMatch.update({
            where: { id: matchId },
            data: { scheduled_date: scheduledDate },
          }),
        ]);
      } catch (e: any) {
        if (e?.code === 'P2002')
          throw new BadRequestException(
            'Ese horario ya está ocupado en esa cancha.',
          );
        throw e;
      }
    } else {
      await this.prisma.masterMatch.update({
        where: { id: matchId },
        data: { scheduled_date: scheduledDate },
      });
    }

    // ── Notificaciones (fire-and-forget) ──────────────────────────────────────
    const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    const weekday = scheduledDate.toLocaleDateString('es-CL', {
      weekday: 'long',
      timeZone: 'America/Santiago',
    });
    const day = scheduledDate.toLocaleDateString('es-CL', {
      day: 'numeric',
      month: 'long',
      timeZone: 'America/Santiago',
    });
    const hour = scheduledDate.toLocaleTimeString('es-CL', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'America/Santiago',
    });
    const formattedDate = `${cap(weekday)} ${day} — ${hour} hrs`;

    let courtName = '';
    if (courtId) {
      const court = await this.prisma.court.findUnique({
        where: { id: courtId },
      });
      if (court) courtName = ` · ${court.name}`;
    }

    this.notifyAsync(async () => {
      await this.sendWsp(
        other.phone,
        `🏆 *Master CTG*\n\n📅 *${setter.name}* agendó el partido:\n\n*${formattedDate}*${courtName}\n\nSi no puedes, coordina con tu rival.`,
      );
      await this.sleep(500);
      await this.sendWspGroup(
        `🏆 *Master CTG — Categoría ${match.season.category}*\n\n⚔️ *${match.player1.name}* vs *${match.player2.name}*\n📅 ${formattedDate}${courtName}`,
      );
    });

    return this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: {
        player1: { select: MASTER_PUBLIC_PLAYER_SELECT },
        player2: { select: MASTER_PUBLIC_PLAYER_SELECT },
        winner: { select: MASTER_PUBLIC_PLAYER_SELECT },
      },
    });
  }

  /**
   * Ingresar resultado — doble confirmación igual que desafíos
   */
  async submitPlayerResult(
    matchId: string,
    userId: string,
    result: { winnerId: string; score: string },
  ) {
    const player = await this.prisma.player.findUnique({
      where: { user_id: userId },
    });
    if (!player) throw new BadRequestException('Jugador no encontrado');

    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: { player1: true, player2: true },
    });

    if (!match) throw new NotFoundException('Partido no encontrado');
    if (match.status === 'completed')
      throw new BadRequestException('Este partido ya tiene resultado');
    if (match.player1_id !== player.id && match.player2_id !== player.id) {
      throw new BadRequestException(
        'Solo los jugadores del partido pueden ingresar resultado',
      );
    }
    if (
      result.winnerId !== match.player1_id &&
      result.winnerId !== match.player2_id
    ) {
      throw new BadRequestException(
        'El ganador debe ser uno de los jugadores del partido',
      );
    }

    const isPlayer1 = player.id === match.player1_id;

    // Guardar resultado del jugador actual
    const updateData = isPlayer1
      ? { player1_result: result }
      : { player2_result: result };

    await this.prisma.masterMatch.update({
      where: { id: matchId },
      data: updateData,
    });

    // Obtener estado actualizado
    const updated = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: { player1: true, player2: true },
    });
    if (!updated) throw new NotFoundException('Partido no encontrado');

    const hasP1 = updated.player1_result !== null;
    const hasP2 = updated.player2_result !== null;

    // Solo uno ingresó — notificar al otro
    if (!hasP1 || !hasP2) {
      const other = isPlayer1 ? match.player2 : match.player1;
      const currentName = isPlayer1 ? match.player1.name : match.player2.name;
      this.notifyAsync(async () => {
        await this.sendWsp(
          other.phone,
          `🏆 *Master CTG*\n\n${currentName} ya ingresó el resultado del partido.\n\n¡No olvides ingresar tu resultado también!`,
        );
      });
      return {
        message:
          'Resultado registrado. Esperando confirmación del otro jugador.',
      };
    }

    // Ambos ingresaron — comparar
    const r1 = updated.player1_result as { winnerId: string; score: string };
    const r2 = updated.player2_result as { winnerId: string; score: string };

    if (r1.winnerId === r2.winnerId) {
      // Resultados coinciden → procesar
      return this.processMasterResult(matchId, r1.winnerId, r1.score);
    } else {
      // Disputa
      await this.prisma.masterMatch.update({
        where: { id: matchId },
        data: { status: 'disputed' },
      });

      const message =
        `🏆 *Master CTG*\n\n⚠️ Los resultados ingresados no coinciden.\n\nUn administrador revisará el caso.\n\n` +
        `${match.player1.name} dice: ${r1.score}\n${match.player2.name} dice: ${r2.score}`;

      this.notifyAsync(async () => {
        await this.sendWsp(match.player1.phone, message);
        await this.sleep(600);
        await this.sendWsp(match.player2.phone, message);
      });

      return {
        message:
          'Los resultados no coinciden. Un administrador debe revisar el caso.',
        status: 'disputed',
      };
    }
  }

  /**
   * Procesar resultado confirmado (doble confirmación o admin)
   */
  private async processMasterResult(
    matchId: string,
    winnerId: string,
    score: string,
  ) {
    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: { player1: true, player2: true },
    });
    if (!match) throw new NotFoundException('Partido no encontrado');

    const loserId =
      winnerId === match.player1_id ? match.player2_id : match.player1_id;
    const winner =
      winnerId === match.player1_id ? match.player1 : match.player2;
    const loser = winnerId === match.player1_id ? match.player2 : match.player1;

    const { setsWinner, setsLoser } = this.parseSets(
      score,
      winnerId === match.player1_id,
    );

    await this.prisma.masterMatch.update({
      where: { id: matchId },
      data: {
        winner_id: winnerId,
        score,
        status: 'completed',
        played_at: new Date(),
      },
    });

    // Liberar la reserva del partido (igual que el desafío)
    await this.prisma.reservation.updateMany({
      where: { master_match_id: matchId, status: 'active' },
      data: {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancel_reason: 'Partido completado',
      },
    });

    if (match.group_id && match.round === 'group') {
      await this.prisma.masterGroupPlayer.updateMany({
        where: { group_id: match.group_id, player_id: winnerId },
        data: {
          wins: { increment: 1 },
          sets_won: { increment: setsWinner },
          sets_lost: { increment: setsLoser },
        },
      });
      await this.prisma.masterGroupPlayer.updateMany({
        where: { group_id: match.group_id, player_id: loserId },
        data: {
          losses: { increment: 1 },
          sets_won: { increment: setsLoser },
          sets_lost: { increment: setsWinner },
        },
      });
      await this.checkAndGenerateSemifinals(match.season_id);
    }

    if (match.round === 'playoff') {
      await this.checkAndGenerateGroups(match.season_id);
    }

    if (match.round === 'semifinal') {
      await this.checkAndGenerateFinal(match.season_id);
    }

    // La final cierra la temporada. Antes quedaba colgada en estado 'final'.
    if (match.round === 'final') {
      await this.prisma.masterSeason.update({
        where: { id: match.season_id },
        data: { status: 'completed' },
      });
    }

    // Notificar jugadores (fire-and-forget)
    const isRetirement = score?.includes('Retiro') || score === 'W.O.';
    const seasonId = match.season_id;
    this.notifyAsync(async () => {
      await this.sendWsp(
        winner.phone,
        `🏆 *Master CTG*\n\n🥇 ¡Ganaste el partido!\n` +
          `${winner.name} vs ${loser.name}\nScore: ${score}` +
          (isRetirement ? '\n_(Retiro/Lesión)_' : ''),
      );
      await this.sleep(600);
      await this.sendWsp(
        loser.phone,
        `🏆 *Master CTG*\n\nResultado confirmado\n` +
          `${winner.name} vs ${loser.name}\nScore: ${score}` +
          (isRetirement ? '\n_(Retiro/Lesión)_' : ''),
      );
      await this.sendWspGroup(
        `🏆 *Master CTG — Resultado Categoría ${(await this.prisma.masterSeason.findUnique({ where: { id: seasonId } }))?.category}*\n\n` +
          `🥇 *${winner.name}* venció a *${loser.name}*\n` +
          `📊 Score: *${score}*` +
          (isRetirement ? '\n_(Partido finalizado por retiro/lesión)_' : ''),
      );
    });

    return {
      message: 'Resultado confirmado.',
      winner: winner.name,
      score,
    };
  }

  /**
   * Ingresar resultado directo (admin)
   */
  async submitResult(matchId: string, winnerId: string, score: string) {
    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: { player1: true, player2: true },
    });
    if (!match) throw new NotFoundException('Partido no encontrado');
    if (match.status === 'completed')
      throw new BadRequestException('Este partido ya tiene resultado');
    if (winnerId !== match.player1_id && winnerId !== match.player2_id) {
      throw new BadRequestException(
        'El ganador no corresponde a un jugador de este partido',
      );
    }
    return this.processMasterResult(matchId, winnerId, score);
  }

  // ─────────────── Corrección de resultados (admin) ───────────────

  /** Un partido "ya se jugó" si tiene resultado o alguien lo ingresó. */
  private isPlayed(m: {
    status: string;
    player1_result: Prisma.JsonValue | null;
    player2_result: Prisma.JsonValue | null;
  }) {
    return (
      m.status === 'completed' ||
      m.status === 'disputed' ||
      m.player1_result != null ||
      m.player2_result != null
    );
  }

  /** Suma (sign 1) o resta (sign -1) un partido de grupo a la tabla. */
  private async applyGroupStats(
    match: { group_id: string | null; player1_id: string; player2_id: string },
    winnerId: string,
    score: string | null,
    sign: 1 | -1,
  ) {
    if (!match.group_id) return;
    const loserId =
      winnerId === match.player1_id ? match.player2_id : match.player1_id;
    const { setsWinner, setsLoser } = this.parseSets(
      score ?? '',
      winnerId === match.player1_id,
    );
    await this.prisma.masterGroupPlayer.updateMany({
      where: { group_id: match.group_id, player_id: winnerId },
      data: {
        wins: { increment: sign },
        sets_won: { increment: sign * setsWinner },
        sets_lost: { increment: sign * setsLoser },
      },
    });
    await this.prisma.masterGroupPlayer.updateMany({
      where: { group_id: match.group_id, player_id: loserId },
      data: {
        losses: { increment: sign },
        sets_won: { increment: sign * setsLoser },
        sets_lost: { increment: sign * setsWinner },
      },
    });
  }

  /** Borra partidos de la fase siguiente que ya no corresponden, liberando su cancha. */
  private async dropMatches(ids: string[], reason: string) {
    if (ids.length === 0) return;
    await this.prisma.reservation.updateMany({
      where: { master_match_id: { in: ids }, status: 'active' },
      data: {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancel_reason: reason,
      },
    });
    await this.prisma.masterMatch.deleteMany({ where: { id: { in: ids } } });
  }

  /** Deshace el round robin entero (grupos, tablas y partidos). */
  private async dropGroups(seasonId: string, reason: string) {
    const groupMatches = await this.prisma.masterMatch.findMany({
      where: { season_id: seasonId, round: 'group' },
      select: { id: true },
    });
    await this.dropMatches(
      groupMatches.map((m) => m.id),
      reason,
    );
    const groups = await this.prisma.masterGroup.findMany({
      where: { season_id: seasonId },
      select: { id: true },
    });
    await this.prisma.masterGroupPlayer.deleteMany({
      where: { group_id: { in: groups.map((g) => g.id) } },
    });
    await this.prisma.masterGroup.deleteMany({
      where: { season_id: seasonId },
    });
  }

  /**
   * Cruces de semifinal que saldrían de las tablas de grupo, aplicando en
   * memoria un cambio a un partido (`delta`). Mismo criterio que
   * `checkAndGenerateSemifinals`: victorias y después sets ganados.
   */
  private async semiPairsWith(
    seasonId: string,
    delta?: {
      match: {
        group_id: string | null;
        player1_id: string;
        player2_id: string;
      };
      oldWinnerId: string | null;
      oldScore: string | null;
      newWinnerId: string;
      newScore: string;
    },
  ): Promise<string[]> {
    const groups = await this.prisma.masterGroup.findMany({
      where: { season_id: seasonId },
      orderBy: { created_at: 'asc' },
      include: { players: { orderBy: { created_at: 'asc' } } },
    });
    const table = groups.map((g) => g.players.map((p) => ({ ...p })));
    const bump = (winnerId: string, score: string | null, sign: 1 | -1) => {
      if (!delta?.match.group_id) return;
      const gi = groups.findIndex((g) => g.id === delta.match.group_id);
      if (gi === -1) return;
      const loserId =
        winnerId === delta.match.player1_id
          ? delta.match.player2_id
          : delta.match.player1_id;
      const { setsWinner, setsLoser } = this.parseSets(
        score ?? '',
        winnerId === delta.match.player1_id,
      );
      for (const p of table[gi]) {
        if (p.player_id === winnerId) {
          p.wins += sign;
          p.sets_won += sign * setsWinner;
        } else if (p.player_id === loserId) {
          p.losses += sign;
          p.sets_won += sign * setsLoser;
        }
      }
    };
    if (delta) {
      if (delta.oldWinnerId) bump(delta.oldWinnerId, delta.oldScore, -1);
      bump(delta.newWinnerId, delta.newScore, 1);
    }
    if (table.length < 2) return [];
    const top2 = table.map((players) =>
      [...players]
        .sort((a, b) => b.wins - a.wins || b.sets_won - a.sets_won)
        .slice(0, 2)
        .map((p) => p.player_id),
    );
    const [a, b] = top2;
    return [pairKey(a[0], b[1]), pairKey(b[0], a[1])].sort();
  }

  /**
   * Revisa qué le pasa a la fase siguiente si se corrige (o borra) el
   * resultado de un partido, y lo deja listo:
   *  · Si la fase siguiente no cambia, no se toca.
   *  · Si cambia y nadie la jugó todavía, se borra (y se vuelve a armar sola
   *    cuando corresponda).
   *  · Si cambia y ya se jugó algún partido de ella, se rechaza: hay que
   *    borrar primero esos resultados, de adelante hacia atrás.
   *
   * Devuelve una función que aplica el borrado; se llama recién después de
   * validar todo, para no dejar el cuadro a medio cambiar.
   */
  private async planDownstream(
    match: {
      id: string;
      season_id: string;
      round: string;
      group_id: string | null;
      player1_id: string;
      player2_id: string;
      winner_id: string | null;
      score: string | null;
      status: string;
    },
    change: { winnerId: string; score: string } | null, // null = borrar
  ): Promise<{ apply: () => Promise<void>; note?: string }> {
    const nothing = { apply: async () => {} };
    const seasonId = match.season_id;
    const reason = 'Resultado del Master corregido';
    const winnerChanged = !change || change.winnerId !== match.winner_id;

    const laterMatches = await this.prisma.masterMatch.findMany({
      where: { season_id: seasonId },
    });
    const ofRound = (r: string) => laterMatches.filter((m) => m.round === r);
    const reject = (what: string) => {
      throw new BadRequestException(
        `No se puede cambiar este resultado porque ${what} ya tiene resultado ingresado. ` +
          'Bórralo primero y después corrige este partido.',
      );
    };

    if (match.round === 'final') {
      return {
        apply: async () => {
          if (!change) {
            await this.prisma.masterSeason.update({
              where: { id: seasonId },
              data: { status: 'final' },
            });
          }
        },
      };
    }

    if (match.round === 'semifinal') {
      const final = ofRound('final');
      if (final.length === 0 || !winnerChanged) return nothing;
      if (final.some((m) => this.isPlayed(m))) reject('la final');
      return {
        note: 'La final se volvió a armar con el nuevo finalista.',
        apply: async () => {
          await this.dropMatches(
            final.map((m) => m.id),
            reason,
          );
          await this.prisma.masterSeason.update({
            where: { id: seasonId },
            data: { status: 'semifinals' },
          });
        },
      };
    }

    if (match.round === 'group') {
      const semis = ofRound('semifinal');
      if (semis.length === 0) return nothing;
      if (change && match.status === 'completed') {
        const expected = await this.semiPairsWith(seasonId, {
          match,
          oldWinnerId: match.winner_id,
          oldScore: match.score,
          newWinnerId: change.winnerId,
          newScore: change.score,
        });
        const current = semis
          .map((m) => pairKey(m.player1_id, m.player2_id))
          .sort();
        if (expected.join('|') === current.join('|')) return nothing;
      }
      if (semis.some((m) => this.isPlayed(m))) reject('una semifinal');
      if (ofRound('final').some((m) => this.isPlayed(m))) reject('la final');
      return {
        note: 'Las semifinales se volvieron a armar con la tabla corregida.',
        apply: async () => {
          await this.dropMatches(
            [...semis, ...ofRound('final')].map((m) => m.id),
            reason,
          );
          await this.prisma.masterSeason.update({
            where: { id: seasonId },
            data: { status: 'active' },
          });
        },
      };
    }

    if (match.round === 'playoff') {
      const groupMatches = ofRound('group');
      const groupsExist =
        groupMatches.length > 0 ||
        (await this.prisma.masterGroup.count({
          where: { season_id: seasonId },
        })) > 0;
      if (!groupsExist || !winnerChanged) return nothing;
      if (laterMatches.some((m) => m.round !== 'playoff' && this.isPlayed(m)))
        reject('un partido del round robin');
      return {
        note: 'Los grupos del round robin se volvieron a armar con el nuevo clasificado.',
        apply: async () => {
          await this.dropMatches(
            laterMatches
              .filter((m) => m.round === 'semifinal' || m.round === 'final')
              .map((m) => m.id),
            reason,
          );
          await this.dropGroups(seasonId, reason);
          await this.prisma.masterSeason.update({
            where: { id: seasonId },
            data: { status: 'playoffs' },
          });
        },
      };
    }

    return nothing;
  }

  /**
   * Borra solo lo que ingresó UN jugador (se equivocó), dejando el del otro.
   * Solo antes de que el partido esté completado; una disputa vuelve a
   * pendiente para que el que se equivocó lo ingrese de nuevo.
   */
  private async clearPlayerReport(
    match: {
      id: string;
      status: string;
      player1_id: string;
      player2_id: string;
      player1_result: Prisma.JsonValue | null;
      player2_result: Prisma.JsonValue | null;
    },
    playerId: string,
  ) {
    const isP1 = playerId === match.player1_id;
    if (!isP1 && playerId !== match.player2_id)
      throw new BadRequestException('Ese jugador no es parte del partido.');
    if (match.status === 'completed')
      throw new BadRequestException(
        'Este partido ya está completado: borra el resultado completo.',
      );
    if ((isP1 ? match.player1_result : match.player2_result) == null)
      throw new BadRequestException('Ese jugador no ha ingresado resultado.');

    const field = isP1 ? 'player1_result' : 'player2_result';
    const claimed = await this.prisma.masterMatch.updateMany({
      where: {
        id: match.id,
        status: match.status,
        [field]: { not: Prisma.DbNull },
      },
      data: { status: 'pending', [field]: Prisma.DbNull },
    });
    if (claimed.count === 0)
      throw new BadRequestException(
        'Este resultado acaba de cambiar. Recarga y vuelve a intentarlo.',
      );

    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: { name: true, phone: true },
    });
    this.notifyAsync(async () => {
      await this.sendWsp(
        player?.phone,
        `🏆 *Master CTG*\n\nLa comisión borró el resultado que ingresaste porque estaba mal. Vuelve a ingresarlo en la app.`,
      );
    });
    return {
      message: `Se borró el resultado que ingresó ${player?.name ?? 'el jugador'}. Puede volver a ingresarlo.`,
    };
  }

  /** El cuadro de una temporada ya cerrada no se corrige: el reordenamiento ya se aplicó. */
  private async assertSeasonOpen(seasonId: string) {
    const season = await this.prisma.masterSeason.findUnique({
      where: { id: seasonId },
      include: { season: { select: { status: true, name: true } } },
    });
    if (season?.season?.status === 'closed') {
      throw new BadRequestException(
        `La temporada ${season.season.name} ya está cerrada: sus resultados del Master ` +
          'ya reordenaron la escalerilla y no se pueden corregir.',
      );
    }
  }

  /**
   * Corrige el resultado de un partido ya completado (admin): cambia ganador
   * y/o marcador, recalcula la tabla del grupo y rehace la fase siguiente si
   * deja de corresponder.
   */
  async editResult(matchId: string, winnerId: string, score: string) {
    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
    });
    if (!match) throw new NotFoundException('Partido no encontrado');
    if (match.status !== 'completed' || !match.winner_id)
      throw new BadRequestException(
        'Este partido todavía no tiene resultado. Usa "Ingresar resultado".',
      );
    if (winnerId !== match.player1_id && winnerId !== match.player2_id)
      throw new BadRequestException(
        'El ganador no corresponde a un jugador de este partido',
      );
    if (!score?.trim()) throw new BadRequestException('Falta el marcador');
    await this.assertSeasonOpen(match.season_id);

    const plan = await this.planDownstream(match, { winnerId, score });

    // Claim: solo una petición corrige (doble clic).
    const claimed = await this.prisma.masterMatch.updateMany({
      where: {
        id: matchId,
        status: 'completed',
        winner_id: match.winner_id,
        score: match.score,
      },
      data: { winner_id: winnerId, score },
    });
    if (claimed.count === 0)
      throw new BadRequestException(
        'Este resultado acaba de cambiar. Recarga y vuelve a intentarlo.',
      );

    if (match.round === 'group') {
      await this.applyGroupStats(match, match.winner_id, match.score, -1);
      await this.applyGroupStats(match, winnerId, score, 1);
    }
    await plan.apply();

    // Si se desarmó la fase siguiente, se vuelve a armar con el dato corregido.
    if (match.round === 'playoff')
      await this.checkAndGenerateGroups(match.season_id);
    if (match.round === 'group')
      await this.checkAndGenerateSemifinals(match.season_id);
    if (match.round === 'semifinal')
      await this.checkAndGenerateFinal(match.season_id);

    const players = await this.prisma.player.findMany({
      where: { id: { in: [match.player1_id, match.player2_id] } },
      select: { id: true, name: true, phone: true },
    });
    const winner = players.find((p) => p.id === winnerId)!;
    const loser = players.find((p) => p.id !== winnerId)!;
    this.notifyAsync(async () => {
      const msg =
        `🏆 *Master CTG — Resultado corregido*\n\n` +
        `La comisión corrigió el partido ${winner.name} vs ${loser.name}.\n` +
        `🥇 Ganó *${winner.name}* · 📊 Score: *${score}*`;
      await this.sendWsp(winner.phone, msg);
      await this.sleep(600);
      await this.sendWsp(loser.phone, msg);
      if (match.winner_id !== winnerId) await this.sendWspGroup(msg);
    });

    return {
      message: 'Resultado corregido.' + (plan.note ? ` ${plan.note}` : ''),
      winner: winner.name,
      score,
    };
  }

  /**
   * Borra el resultado de un partido (admin): vuelve a pendiente, sin
   * resultados ingresados, para que los jugadores lo vuelvan a cargar. Se
   * descuenta de la tabla del grupo y la fase siguiente se deshace si ya se
   * había armado (solo si nadie la jugó todavía).
   */
  async clearResult(matchId: string, playerId?: string) {
    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
    });
    if (!match) throw new NotFoundException('Partido no encontrado');
    if (playerId) return this.clearPlayerReport(match, playerId);
    if (!this.isPlayed(match))
      throw new BadRequestException(
        'Este partido no tiene un resultado ingresado que borrar.',
      );
    await this.assertSeasonOpen(match.season_id);

    const wasCompleted = match.status === 'completed' && !!match.winner_id;
    const plan = wasCompleted
      ? await this.planDownstream(match, null)
      : { apply: async () => {}, note: undefined };

    const claimed = await this.prisma.masterMatch.updateMany({
      where: { id: matchId, status: match.status, winner_id: match.winner_id },
      data: {
        status: 'pending',
        winner_id: null,
        score: null,
        player1_result: Prisma.DbNull,
        player2_result: Prisma.DbNull,
        played_at: null,
      },
    });
    if (claimed.count === 0)
      throw new BadRequestException(
        'Este resultado acaba de cambiar. Recarga y vuelve a intentarlo.',
      );

    if (wasCompleted && match.round === 'group') {
      await this.applyGroupStats(match, match.winner_id!, match.score, -1);
    }
    await plan.apply();

    const players = await this.prisma.player.findMany({
      where: { id: { in: [match.player1_id, match.player2_id] } },
      select: { id: true, name: true, phone: true },
    });
    this.notifyAsync(async () => {
      const [a, b] = players;
      const msg =
        `🏆 *Master CTG*\n\nLa comisión borró el resultado del partido ` +
        `${a?.name} vs ${b?.name} porque se ingresó mal. Vuelvan a ingresarlo en la app.`;
      for (const p of players) {
        await this.sendWsp(p.phone, msg);
        await this.sleep(600);
      }
    });

    return {
      message:
        'Resultado borrado; el partido vuelve a estar pendiente.' +
        (plan.note && wasCompleted
          ? ' ' +
            (match.round === 'playoff'
              ? 'Los grupos del round robin se deshicieron hasta que se cargue de nuevo.'
              : match.round === 'group'
                ? 'Las semifinales se deshicieron hasta que se cargue de nuevo.'
                : 'La final se deshizo hasta que se cargue de nuevo.')
          : ''),
    };
  }

  /**
   * Cierra el playoff y arma el round robin: los 4 clasificados directos más
   * los 4 ganadores del playoff se reparten en Grupo A y Grupo B por paridad
   * de posición en la escalerilla (1°,3°,5°,7° al A; 2°,4°,6°,8° al B).
   *
   * Se dispara al completarse cada partido de playoff y no hace nada hasta que
   * están los cuatro, así que es seguro llamarla de más.
   */
  private async checkAndGenerateGroups(seasonId: string) {
    const season = await this.prisma.masterSeason.findUnique({
      where: { id: seasonId },
    });
    if (!season || season.status !== 'playoffs') return;

    const playoffs = await this.prisma.masterMatch.findMany({
      where: { season_id: seasonId, round: 'playoff' },
      include: { winner: true },
    });
    if (
      playoffs.length === 0 ||
      !playoffs.every((m) => m.status === 'completed' && m.winner_id)
    ) {
      return;
    }

    const existingGroup = await this.prisma.masterGroup.findFirst({
      where: { season_id: seasonId },
    });
    if (existingGroup) return;

    const winners = playoffs
      .map((m) => m.winner)
      .filter((w): w is NonNullable<typeof w> => !!w);

    const qualified = await this.qualifiedForGroups(season, winners);
    if (!qualified) return;
    const grupoA = qualified.filter((_, i) => i % 2 === 0);
    const grupoB = qualified.filter((_, i) => i % 2 === 1);

    const groups = [
      { name: 'Grupo A', players: grupoA },
      { name: 'Grupo B', players: grupoB },
    ];

    for (const { name: groupName, players: groupPlayers } of groups) {
      const group = await this.prisma.masterGroup.create({
        data: { season_id: seasonId, name: groupName },
      });
      for (const player of groupPlayers) {
        await this.prisma.masterGroupPlayer.create({
          data: { group_id: group.id, player_id: player.id },
        });
      }
      for (let i = 0; i < groupPlayers.length; i++) {
        for (let j = i + 1; j < groupPlayers.length; j++) {
          await this.prisma.masterMatch.create({
            data: {
              group_id: group.id,
              season_id: seasonId,
              round: 'group',
              player1_id: groupPlayers[i].id,
              player2_id: groupPlayers[j].id,
              status: 'pending',
            },
          });
        }
      }
    }

    await this.prisma.masterSeason.update({
      where: { id: seasonId },
      data: { status: 'active' },
    });

    const grupoANames = grupoA.map((p) => p.name).join('\n  • ');
    const grupoBNames = grupoB.map((p) => p.name).join('\n  • ');
    this.notifyAsync(async () => {
      for (const { name: groupName, players: groupPlayers } of groups) {
        for (const player of groupPlayers) {
          await this.sendWsp(
            player.phone,
            `🏆 *Master CTG — Categoría ${season.category}*\n\n` +
              `¡Arranca el round robin!\n\n` +
              `📋 *${groupName}*\n` +
              `Tus rivales: ${groupPlayers
                .filter((p) => p.id !== player.id)
                .map((p) => p.name)
                .join(', ')}\n\n` +
              `Coordina tus partidos e ingresa los resultados en la app.`,
          );
          await this.sleep(500);
        }
      }
      await this.sendWspGroup(
        `🏆 *Master CTG — Categoría ${season.category}: grupos definidos*\n\n` +
          `*Grupo A:*\n  • ${grupoANames}\n\n` +
          `*Grupo B:*\n  • ${grupoBNames}`,
      );
    });
  }

  /**
   * Los 8 del round robin, en orden de sembrado (de ahí sale la paridad de
   * grupos). Con sembrado guardado: los 4 directos de la generación y los
   * ganadores según su puesto al generar. Cuadros anteriores a guardar el
   * sembrado: se recalcula con la posición actual, como antes.
   */
  private async qualifiedForGroups<
    W extends { id: string; position: number | null },
  >(season: { category: string; seed_player_ids: string[] }, winners: W[]) {
    const seeds = season.seed_player_ids ?? [];
    if (seeds.length >= DIRECT_QUALIFIERS) {
      const directIds = seeds.slice(0, DIRECT_QUALIFIERS);
      const direct = await this.prisma.player.findMany({
        where: { id: { in: directIds } },
      });
      const seedOf = (id: string) => {
        const i = seeds.indexOf(id);
        return i === -1 ? Number.MAX_SAFE_INTEGER : i;
      };
      return [...direct, ...winners].sort(
        (a, b) => seedOf(a.id) - seedOf(b.id),
      );
    }

    const range = masterRange(season.category);
    if (!range) return null;
    const direct = await this.prisma.player.findMany({
      where: { position: { gte: range[0], lte: range[1] } },
      orderBy: { position: 'asc' },
      take: DIRECT_QUALIFIERS,
    });
    return [...direct, ...winners].sort(
      (a, b) => (a.position ?? 9999) - (b.position ?? 9999),
    );
  }

  /**
   * Reemplaza a un jugador de un partido de playoff que todavía no se juega
   * (admin). Es lo que hace la comisión cuando alguien avisa que no puede
   * jugar: el reemplazante hereda su lugar en el sembrado. Si la cancha la
   * había reservado quien sale, la reserva se cancela y la fecha se libera; si
   * la reservó el rival, se mantiene con el nombre nuevo.
   */
  async replacePlayoffPlayer(
    matchId: string,
    oldPlayerId: string,
    newPlayerId: string,
  ) {
    const match = await this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: { season: true, player1: true, player2: true },
    });
    if (!match) throw new NotFoundException('Partido no encontrado');
    if (match.round !== 'playoff')
      throw new BadRequestException(
        'Solo se pueden reemplazar jugadores del playoff.',
      );
    if (match.status !== 'pending')
      throw new BadRequestException(
        'El partido ya tiene resultado o está en disputa: no se puede reemplazar.',
      );
    if (match.player1_result !== null || match.player2_result !== null)
      throw new BadRequestException(
        'Ya hay un resultado ingresado en este partido: no se puede reemplazar.',
      );
    if (oldPlayerId !== match.player1_id && oldPlayerId !== match.player2_id)
      throw new BadRequestException(
        'El jugador a reemplazar no juega este partido.',
      );

    const newPlayer = await this.prisma.player.findUnique({
      where: { id: newPlayerId },
    });
    if (!newPlayer || newPlayer.deactivated_at)
      throw new BadRequestException('Jugador reemplazante no encontrado.');

    // No puede estar ya en algún cuadro Master de esta temporada.
    const alreadyIn = await this.prisma.masterMatch.findFirst({
      where: {
        season: { season_id: match.season.season_id },
        OR: [{ player1_id: newPlayerId }, { player2_id: newPlayerId }],
      },
    });
    const seeded = await this.prisma.masterSeason.findFirst({
      where: {
        season_id: match.season.season_id,
        seed_player_ids: { has: newPlayerId },
      },
    });
    if (alreadyIn || seeded)
      throw new BadRequestException(
        `${newPlayer.name} ya está en el Master de esta temporada.`,
      );

    const isP1 = oldPlayerId === match.player1_id;
    const outgoing = isP1 ? match.player1 : match.player2;
    const rival = isP1 ? match.player2 : match.player1;

    const reservation = await this.prisma.reservation.findFirst({
      where: { master_match_id: matchId, status: 'active' },
    });
    const bookedByOutgoing = reservation?.player_id === oldPlayerId;

    const seeds = match.season.seed_player_ids.map((id) =>
      id === oldPlayerId ? newPlayerId : id,
    );

    await this.prisma.$transaction([
      this.prisma.masterMatch.update({
        where: { id: matchId },
        data: {
          ...(isP1 ? { player1_id: newPlayerId } : { player2_id: newPlayerId }),
          ...(bookedByOutgoing ? { scheduled_date: null } : {}),
        },
      }),
      this.prisma.masterSeason.update({
        where: { id: match.season_id },
        data: { seed_player_ids: seeds },
      }),
      ...(reservation
        ? [
            bookedByOutgoing
              ? this.prisma.reservation.update({
                  where: { id: reservation.id },
                  data: {
                    status: 'cancelled',
                    cancelled_at: new Date(),
                    cancel_reason: 'Cambio de jugador en el playoff',
                  },
                })
              : this.prisma.reservation.update({
                  where: { id: reservation.id },
                  data: { partner_name: newPlayer.name },
                }),
          ]
        : []),
    ]);

    this.notifyAsync(async () => {
      await this.sendWsp(
        newPlayer.phone,
        `🏆 *Master CTG — Categoría ${match.season.category}*\n\n` +
          `Entras al PLAYOFF en reemplazo de ${outgoing.name}.\n\n` +
          `⚔️ Tu rival: *${rival.name}*\n\n` +
          `Coordina la fecha e ingresa el resultado en la app.`,
      );
      await this.sleep(500);
      await this.sendWsp(
        rival.phone,
        `🏆 *Master CTG — Categoría ${match.season.category}*\n\n` +
          `Cambio de rival en el playoff: ${outgoing.name} no puede jugar.\n\n` +
          `⚔️ Tu nuevo rival: *${newPlayer.name}*` +
          (bookedByOutgoing
            ? `\n\nLa reserva de cancha se canceló: hay que volver a agendar.`
            : ''),
      );
    });

    return this.prisma.masterMatch.findUnique({
      where: { id: matchId },
      include: {
        player1: { select: MASTER_PUBLIC_PLAYER_SELECT },
        player2: { select: MASTER_PUBLIC_PLAYER_SELECT },
        winner: { select: MASTER_PUBLIC_PLAYER_SELECT },
      },
    });
  }

  /**
   * Reemplaza a un jugador del round robin ya comenzado (admin). Es lo que
   * hace la comisión cuando alguien se retira a mitad de grupo y entra otro.
   *
   * - Los partidos que el que sale YA jugó quedan tal cual, con su nombre: el
   *   rival se ganó ese partido y el historial tiene que decir contra quién.
   * - El reemplazante toma su fila de la tabla del grupo CON el récord que
   *   traía (es el mismo cupo del grupo, no un jugador nuevo con 0-0), y pasa a
   *   jugar los partidos pendientes, donde puede fijar fecha, reservar cancha e
   *   ingresar resultados como cualquiera.
   * - Reservas de esos partidos: si la hizo quien sale, se cancela y la fecha
   *   se libera; si la hizo el rival, se mantiene con el nombre nuevo.
   */
  async replaceGroupPlayer(
    groupId: string,
    oldPlayerId: string,
    newPlayerId: string,
  ) {
    const group = await this.prisma.masterGroup.findUnique({
      where: { id: groupId },
      include: {
        season: true,
        players: true,
        matches: { include: { player1: true, player2: true } },
      },
    });
    if (!group) throw new NotFoundException('Grupo no encontrado');
    if (group.season.status !== 'active')
      throw new BadRequestException(
        'Solo se puede reemplazar durante el round robin.',
      );

    const slot = group.players.find((gp) => gp.player_id === oldPlayerId);
    if (!slot)
      throw new BadRequestException(
        'El jugador a reemplazar no está en este grupo.',
      );
    if (oldPlayerId === newPlayerId)
      throw new BadRequestException('Elige a otro jugador como reemplazante.');

    const outgoingMatches = group.matches.filter(
      (m) =>
        m.round === 'group' &&
        (m.player1_id === oldPlayerId || m.player2_id === oldPlayerId),
    );
    const remaining = outgoingMatches.filter((m) => m.status !== 'completed');
    if (remaining.length === 0)
      throw new BadRequestException(
        'Ese jugador ya jugó todos sus partidos del grupo: no hay nada que reemplazar.',
      );
    const blocked = remaining.find(
      (m) =>
        m.status !== 'pending' ||
        m.player1_result !== null ||
        m.player2_result !== null,
    );
    if (blocked)
      throw new BadRequestException(
        `El partido ${blocked.player1.name} vs ${blocked.player2.name} ya tiene un resultado ingresado o está en disputa: resuélvelo antes de reemplazar.`,
      );

    const newPlayer = await this.prisma.player.findUnique({
      where: { id: newPlayerId },
    });
    if (!newPlayer || newPlayer.deactivated_at)
      throw new BadRequestException('Jugador reemplazante no encontrado.');

    // No puede estar jugando ya el Master de esta temporada: ni en un grupo ni
    // con un partido por jugar. Quien quedó fuera en el playoff sí puede.
    const inGroup = await this.prisma.masterGroupPlayer.findFirst({
      where: {
        player_id: newPlayerId,
        group: { season: { season_id: group.season.season_id } },
      },
    });
    const openMatch = await this.prisma.masterMatch.findFirst({
      where: {
        season: { season_id: group.season.season_id },
        status: { not: 'completed' },
        OR: [{ player1_id: newPlayerId }, { player2_id: newPlayerId }],
      },
    });
    if (inGroup || openMatch)
      throw new BadRequestException(
        `${newPlayer.name} ya está jugando el Master de esta temporada.`,
      );

    const outgoing =
      remaining[0].player1_id === oldPlayerId
        ? remaining[0].player1
        : remaining[0].player2;
    const remainingIds = remaining.map((m) => m.id);
    const reservations = await this.prisma.reservation.findMany({
      where: { master_match_id: { in: remainingIds }, status: 'active' },
    });
    const cancelledMatchIds = new Set(
      reservations
        .filter((r) => r.player_id === oldPlayerId)
        .map((r) => r.master_match_id),
    );

    await this.prisma.$transaction([
      this.prisma.masterGroupPlayer.update({
        where: { id: slot.id },
        data: { player_id: newPlayerId },
      }),
      ...remaining.map((m) =>
        this.prisma.masterMatch.update({
          where: { id: m.id },
          data: {
            ...(m.player1_id === oldPlayerId
              ? { player1_id: newPlayerId }
              : { player2_id: newPlayerId }),
            ...(cancelledMatchIds.has(m.id) ? { scheduled_date: null } : {}),
          },
        }),
      ),
      ...reservations.map((r) =>
        r.player_id === oldPlayerId
          ? this.prisma.reservation.update({
              where: { id: r.id },
              data: {
                status: 'cancelled',
                cancelled_at: new Date(),
                cancel_reason: 'Cambio de jugador en el Master',
              },
            })
          : this.prisma.reservation.update({
              where: { id: r.id },
              data: { partner_name: newPlayer.name },
            }),
      ),
    ]);

    const rivals = remaining.map((m) => ({
      rival: m.player1_id === oldPlayerId ? m.player2 : m.player1,
      cancelled: cancelledMatchIds.has(m.id),
    }));
    const category = group.season.category;
    this.notifyAsync(async () => {
      await this.sendWsp(
        newPlayer.phone,
        `🏆 *Master CTG — Categoría ${category}*\n\n` +
          `Entras al round robin (${group.name}) en reemplazo de ${outgoing.name}.\n\n` +
          `⚔️ Tus partidos: ${rivals.map((r) => `*${r.rival.name}*`).join(', ')}\n\n` +
          `Coordina las fechas e ingresa los resultados en la app.`,
      );
      for (const { rival, cancelled } of rivals) {
        await this.sleep(500);
        await this.sendWsp(
          rival.phone,
          `🏆 *Master CTG — Categoría ${category}*\n\n` +
            `Cambio de rival en el round robin: ${outgoing.name} no sigue.\n\n` +
            `⚔️ Tu nuevo rival: *${newPlayer.name}*` +
            (cancelled
              ? `\n\nLa reserva de cancha se canceló: hay que volver a agendar.`
              : ''),
        );
      }
    });

    return {
      message: `${newPlayer.name} reemplaza a ${outgoing.name} en el ${group.name}.`,
      replaced_matches: remaining.length,
      kept_matches: outgoingMatches.length - remaining.length,
      cancelled_reservations: cancelledMatchIds.size,
    };
  }

  /**
   * Cambia las fechas de un cuadro ya generado (admin). Llegan como
   * `YYYY-MM-DD` y se guardan a medianoche UTC, igual que al generar.
   */
  async updateDates(
    masterSeasonId: string,
    dates: {
      round_robin_start?: string;
      round_robin_end?: string;
      final_date?: string;
    },
  ) {
    const season = await this.prisma.masterSeason.findUnique({
      where: { id: masterSeasonId },
    });
    if (!season) throw new NotFoundException('Torneo no encontrado');

    const toDay = (s?: string) =>
      s ? new Date(`${s}T00:00:00.000Z`) : undefined;
    const data = {
      round_robin_start: toDay(dates.round_robin_start),
      round_robin_end: toDay(dates.round_robin_end),
      final_date: toDay(dates.final_date),
    };
    const start = data.round_robin_start ?? season.round_robin_start;
    const end = data.round_robin_end ?? season.round_robin_end;
    const final = data.final_date ?? season.final_date;
    if (start && end && end < start)
      throw new BadRequestException(
        'El fin del round robin no puede ser antes de su inicio.',
      );
    if (end && final && final < end)
      throw new BadRequestException(
        'La final no puede ser antes del fin del round robin.',
      );

    return this.prisma.masterSeason.update({
      where: { id: masterSeasonId },
      data,
    });
  }

  private async checkAndGenerateSemifinals(seasonId: string) {
    const season = await this.prisma.masterSeason.findUnique({
      where: { id: seasonId },
      include: {
        groups: {
          include: {
            matches: true,
            players: { orderBy: [{ wins: 'desc' }, { sets_won: 'desc' }] },
          },
        },
      },
    });

    if (!season || season.status !== 'active') return;

    const allGroupMatches = season.groups.flatMap((g) =>
      g.matches.filter((m) => m.round === 'group'),
    );
    if (!allGroupMatches.every((m) => m.status === 'completed')) return;

    const existingSemis = await this.prisma.masterMatch.findFirst({
      where: { season_id: seasonId, round: 'semifinal' },
    });
    if (existingSemis) return;

    const [groupA, groupB] = season.groups;
    const top2A = groupA.players.slice(0, 2);
    const top2B = groupB.players.slice(0, 2);

    await this.prisma.masterMatch.createMany({
      data: [
        {
          season_id: seasonId,
          round: 'semifinal',
          player1_id: top2A[0].player_id,
          player2_id: top2B[1].player_id,
          status: 'pending',
        },
        {
          season_id: seasonId,
          round: 'semifinal',
          player1_id: top2B[0].player_id,
          player2_id: top2A[1].player_id,
          status: 'pending',
        },
      ],
    });

    await this.prisma.masterSeason.update({
      where: { id: seasonId },
      data: { status: 'semifinals' },
    });

    const semis = await this.prisma.masterMatch.findMany({
      where: { season_id: seasonId, round: 'semifinal' },
      include: { player1: true, player2: true },
    });
    this.notifyAsync(async () => {
      for (const semi of semis) {
        await this.sendWsp(
          semi.player1.phone,
          `🏆 *Master CTG*\n\n🏅 ¡Clasificaste a Semifinales!\nTu rival: *${semi.player2.name}*\nCoordiña la fecha e ingresa el resultado en la app.`,
        );
        await this.sleep(500);
        await this.sendWsp(
          semi.player2.phone,
          `🏆 *Master CTG*\n\n🏅 ¡Clasificaste a Semifinales!\nTu rival: *${semi.player1.name}*\nCoordiña la fecha e ingresa el resultado en la app.`,
        );
        await this.sleep(500);
      }
      await this.sendWspGroup(
        `🏆 *Master CTG — ¡Semifinales!*\n\n` +
          semis
            .map(
              (s, i) =>
                `🏅 Semi ${i + 1}: *${s.player1.name}* vs *${s.player2.name}*`,
            )
            .join('\n'),
      );
    });
  }

  async checkAndGenerateFinal(seasonId: string) {
    const semis = await this.prisma.masterMatch.findMany({
      where: { season_id: seasonId, round: 'semifinal' },
      include: { player1: true, player2: true, winner: true },
    });

    if (semis.length < 2 || !semis.every((s) => s.status === 'completed'))
      return;

    const existingFinal = await this.prisma.masterMatch.findFirst({
      where: { season_id: seasonId, round: 'final' },
    });
    if (existingFinal) return;

    const finalist1Id = semis[0].winner_id;
    const finalist2Id = semis[1].winner_id;
    const finalist1 = semis[0].winner;
    const finalist2 = semis[1].winner;
    const season = await this.prisma.masterSeason.findUnique({
      where: { id: seasonId },
    });

    await this.prisma.masterMatch.create({
      data: {
        season_id: seasonId,
        round: 'final',
        player1_id: finalist1Id,
        player2_id: finalist2Id,
        status: 'pending',
      },
    });
    await this.prisma.masterSeason.update({
      where: { id: seasonId },
      data: { status: 'final' },
    });

    const finalDateStr = season?.final_date
      ? formatMasterDay(season.final_date, true)
      : 'Por confirmar';

    this.notifyAsync(async () => {
      await this.sendWsp(
        finalist1.phone,
        `🏆 *Master CTG*\n\n🥇 ¡Estás en la FINAL!\nRival: *${finalist2.name}*\n📅 ${finalDateStr}`,
      );
      await this.sleep(500);
      await this.sendWsp(
        finalist2.phone,
        `🏆 *Master CTG*\n\n🥇 ¡Estás en la FINAL!\nRival: *${finalist1.name}*\n📅 ${finalDateStr}`,
      );
      await this.sendWspGroup(
        `🏆 *Master CTG — ¡GRAN FINAL!*\n\n⚔️ *${finalist1.name}* vs *${finalist2.name}*\n📅 ${finalDateStr}`,
      );
    });
  }

  async deleteSeason(seasonId: string) {
    const matches = await this.prisma.masterMatch.findMany({
      where: { season_id: seasonId },
      select: { id: true },
    });
    const matchIds = matches.map((m) => m.id);
    if (matchIds.length) {
      await this.prisma.reservation.updateMany({
        where: { master_match_id: { in: matchIds }, status: 'active' },
        data: {
          status: 'cancelled',
          cancelled_at: new Date(),
          cancel_reason: 'Torneo eliminado',
        },
      });
    }
    await this.prisma.masterMatch.deleteMany({
      where: { season_id: seasonId },
    });
    const groups = await this.prisma.masterGroup.findMany({
      where: { season_id: seasonId },
    });
    for (const group of groups) {
      await this.prisma.masterGroupPlayer.deleteMany({
        where: { group_id: group.id },
      });
    }
    await this.prisma.masterGroup.deleteMany({
      where: { season_id: seasonId },
    });
    await this.prisma.masterSeason.delete({ where: { id: seasonId } });
    return { message: 'Torneo eliminado' };
  }

  private parseSets(
    score: string,
    player1Wins: boolean,
  ): { setsWinner: number; setsLoser: number } {
    if (!score || score === 'W.O.') return { setsWinner: 0, setsLoser: 0 };
    try {
      const sets = score
        .replace(/\(Retiro\)/i, '')
        .trim()
        .split(',')
        .map((s) => s.trim());
      let setsP1 = 0,
        setsP2 = 0;
      for (const set of sets) {
        const clean = set.replace(/[\[\]]/g, '');
        const [a, b] = clean.split('-').map(Number);
        if (!isNaN(a) && !isNaN(b)) {
          if (a > b) setsP1++;
          else if (b > a) setsP2++;
        }
      }
      return player1Wins
        ? { setsWinner: setsP1, setsLoser: setsP2 }
        : { setsWinner: setsP2, setsLoser: setsP1 };
    } catch {
      return { setsWinner: 0, setsLoser: 0 };
    }
  }
}
