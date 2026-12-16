import { Test } from '@nestjs/testing';
import { ReservationsService } from './reservations.service';
import { PrismaService } from '../prisma/prisma.service';
import { AppLogger } from '../common/app.logger';
import { NotificationsService } from '../notifications/notifications.service';
import { AchievementsService } from '../achievements/achievements.service';
import {
  buildExportRows,
  chileDateTime,
  pairModifications,
} from './reservations-export';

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

describe('ReservationsService.getExport — rango', () => {
  const prismaMock = {
    reservation: { findMany: jest.fn().mockResolvedValue([]) },
    lightChargeConfig: { findMany: jest.fn().mockResolvedValue([]) },
    challenge: { findMany: jest.fn().mockResolvedValue([]) },
    player: { findMany: jest.fn().mockResolvedValue([]) },
  };
  let service: ReservationsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        ReservationsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: AppLogger, useValue: {} },
        { provide: NotificationsService, useValue: {} },
        { provide: AchievementsService, useValue: {} },
      ],
    }).compile();
    service = module.get(ReservationsService);
  });

  const whereOf = () => {
    const calls = prismaMock.reservation.findMany.mock.calls as [
      { where: unknown },
    ][];
    return calls[0][0].where;
  };

  it('sin fechas trae todo el historial', async () => {
    const res = await service.getExport();
    expect(whereOf()).toEqual({});
    expect(res).toEqual({ from: null, to: null, rows: [] });
  });

  it('con rango filtra por fecha, ambos inclusive', async () => {
    await service.getExport('2026-12-01', '2026-12-15');
    expect(whereOf()).toEqual({
      date: {
        gte: new Date('2026-12-01T00:00:00Z'),
        lte: new Date('2026-12-15T00:00:00Z'),
      },
    });
  });

  it('rechaza fechas mal formadas o al revés', async () => {
    await expect(service.getExport('2026-13', undefined)).rejects.toThrow();
    await expect(
      service.getExport('2026-12-15', '2026-12-01'),
    ).rejects.toThrow();
  });
});

describe('modificaciones y quién canceló', () => {
  const slot = (id: string, date: string, time: string, court: string) => ({
    id,
    player_id: 'p1',
    date: new Date(`${date}T00:00:00Z`),
    time_slot: time,
    court: { name: court },
  });

  it('une la original con la nueva creada en el mismo instante', () => {
    const t = new Date('2026-12-09T15:00:00.120Z');
    const links = pairModifications(
      [{ ...slot('old', '2026-12-10', '20:00', 'Cancha 1'), cancelled_at: t }],
      [
        // otra reserva del mismo socio, lejos en el tiempo: no se une
        {
          ...slot('otra', '2026-12-20', '09:30', 'Cancha 2'),
          created_at: new Date('2026-12-09T18:00:00Z'),
        },
        {
          ...slot('new', '2026-12-12', '18:15', 'Cancha 2'),
          created_at: new Date('2026-12-09T15:00:00.180Z'),
        },
      ],
    );
    expect(links.from.get('new')?.id).toBe('old');
    expect(links.to.get('old')?.id).toBe('new');
    expect(links.from.has('otra')).toBe(false);

    const rows = buildExportRows(
      [
        {
          ...base,
          id: 'old',
          status: 'cancelled',
          cancelled_at: t,
          cancel_reason: 'Modificada por jugador',
        },
        {
          ...base,
          id: 'new',
          date: new Date('2026-12-12T00:00:00Z'),
          time_slot: '18:15',
          court: { name: 'Cancha 2' },
          status: 'active',
        },
      ],
      [],
      [],
      [],
      links,
    );
    expect(rows[0].modified_to).toBe('2026-12-12 18:15 · Cancha 2');
    expect(rows[0].cancelled_by).toBe('Ana Soto (socio)');
    expect(rows[1].modified_from).toBe('2026-12-10 20:00 · Cancha 1');
    expect(rows[1].cancelled_by).toBe('');
  });

  it('distingue socio, administrador y sistema', () => {
    const at = new Date('2026-12-10T20:00:00Z'); // 17:00 Chile, 3 h antes del turno de las 20:00
    const rows = buildExportRows(
      [
        { ...base, status: 'cancelled', cancelled_at: at, cancel_reason: null },
        {
          ...base,
          status: 'cancelled',
          cancelled_at: at,
          cancel_reason: 'Lluvia',
        },
        {
          ...base,
          status: 'cancelled',
          cancelled_at: at,
          cancel_reason: 'Partido completado',
        },
      ],
      [],
      [],
      [],
    );
    expect(rows.map((r) => r.cancelled_by)).toEqual([
      'Ana Soto (socio)',
      'Administrador',
      'Sistema (partido terminado)',
    ]);
    expect(rows[0].cancel_hours_before).toBe(3);
  });
});
