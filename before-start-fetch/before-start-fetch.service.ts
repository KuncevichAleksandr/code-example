import { Inject } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DateTimeVO } from 'src/core/value-objects/date-time.value-object';
import { ImageAdapter } from 'src/infrastructure/external/adapters/backblaze-s3/backblaze-s3.adapter.interface';
import { FootballApiAdapter } from 'src/infrastructure/external/adapters/football-api/football-api.adapter.interface';
import {
  GetFixtureResponse,
  FixtureLineup,
  FixturePlayer,
  FixturePlayerInfo,
} from 'src/infrastructure/external/dtos/response/football-api/get-fixture.response.dto';
import {
  GetInjuriesResponse,
  InjuriesPlayer,
} from 'src/infrastructure/external/dtos/response/football-api/get-injuries.response.dto';
import { GetPreMatchOddsResponse } from 'src/infrastructure/external/dtos/response/football-api/get-pre-match-odds.response.dto';
import {
  PlayerInfo,
  PreMatchStatus,
} from 'src/interface-adapters/interfaces/fixture/fixture.interface';
import { LoggerService } from 'src/modules/logger/logger.service';
import {
  MC_FIXTURE_REPOSITORY,
  McFixtureRepositoryPort,
} from 'src/modules/mc-fixture/database/mc-fixture.repository.interface';
import {
  McFixtureDomainEntity,
  McFixtureDomainProps,
} from 'src/modules/mc-fixture/domain/entities/mc-fixture.entity';
import { mapFixtureStatusToType } from 'src/modules/mc-fixture/domain/utils/map-fixture-status-to-type.utils';
import {
  OddsVO,
  TeamInfoVO,
} from 'src/modules/mc-fixture/domain/value-objects';
import {
  MC_PLAYER_REPOSITORY,
  McPlayerRepositoryPort,
} from 'src/modules/mc-player/database/mc-player.repository.interface';
import { McPlayerDomainEntity } from 'src/modules/mc-player/domain/entities/mc-player.entity';
import {
  MC_TEAM_REPOSITORY,
  McTeamRepositoryPort,
} from 'src/modules/mc-team/database/mc-team.repository.interface';
import { McTeamDomainEntity } from 'src/modules/mc-team/domain/entities/mc-team.entity';
import { ClsService } from 'nestjs-cls';
import { ObjectId } from 'mongodb';

interface TeamInfo {
  team: McTeamDomainEntity;
  players: PlayerData[];
}

interface PlayerData {
  playerRawInfo: PlayerRawInfo;
  existingPlayer: McPlayerDomainEntity | null;
}

type PlayerRawInfo = Partial<FixturePlayer & InjuriesPlayer>;

interface UpdateFixtureData {
  fixture: McFixtureDomainEntity;
  rawFixture: GetFixtureResponse;
  homeTeamInfo: TeamInfo;
  awayTeamInfo: TeamInfo;
  odds: GetPreMatchOddsResponse;
}

