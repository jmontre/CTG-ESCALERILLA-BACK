import { IsNotEmpty, IsString } from 'class-validator';

/** Cuerpo de PATCH /master/groups/:id/replace-player. */
export class ReplaceGroupPlayerDto {
  @IsString()
  @IsNotEmpty({ message: 'old_player_id es requerido' })
  old_player_id: string;

  @IsString()
  @IsNotEmpty({ message: 'new_player_id es requerido' })
  new_player_id: string;
}
