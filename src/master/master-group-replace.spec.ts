import { BadRequestException } from '@nestjs/common';
import { MasterService } from './master.service';

jest.mock('../notifications/whatsapp.service', () => ({
  whatsappService: {
    sendMessage: jest.fn(),
    sendGroupMessage: jest.fn(),
    isReady: () => true,
  },
}));

const player = (id: string, name = id) => ({ id, name, phone: null });

const match = (id: string, p1: string, p2: string, extra: any = {}) => ({
  id,
  round: 'group',
  status: 'pending',
  player1_id: p1,
  player2_id: p2,
  player1: player(p1),
  player2: player(p2),
  player1_result: null,
  player2_result: null,
  ...extra,
});

describe('MasterService.replaceGroupPlayer', () => {
  function build(overrides: any = {}) {
    // Lester (L) perdió por retiro con A; le quedan B y C.
    const group = {
      id: 'g1',
      name: 'Grupo A',
      season: { id: 'ms1', season_id: 's1', category: 'B', status: 'active' },
      players: [
        { id: 'gp1', player_id: 'L', wins: 0, losses: 1 },
        { id: 'gp2', player_id: 'A' },
        { id: 'gp3', player_id: 'B' },
        { id: 'gp4', player_id: 'C' },
      ],
      matches: overrides.matches ?? [
        match('m1', 'L', 'A', {
          status: 'completed',
          winner_id: 'A',
          score: '6-2, 2-0 (Retiro)',
        }),
        match('m2', 'B', 'L'),
        match('m3', 'L', 'C'),
        match('m4', 'A', 'B'),
      ],
      ...overrides.group,
    };
    const prisma: any = {
      masterGroup: { findUnique: jest.fn().mockResolvedValue(group) },
      masterGroupPlayer: {
        findFirst: jest.fn().mockResolvedValue(overrides.inGroup ?? null),
        update: jest.fn((x) => ({ op: 'gp', ...x })),
      },
      masterMatch: {
        findFirst: jest.fn().mockResolvedValue(overrides.openMatch ?? null),
        update: jest.fn((x) => ({ op: 'match', ...x })),
      },
      player: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            'newPlayer' in overrides
              ? overrides.newPlayer
              : { ...player('CP', 'Claudio'), deactivated_at: null },
          ),
      },
      reservation: {
        findMany: jest.fn().mockResolvedValue(overrides.reservations ?? []),
        update: jest.fn((x) => ({ op: 'reservation', ...x })),
      },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    return { service: new MasterService(prisma), prisma };
  }

  const ops = (prisma: any) => prisma.$transaction.mock.calls[0][0];

  it('deja el partido jugado y pasa los pendientes al reemplazante', async () => {
    const { service, prisma } = build();
    const res = await service.replaceGroupPlayer('g1', 'L', 'CP');

    const all = ops(prisma);
    const gp = all.find((o: any) => o.op === 'gp');
    expect(gp).toMatchObject({
      where: { id: 'gp1' },
      data: { player_id: 'CP' },
    });
    const matchOps = all.filter((o: any) => o.op === 'match');
    expect(matchOps.map((o: any) => [o.where.id, o.data])).toEqual([
      ['m2', { player2_id: 'CP' }],
      ['m3', { player1_id: 'CP' }],
    ]);
    expect(res).toMatchObject({ replaced_matches: 2, kept_matches: 1 });
  });

  it('cancela la reserva de quien sale y mantiene la del rival', async () => {
    const { service, prisma } = build({
      reservations: [
        { id: 'r2', player_id: 'L', master_match_id: 'm2' },
        { id: 'r3', player_id: 'C', master_match_id: 'm3' },
      ],
    });
    await service.replaceGroupPlayer('g1', 'L', 'CP');

    const all = ops(prisma);
    const m2 = all.find((o: any) => o.op === 'match' && o.where.id === 'm2');
    const m3 = all.find((o: any) => o.op === 'match' && o.where.id === 'm3');
    expect(m2.data).toEqual({ player2_id: 'CP', scheduled_date: null });
    expect(m3.data).toEqual({ player1_id: 'CP' });
    const r2 = all.find(
      (o: any) => o.op === 'reservation' && o.where.id === 'r2',
    );
    const r3 = all.find(
      (o: any) => o.op === 'reservation' && o.where.id === 'r3',
    );
    expect(r2.data.status).toBe('cancelled');
    expect(r3.data).toEqual({ partner_name: 'Claudio' });
  });

  it.each([
    [
      'el round robin no está en curso',
      { group: { season: { status: 'semifinals' } } },
    ],
    ['el reemplazante ya está en un grupo', { inGroup: { id: 'x' } }],
    ['el reemplazante tiene un partido abierto', { openMatch: { id: 'x' } }],
    ['el reemplazante no existe', { newPlayer: null }],
    [
      'un pendiente ya tiene resultado reportado',
      {
        matches: [match('m2', 'B', 'L', { player1_result: { winnerId: 'B' } })],
      },
    ],
    [
      'un pendiente está en disputa',
      { matches: [match('m2', 'B', 'L', { status: 'disputed' })] },
    ],
    [
      'ya jugó todos sus partidos',
      { matches: [match('m1', 'L', 'A', { status: 'completed' })] },
    ],
  ])('rechaza si %s', async (_, overrides) => {
    const { service, prisma } = build(overrides);
    await expect(
      service.replaceGroupPlayer('g1', 'L', 'CP'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rechaza si el jugador no está en el grupo', async () => {
    const { service } = build();
    await expect(
      service.replaceGroupPlayer('g1', 'Z', 'CP'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('MasterService.updateDates', () => {
  const build = () => {
    const prisma: any = {
      masterSeason: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ms1',
          round_robin_start: new Date('2026-11-23T00:00:00Z'),
          round_robin_end: new Date('2026-12-06T00:00:00Z'),
          final_date: new Date('2026-12-20T00:00:00Z'),
        }),
        update: jest.fn((x) => x),
      },
    };
    return { service: new MasterService(prisma), prisma };
  };

  it('guarda el nuevo fin a medianoche UTC y no toca las otras fechas', async () => {
    const { service, prisma } = build();
    await service.updateDates('ms1', { round_robin_end: '2026-12-13' });
    const data = prisma.masterSeason.update.mock.calls[0][0].data;
    expect(data.round_robin_end.toISOString()).toBe('2026-12-13T00:00:00.000Z');
    expect(data.round_robin_start).toBeUndefined();
    expect(data.final_date).toBeUndefined();
  });

  it('rechaza un fin posterior a la final', async () => {
    const { service } = build();
    await expect(
      service.updateDates('ms1', { round_robin_end: '2026-12-27' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
