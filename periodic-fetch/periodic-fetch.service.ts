import { Inject } from '@nestjs/common';
import { ImageAdapter } from 'src/infrastructure/external/adapters/backblaze-s3/backblaze-s3.adapter.interface';
import { FootballApiAdapter } from 'src/infrastructure/external/adapters/football-api/football-api.adapter.interface';
import {
  MC_SEASON_REPOSITORY,
  McSeasonRepositoryPort,
} from 'src/modules/mc-season/database/mc-season.repository.interface';
import {
  MC_TEAM_REPOSITORY,
  McTeamRepositoryPort,
} from 'src/modules/mc-team/database/mc-team.repository.interface';
import {
  MC_TOURNAMENT_REPOSITORY,
  McTournamentRepositoryPort,
} from 'src/modules/mc-tournament/database/mc-tournament.repository.interface';
import {
  EIGHT_DAYS_IN_MILLISECONDS,
  SEVENTY_MINUTES_IN_MILLISECONDS,
} from '../../domain/constants/integration-service.constants';
import { MC_FIXTURE_STATUS } from 'src/modules/mc-fixture/domain/enums/mc-fixture-status.enum';
import { McTournamentDomainEntity } from 'src/modules/mc-tournament/domain/entities/mc-tournament.entity';
import { McSeasonDomainEntity } from 'src/modules/mc-season/domain/entities/mc-season.entity';
import {
  GetFixtureResponse,
  FixtureVenue,
} from 'src/infrastructure/external/dtos/response/football-api/get-fixture.response.dto';
import {
  MC_FIXTURE_REPOSITORY,
  McFixtureRepositoryPort,
} from 'src/modules/mc-fixture/database/mc-fixture.repository.interface';
import { GetVenueResponse } from 'src/infrastructure/external/dtos/response/football-api/get-venue.response.dto';
import { McVenueDomainEntity } from 'src/modules/mc-venue/domain/entities/mc-venue.entity';
import {
  MC_VENUE_REPOSITORY,
  McVenueRepositoryPort,
} from 'src/modules/mc-venue/database/mc-venue.repository.interface';
import { getImageBufferFromUrl } from 'src/core/utils/get-image-buffer-from-url.util';
import { s3ProjectConfig } from 'src/infrastructure/external/configs/backblaze-s3.config';
import { GetTeamsResponse } from 'src/infrastructure/external/dtos/response/football-api/get-teams.response.dto';
import { McTeamDomainEntity } from 'src/modules/mc-team/domain/entities/mc-team.entity';
import { GetH2hResponse } from 'src/infrastructure/external/dtos/response/football-api/get-h2h.response.dto';
import { GetPreMatchOddsResponse } from 'src/infrastructure/external/dtos/response/football-api/get-pre-match-odds.response.dto';
import {
  McFixtureDomainEntity,
  McFixtureDomainProps,
} from 'src/modules/mc-fixture/domain/entities/mc-fixture.entity';
import { ID } from 'src/core/value-objects/id.value-object';
import { DateTimeVO } from 'src/core/value-objects/date-time.value-object';
import { mapFixtureStatusToType } from 'src/modules/mc-fixture/domain/utils/map-fixture-status-to-type.utils';
import {
  H2hVO,
  OddsVO,
  TeamInfoVO,
} from 'src/modules/mc-fixture/domain/value-objects';
import { MC_FIXTURE_OUTCOME } from 'src/modules/mc-fixture/domain/enums/mc-fixture-outcome.enum';
import { Cron } from '@nestjs/schedule';
import { LoggerService } from 'src/modules/logger/logger.service';
import { isEuroTournament } from '../../domain/utils/tournament.utils';
import {
  MC_PLAYER_REPOSITORY,
  McPlayerRepositoryPort,
} from 'src/modules/mc-player/database/mc-player.repository.interface';
import { GetTeamPlayersResponse } from 'src/infrastructure/external/dtos/response/football-api/get-team-palyers.response.dto';
import {
  McPlayerDomainEntity,
  McPlayerDomainProps,
} from 'src/modules/mc-player/domain/entities/mc-player.entity';
import { ClsService } from 'nestjs-cls';
import { ObjectId } from 'mongodb';

