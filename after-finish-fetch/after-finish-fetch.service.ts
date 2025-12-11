import { Inject } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FootballApiAdapter } from 'src/infrastructure/external/adapters/football-api/football-api.adapter.interface';
import { GetStandingsResponse } from 'src/infrastructure/external/dtos/response/football-api/get-standings.response.dto';
import { LoggerService } from 'src/modules/logger/logger.service';
import {
  MC_FIXTURE_REPOSITORY,
  McFixtureRepositoryPort,
} from 'src/modules/mc-fixture/database/mc-fixture.repository.interface';
import { McFixtureDomainEntity } from 'src/modules/mc-fixture/domain/entities/mc-fixture.entity';
import {
  MC_SEASON_REPOSITORY,
  McSeasonRepositoryPort,
} from 'src/modules/mc-season/database/mc-season.repository.interface';
import { McSeasonDomainEntity } from 'src/modules/mc-season/domain/entities/mc-season.entity';
import {
  GoalsVO,
  StandingsTeamVO,
} from 'src/modules/mc-season/domain/value-objects';
import {
  MC_TEAM_REPOSITORY,
  McTeamRepositoryPort,
} from 'src/modules/mc-team/database/mc-team.repository.interface';
import { McTeamDomainEntity } from 'src/modules/mc-team/domain/entities/mc-team.entity';
import {
  MC_TOURNAMENT_REPOSITORY,
  McTournamentRepositoryPort,
} from 'src/modules/mc-tournament/database/mc-tournament.repository.interface';
import { THREE_HOURS_IN_MILLISECONDS } from '../../domain/constants/integration-service.constants';
import { isEuroTournament } from '../../domain/utils/tournament.utils';
import { HandleFixturesService } from '../handle-fixtures/handle-fixtures.service';
import { ID } from 'src/core/value-objects/id.value-object';
import { ClsService } from 'nestjs-cls';
import { ObjectId } from 'mongodb';

export class AfterFinishFetchService {
  constructor(
    @Inject(MC_FIXTURE_REPOSITORY)
    protected readonly mcFixtureRepo: McFixtureRepositoryPort,
    @Inject(MC_SEASON_REPOSITORY)
    protected readonly mcSeasonRepo: McSeasonRepositoryPort,
    @Inject(MC_TOURNAMENT_REPOSITORY)
    protected readonly mcTournamentRepo: McTournamentRepositoryPort,
    @Inject(MC_TEAM_REPOSITORY)
    protected readonly mcTeamRepo: McTeamRepositoryPort,
    @Inject('FootballApiAdapter')
    protected readonly footballApiAdapter: FootballApiAdapter,
    @Inject('LoggerService')
    protected readonly loggerService: LoggerService,
    @Inject('HandleFixturesService')
    protected readonly handleFixturesService: HandleFixturesService,
    private readonly cls: ClsService,
  ) {}

  @Cron('*/5 * * * *')
  async afterFinishFetch(): Promise<void> {
    const debugId = new ObjectId();

    let fixtures: McFixtureDomainEntity[] = [];
    try {
      fixtures = await this.mcFixtureRepo.getFinishedFixtures();

      if (fixtures.length === 0) {
        return;
      }

      await this.cls.run(async () => {
        this.cls.set('executionContext', AfterFinishFetchService.name);
        this.cls.set('debugId', debugId);

        const standingsResult = await this.handleStandings(fixtures);
        const fixturesResult = await this.handleFixtures(fixtures);

        return [standingsResult, fixturesResult];
      });
    } catch (error) {
      void this.loggerService.createISPreWriteLog({
        type: 'error',
        debugId,
        serviceName: AfterFinishFetchService.name,
        stackTrace: error.stack,
        rawError: error,
      });
    }
  }

