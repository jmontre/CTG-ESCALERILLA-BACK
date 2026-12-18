import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { MasterFinalsService } from './master-finals.service';

function build(opts: { match?: any; voter?: any; votes?: any[] } = {}) {
  const match = opts.match ?? {
    id: 'f1',
    round: 'final',
    status: 'pending',
    winner_id: null,
    player1_id: 'p1',
    player2_id: 'p2',
    season: { season: { status: 'active' } },
  };
  const votes = opts.votes ?? [];
  const prisma: any = {
    season: {
      findFirst: jest.fn().mockResolvedValue({ id: 's1', slug: '2026-2' }),
    },
    player: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          'voter' in opts ? opts.voter : { id: 'v1', deactivated_at: null },
        ),
    },
    masterMatch: {
      findUnique: jest.fn().mockResolvedValue(match),
      findMany: jest.fn().mockImplementation(async () => [
        {
          id: match.id,
          player1_id: match.player1_id,
          player2_id: match.player2_id,
          final_votes: votes,
        },
      ]),
    },
    masterFinalVote: {
      upsert: jest.fn().mockImplementation(async ({ create }) => {
        const i = votes.findIndex((v) => v.voter_id === create.voter_id);
        if (i >= 0)
          votes[i] = { ...votes[i], voted_for_id: create.voted_for_id };
        else
          votes.push({
            voter_id: create.voter_id,
            voted_for_id: create.voted_for_id,
          });
      }),
    },
  };
  return { service: new MasterFinalsService(prisma), prisma, votes };
}

describe('MasterFinalsService', () => {
  it('registra el voto y devuelve el conteo con el voto propio', async () => {
    const { service } = build({
      votes: [{ voter_id: 'otro', voted_for_id: 'p2' }],
    });
    const res = await service.vote('f1', 'u1', 'p1');
    expect(res).toEqual({
      match_id: 'f1',
      total: 2,
      counts: { p1: 1, p2: 1 },
      my_vote: 'p1',
    });
  });

  it('votar de nuevo cambia el voto, no suma otro', async () => {
    const { service } = build({
      votes: [{ voter_id: 'v1', voted_for_id: 'p1' }],
    });
    const res = await service.vote('f1', 'u1', 'p2');
    expect(res?.total).toBe(1);
    expect(res?.counts).toEqual({ p1: 0, p2: 1 });
    expect(res?.my_vote).toBe('p2');
  });

  it('rechaza votar por alguien que no está en la final', async () => {
    const { service } = build();
    await expect(service.vote('f1', 'u1', 'p9')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('cierra la votación cuando la final ya tiene resultado', async () => {
    const { service, prisma } = build({
      match: {
        id: 'f1',
        round: 'final',
        status: 'completed',
        winner_id: 'p1',
        player1_id: 'p1',
        player2_id: 'p2',
        season: { season: { status: 'active' } },
      },
    });
    await expect(service.vote('f1', 'u1', 'p1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.masterFinalVote.upsert).not.toHaveBeenCalled();
  });

  it('un socio dado de baja no vota', async () => {
    const { service } = build({
      voter: { id: 'v1', deactivated_at: new Date() },
    });
    await expect(service.vote('f1', 'u1', 'p1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('no cuenta votos por un jugador que ya no está en la final', async () => {
    const { service } = build({
      votes: [
        { voter_id: 'v1', voted_for_id: 'p-reemplazado' },
        { voter_id: 'v2', voted_for_id: 'p1' },
      ],
    });
    const [res] = await service.votes('u1');
    expect(res).toEqual({
      match_id: 'f1',
      total: 1,
      counts: { p1: 1, p2: 0 },
      my_vote: null,
    });
  });
});