interface SeasonWithTournamentInfo {
  season: McSeasonDomainEntity;
  tournament: McTournamentDomainEntity;
  rawFixtures?: GetFixtureResponse[] | null;
}

interface FixtureData {
  existingFixture?: McFixtureDomainEntity;
  rawFixture: GetFixtureResponse;
  venueId: string | null;
  seasonId: string;
  homeTeam: McTeamDomainEntity;
  awayTeam: McTeamDomainEntity;
  h2h: GetH2hResponse[];
  odds: GetPreMatchOddsResponse;
  homeFormMatches: MC_FIXTURE_OUTCOME[];
  awayFormMatches: MC_FIXTURE_OUTCOME[];
}

export class PeriodicFetchService {
  constructor(
    @Inject(MC_SEASON_REPOSITORY)
    protected readonly mcSeasonRepo: McSeasonRepositoryPort,
    @Inject(MC_TOURNAMENT_REPOSITORY)
    protected readonly mcTournamentRepo: McTournamentRepositoryPort,
    @Inject(MC_TEAM_REPOSITORY)
    protected readonly mcTeamRepo: McTeamRepositoryPort,
    @Inject(MC_FIXTURE_REPOSITORY)
    protected readonly mcFixtureRepo: McFixtureRepositoryPort,
    @Inject(MC_VENUE_REPOSITORY)
    protected readonly mcVenueRepo: McVenueRepositoryPort,
    @Inject(MC_PLAYER_REPOSITORY)
    protected readonly mcPlayerRepo: McPlayerRepositoryPort,
    @Inject('FootballApiAdapter')
    protected readonly footballApiAdapter: FootballApiAdapter,
    @Inject('ImageAdapter')
    protected readonly backblazeS3Adapter: ImageAdapter,
    @Inject('LoggerService')
    protected readonly loggerService: LoggerService,
    private readonly cls: ClsService,
  ) {}

  @Cron('0 */12 * * *')
  async periodicFetch(): Promise<void> {
    const debugId = new ObjectId();

    let activeSeasonsWithTournamentInfo: SeasonWithTournamentInfo[];
    try {
      activeSeasonsWithTournamentInfo =
        await this.getActiveSeasonsWithTournamentInfo();

      activeSeasonsWithTournamentInfo = await this.getFixtures(
        activeSeasonsWithTournamentInfo,
      );

      await this.cls.run(() => {
        this.cls.set('executionContext', PeriodicFetchService.name);
        this.cls.set('debugId', debugId);

        return this.handleFixtures(activeSeasonsWithTournamentInfo);
      });
    } catch (error) {
      void this.loggerService.createISPreWriteLog({
        type: 'error',
        debugId,
        serviceName: PeriodicFetchService.name,
        stackTrace: error.stack,
        rawError: error,
      });
    }
  }

  private async getActiveSeasonsWithTournamentInfo(): Promise<
    SeasonWithTournamentInfo[]
  > {
    const activeSeasons = await this.mcSeasonRepo.getActiveSeasons();
    const activeTournamentsIds = this.getActiveTournamentsIds(activeSeasons);
    const tournaments =
      await this.mcTournamentRepo.getTournamentsByIds(activeTournamentsIds);

    return this.combineSeasonsWithTournaments(activeSeasons, tournaments);
  }

  private getActiveTournamentsIds(
    activeSeasons: McSeasonDomainEntity[],
  ): string[] {
    return activeSeasons.map((season) => season.tournamentId.value);
  }

  private combineSeasonsWithTournaments(
    activeSeasons: McSeasonDomainEntity[],
    tournaments: McTournamentDomainEntity[],
  ): SeasonWithTournamentInfo[] {
    return activeSeasons.map((season) => {
      const tournamentInfo = tournaments.find(
        (tournament) => tournament.id.value === season.tournamentId.value,
      );

      return {
        season,
        tournament: tournamentInfo,
      };
    });
  }

