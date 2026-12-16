/**
 * Export de reservas para el panel de admin (GET /reservations/export).
 *
 * Devuelve una fila plana por reserva, con todo lo que se sabe de ella: quién
 * reservó, con quién juega, visita y su valor, cobro de luz, desafío o partido
 * del Master asociado, y la cancelación. El Excel lo arma el frontend; acá solo
 * se calcula, para que la regla de cobro de luz y visitas sea la misma que la
 * de las estadísticas (`getStats` / `getLightSummary`).
 */

/** Estados que cuentan como turno jugado (los que se cobran). */
const PLAYED = ['active', 'completed'];

const SLOT_DURATION_MIN = 90;

const WEEKDAYS = [
  'Domingo',
  'Lunes',
  'Martes',
  'Miércoles',
  'Jueves',
  'Viernes',
  'Sábado',
];

export interface ExportPlayer {
  id: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  member_type?: string | null;
  parent_id?: string | null;
}

export interface ExportReservation {
  id: string;
  date: Date;
  time_slot: string;
  status: string;
  is_high_demand: boolean;
  has_guest: boolean;
  guest_name: string | null;
  guest_paid: boolean;
  guest_fee: number;
  partner_name: string | null;
  school_name: string | null;
  is_challenge: boolean;
  challenge_id: string | null;
  is_master: boolean;
  master_match_id: string | null;
  created_at: Date;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  player: ExportPlayer;
  court: { name: string } | null;
  master_match?: {
    round: string;
    status: string;
    score: string | null;
    player1: { id: string; name: string } | null;
    player2: { id: string; name: string } | null;
    winner: { name: string } | null;
    group?: { name: string } | null;
    season?: { name: string; category: string } | null;
  } | null;
}

export interface ExportChallenge {
  id: string;
  type: string;
  status: string;
  final_score: string | null;
  challenger: { id: string; name: string };
  challenged: { id: string; name: string };
  winner_id: string | null;
}

export interface ExportLightConfig {
  date: Date;
  time_slots: string[];
  amount_per_slot: number;
}

export interface ReservationExportRow {
  id: string;
  date: string; // YYYY-MM-DD
  weekday: string;
  time_slot: string;
  time_end: string;
  court: string;
  kind: string; // Normal / Escuela / Desafío / Partido de ingreso / Master
  status: string; // Activa / Jugada / Cancelada
  is_high_demand: boolean;
  booked_at: string; // YYYY-MM-DD HH:mm (Chile)
  hours_in_advance: number | null;
  player_name: string;
  member_type: string;
  player_email: string;
  player_phone: string;
  parent_name: string; // socio titular, solo hijo_socio
  partner_name: string; // compañero / rival
  school_name: string;
  has_guest: boolean;
  guest_name: string;
  guest_fee: number; // valor de la visita (0 si no trae)
  light_charge: boolean; // el turno tiene cobro de luz
  light_amount: number; // monto de luz cobrable (0 si no aplica)
  total_charge: number; // visita + luz, solo si el turno se jugó
  cancelled_at: string;
  cancel_reason: string;
  late_cancellation: boolean;
  /** Quién canceló: el socio (con nombre), Administrador o Sistema. */
  cancelled_by: string;
  /** Con cuántas horas de anticipación al turno se canceló. */
  cancel_hours_before: number | null;
  /** Reserva nueva que vino de modificar otra: fecha, hora y cancha que tenía antes. */
  modified_from: string;
  /** Reserva original que se modificó: fecha, hora y cancha a la que se cambió. */
  modified_to: string;
  challenge_status: string;
  challenger_name: string;
  challenged_name: string;
  match_winner: string;
  match_score: string;
  master_category: string;
  master_round: string;
}

const MEMBER_TYPE_LABEL: Record<string, string> = {
  socio: 'Socio',
  hijo_socio: 'Hijo de socio',
  profe: 'Profe / Escuela',
};

const STATUS_LABEL: Record<string, string> = {
  active: 'Activa',
  completed: 'Jugada',
  cancelled: 'Cancelada',
};

const CHALLENGE_STATUS_LABEL: Record<string, string> = {
  pending: 'Pendiente',
  accepted: 'Por jugar',
  completed: 'Jugado',
  disputed: 'En disputa',
  rejected: 'Rechazado',
  cancelled: 'Anulado',
  expired_not_accepted: 'Vencido (no aceptado)',
  expired_not_played: 'Vencido (no jugado)',
};

const MASTER_ROUND_LABEL: Record<string, string> = {
  playoff: 'Playoff',
  group: 'Fase de grupos',
  semifinal: 'Semifinal',
  final: 'Final',
};

export const LATE_CANCEL_REASON = 'Cancelación tardía - turno descontado';
export const MODIFIED_REASON = 'Modificada por jugador';

/**
 * Margen para unir una reserva modificada con la que la reemplazó. `modify`
 * cancela la original y crea la nueva en la misma transacción, así que el
 * `cancelled_at` de una y el `created_at` de la otra difieren en milisegundos;
 * el minuto cubre el desfase entre el reloj de la app y el de la base.
 */