  private async handleStandings(
    fixtures: McFixtureDomainEntity[],
  ): Promise<void> {
    const seasons = await this.getUniqueSeasons(fixtures);

    const promises = seasons.map(async (season) => {
      const tournament = await this.mcTournamentRepo.findOneByIdOrThrow(
        season.tournamentId.value,
      );
      if (tournament.isCup && !isEuroTournament(tournament.apiId)) {
        return;
      }
      const [standingsInfo, seasonTeams] = await Promise.all([
        this.footballApiAdapter.getStandingsForTournament(
          tournament.apiId,
          season.number,
        ),
        this.getSeasonTeams(season),
      ]);

      await this.updateStandings(standingsInfo, seasonTeams, season);
    });

    await Promise.all(promises);
  }

  private async getUniqueSeasons(fixtures: McFixtureDomainEntity[]) {
    const uniqueSeasonIds = Array.from(
      new Set(fixtures.map((fixture) => fixture.seasonId.value)),
    );

    return await Promise.all(
      uniqueSeasonIds.map((seasonId) =>
        this.mcSeasonRepo.findOneByIdOrThrow(seasonId),
      ),
    );
  }

  private async getSeasonTeams(season: McSeasonDomainEntity) {
    const teamsIds = season.standings.map((team) => team.value.teamId.value);

    const teams = await this.mcTeamRepo.getTeamsByIds(teamsIds);

    return teams;
  }

  private async updateStandings(
    standingsInfo: GetStandingsResponse[] | null,
    seasonTeams: McTeamDomainEntity[],
    season: McSeasonDomainEntity,
  ) {
    const oldProps = season.getPropsCopy();

    const standings = standingsInfo
      ? standingsInfo.map((standing) =>
          this.getStandingInfo(standing, seasonTeams),
        )
      : season.standings;

    const newProps = {
      ...oldProps,
      standings,
    };

    const updatedSeasonDomainEntity = new McSeasonDomainEntity(newProps);

    await this.mcSeasonRepo.updateByIdOrThrow(
      season.id,
      updatedSeasonDomainEntity,
    );
  }

  private getStandingInfo(
    standing: GetStandingsResponse,
    seasonTeams: McTeamDomainEntity[],
  ): StandingsTeamVO {
    const team = seasonTeams.find(
      (team: McTeamDomainEntity) => team.apiId === standing.teamApiId,
    ) as McTeamDomainEntity;

    return new StandingsTeamVO({
      teamId: team.id,
      points: standing.points,
      played: standing.played,
      win: standing.win,
      draw: standing.draw,
      lose: standing.lose,
      goals: new GoalsVO({
        for: standing.goals.for,
        against: standing.goals.against,
      }),
      rank: standing.rank,
      description: standing.description,
    });
  }

  private async handleFixtures(
    fixtures: McFixtureDomainEntity[],
  ): Promise<void> {
    if (fixtures.length === 0) {
      return;
    }
    const updatedFixturesDomainEntity =
      await this.handleFixturesService.handleFixtures(fixtures);

    this.updateFixtures(updatedFixturesDomainEntity);
  }

  private async updateFixtures(
    updatedFixturesDomainEntity: Map<ID, McFixtureDomainEntity>,
  ): Promise<void> {
    const promises = Array.from(updatedFixturesDomainEntity).map(
      ([key, fixture]) => {
        const oldProps = fixture.getPropsCopy();
        const newProps = {
          ...oldProps,
          archived: this.isThreeHoursSinceMatchEnd(fixture),
        };
        const newUpdatedFixtureDomainEntity = new McFixtureDomainEntity(
          newProps,
        );

        this.mcFixtureRepo.updateByIdOrThrow(
          key,
          newUpdatedFixtureDomainEntity,
        );
      },
    );

    await Promise.all(promises);
  }

  private isThreeHoursSinceMatchEnd(fixture: McFixtureDomainEntity): boolean {
    const matchEndTime = new Date(fixture.finishTime.value).getTime();
    const currentTime = Date.now();
    return currentTime - matchEndTime >= THREE_HOURS_IN_MILLISECONDS;
  }
}