  private async getFixtures(
    activeSeasonsWithTournamentInfo: SeasonWithTournamentInfo[],
  ): Promise<SeasonWithTournamentInfo[]> {
    const { now, plusEightDays } = this.getDateRange();
    const fixturePromises = activeSeasonsWithTournamentInfo.map(
      async (seasonWithTournamentInfo) => {
        const tournamentApiId = seasonWithTournamentInfo.tournament.apiId;
        if (isEuroTournament(tournamentApiId)) {
          return this.getFixturesForSeason(seasonWithTournamentInfo);
        } else {
          return this.getFixturesForSeason(
            seasonWithTournamentInfo,
            now,
            plusEightDays,
          );
        }
      },
    );

    return Promise.all(fixturePromises);
  }

  private getDateRange(): { now: Date; plusEightDays: Date } {
    const now = new Date();
    const plusEightDays = new Date(now.getTime() + EIGHT_DAYS_IN_MILLISECONDS);
    return { now, plusEightDays };
  }

  private async getFixturesForSeason(
    seasonWithTournamentInfo: SeasonWithTournamentInfo,
    from?: Date,
    to?: Date,
  ): Promise<SeasonWithTournamentInfo> {
    const queryParams: any = {
      status: MC_FIXTURE_STATUS.NS,
      league: seasonWithTournamentInfo.tournament.apiId,
      season: seasonWithTournamentInfo.season.number,
    };
    if (from) {
      queryParams.from = from;
    }
    if (to) {
      queryParams.to = to;
    }

    const fixtures = await this.footballApiAdapter.getFixtures(queryParams);
    return this.updateSeasonWithFixtures(seasonWithTournamentInfo, fixtures);
  }

  private updateSeasonWithFixtures(
    seasonWithTournamentInfo: SeasonWithTournamentInfo,
    fixtures: GetFixtureResponse[],
  ): SeasonWithTournamentInfo {
    seasonWithTournamentInfo.rawFixtures = fixtures;
    return seasonWithTournamentInfo;
  }

  private async handleFixtures(
    activeSeasonsWithTournamentInfo: SeasonWithTournamentInfo[],
  ): Promise<void> {
    await Promise.all(
      activeSeasonsWithTournamentInfo.flatMap((seasonWithTournamentInfo) =>
        seasonWithTournamentInfo.rawFixtures.map((fixture) =>
          this.handleSingleFixture(seasonWithTournamentInfo, fixture),
        ),
      ),
    );
  }

  private async handleSingleFixture(
    seasonWithTournamentInfo: SeasonWithTournamentInfo,
    rawFixture: GetFixtureResponse,
  ): Promise<void> {
    let existingFixture = await this.mcFixtureRepo.getFixtureByApiId(
      rawFixture.fixture.id,
    );

    const isFixturePostponed = this.isFixturePostponed(existingFixture);
    if (
      !isFixturePostponed &&
      this.seventyMinutesBeforeStart(existingFixture)
    ) {
      return;
    }

    if (isFixturePostponed) {
      existingFixture = await this.mcFixtureRepo.getNSFixtureByApiId(
        rawFixture.fixture.id,
      );
    }

    const fixtureData = await this.getFixtureData(rawFixture, existingFixture);

    const [homeTeamPlayers, awayTeamPlayers] = await Promise.all([
      this.footballApiAdapter.getTeamPlayers(fixtureData.homeTeam.apiId),
      this.footballApiAdapter.getTeamPlayers(fixtureData.awayTeam.apiId),
    ]);

    void this.handleTeamsPlayers(
      homeTeamPlayers,
      fixtureData.homeTeam.id.value,
      awayTeamPlayers,
      fixtureData.awayTeam.id.value,
    );

    const fixture = {
      seasonId: seasonWithTournamentInfo.season.id.value,
      ...fixtureData,
    };

    if (fixture.existingFixture) {
      await this.updateFixture({
        existingFixture,
        ...fixture,
      });
    } else {
      await this.saveFixture(fixture);
    }
  }

