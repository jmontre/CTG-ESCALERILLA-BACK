import { BadRequestException } from '@nestjs/common';
import { MasterService } from './master.service';

jest.mock('../notifications/whatsapp.service', () => ({
  whatsappService: {
    sendMessage: jest.fn(),
    sendGroupMessage: jest.fn(),
    isReady: () => true,
  },
}));

const m = (
  id: string,
  round: string,
  p1: string,
  p2: string,
  extra: any = {},
) => ({
  id,
  season_id: 'ms1',
  group_id: round === 'group' ? 'gA' : null,
  round,
  player1_id: p1,
  player2_id: p2,
  winner_id: null,
  score: null,
  status: 'pending',
  player1_result: null,
  player2_result: null,
  ...extra,
});

/**
 * Corregir o borrar un resultado del Master: la tabla del grupo se recalcula y
 * la fase siguiente se rehace solo si deja de corresponder y nadie la jugó.
 */
describe('MasterService — corrección de resultados', () => {
  function build(target: any, all: any[], groups: any[] = []) {
    const prisma: any = {
      masterMatch: {
        findUnique: jest.fn().mockResolvedValue(target),
        findMany: jest.fn().mockResolvedValue(all),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn(),
      },
      masterSeason: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ season: { status: 'active' } }),
        update: jest.fn(),
      },
      masterGroup: {
        count: jest.fn().mockResolvedValue(groups.length),
        findMany: jest.fn().mockResolvedValue(groups),
        deleteMany: jest.fn(),
      },
      masterGroupPlayer: { updateMany: jest.fn(), deleteMany: jest.fn() },
      reservation: { updateMany: jest.fn() },
      player: {
        findMany: jest.fn().mockResolvedValue([
          { id: target.player1_id, name: 'Uno', phone: null },
          { id: target.player2_id, name: 'Dos', phone: null },
        ]),
      },
    };
    const service: any = new MasterService(prisma);
    service.checkAndGenerateGroups = jest.fn();
    service.checkAndGenerateSemifinals = jest.fn();
    service.checkAndGenerateFinal = jest.fn();
    return { service, prisma };
  }

  it('borrar un partido de grupo descuenta la tabla y deshace las semis no jugadas', async () => {
    const target = m('g1', 'group', 'A', 'B', {
      status: 'completed',
      winner_id: 'A',
      score: '6-3, 6-4',
    });
    const semis = [
      m('s1', 'semifinal', 'A', 'D'),
      m('s2', 'semifinal', 'C', 'B'),
    ];
    const { service, prisma } = build(target, [target, ...semis]);

    await service.clearResult('g1');

    const claim = prisma.masterMatch.updateMany.mock.calls[0][0];
    expect(claim.data.status).toBe('pending');
    expect(claim.data.winner_id).toBeNull();
    // Se le resta la victoria al ganador (y 2 sets).
    expect(prisma.masterGroupPlayer.updateMany).toHaveBeenCalledWith({
      where: { group_id: 'gA', player_id: 'A' },
      data: {
        wins: { increment: -1 },
        sets_won: { increment: -2 },
        sets_lost: { increment: -0 },
      },
    });
    expect(prisma.masterMatch.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['s1', 's2'] } },
    });
    expect(prisma.masterSeason.update).toHaveBeenCalledWith({
      where: { id: 'ms1' },
      data: { status: 'active' },
    });
  });

  it('no deja cambiar el ganador de un playoff si el round robin ya se empezó a jugar', async () => {
    const target = m('p1', 'playoff', 'E', 'F', {
      status: 'completed',
      winner_id: 'E',
      score: '6-3, 6-4',
    });
    const played = m('g1', 'group', 'A', 'E', {
      status: 'completed',
      winner_id: 'A',
    });
    const { service, prisma } = build(target, [target, played], [{ id: 'gA' }]);

    await expect(service.editResult('p1', 'F', '6-3, 6-4')).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.masterMatch.updateMany).not.toHaveBeenCalled();
    expect(prisma.masterMatch.deleteMany).not.toHaveBeenCalled();
  });

  it('cambiar el ganador de un playoff con grupos sin jugar rehace los grupos', async () => {
    const target = m('p1', 'playoff', 'E', 'F', {
      status: 'completed',
      winner_id: 'E',
      score: '6-3, 6-4',
    });
    const pending = m('g1', 'group', 'A', 'E');
    const { service, prisma } = build(
      target,
      [target, pending],
      [{ id: 'gA' }],
    );
    prisma.masterMatch.findMany
      .mockResolvedValueOnce([target, pending]) // planDownstream
      .mockResolvedValueOnce([{ id: 'g1' }]); // dropGroups

    const res = await service.editResult('p1', 'F', '6-3, 6-4');

    expect(prisma.masterGroup.deleteMany).toHaveBeenCalled();
    expect(prisma.masterSeason.update).toHaveBeenCalledWith({
      where: { id: 'ms1' },
      data: { status: 'playoffs' },
    });
    expect(service.checkAndGenerateGroups).toHaveBeenCalledWith('ms1');
    expect(res.message).toMatch(/grupos/);
  });

  it('corregir solo el marcador de una semi no toca la final', async () => {
    const target = m('s1', 'semifinal', 'A', 'D', {
      status: 'completed',
      winner_id: 'A',
      score: '6-3, 6-4',
    });
    const final = m('f1', 'final', 'A', 'C', {
      status: 'completed',
      winner_id: 'C',
    });
    const { service, prisma } = build(target, [target, final]);

    await service.editResult('s1', 'A', '6-3, 7-5');

    expect(prisma.masterMatch.updateMany.mock.calls[0][0].data).toEqual({
      winner_id: 'A',
      score: '6-3, 7-5',
    });
    expect(prisma.masterMatch.deleteMany).not.toHaveBeenCalled();
  });

  it('no corrige resultados de una temporada ya cerrada', async () => {
    const target = m('f1', 'final', 'A', 'C', {
      status: 'completed',
      winner_id: 'C',
      score: '6-3, 6-4',
    });
    const { service, prisma } = build(target, [target]);
    prisma.masterSeason.findUnique.mockResolvedValue({
      season: { status: 'closed', name: '2026-1' },
    });
    await expect(service.editResult('f1', 'A', '6-3, 6-4')).rejects.toThrow(
      /cerrada/,
    );
  });

  it('borrar el reporte de un solo jugador deja el del otro y saca la disputa', async () => {
    const target = m('p1', 'playoff', 'E', 'F', {
      status: 'disputed',
      player1_result: { winnerId: 'E', score: '6-3, 6-4' },
      player2_result: { winnerId: 'F', score: '6-3, 6-4' },
    });
    const { service, prisma } = build(target, [target]);
    prisma.player.findUnique = jest
      .fn()
      .mockResolvedValue({ name: 'Efe', phone: null });

    const res = await service.clearResult('p1', 'F');

    const claim = prisma.masterMatch.updateMany.mock.calls[0][0];
    expect(claim.data.status).toBe('pending');
    expect(claim.data).toHaveProperty('player2_result');
    expect(claim.data).not.toHaveProperty('player1_result');
    expect(res.message).toMatch(/Efe/);
  });
});
