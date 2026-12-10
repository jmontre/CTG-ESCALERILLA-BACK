import { ConflictException } from '@nestjs/common';
import { ChallengeRulesService } from './challenge-rules.service';
import { AdminChallengesService } from './admin-challenges.service';

jest.mock('../notifications/whatsapp.service', () => ({
  whatsappService: { sendMessage: jest.fn(), sendGroupMessage: jest.fn() },
}));

/**
 * Borrar o corregir un resultado ya procesado tiene que dejar la escalerilla
 * como estaba antes del partido — y no tocarla si desde entonces hubo otros
 * movimientos que se desordenarían.
 *
 * Escenario: #5 Pineda le ganó al #2 Pinilla. Pineda subió al #2 y los #2,
 * #3, #4 (Pinilla, Ana, Beto) bajaron uno.
 */
describe('Deshacer el resultado de un desafío', () => {
  const T = new Date('2026-12-01T15:00:00Z');
  const at = (ms: number) => new Date(T.getTime() + ms);

  const challenge = {
    id: 'c1',
    type: 'normal',
    challenger_id: 'pineda',
    challenged_id: 'pinilla',
    winner_id: 'pineda',
    created_at: new Date('2026-11-29T12:00:00Z'),
    resolved_at: T,
  };

  const ladderAfter = [
    { id: 'pineda', name: 'Pineda', position: 2 },
    { id: 'pinilla', name: 'Pinilla', position: 3 },
    { id: 'ana', name: 'Ana', position: 4 },
    { id: 'beto', name: 'Beto', position: 5 },
  ];
  const lostRows = [
    { player_id: 'pinilla', old_position: 2, position: 3, created_at: at(10) },
    { player_id: 'ana', old_position: 3, position: 4, created_at: at(10) },
    { player_id: 'beto', old_position: 4, position: 5, created_at: at(10) },
  ];

  function build({ laterMoves = 0, slice = ladderAfter } = {}) {
    const prisma: any = {
      rankingHistory: {
        findFirst: jest.fn().mockResolvedValue({
          player_id: 'pineda',
          old_position: 5,
          position: 2,
          created_at: at(10),
        }),
        findMany: jest.fn().mockResolvedValue(lostRows),
        count: jest.fn().mockResolvedValue(laterMoves),
        create: jest.fn((x) => ({ op: 'history', ...x.data })),
      },
      player: {
        findMany: jest.fn().mockResolvedValue(slice),
        update: jest.fn((x) => ({
          op: 'player',
          id: x.where.id,
          position: x.data.position,
        })),
      },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    return { rules: new ChallengeRulesService(prisma, {} as any), prisma };
  }

  it('reconoce el corrimiento y lo da por deshacible si el tramo sigue igual', async () => {
    const { rules } = build();
    const m = await rules.findWinMovement(challenge);
    expect(m).toEqual({
      kind: 'swap',
      from: 5,
      to: 2,
      clean: true,
      movedIds: ['pinilla', 'ana', 'beto'],
    });
  });

  it('busca la fila desde resolved_at, sin tomar una aplicación anterior ya deshecha', async () => {
    const { rules, prisma } = build();
    await rules.findWinMovement(challenge);
    const where = prisma.rankingHistory.findFirst.mock.calls[0][0].where;
    expect(where.created_at.gte).toEqual(T);
  });

  it('no lo da por deshacible si alguien del tramo se movió después', async () => {
    const { rules } = build({ laterMoves: 1 });
    const m = await rules.findWinMovement(challenge);
    expect(m.kind).toBe('swap');
    expect((m as any).clean).toBe(false);
  });

  it('no lo da por deshacible si el ganador ya no está donde quedó', async () => {
    const { rules } = build({
      slice: [ladderAfter[1], ladderAfter[0], ...ladderAfter.slice(2)],
    });
    expect(((await rules.findWinMovement(challenge)) as any).clean).toBe(false);
  });

  it('devuelve a cada uno a su puesto de antes del partido', async () => {
    const { rules, prisma } = build();
    const m = await rules.findWinMovement(challenge);
    await rules.revertWinMovement('pineda', m);

    const ops = prisma.$transaction.mock.calls[0][0].filter(
      (o: any) => o.op === 'player',
    );
    // Pivot del ganador, los tres suben uno (ascendente), el ganador vuelve al #5.
    expect(ops).toEqual([
      { op: 'player', id: 'pineda', position: 9999 },
      { op: 'player', id: 'pinilla', position: 2 },
      { op: 'player', id: 'ana', position: 3 },
      { op: 'player', id: 'beto', position: 4 },
      { op: 'player', id: 'pineda', position: 5 },
    ]);
  });

  describe('AdminChallengesService.deleteResult', () => {
    function admin(movement: any) {
      const stored = {
        ...challenge,
        status: 'completed',
        final_score: '6-3, 6-4',
        accepted_at: new Date('2026-11-29T13:00:00Z'),
        play_deadline: new Date('2026-12-03T12:00:00Z'),
        challenger_result: { winnerId: 'pineda', score: '6-3, 6-4' },
        challenged_result: { winnerId: 'pineda', score: '6-3, 6-4' },
        challenger: { id: 'pineda', name: 'Pineda', position: 2 },
        challenged: { id: 'pinilla', name: 'Pinilla', position: 3 },
      };
      const prisma: any = {
        challenge: {
          findUnique: jest.fn().mockResolvedValue(stored),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        player: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'pineda', name: 'Pineda', position: 5 },
            { id: 'pinilla', name: 'Pinilla', position: 2 },
          ]),
        },
      };
      const rules: any = {
        findWinMovement: jest.fn().mockResolvedValue(movement),
        revertWinMovement: jest.fn(),
        revertStats: jest.fn(),
      };
      const notifications: any = { create: jest.fn() };
      const service = new AdminChallengesService(
        prisma,
        rules,
        notifications,
        {} as any,
      );
      return { service, prisma, rules };
    }

    it('vuelve a "por jugar", sin resultados, y deshace posiciones y estadísticas', async () => {
      const movement = {
        kind: 'swap',
        from: 5,
        to: 2,
        clean: true,
        movedIds: [],
      };
      const { service, prisma, rules } = admin(movement);

      const res = await service.deleteResult('c1');

      const claim = prisma.challenge.updateMany.mock.calls[0][0];
      expect(claim.where).toEqual({
        id: 'c1',
        status: 'completed',
        winner_id: 'pineda',
      });
      expect(claim.data.status).toBe('accepted');
      expect(claim.data.winner_id).toBeNull();
      expect(claim.data.final_score).toBeNull();
      // El plazo ya había vencido: se estira para que el cron no lo castigue.
      expect(claim.data.play_deadline.getTime()).toBeGreaterThan(Date.now());
      expect(rules.revertWinMovement).toHaveBeenCalledWith(
        'pineda',
        movement,
        'pineda',
      );
      expect(rules.revertStats).toHaveBeenCalledWith('pineda', 'pinilla');
      expect(res.positions_reverted).toBe(true);
    });

    it('si la escalerilla cambió, pide confirmación (409) sin tocar nada', async () => {
      const { service, prisma, rules } = admin({
        kind: 'swap',
        clean: false,
        reason: 'Cambió.',
      });
      await expect(service.deleteResult('c1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.challenge.updateMany).not.toHaveBeenCalled();
      expect(rules.revertStats).not.toHaveBeenCalled();
    });

    it('con keepPositions borra igual pero no mueve a nadie', async () => {
      const { service, rules } = admin({
        kind: 'swap',
        clean: false,
        reason: 'Cambió.',
      });
      const res = await service.deleteResult('c1', { keepPositions: true });
      expect(rules.revertWinMovement).not.toHaveBeenCalled();
      expect(rules.revertStats).toHaveBeenCalled();
      expect(res.positions_reverted).toBe(false);
    });

    it('con playerId borra solo lo que ingresó ese jugador y deja el del otro', async () => {
      const { service, prisma, rules } = admin({ kind: 'none' });
      prisma.challenge.findUnique.mockResolvedValue({
        ...challenge,
        status: 'disputed',
        winner_id: null,
        challenger_result: { winnerId: 'pineda', score: '6-3, 6-4' },
        challenged_result: { winnerId: 'pinilla', score: '6-3, 6-4' },
        challenger: { id: 'pineda', name: 'Pineda' },
        challenged: { id: 'pinilla', name: 'Pinilla' },
      });

      const res = await service.deleteResult('c1', { playerId: 'pinilla' });

      const claim = prisma.challenge.updateMany.mock.calls[0][0];
      expect(claim.data.status).toBe('accepted');
      expect(claim.data).toHaveProperty('challenged_result');
      expect(claim.data).not.toHaveProperty('challenger_result');
      expect(claim.data.first_result_at).toBeInstanceOf(Date);
      expect(rules.revertStats).not.toHaveBeenCalled();
      expect(res.message).toMatch(/Pinilla/);
    });

    it('con playerId no toca un desafío ya completado', async () => {
      const { service, prisma } = admin({ kind: 'none' });
      await expect(
        service.deleteResult('c1', { playerId: 'pinilla' }),
      ).rejects.toThrow(/completado/);
      expect(prisma.challenge.updateMany).not.toHaveBeenCalled();
    });
  });
});