  private isFixturePostponed(existingFixture: McFixtureDomainEntity): boolean {
    if (!existingFixture) {
      return false;
    }

    return (
      existingFixture.status === MC_FIXTURE_STATUS.SUSP ||
      existingFixture.status === MC_FIXTURE_STATUS.PST ||
      existingFixture.status === MC_FIXTURE_STATUS.ABD
    );
  }

  private async getFixtureData(
    rawFixture: GetFixtureResponse,
    existingFixture: McFixtureDomainEntity,
  ): Promise<any> {
    const [existingHomeTeam, existingAwayTeam] = await Promise.all([
      this.mcTeamRepo.getTeamByApiId(rawFixture.teams.home.id),
      this.mcTeamRepo.getTeamByApiId(rawFixture.teams.away.id),
    ]);

    const [
      venueId,
      homeTeam,
      awayTeam,
      h2h,
      odds,
      homeFormMatches,
      awayFormMatches,
    ] = await Promise.all([
      existingFixture
        ? existingFixture.venueId?.value
        : await this.getVenueId(rawFixture.fixture.venue),
      existingHomeTeam
        ? existingHomeTeam
        : this.getAndCreateTeam(rawFixture.teams.home.id),
      existingAwayTeam
        ? existingAwayTeam
        : this.getAndCreateTeam(rawFixture.teams.away.id),
      this.footballApiAdapter.getH2h({
        homeTeamId: rawFixture.teams.home.id,
        awayTeamId: rawFixture.teams.away.id,
        last: 4,
      }),
      this.footballApiAdapter.getPreMatchOdds(rawFixture.fixture.id),
      this.calculateTeamForm(rawFixture.teams.home.id),
      this.calculateTeamForm(rawFixture.teams.away.id),
    ]);

    return {
      existingFixture,
      rawFixture,
      venueId,
      homeTeam,
      awayTeam,
      h2h,
      odds,
      homeFormMatches,
      awayFormMatches,
    };
  }

  private seventyMinutesBeforeStart(fixture: McFixtureDomainEntity): boolean {
    if (!fixture) {
      return false;
    }

    const fixtureDate = fixture.date.value;
    const now = new Date();

    return (
      fixtureDate.getTime() - now.getTime() <= SEVENTY_MINUTES_IN_MILLISECONDS
    );
  }

  private async getVenueId(rawVenueMin: FixtureVenue): Promise<string | null> {
    let venue = await this.findVenue(rawVenueMin);

    if (venue) {
      return venue.id.value;
    }

    const params = this.createVenueParams(rawVenueMin);
    if (!params) {
      return null;
    }

    const rawVenue = await this.footballApiAdapter.getVenues(params);
    if (!rawVenue) {
      return null;
    }

    return this.saveVenueAndGetId(rawVenue);
  }

  private async findVenue(
    rawVenueMin: FixtureVenue,
  ): Promise<McVenueDomainEntity | null> {
    if (rawVenueMin.id) {
      return this.mcVenueRepo.getVenueByApiId(rawVenueMin.id);
    } else if (rawVenueMin.name) {
      return this.mcVenueRepo.getVenueByName(rawVenueMin.name);
    }
    return null;
  }

  private createVenueParams(
    rawVenueMin: FixtureVenue,
  ): Record<string, number | string> | null {
    if (rawVenueMin.id) {
      return { id: rawVenueMin.id };
    } else if (rawVenueMin.name) {
      return { name: rawVenueMin.name };
    }
    return null;
  }

  private async saveVenueAndGetId(rawVenue: GetVenueResponse): Promise<string> {
    const uploadedImage = await this.handleVenueImage(rawVenue);

    const venueDomainEntity = new McVenueDomainEntity({
      apiId: rawVenue.id,
      nameEn: rawVenue.name,
      cityEn: rawVenue.city,
      countryEn: rawVenue.country,
      surface: rawVenue.surface,
      address: rawVenue.address,
      capacity: rawVenue.capacity,
      image: uploadedImage,
    });

    const savedVenue = await this.mcVenueRepo.save(venueDomainEntity);

    return savedVenue.id.value;
  }

