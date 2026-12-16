import { buildExportRows, chileDateTime } from './reservations-export';

const base = {
  id: 'r1',
  date: new Date('2026-12-10T00:00:00Z'), // jueves
  time_slot: '20:00',
  status: 'completed',
  is_high_demand: true,
  has_guest: false,
  guest_name: null,
  guest_paid: false,
  guest_fee: 0,
  partner_name: 'Juan Pérez',
  school_name: null,
  is_challenge: false,
  challenge_id: null,
  is_master: false,
  master_match_id: null,
  created_at: new Date('2026-12-09T15:30:00Z'), // 12:30 Chile (UTC-3)
  cancelled_at: null,
  cancel_reason: null,
  player: {
    id: 'p1',
    name: 'Ana Soto',
    member_type: 'hijo_socio',
    parent_id: 'p0',
  },
  court: { name: 'Cancha 1' },
  master_match: null,
};

const light = [
  {
    date: new Date('2026-12-10T00:00:00Z'),
    time_slots: ['20:00'],
    amount_per_slot: 2500,
  },
];

describe('buildExportRows', () => {
  it('reserva normal: compañero, socio titular, luz, anticipación', () => {
    const [row] = buildExportRows(
      [{ ...base, has_guest: true, guest_name: 'Visita X', guest_fee: 3000 }],
      [],
      light,
      [{ id: 'p0', name: 'Pedro Soto' }],
    );
    expect(row.date).toBe('2026-12-10');
    expect(row.weekday).toBe('Jueves');
    expect(row.time_end).toBe('21:30');
    expect(row.kind).toBe('Normal');
    expect(row.status).toBe('Jugada');
    expect(row.member_type).toBe('Hijo de socio');
    expect(row.parent_name).toBe('Pedro Soto');
    expect(row.partner_name).toBe('Juan Pérez');
    expect(row.guest_fee).toBe(3000);
    expect(row.light_charge).toBe(true);
    expect(row.light_amount).toBe(2500);
    expect(row.total_charge).toBe(5500);
    expect(row.booked_at).toBe('2026-12-09 12:30');
    expect(row.hours_in_advance).toBe(31.5);
  });

  it('desafío: rival como compañero, sin luz ni visita, con resultado', () => {
    const [row] = buildExportRows(
      [{ ...base, is_challenge: true, challenge_id: 'c1', partner_name: null }],
      [
        {
          id: 'c1',
          type: 'normal',
          status: 'completed',
          final_score: '6-4 6-3',
          winner_id: 'p2',
          challenger: { id: 'p1', name: 'Ana Soto' },
          challenged: { id: 'p2', name: 'Luis Díaz' },
        },
      ],
      light,
      [],
    );
    expect(row.kind).toBe('Desafío');
    expect(row.partner_name).toBe('Luis Díaz');
    expect(row.light_amount).toBe(0);
    expect(row.total_charge).toBe(0);
    expect(row.match_winner).toBe('Luis Díaz');
    expect(row.challenge_status).toBe('Jugado');
  });

  it('cancelación tardía y cancelada por el socio', () => {
    const rows = buildExportRows(
      [
        {
          ...base,
          status: 'cancelled',
          cancelled_at: new Date('2026-12-10T21:00:00Z'),
          cancel_reason: 'Cancelación tardía - turno descontado',
        },
        { ...base, id: 'r2', status: 'cancelled', cancelled_at: new Date() },
      ],
      [],
      light,
      [],
    );
    expect(rows[0].late_cancellation).toBe(true);
    expect(rows[0].total_charge).toBe(0);
    expect(rows[0].cancelled_at).toBe('2026-12-10 18:00');
    expect(rows[1].cancel_reason).toBe('Cancelada por el socio');
    expect(rows[1].late_cancellation).toBe(false);
  });

  it('chileDateTime vacío si no hay fecha', () => {
    expect(chileDateTime(null)).toBe('');
  });
});
