import { IsNotEmpty, IsString } from 'class-validator';

/** Cuerpo de POST /master/finals/:matchId/vote. */
export class VoteFinalDto {
  @IsString()
  @IsNotEmpty({ message: 'player_id es requerido' })
  player_id: string;
}