  private async handleVenueImage(rawVenue: GetVenueResponse) {
    const imageBuffer = await getImageBufferFromUrl(rawVenue.image);

    const uploadedImageUrl = await this.backblazeS3Adapter.uploadImage({
      body: imageBuffer,
      folderName: s3ProjectConfig.venuesFolderName,
      fileName: rawVenue.id.toString(),
    });

    return uploadedImageUrl;
  }

  private async getAndCreateTeam(
    externalTeamId: number,
  ): Promise<McTeamDomainEntity> {
    const teams = await this.footballApiAdapter.getTeams({
      id: externalTeamId,
    });

    let team = teams[0];

    team = await this.handleTeamImages(team);

    const savedTeam = await this.saveTeam(team);

    return savedTeam;
  }

  private async handleTeamImages(
    team: GetTeamsResponse,
  ): Promise<GetTeamsResponse> {
    const logoBuffer = await getImageBufferFromUrl(team.logo);

    team.logo = await this.backblazeS3Adapter.uploadImage({
      body: logoBuffer,
      folderName: s3ProjectConfig.teamsLogosFolderName,
      fileName: team.apiId.toString(),
    });

    return team;
  }

  private async saveTeam(team: GetTeamsResponse): Promise<McTeamDomainEntity> {
    const teamsDomainEntity = new McTeamDomainEntity({
      apiId: team.apiId,
      nameRu: team.nameRu,
      nameEn: team.nameEn,
      logo: team.logo,
      code: team.code,
      countryRu: team.countryRu,
      countryEn: team.countryEn,
      founded: team.founded,
      national: team.national,
    });

    return this.mcTeamRepo.save(teamsDomainEntity);
  }

  private async calculateTeamForm(
    externalTeamId: number,
  ): Promise<MC_FIXTURE_OUTCOME[]> {
    const formMatches = await this.getTeamFixtures(externalTeamId);
    return this.getTeamForm(formMatches, externalTeamId);
  }

  private async getTeamFixtures(
    externalTeamId: number,
  ): Promise<GetFixtureResponse[]> {
    return this.footballApiAdapter.getFixtures({
      team: externalTeamId,
      last: 5,
    });
  }

  private getTeamForm(
    formMatches: GetFixtureResponse[],
    externalTeamId: number,
  ): MC_FIXTURE_OUTCOME[] {
    return formMatches.map((match) =>
      this.getMatchOutcome(match, externalTeamId),
    );
  }

  private getMatchOutcome(
    match: GetFixtureResponse,
    externalTeamId: number,
  ): MC_FIXTURE_OUTCOME {
    if (match.teams.home.winner && !match.teams.away.winner) {
      return match.teams.home.id === externalTeamId
        ? MC_FIXTURE_OUTCOME.W
        : MC_FIXTURE_OUTCOME.L;
    } else if (match.teams.away.winner && !match.teams.home.winner) {
      return match.teams.away.id === externalTeamId
        ? MC_FIXTURE_OUTCOME.W
        : MC_FIXTURE_OUTCOME.L;
    } else {
      return MC_FIXTURE_OUTCOME.D;
    }
  }

  private async handleTeamsPlayers(
    homeTeamPlayers: GetTeamPlayersResponse,
    homeTeamId: string,
    awayTeamPlayers: GetTeamPlayersResponse,
    awayTeamId: string,
  ) {
    await Promise.all([
      this.handlePlayers(homeTeamPlayers, homeTeamId),
      this.handlePlayers(awayTeamPlayers, awayTeamId),
    ]);
  }

  private async handlePlayers(
    playersResponse: GetTeamPlayersResponse,
    teamId: string,
  ): Promise<void> {
    const players = this.mapPlayers(playersResponse, teamId);

    await Promise.all(
      players.map(async (playerProps) => {
        const player = new McPlayerDomainEntity(playerProps);
        await this.mcPlayerRepo.upsertPlayer(player);
      }),
    );
  }