export class BeforeStartFetchService {
  constructor(
    @Inject(MC_FIXTURE_REPOSITORY)
    protected readonly mcFixtureRepo: McFixtureRepositoryPort,
    @Inject(MC_TEAM_REPOSITORY)
    protected readonly mcTeamRepo: McTeamRepositoryPort,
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

  @Cron('*/10 * * * *')
  async beforeStartFetch(): Promise<void> {
    const debugId = new ObjectId();

    try {
      const fixtures =
        await this.mcFixtureRepo.getFixturesStartingInSeventyMinutesOrLess();

      if (fixtures.length === 0) {
        return;
      }

      await this.cls.run(() => {
        this.cls.set('executionContext', BeforeStartFetchService.name);
        this.cls.set('debugId', debugId);

        return this.handleFixtures(fixtures);
      });
    } catch (error) {
      void this.loggerService.createISPreWriteLog({
        type: 'error',
        debugId,
        serviceName: BeforeStartFetchService.name,
        stackTrace: error.stack,
        rawError: error,
      });
    }
  }

  private async handleFixtures(
    fixtures: McFixtureDomainEntity[],
  ): Promise<void> {
    for (const fixture of fixtures) {
      await this.handleFixture(fixture);
    }
  }

  private async handleFixture(fixture: McFixtureDomainEntity): Promise<void> {
    const [rawFixtures, odds, homeTeam, awayTeam] = await Promise.all([
      this.footballApiAdapter.getFixtures({
        id: fixture.apiId,
      }),
      this.footballApiAdapter.getPreMatchOdds(fixture.apiId),
      this.mcTeamRepo.findOneByIdOrThrow(fixture.home.value.teamId),
      this.mcTeamRepo.findOneByIdOrThrow(fixture.away.value.teamId),
    ]);

    const rawFixture = rawFixtures[0];

    const injuries = await this.footballApiAdapter.getInjuries(fixture.apiId);

    const [homeTeamInfo, awayTeamInfo] = await Promise.all([
      this.handleTeamInfo(rawFixture, homeTeam, injuries),
      this.handleTeamInfo(rawFixture, awayTeam, injuries),
    ]);

    await this.updateFixture({
      fixture,
      rawFixture,
      homeTeamInfo,
      awayTeamInfo,
      odds,
    });
  }

  private async handleTeamInfo(
    rawFixture: GetFixtureResponse,
    team: McTeamDomainEntity,
    injuries: GetInjuriesResponse[],
  ): Promise<TeamInfo> {
    let teamInfo = {} as TeamInfo;

    teamInfo.team = team;
    teamInfo.players = this.getRawPlayersInfo(rawFixture, team, injuries);

    if (this.teamHasPlayers(teamInfo)) {
      teamInfo = await this.handlePlayers(teamInfo);
    }

    return teamInfo;
  }

  private getRawPlayersInfo(
    rawFixture: GetFixtureResponse,
    team: McTeamDomainEntity,
    injuries: GetInjuriesResponse[],
  ): PlayerData[] {
    let lineupPlayersData = [] as PlayerData[];
    let injuriesPlayersData = [] as PlayerData[];

    if (this.fixtureHasLineups(rawFixture)) {
      const lineup = this.findLineupByTeamId(team.apiId, rawFixture);

      if (this.lineupHasPlayers(lineup)) {
        lineupPlayersData = this.preparePlayersInfo(lineup.startXI);
      }
    }

    if (this.teamPlayersHasInjuries(injuries)) {
      const teamInjuriesPlayers = this.getInjuriesPlayersByTeamId(
        injuries,
        team,
      );
      injuriesPlayersData = this.preparePlayersInfo(teamInjuriesPlayers);
    }

    return [...lineupPlayersData, ...injuriesPlayersData];
  }

  private fixtureHasLineups(rawFixture: GetFixtureResponse): boolean {
    return rawFixture?.lineups.length > 0;
  }

  private findLineupByTeamId(
    teamId: number,
    rawFixture: GetFixtureResponse,
  ): FixtureLineup {
    return rawFixture.lineups.find((lineup) => lineup.team.id === teamId);
  }

  private lineupHasPlayers(lineup: FixtureLineup | undefined): boolean {
    return lineup?.startXI !== undefined;
  }

  preparePlayersInfo(
    players: FixturePlayerInfo[] | GetInjuriesResponse[],
  ): PlayerData[] {
    const playersInfo = [] as PlayerData[];

    players.forEach((playerInfo) => {
      let playerRawInfo: PlayerRawInfo = {
        id: playerInfo.player.id,
        name: playerInfo.player.name,
      };

      if (this.isFixturePlayerInfo(playerInfo)) {
        playerRawInfo = this.addFixturePlayerInfo(playerInfo, playerRawInfo);
      } else if (this.isInjuriesPlayerInfo(playerInfo)) {
        playerRawInfo = this.addInjuriesPlayerInfo(playerInfo, playerRawInfo);
      }

      playersInfo.push({
        playerRawInfo,
        existingPlayer: null,
      });
    });

    return playersInfo;
  }

  private isFixturePlayerInfo(
    player: FixturePlayerInfo | GetInjuriesResponse,
  ): player is FixturePlayerInfo {
    return (
      'number' in player.player &&
      'pos' in player.player &&
      'grid' in player.player
    );
  }

  private addFixturePlayerInfo(
    playerInfo: FixturePlayerInfo,
    playerRawInfo: PlayerRawInfo,
  ) {
    return {
      ...playerRawInfo,
      number: playerInfo.player.number,
      pos: playerInfo.player.pos,
      grid: playerInfo.player.grid,
    };
  }

  private isInjuriesPlayerInfo(
    player: FixturePlayerInfo | GetInjuriesResponse,
  ): player is GetInjuriesResponse {
    return (
      'photo' in player.player &&
      'type' in player.player &&
      'reason' in player.player
    );
  }

  private addInjuriesPlayerInfo(
    playerInfo: GetInjuriesResponse,
    playerRawInfo: PlayerRawInfo,
  ) {
    return {
      ...playerRawInfo,
      photo: playerInfo.player.photo,
      type: playerInfo.player.type,
      reason: playerInfo.player.reason,
    };
  }

  private teamPlayersHasInjuries(injuries: GetInjuriesResponse[]): boolean {
    return injuries.length > 0;
  }

  private getInjuriesPlayersByTeamId(
    injuries: GetInjuriesResponse[],
    team: McTeamDomainEntity,
  ): GetInjuriesResponse[] {
    const teamInjuriesPlayers = [] as GetInjuriesResponse[];

    injuries.forEach((injuryPlayerInfo) => {
      if (injuryPlayerInfo.team.id === team.apiId) {
        teamInjuriesPlayers.push(injuryPlayerInfo);
      }
    });

    return teamInjuriesPlayers;
  }

  private teamHasPlayers(teamInfo: TeamInfo): boolean {
    return teamInfo.players.length > 0;
  }

  private async handlePlayers(teamInfo: TeamInfo): Promise<TeamInfo> {
    const playerPromises = teamInfo.players.map(async (playerInfo) => {
      const existingPlayer = await this.getPlayer(
        playerInfo.playerRawInfo.id,
        playerInfo.playerRawInfo.name,
      );

      if (existingPlayer) {
        playerInfo.existingPlayer = existingPlayer;
      } else {
        const newPlayer = await this.mcPlayerRepo.createPlayer(
          playerInfo.playerRawInfo.id,
          playerInfo.playerRawInfo.name,
        );
        playerInfo.existingPlayer = newPlayer;
      }
    });

    await Promise.all(playerPromises);

    return teamInfo;
  }

  private async getPlayer(
    id: number | null,
    name: string | null,
  ): Promise<McPlayerDomainEntity | null> {
    let existingPlayer = null;

    if (id) {
      existingPlayer = await this.mcPlayerRepo.getPlayerByApiId(id);
    }

    if (!existingPlayer && name) {
      existingPlayer = await this.mcPlayerRepo.getPlayerByName(name);
    }

    return existingPlayer;
  }

  private async updateFixture(fixtureData: UpdateFixtureData): Promise<void> {
    const oldProps = fixtureData.fixture.getPropsCopy();
    const newProps = this.createFixtureProps(fixtureData, oldProps);

    const fixtureToUpdate = new McFixtureDomainEntity({
      ...oldProps,
      ...newProps,
    });

    await this.mcFixtureRepo.updateByIdOrThrow(
      fixtureData.fixture.id.value,
      fixtureToUpdate,
    );
  }

  private createFixtureProps(
    fixtureData: UpdateFixtureData,
    oldProps: McFixtureDomainProps,
  ): McFixtureDomainProps {
    return {
      ...oldProps,
      date: new DateTimeVO(fixtureData.rawFixture.fixture.date),
      status: fixtureData.rawFixture.fixture.status.short,
      type: mapFixtureStatusToType(fixtureData.rawFixture.fixture.status.short),
      refereeNameEn: fixtureData.rawFixture.fixture.referee,
      odds: this.createOddsVOs(fixtureData),
      home: this.createTeamInfoVO(
        fixtureData.fixture.home,
        fixtureData.homeTeamInfo,
        fixtureData.rawFixture,
        fixtureData.rawFixture.teams.home.id,
      ),
      away: this.createTeamInfoVO(
        fixtureData.fixture.away,
        fixtureData.awayTeamInfo,
        fixtureData.rawFixture,
        fixtureData.rawFixture.teams.away.id,
      ),
    };
  }

  private createOddsVOs(fixtureData: UpdateFixtureData): OddsVO[] {
    return fixtureData.odds.odds
      ? fixtureData.odds.odds.map((odd) => {
          return new OddsVO({
            betType: odd.value,
            value: Number(odd.odd),
          });
        })
      : [];
  }

  private createTeamInfoVO(
    teamInfoVO: TeamInfoVO,
    teamInfo: TeamInfo,
    rawFixture: GetFixtureResponse,
    teamId: number,
  ): TeamInfoVO {
    return new TeamInfoVO({
      teamId: teamInfoVO.value.teamId,
      teamApiId: teamInfoVO.value.teamApiId,
      form: teamInfoVO.value.form,
      playersInfo: this.mapPlayersInfo(teamInfo),
      formation: this.getFormation(rawFixture, teamId),
    });
  }

  private mapPlayersInfo(teamInfo: TeamInfo): PlayerInfo[] {
    const playersInfo = [] as PlayerInfo[];

    teamInfo.players.forEach((player) => {
      playersInfo.push({
        playerId: player.existingPlayer.id,
        playerApiId: player.playerRawInfo.id,
        number:
          'number' in player.playerRawInfo ? player.playerRawInfo.number : null,
        pos: 'pos' in player.playerRawInfo ? player.playerRawInfo.pos : null,
        grid: 'grid' in player.playerRawInfo ? player.playerRawInfo.grid : null,
        preMatchStatus: this.getPreMatchStatus(player),
      });
    });

    return playersInfo;
  }

  private getPreMatchStatus(player: PlayerData): PreMatchStatus | null {
    if ('type' in player.playerRawInfo) {
      return {
        type: player.playerRawInfo.type,
        reason: player.playerRawInfo.reason,
      };
    } else {
      return null;
    }
  }

  private getFormation(rawFixture: GetFixtureResponse, teamId: number): string {
    const team = rawFixture.lineups.find((lineup) => lineup.team.id === teamId);

    return team?.formation || '';
  }
}