export const MODIFY_PAIR_WINDOW_MS = 60_000;

export interface PairSlot {
  id: string;
  player_id: string;
  date: Date;
  time_slot: string;
  court: { name: string } | null;
}

export interface ModificationLinks {
  /** id de la reserva nueva → la original que reemplazó */
  from: Map<string, PairSlot>;
  /** id de la reserva original → la nueva que la reemplazó */
  to: Map<string, PairSlot>;
}

/**
 * Une cada reserva cancelada por modificación con la nueva del mismo jugador
 * creada en el mismo instante (la más cercana dentro del margen).
 */
export function pairModifications(
  modified: (PairSlot & { cancelled_at: Date | null })[],
  candidates: (PairSlot & { created_at: Date })[],
): ModificationLinks {
  const from = new Map<string, PairSlot>();
  const to = new Map<string, PairSlot>();
  const used = new Set<string>();
  // De la más antigua a la más nueva, para que una cadena (modificada dos
  // veces) se una eslabón por eslabón.
  const olds = [...modified]
    .filter((m) => m.cancelled_at)
    .sort((a, b) => a.cancelled_at.getTime() - b.cancelled_at.getTime());
  for (const old of olds) {
    const t = old.cancelled_at.getTime();
    let best: (PairSlot & { created_at: Date }) | undefined;
    for (const c of candidates) {
      if (c.id === old.id || c.player_id !== old.player_id || used.has(c.id))
        continue;
      const d = Math.abs(c.created_at.getTime() - t);
      if (d > MODIFY_PAIR_WINDOW_MS) continue;
      if (!best || d < Math.abs(best.created_at.getTime() - t)) best = c;
    }
    if (best) {
      used.add(best.id);
      from.set(best.id, old);
      to.set(old.id, best);
    }
  }
  return { from, to };
}

/** "YYYY-MM-DD HH:mm · Cancha" para mostrar el otro lado de una modificación. */
export function describeSlot(s: PairSlot): string {
  return [`${dbDateStr(s.date)} ${s.time_slot}`, s.court?.name]
    .filter(Boolean)
    .join(' · ');
}

/** Fecha @db.Date (medianoche UTC) → YYYY-MM-DD, sin correrse de día. */
function dbDateStr(date: Date): string {
  return date.toISOString().split('T')[0];
}