  private mapPlayers(
    playersResponse: GetTeamPlayersResponse,
    teamId: string,
  ): McPlayerDomainProps[] {
    return playersResponse.players.map((player) => ({
      apiId: player.id,
      teamId: new ID(teamId),
      nameRu: '',
      nameEn: player.name,
      age: player.age,
      number: player.number,
      position: player.position,
      photo: player.photo,
    }));
  }

  private async updateFixture(fixture: FixtureData): Promise<void> {
    const oldProps = fixture.existingFixture.getPropsCopy();
    const newProps = this.createFixtureProps(fixture, oldProps);

    const fixtureToUpdate = new McFixtureDomainEntity({
      ...oldProps,
      ...newProps,
    });

    await this.mcFixtureRepo.updateByIdOrThrow(
      fixture.existingFixture.id.value,
      fixtureToUpdate,
    );
  }

  private async saveFixture(fixture: FixtureData): Promise<void> {
    const fixtureDomainEntity = new McFixtureDomainEntity(
      this.createFixtureProps(fixture),
    );

    await this.mcFixtureRepo.save(fixtureDomainEntity);
  }

  private createFixtureProps(
    fixture: FixtureData,
    oldProps?: McFixtureDomainProps,
  ): McFixtureDomainProps {
    return {
      ...(oldProps ?? {}),
      date: new DateTimeVO(fixture.rawFixture.fixture.date),
      seasonId: new ID(fixture.seasonId),
      apiId: fixture.rawFixture.fixture.id,
      round: fixture.rawFixture.league.round,
      venueId: fixture.venueId ? new ID(fixture.venueId) : null,
      status: fixture.rawFixture.fixture.status.short,
      type: mapFixtureStatusToType(fixture.rawFixture.fixture.status.short),
      elapsed: fixture.rawFixture.fixture.status.elapsed,
      h2h: this.createH2hVOs(fixture),
      odds: this.createOddsVOs(fixture),
      home: this.createTeamInfoVO(
        fixture.homeTeam,
        fixture.homeFormMatches,
        fixture.homeFormMatches,
      ),
      away: this.createTeamInfoVO(
        fixture.awayTeam,
        fixture.awayFormMatches,
        fixture.awayFormMatches,
      ),
    };
  }

  private createH2hVOs(fixture: FixtureData): H2hVO[] {
    if (!fixture.h2h) {
      return fixture.existingFixture?.h2h;
    }

    return fixture.h2h.map((h2h) => {
      return new H2hVO({
        apiId: h2h.fixture.id,
        homeId:
          h2h.teams.home.id === fixture.homeTeam.apiId
            ? fixture.homeTeam.id
            : fixture.awayTeam.id,
        awayId:
          h2h.teams.away.id === fixture.awayTeam.apiId
            ? fixture.awayTeam.id
            : fixture.homeTeam.id,
        homeGoals: h2h.goals.home,
        awayGoals: h2h.goals.away,
        homePenalty: h2h.score.penalty.home,
        awayPenalty: h2h.score.penalty.away,
        date: new DateTimeVO(h2h.fixture.date),
      });
    });
  }

  private createOddsVOs(fixture: FixtureData): OddsVO[] {
    if (!fixture.odds || !fixture.odds.odds) {
      return fixture.existingFixture?.odds;
    }

    return fixture.odds.odds.map((odd) => {
      return new OddsVO({
        betType: odd.value,
        value: Number(odd.odd),
      });
    });
  }

  private createTeamInfoVO(
    team: McTeamDomainEntity,
    formMatches: MC_FIXTURE_OUTCOME[],
    existingFormMatches: MC_FIXTURE_OUTCOME[],
  ): TeamInfoVO {
    return new TeamInfoVO({
      teamId: team.id,
      teamApiId: team.apiId,
      form: formMatches.length > 0 ? formMatches : existingFormMatches,
    });
  }
}
