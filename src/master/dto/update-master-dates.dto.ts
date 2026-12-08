import { IsOptional, Matches } from 'class-validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const msg = 'La fecha debe venir como AAAA-MM-DD';

/** Cuerpo de PATCH /master/:id/dates. Solo se cambian las fechas enviadas. */
export class UpdateMasterDatesDto {
  @IsOptional()
  @Matches(DAY, { message: msg })
  round_robin_start?: string;

  @IsOptional()
  @Matches(DAY, { message: msg })
  round_robin_end?: string;

  @IsOptional()
  @Matches(DAY, { message: msg })
  final_date?: string;
}
