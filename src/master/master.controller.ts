import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Req,
  BadRequestException,
} from '@nestjs/common';
import { MasterService } from './master.service';
import { ReplacePlayoffPlayerDto } from './dto/replace-playoff-player.dto';
import { ReplaceGroupPlayerDto } from './dto/replace-group-player.dto';
import { UpdateMasterDatesDto } from './dto/update-master-dates.dto';
import { Admin } from '../auth/admin.decorator';
import { Public } from '../auth/public.decorator';
import { MasterFinalsService } from './master-finals.service';
import { VoteFinalDto } from './dto/vote-final.dto';

@Controller('master')
export class MasterController {
  constructor(
    private masterService: MasterService,
    private finalsService: MasterFinalsService,
  ) {}

  /** Cuadros de una temporada (`?season=2026-1`). Sin parámetro, la abierta. */
  @Get()
  findAll(@Query('season') season?: string) {
    return this.masterService.findAll(season);
  }

  /**
   * Temporadas elegibles en el filtro. Va ANTES de `:category` o la ruta
   * paramétrica se lo come ("seasons" pasaría por categoría).
   */
  @Get('seasons')
  seasons() {
    return this.masterService.seasons();
  }

  /**
   * Anuncio de finales de la temporada abierta (semis jugadas y finalistas).
   * Público: es lo mismo que se publica en el grupo del club. Las rutas
   * `finals*` van ANTES de `:category` o esa ruta se las come.
   */
  @Public()
  @Get('finals')
  finals() {
    return this.finalsService.finals();
  }

  /** Votación de favorito: solo socios con sesión. */
  @Get('finals/votes')
  finalVotes(@Req() req: any) {
    return this.finalsService.votes(req.user.sub);
  }

  @Post('finals/:matchId/vote')
  voteFinal(
    @Param('matchId') matchId: string,
    @Req() req: any,
    @Body() body: VoteFinalDto,
  ) {
    return this.finalsService.vote(matchId, req.user.sub, body.player_id);
  }

  @Get(':category')
  findByCategory(
    @Param('category') category: string,
    @Query('season') season?: string,
  ) {
    return this.masterService.findByCategory(category.toUpperCase(), season);
  }

  @Admin()
  @Post('generate')
  generate(
    @Body()
    body: {
      category: string;
      name?: string;
      round_robin_start?: string;
      round_robin_end?: string;
      final_date?: string;
      exclude_player_ids?: string[];
    },
  ) {
    if (
      body.exclude_player_ids !== undefined &&
      (!Array.isArray(body.exclude_player_ids) ||
        !body.exclude_player_ids.every((id) => typeof id === 'string'))
    )
      throw new BadRequestException(
        'exclude_player_ids debe ser una lista de ids.',
      );
    return this.masterService.generateMaster({
      ...body,
      category: body.category.toUpperCase(),
    });
  }

  /**
   * PATCH /master/matches/:id/schedule
   * Fijar fecha (jugador autenticado)
   */
  @Patch('matches/:id/schedule')
  scheduleMatch(
    @Param('id') id: string,
    @Req() req: any,
    @Body() body: { scheduled_date: string; court_id?: string },
  ) {
    return this.masterService.scheduleMatch(
      id,
      req.user.sub,
      new Date(body.scheduled_date),
      body.court_id,
    );
  }

  @Post('matches/:id/player-result')
  submitPlayerResult(
    @Param('id') id: string,
    @Req() req: any,
    @Body() body: { winner_id: string; score: string },
  ) {
    return this.masterService.submitPlayerResult(id, req.user.sub, {
      winnerId: body.winner_id,
      score: body.score,
    });
  }

  /**
   * POST /master/matches/:id/result
   * Ingresar resultado directo (admin)
   */
  @Admin()
  @Post('matches/:id/result')
  submitResult(
    @Param('id') id: string,
    @Body() body: { winner_id: string; score: string },
  ) {
    return this.masterService.submitResult(id, body.winner_id, body.score);
  }

  /**
   * PATCH /master/matches/:id/result
   * Corregir el resultado de un partido ya completado (admin)
   */
  @Admin()
  @Patch('matches/:id/result')
  editResult(
    @Param('id') id: string,
    @Body() body: { winner_id: string; score: string },
  ) {
    return this.masterService.editResult(id, body.winner_id, body.score);
  }

  /**
   * DELETE /master/matches/:id/result
   * Borrar el resultado de un partido: vuelve a pendiente (admin)
   */
  @Admin()
  @Delete('matches/:id/result')
  clearResult(@Param('id') id: string, @Query('player') player?: string) {
    // Con ?player=<id> borra solo lo que ingresó ese jugador.
    return this.masterService.clearResult(id, player || undefined);
  }

  /**
   * PATCH /master/matches/:id/replace-player
   * Reemplazar a un jugador del playoff que no puede jugar (admin)
   */
  @Admin()
  @Patch('matches/:id/replace-player')
  replacePlayer(
    @Param('id') id: string,
    @Body() body: ReplacePlayoffPlayerDto,
  ) {
    return this.masterService.replacePlayoffPlayer(
      id,
      body.old_player_id,
      body.new_player_id,
    );
  }

  /**
   * PATCH /master/groups/:id/replace-player
   * Reemplazar a un jugador del round robin ya comenzado (admin). Sus partidos
   * jugados quedan; los pendientes pasan al reemplazante.
   */
  @Admin()
  @Patch('groups/:id/replace-player')
  replaceGroupPlayer(
    @Param('id') id: string,
    @Body() body: ReplaceGroupPlayerDto,
  ) {
    return this.masterService.replaceGroupPlayer(
      id,
      body.old_player_id,
      body.new_player_id,
    );
  }

  /** PATCH /master/:id/dates — cambiar fechas de un cuadro ya generado (admin). */
  @Admin()
  @Patch(':id/dates')
  updateDates(@Param('id') id: string, @Body() body: UpdateMasterDatesDto) {
    return this.masterService.updateDates(id, body);
  }

  @Admin()
  @Post(':seasonId/check-final')
  checkFinal(@Param('seasonId') seasonId: string) {
    return this.masterService.checkAndGenerateFinal(seasonId);
  }

  @Admin()
  @Delete(':id')
  delete(@Param('id') id: string) {
    return this.masterService.deleteSeason(id);
  }
}