/** Timestamp UTC real → "YYYY-MM-DD HH:mm" en hora Chile. */
export function chileDateTime(date: Date | null): string {
  if (!date) return '';
  const d = date.toLocaleDateString('sv', { timeZone: 'America/Santiago' });
  const t = date.toLocaleTimeString('sv', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${d} ${t}`;
}

function addMinutes(slot: string, minutes: number): string {
  const [h, m] = slot.split(':').map(Number);
  const total = h * 60 + m + minutes;
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Quién canceló. No se guarda en la base: se deduce del motivo, que cada
 * camino del código escribe fijo. El socio solo puede cancelar sus propias
 * reservas (`cancel` exige ser el dueño), así que sin motivo, tardía o
 * modificada es el mismo que reservó.
 */
const SYSTEM_REASONS: Record<string, string> = {
  'Partido completado': 'Sistema (partido terminado)',
  'Fecha reprogramada': 'Jugador del partido (reprogramó la fecha)',
};

export function cancelledBy(r: ExportReservation): string {
  if (r.status !== 'cancelled') return '';
  const reason = r.cancel_reason;
  if (!reason || reason === LATE_CANCEL_REASON || reason === MODIFIED_REASON) {
    return r.player?.name ? `${r.player.name} (socio)` : 'Socio';
  }
  if (SYSTEM_REASONS[reason]) return SYSTEM_REASONS[reason];
  // El resto viene de acciones de admin: 'Cancelada por administrador' o el
  // motivo que escribió al anularla, 'Torneo eliminado', 'Cambio de jugador
  // en el playoff' y las bajas de socio.
  return 'Administrador';
}

/** Horas entre la cancelación y el inicio del turno (1 decimal; negativo = ya había empezado). */
function hoursBeforeCancel(r: ExportReservation): number | null {
  const cancelled = chileDateTime(r.cancelled_at);
  if (!cancelled) return null;
  const start = new Date(`${dbDateStr(r.date)}T${r.time_slot}:00Z`).getTime();
  const at = new Date(cancelled.replace(' ', 'T') + ':00Z').getTime();
  return Math.round(((start - at) / 36e5) * 10) / 10;
}

/** Horas entre que se hizo la reserva y el inicio del turno (1 decimal). */
function hoursInAdvance(r: ExportReservation): number | null {
  const booked = chileDateTime(r.created_at);
  if (!booked) return null;
  // Ambos como reloj chileno "naive" para poder restarlos.
  const start = new Date(`${dbDateStr(r.date)}T${r.time_slot}:00Z`).getTime();
  const made = new Date(booked.replace(' ', 'T') + ':00Z').getTime();
  return Math.round(((start - made) / 36e5) * 10) / 10;
}

function kindOf(r: ExportReservation, ch?: ExportChallenge): string {
  if (r.is_master) return 'Master';
  if (r.is_challenge)
    return ch?.type === 'entry' ? 'Partido de ingreso' : 'Desafío';
  if (r.school_name) return 'Escuela';
  return 'Normal';
}

export function buildExportRows(
  reservations: ExportReservation[],
  challenges: ExportChallenge[],
  lightConfigs: ExportLightConfig[],
  parents: { id: string; name: string }[],
  links: ModificationLinks = { from: new Map(), to: new Map() },
): ReservationExportRow[] {
  const challengeById = new Map(challenges.map((c) => [c.id, c]));
  const lightByDate = new Map(lightConfigs.map((c) => [dbDateStr(c.date), c]));
  const parentById = new Map(parents.map((p) => [p.id, p.name]));

  return reservations.map((r) => {
    const date = dbDateStr(r.date);
    const ch = r.challenge_id ? challengeById.get(r.challenge_id) : undefined;
    const mm = r.master_match ?? null;
    const played = PLAYED.includes(r.status);

    // Misma regla que getLightSummary: la luz se cobra a reservas normales
    // (no desafíos ni Master) jugadas o por jugar en un horario configurado.
    const light = lightByDate.get(date);
    const slotHasLight = !!light && light.time_slots.includes(r.time_slot);
    const lightCharged = slotHasLight && !r.is_challenge && !r.is_master;
    const lightAmount = lightCharged && played ? light.amount_per_slot : 0;

    // Misma regla que getStats: visita solo en reservas normales.
    const guestFee = r.has_guest && !r.is_challenge ? r.guest_fee || 3000 : 0;

    // Con quién juega: compañero en reservas normales, rival en desafíos/Master.
    let partner = r.partner_name ?? '';
    if (ch) {
      partner =
        ch.challenger.id === r.player.id
          ? ch.challenged.name
          : ch.challenger.name;
    } else if (mm) {
      partner =
        mm.player1?.id === r.player.id
          ? (mm.player2?.name ?? '')
          : (mm.player1?.name ?? '');
    }

    let winner = '';
    if (ch?.winner_id) {
      winner =
        ch.winner_id === ch.challenger.id
          ? ch.challenger.name
          : ch.challenged.name;
    } else if (mm?.winner) {
      winner = mm.winner.name;
    }

    return {
      id: r.id,
      date,
      weekday: WEEKDAYS[r.date.getUTCDay()],
      time_slot: r.time_slot,
      time_end: addMinutes(r.time_slot, SLOT_DURATION_MIN),
      court: r.court?.name ?? '',
      kind: kindOf(r, ch),
      status: STATUS_LABEL[r.status] ?? r.status,
      is_high_demand: r.is_high_demand,
      booked_at: chileDateTime(r.created_at),
      hours_in_advance: hoursInAdvance(r),
      player_name: r.player?.name ?? '',
      member_type:
        MEMBER_TYPE_LABEL[r.player?.member_type ?? ''] ??
        r.player?.member_type ??
        '',
      player_email: r.player?.email ?? '',
      player_phone: r.player?.phone ?? '',
      parent_name: r.player?.parent_id
        ? (parentById.get(r.player.parent_id) ?? '')
        : '',
      partner_name: partner,
      school_name: r.school_name ?? '',
      has_guest: r.has_guest,
      guest_name: r.guest_name ?? '',
      guest_fee: guestFee,
      light_charge: lightCharged,
      light_amount: lightAmount,
      total_charge: played ? guestFee + lightAmount : 0,
      cancelled_at: chileDateTime(r.cancelled_at),
      cancel_reason:
        r.cancel_reason ??
        (r.status === 'cancelled' ? 'Cancelada por el socio' : ''),
      late_cancellation: r.cancel_reason === LATE_CANCEL_REASON,
      cancelled_by: cancelledBy(r),
      cancel_hours_before:
        r.status === 'cancelled' ? hoursBeforeCancel(r) : null,
      modified_from: links.from.has(r.id)
        ? describeSlot(links.from.get(r.id))
        : '',
      modified_to: links.to.has(r.id) ? describeSlot(links.to.get(r.id)) : '',
      challenge_status: ch
        ? (CHALLENGE_STATUS_LABEL[ch.status] ?? ch.status)
        : mm
          ? (CHALLENGE_STATUS_LABEL[mm.status] ?? mm.status)
          : '',
      challenger_name: ch?.challenger.name ?? mm?.player1?.name ?? '',
      challenged_name: ch?.challenged.name ?? mm?.player2?.name ?? '',
      match_winner: winner,
      match_score: ch?.final_score ?? mm?.score ?? '',
      master_category: mm?.season?.category ?? '',
      master_round: mm
        ? [MASTER_ROUND_LABEL[mm.round] ?? mm.round, mm.group?.name]
            .filter(Boolean)
            .join(' · ')
        : '',
    };
  });
}
